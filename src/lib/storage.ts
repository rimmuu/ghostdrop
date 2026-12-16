// High-throughput, memory-safe file receiver and sender hash worker helpers (v1.2).
// Combines contiguous offset batching (2-4 MB), random-access OPFS FileSystemSyncAccessHandle
// in a Dedicated Web Worker, off-main-thread StreamingSha256, and truthful queue telemetry.

import { StreamingSha256 } from "./sha256";
import type { StorageEngineMode } from "./types";

const SAFARI_MEMORY_FALLBACK_SOFT_LIMIT = 250 * 1024 * 1024; // 250 MB safety threshold

export function getSafeMemoryLimitBytes(isSafari: boolean): number {
  return isSafari ? SAFARI_MEMORY_FALLBACK_SOFT_LIMIT : 1024 * 1024 * 1024;
}

// ============================================================================
// 1. SENDER OFF-MAIN-THREAD SHA-256 WORKER CLIENT
// ============================================================================

export class SenderHashSession {
  private worker: Worker | null = null;
  private fallbackHasher: StreamingSha256 | null = null;
  private reqCounter = 0;
  private pendingDigest: {
    reqId: number;
    resolve: (hex: string) => void;
    reject: (err: Error) => void;
  } | null = null;
  readonly engine: "web-worker" | "main-thread";

  constructor() {
    if (typeof Worker !== "undefined") {
      try {
        const w = new Worker(new URL("./hash.worker.ts", import.meta.url), {
          type: "module",
        });
        w.onmessage = (event: MessageEvent) => {
          const msg = event.data as
            | { type: "digest-result"; reqId: number; sha256: string }
            | { type: "error"; reqId?: number; message: string };
          if (!this.pendingDigest) return;
          if (msg.type === "digest-result" && msg.reqId === this.pendingDigest.reqId) {
            const p = this.pendingDigest;
            this.pendingDigest = null;
            p.resolve(msg.sha256);
          } else if (msg.type === "error") {
            const p = this.pendingDigest;
            this.pendingDigest = null;
            p.reject(new Error(msg.message));
          }
        };
        w.onerror = () => {
          if (this.pendingDigest) {
            const p = this.pendingDigest;
            this.pendingDigest = null;
            p.reject(new Error("Hash worker crashed"));
          }
        };
        this.worker = w;
        this.engine = "web-worker";
        return;
      } catch {
        // Fallback to main thread if Worker instantiation is blocked
      }
    }
    this.engine = "main-thread";
  }

  startFile(): void {
    if (this.worker) {
      this.worker.postMessage({ type: "init" });
    } else {
      this.fallbackHasher = new StreamingSha256();
    }
  }

  updateBlock(blockBuffer: ArrayBuffer): void {
    if (this.worker) {
      const copy = blockBuffer.slice(0);
      this.worker.postMessage({ type: "update", buffer: copy }, [copy]);
    } else {
      if (!this.fallbackHasher) this.fallbackHasher = new StreamingSha256();
      this.fallbackHasher.update(new Uint8Array(blockBuffer));
    }
  }

  digestHex(): Promise<string> {
    if (this.worker) {
      const reqId = ++this.reqCounter;
      return new Promise<string>((resolve, reject) => {
        this.pendingDigest = { reqId, resolve, reject };
        this.worker!.postMessage({ type: "digest", reqId });
      });
    }
    const hex = (this.fallbackHasher || new StreamingSha256()).digestHex();
    this.fallbackHasher = null;
    return Promise.resolve(hex);
  }

  destroy(): void {
    if (this.pendingDigest) {
      this.pendingDigest.reject(new Error("Hash session destroyed"));
      this.pendingDigest = null;
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.fallbackHasher = null;
  }
}

// ============================================================================
// 2. RECEIVER CONTIGUOUS-BATCHING + RANDOM-ACCESS OPFS WORKER PIPELINE
// ============================================================================

export interface ReceiverFinalizeResult {
  verified: boolean;
  sha256: string;
  mode: StorageEngineMode;
}

export interface ReceiverPipelineStats {
  flushCount: number;
  queueDepth: number;
  peakQueueDepth: number;
  outOfOrderChunks: number;
}

type PendingWorkerCall = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
};

export class BatchedFileReceiver {
  private worker: Worker | null = null;
  private reqCounter = 0;
  private pending = new Map<number, PendingWorkerCall>();
  private readonly writeBatchBytes: number;
  private readonly isSafari: boolean;

