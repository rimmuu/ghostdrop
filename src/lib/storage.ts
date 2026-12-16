// High-throughput, memory-safe file receiver and sender hash worker helpers.
// Uses a Dedicated Web Worker with OPFS FileSystemSyncAccessHandle (supported on iOS Safari 15.2+,
// macOS Safari, Chrome, Firefox) + 2-4 MB write batching + off-main-thread StreamingSha256,
// with automatic graceful fallback to main-thread OPFS / memory if Web Workers are unavailable.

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
      // Slice a clean copy to transfer zero-copy to the Worker while main thread sends chunks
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
// 2. RECEIVER BATCHED OPFS + SHA-256 WORKER PIPELINE
// ============================================================================

export interface ReceiverFinalizeResult {
  verified: boolean;
  sha256: string;
  mode: StorageEngineMode;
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

  // Main-thread write staging buffer (eliminates per-chunk IPC & GC churn)
  private staging: Uint8Array;
  private stagingOffset = 0;
  private inFlightWrites: Promise<void>[] = [];

  // Fallback main-thread sink (only used when Worker is unavailable)
  private fallbackMode: StorageEngineMode = "memory";
  private fallbackOpfsName?: string;
  private fallbackWritable?: FileSystemWritableFileStream;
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

  async openFile(fileId: string, expectedSize: number): Promise<StorageEngineMode> {
    this.stagingOffset = 0;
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

  pushChunk(chunk: Uint8Array): void {
    let offset = 0;
    while (offset < chunk.byteLength) {
      const space = this.staging.byteLength - this.stagingOffset;
      const take = Math.min(space, chunk.byteLength - offset);
      this.staging.set(chunk.subarray(offset, offset + take), this.stagingOffset);
      this.stagingOffset += take;
      offset += take;

      if (this.stagingOffset === this.staging.byteLength) {
        this.flushStaging(true);
      }
    }
  }

  private flushStaging(allocateNext: boolean): void {
    if (this.stagingOffset === 0) return;

    let payloadBuffer: ArrayBuffer;
    if (this.stagingOffset === this.staging.byteLength) {
      // Full staging buffer — transfer ownership zero-copy and allocate a fresh staging buffer
      payloadBuffer = this.staging.buffer as ArrayBuffer;
      if (allocateNext) {
        this.staging = new Uint8Array(this.writeBatchBytes);
      }
    } else {
      // Final partial batch — slice exact byte length
      payloadBuffer = this.staging.slice(0, this.stagingOffset).buffer as ArrayBuffer;
    }
    this.stagingOffset = 0;

    if (this.worker) {
      const p = this.callWorker(
        { type: "write", buffer: payloadBuffer },
        [payloadBuffer]
      ).then(() => undefined);
      this.inFlightWrites.push(p);
    } else {
      const p = this.writeFallbackBatch(payloadBuffer);
      this.inFlightWrites.push(p);
    }
  }

  async finalizeAndDownload(
    expectedSha256: string,
    fileName: string,
    mimeType: string
  ): Promise<ReceiverFinalizeResult> {
    // Flush any remaining partial batch
    this.flushStaging(false);
    // Reset staging for next file in multi-file transfers
    this.staging = new Uint8Array(this.writeBatchBytes);
    this.stagingOffset = 0;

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
        await downloadFromOpfsAndScheduleCleanup(res.opfsFileName, fileName, mimeType, this.isSafari);
      } else if (res.memoryChunks) {
        const blob = new Blob(res.memoryChunks, {
          type: mimeType || "application/octet-stream",
        });
        enqueueBrowserDownload(blob, fileName, this.isSafari);
      }

      return { verified: true, sha256: res.sha256, mode: res.mode };
    }

    // Main-thread fallback finalize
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
    this.stagingOffset = 0;
    this.inFlightWrites = [];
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
    this.stagingOffset = 0;
    this.inFlightWrites = [];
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

  private async writeFallbackBatch(buffer: ArrayBuffer): Promise<void> {
    const bytes = new Uint8Array(buffer);
    if (this.fallbackHasher) {
      this.fallbackHasher.update(bytes);
    }
    if (this.fallbackMode === "opfs-writable" && this.fallbackWritable) {
      await this.fallbackWritable.write(bytes);
    } else {
      this.fallbackChunks.push(buffer);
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
  // Keep OPFS entry alive long enough for iOS Safari's download sheet to copy bytes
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
      // Gentle spacing prevents iOS Safari from coalescing/dropping rapid multi-file downloads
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