  // Contiguous staging buffer (batches sequential chunks into 2-4 MB zero-copy Worker flushes)
  private staging: Uint8Array;
  private stagingStartOffset = 0;
  private stagingLen = 0;
  private lastExpectedNextOffset = 0;
  private inFlightWrites: Promise<void>[] = [];

  // Truthful receiver telemetry
  private flushCount = 0;
  private activeQueueDepth = 0;
  private peakQueueDepth = 0;
  private outOfOrderChunks = 0;

  // Fallback main-thread sink (only used when Web Worker is unavailable)
  private fallbackMode: StorageEngineMode = "memory";
  private fallbackOpfsName?: string;
  private fallbackWritable?: FileSystemWritableFileStream;
  private fallbackReorder = new Map<number, Uint8Array>();
  private fallbackNextOffset = 0;
  private fallbackChunks: ArrayBuffer[] = [];
  private fallbackHasher: StreamingSha256 | null = null;

  public activeMode: StorageEngineMode = "memory";
  public readonly hashEngine: "web-worker" | "main-thread";

  constructor(writeBatchBytes: number, isSafari: boolean) {
    this.writeBatchBytes = Math.max(256 * 1024, writeBatchBytes);
    this.isSafari = isSafari;
    this.staging = new Uint8Array(this.writeBatchBytes);

    if (typeof Worker !== "undefined") {
      try {
        const w = new Worker(new URL("./receiver.worker.ts", import.meta.url), {
          type: "module",
        });
        w.onmessage = (event: MessageEvent) => {
          const msg = event.data as { type: string; reqId: number; message?: string };
          const call = this.pending.get(msg.reqId);
          if (!call) return;
          this.pending.delete(msg.reqId);
          if (msg.type === "error") {
            call.reject(new Error(msg.message || "Receiver worker error"));
          } else {
            call.resolve(msg);
          }
        };
        w.onerror = () => {
          for (const call of this.pending.values()) {
            call.reject(new Error("Receiver storage worker crashed"));
          }
          this.pending.clear();
        };
        this.worker = w;
        this.hashEngine = "web-worker";
        return;
      } catch {
        // Fallback to main thread
      }
    }
    this.hashEngine = "main-thread";
  }

  getStats(): ReceiverPipelineStats {
    return {
      flushCount: this.flushCount,
      queueDepth: this.activeQueueDepth,
      peakQueueDepth: this.peakQueueDepth,
      outOfOrderChunks: this.outOfOrderChunks,
    };
  }

  async openFile(fileId: string, expectedSize: number): Promise<StorageEngineMode> {
    this.stagingStartOffset = 0;
    this.stagingLen = 0;
    this.lastExpectedNextOffset = 0;
    this.inFlightWrites = [];
    const memoryLimit = getSafeMemoryLimitBytes(this.isSafari);

    if (this.worker) {
      const res = (await this.callWorker({
        type: "open",
        fileId,
        expectedSize,
        memoryFallbackLimit: memoryLimit,
      })) as { mode: StorageEngineMode };
      this.activeMode = res.mode;
      return res.mode;
    }

    // Main-thread fallback
    await this.cleanupFallback(true);
    this.fallbackHasher = new StreamingSha256();
    this.fallbackReorder.clear();
    this.fallbackNextOffset = 0;
    this.fallbackChunks = [];

    if (
      typeof navigator !== "undefined" &&
      "storage" in navigator &&
      typeof navigator.storage.getDirectory === "function"
    ) {
      try {
        const root = await navigator.storage.getDirectory();
        const safeName = `gd-${fileId.replace(/[^a-zA-Z0-9_-]/g, "")}-${Date.now()}`;
        const handle = await root.getFileHandle(safeName, { create: true });
        if (typeof handle.createWritable === "function") {
          this.fallbackWritable = await handle.createWritable();
          this.fallbackOpfsName = safeName;
          this.fallbackMode = "opfs-writable";
          this.activeMode = "opfs-writable";
          return this.activeMode;
        }
      } catch {
        // Fallback to memory
      }
    }

    if (expectedSize > memoryLimit) {
      throw new Error(
        `This browser cannot stream files larger than ${Math.round(
          memoryLimit / (1024 * 1024)
        )} MB to disk without exhausting memory. Try a modern browser with OPFS support or split the file.`
      );
    }

    this.fallbackMode = "memory";
    this.activeMode = "memory";
    return this.activeMode;
  }

  /**
   * Appends a received chunk at its exact file byteOffset.
   * Contiguous chunks coalesce into 2-4 MB batches; out-of-order chunks flush cleanly
   * and dispatch straight to their random-access disk offset without stalling the channel.
   */
  pushChunkAt(byteOffset: number, chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;

    if (byteOffset !== this.lastExpectedNextOffset) {
      this.outOfOrderChunks += 1;
    }
    this.lastExpectedNextOffset = byteOffset + chunk.byteLength;

    // If current staging buffer has data and this chunk isn't contiguous with it, flush staging first
    if (
      this.stagingLen > 0 &&
      byteOffset !== this.stagingStartOffset + this.stagingLen
    ) {
      this.flushStaging(false);
    }

    if (this.stagingLen === 0) {
      this.stagingStartOffset = byteOffset;
    }

    let offset = 0;
    while (offset < chunk.byteLength) {
      const space = this.staging.byteLength - this.stagingLen;
      const take = Math.min(space, chunk.byteLength - offset);
      this.staging.set(chunk.subarray(offset, offset + take), this.stagingLen);
      this.stagingLen += take;
      offset += take;

      if (this.stagingLen === this.staging.byteLength) {
        const nextStart = this.stagingStartOffset + this.stagingLen;
        this.flushStaging(true);
        this.stagingStartOffset = nextStart;
      }
    }
  }

  private flushStaging(fullBuffer: boolean): void {
    if (this.stagingLen === 0) return;

    const batchOffset = this.stagingStartOffset;
    let payloadBuffer: ArrayBuffer;

    if (fullBuffer && this.stagingLen === this.staging.byteLength) {
      payloadBuffer = this.staging.buffer as ArrayBuffer;
      this.staging = new Uint8Array(this.writeBatchBytes);
    } else {
      payloadBuffer = this.staging.slice(0, this.stagingLen).buffer as ArrayBuffer;
    }
    this.stagingLen = 0;

    this.flushCount += 1;
    this.activeQueueDepth += 1;
    if (this.activeQueueDepth > this.peakQueueDepth) {
      this.peakQueueDepth = this.activeQueueDepth;
    }

    const doneTracker = () => {
      this.activeQueueDepth = Math.max(0, this.activeQueueDepth - 1);
    };

    if (this.worker) {
      const p = this.callWorker(
        { type: "write-at", byteOffset: batchOffset, buffer: payloadBuffer },
        [payloadBuffer]
      ).then(doneTracker, (err) => {
        doneTracker();
        throw err;
      });
      this.inFlightWrites.push(p);
    } else {
      const p = this.writeFallbackBatch(batchOffset, payloadBuffer).then(
        doneTracker,
        (err) => {
          doneTracker();
          throw err;
        }
      );
      this.inFlightWrites.push(p);
    }
  }

  async finalizeAndDownload(
    expectedSha256: string,
    fileName: string,
    mimeType: string
  ): Promise<ReceiverFinalizeResult> {
    this.flushStaging(false);
    this.staging = new Uint8Array(this.writeBatchBytes);
    this.stagingLen = 0;
    this.stagingStartOffset = 0;

    await Promise.all(this.inFlightWrites);
    this.inFlightWrites = [];

    if (this.worker) {
      const res = (await this.callWorker({
        type: "finalize",
        expectedSha256,
      })) as {
        verified: boolean;
        sha256: string;
        mode: StorageEngineMode;
        opfsFileName?: string;
        memoryChunks?: ArrayBuffer[];
      };

      if (!res.verified) {
        return { verified: false, sha256: res.sha256, mode: res.mode };
      }

      if (res.opfsFileName) {
        await downloadFromOpfsAndScheduleCleanup(
          res.opfsFileName,
          fileName,
          mimeType,
          this.isSafari
        );
      } else if (res.memoryChunks) {
        const blob = new Blob(res.memoryChunks, {
          type: mimeType || "application/octet-stream",
        });
        enqueueBrowserDownload(blob, fileName, this.isSafari);
      }

      return { verified: true, sha256: res.sha256, mode: res.mode };
    }

    // Main-thread fallback finalize
    await this.drainFallbackReorder();
    const hasher = this.fallbackHasher;
    this.fallbackHasher = null;
    const actualSha256 = hasher ? hasher.digestHex() : "";
    const verified = actualSha256 === expectedSha256;

    if (this.fallbackWritable) {
      await this.fallbackWritable.close();
      this.fallbackWritable = undefined;
    }

    if (!verified) {
      await this.cleanupFallback(true);
      return { verified: false, sha256: actualSha256, mode: this.fallbackMode };
    }

    if (this.fallbackOpfsName) {
      const name = this.fallbackOpfsName;
      this.fallbackOpfsName = undefined;
      await downloadFromOpfsAndScheduleCleanup(name, fileName, mimeType, this.isSafari);
    } else {
      const blob = new Blob(this.fallbackChunks, {
        type: mimeType || "application/octet-stream",
      });
      this.fallbackChunks = [];
      enqueueBrowserDownload(blob, fileName, this.isSafari);
    }

    return { verified: true, sha256: actualSha256, mode: this.fallbackMode };
  }

  async abort(): Promise<void> {
    this.stagingLen = 0;
    this.inFlightWrites = [];
    this.activeQueueDepth = 0;
    if (this.worker) {
      try {
        await this.callWorker({ type: "abort" });
      } catch {
        // Ignore abort failures on teardown
      }
    } else {
      await this.cleanupFallback(true);
    }
  }

  destroy(): void {
    this.stagingLen = 0;
    this.inFlightWrites = [];
    this.activeQueueDepth = 0;
    for (const call of this.pending.values()) {
      call.reject(new Error("Receiver destroyed"));
    }
    this.pending.clear();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  private callWorker(
    message: Record<string, unknown>,
    transfer?: Transferable[]
  ): Promise<unknown> {
    if (!this.worker) return Promise.reject(new Error("Worker unavailable"));
    const reqId = ++this.reqCounter;
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject });
      if (transfer && transfer.length > 0) {
        this.worker!.postMessage({ ...message, reqId }, transfer);
      } else {
        this.worker!.postMessage({ ...message, reqId });
      }
    });
  }

  private async writeFallbackBatch(byteOffset: number, buffer: ArrayBuffer): Promise<void> {
    this.fallbackReorder.set(byteOffset, new Uint8Array(buffer));
    await this.drainFallbackReorder();
  }

  private async drainFallbackReorder(): Promise<void> {
    while (this.fallbackReorder.has(this.fallbackNextOffset)) {
      const bytes = this.fallbackReorder.get(this.fallbackNextOffset)!;
      this.fallbackReorder.delete(this.fallbackNextOffset);
      if (this.fallbackHasher) {
        this.fallbackHasher.update(bytes);
      }
      if (this.fallbackMode === "opfs-writable" && this.fallbackWritable) {
        await this.fallbackWritable.write(bytes as unknown as BufferSource);
      } else {
        this.fallbackChunks.push(bytes.buffer as ArrayBuffer);
      }
      this.fallbackNextOffset += bytes.byteLength;
    }
  }

  private async cleanupFallback(removeOpfsFile: boolean): Promise<void> {
    if (this.fallbackWritable) {
      try {
        await this.fallbackWritable.abort();
      } catch {
        // Ignore
      }
      this.fallbackWritable = undefined;
    }
    if (removeOpfsFile && this.fallbackOpfsName) {
      try {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry(this.fallbackOpfsName);
      } catch {
        // Ignore
      }
      this.fallbackOpfsName = undefined;
    }
    this.fallbackReorder.clear();
    this.fallbackChunks = [];
    this.fallbackHasher = null;
  }
}

// ============================================================================
// 3. SAFARI-SAFE DOWNLOAD QUEUE & OPFS RETRIEVAL
// ============================================================================

async function downloadFromOpfsAndScheduleCleanup(
  opfsFileName: string,
  downloadFileName: string,
  mimeType: string,
  isSafari: boolean
): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(opfsFileName);
  const file = await handle.getFile();
  const typedBlob =
    mimeType && file.type !== mimeType ? new Blob([file], { type: mimeType }) : file;
  enqueueBrowserDownload(typedBlob, downloadFileName, isSafari);
  setTimeout(() => {
    root.removeEntry(opfsFileName).catch(() => undefined);
  }, 120_000);
}

let downloadChain: Promise<void> = Promise.resolve();

export function enqueueBrowserDownload(
  blob: Blob,
  fileName: string,
  isSafari: boolean
): void {
  downloadChain = downloadChain.then(async () => {
    triggerBrowserDownload(blob, fileName);
    if (isSafari) {
      await new Promise((r) => setTimeout(r, 350));
    }
  });
}

export function triggerBrowserDownload(blob: Blob, fileName: string): void {
  const safeName = fileName.replace(/[\\/:*?"<>|\u0000-\u001F]/g, "_") || "download";
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = safeName;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  setTimeout(() => {
    anchor.remove();
    URL.revokeObjectURL(url);
  }, 60_000);
}
