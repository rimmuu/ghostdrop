// High-throughput, memory-safe file receiver and sender hash worker helpers (v1.2).
// Combines contiguous offset batching (2-4 MB), random-access OPFS FileSystemSyncAccessHandle
// in a Dedicated Web Worker, off-main-thread StreamingSha256, and truthful queue telemetry.

import { classifyFileKind } from "./format";
import { inferAccurateMimeType } from "./batchSave";
import { StreamingSha256 } from "./sha256";
import type { ReceivedFileRecord, StorageEngineMode } from "./types";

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
  record?: ReceivedFileRecord;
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
    return this.finalizeFile("file", expectedSha256, fileName, mimeType, {
      autoDownload: true,
      generateThumbnail: false,
      scheduleAutoCleanup: true,
    });
  }

  async finalizeFile(
    fileId: string,
    expectedSha256: string,
    fileName: string,
    mimeType: string,
    options?: {
      autoDownload?: boolean;
      generateThumbnail?: boolean;
      scheduleAutoCleanup?: boolean;
    }
  ): Promise<ReceiverFinalizeResult> {
    const autoDownload = options?.autoDownload ?? false;
    const generateThumbnail = options?.generateThumbnail ?? true;
    const scheduleAutoCleanup = options?.scheduleAutoCleanup ?? false;

    this.flushStaging(false);
    this.staging = new Uint8Array(this.writeBatchBytes);
    this.stagingLen = 0;
    this.stagingStartOffset = 0;

    await Promise.all(this.inFlightWrites);
    this.inFlightWrites = [];

    const safeName = fileName.replace(/[\\/:*?"<>|\u0000-\u001F]/g, "_") || "download";
    const accurateMime = inferAccurateMimeType(safeName, mimeType);
    const mediaKind = classifyFileKind(accurateMime, safeName);

    let verified = false;
    let actualSha256 = "";
    let mode: StorageEngineMode = this.activeMode;
    let opfsFileName: string | undefined;
    let fileObj: File | null = null;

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

      verified = res.verified;
      actualSha256 = res.sha256;
      mode = res.mode;

      if (!verified) {
        return { verified: false, sha256: actualSha256, mode };
      }

      if (res.opfsFileName) {
        opfsFileName = res.opfsFileName;
        const root = await navigator.storage.getDirectory();
        const handle = await root.getFileHandle(opfsFileName);
        const diskFile = await handle.getFile();
        // Lazy disk-backed File reference with accurate filename & MIME for synchronous Web Share API
        fileObj = new File([diskFile], safeName, {
          type: accurateMime,
          lastModified: Date.now(),
        });
        if (scheduleAutoCleanup) {
          const cleanupName = opfsFileName;
          setTimeout(() => {
            root.removeEntry(cleanupName).catch(() => undefined);
          }, 120_000);
        }
      } else if (res.memoryChunks) {
        fileObj = new File(res.memoryChunks, safeName, {
          type: accurateMime,
          lastModified: Date.now(),
        });
      }
    } else {
      // Main-thread fallback finalize
      await this.drainFallbackReorder();
      const hasher = this.fallbackHasher;
      this.fallbackHasher = null;
      actualSha256 = hasher ? hasher.digestHex() : "";
      verified = actualSha256 === expectedSha256;
      mode = this.fallbackMode;

      if (this.fallbackWritable) {
        await this.fallbackWritable.close();
        this.fallbackWritable = undefined;
      }

      if (!verified) {
        await this.cleanupFallback(true);
        return { verified: false, sha256: actualSha256, mode };
      }

      if (this.fallbackOpfsName) {
        opfsFileName = this.fallbackOpfsName;
        this.fallbackOpfsName = undefined;
        const root = await navigator.storage.getDirectory();
        const handle = await root.getFileHandle(opfsFileName);
        const diskFile = await handle.getFile();
        fileObj = new File([diskFile], safeName, {
          type: accurateMime,
          lastModified: Date.now(),
        });
        if (scheduleAutoCleanup) {
          const cleanupName = opfsFileName;
          setTimeout(() => {
            root.removeEntry(cleanupName).catch(() => undefined);
          }, 120_000);
        }
      } else {
        fileObj = new File(this.fallbackChunks, safeName, {
          type: accurateMime,
          lastModified: Date.now(),
        });
        this.fallbackChunks = [];
      }
    }

    if (!fileObj) {
      fileObj = new File([], safeName, { type: accurateMime, lastModified: Date.now() });
    }

    if (autoDownload) {
      enqueueBrowserDownload(fileObj, safeName, this.isSafari);
    }

    const thumbnailUrl = generateThumbnail
      ? await generateLightweightThumbnail(fileObj, mediaKind)
      : undefined;

    const record: ReceivedFileRecord = {
      id: fileId,
      name: safeName,
      size: fileObj.size,
      mimeType: accurateMime,
      mediaKind,
      sha256: actualSha256,
      verified: true,
      file: fileObj,
      opfsFileName: scheduleAutoCleanup ? undefined : opfsFileName,
      thumbnailUrl,
      autoDownloaded: autoDownload,
    };

    return { verified: true, sha256: actualSha256, mode, record };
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
// 3. LIGHTWEIGHT MEDIA THUMBNAILS, OPFS CLEANUP & SAFARI-SAFE DOWNLOAD QUEUE
// ============================================================================

async function generateLightweightThumbnail(
  file: File,
  mediaKind: ReceivedFileRecord["mediaKind"]
): Promise<string | undefined> {
  if (typeof document === "undefined" || typeof URL === "undefined") return undefined;

  if (mediaKind === "image") {
    // Skip canvas decode on huge RAW/image files (> 35 MB) to preserve mobile RAM
    if (file.size > 35 * 1024 * 1024) return undefined;
    const rawUrl = URL.createObjectURL(file);
    try {
      const thumb = await downscaleImageToThumbnail(rawUrl, 112);
      if (thumb) {
        URL.revokeObjectURL(rawUrl);
        return thumb;
      }
      // For small images (or HEIC natively rendered by Safari <img>), keep direct object URL
      if (file.size <= 8 * 1024 * 1024) {
        return rawUrl;
      }
      URL.revokeObjectURL(rawUrl);
      return undefined;
    } catch {
      URL.revokeObjectURL(rawUrl);
      return undefined;
    }
  }

  if (mediaKind === "video") {
    const rawUrl = URL.createObjectURL(file);
    try {
      const poster = await captureVideoThumbnail(rawUrl, 112);
      URL.revokeObjectURL(rawUrl);
      return poster ?? undefined;
    } catch {
      URL.revokeObjectURL(rawUrl);
      return undefined;
    }
  }

  return undefined;
}

function downscaleImageToThumbnail(srcUrl: string, maxDim: number): Promise<string | null> {
  return new Promise((resolve) => {
    const img = new Image();
    const timer = setTimeout(() => resolve(null), 1_500);
    img.onload = () => {
      clearTimeout(timer);
      try {
        const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob(
          (blob) => {
            resolve(blob ? URL.createObjectURL(blob) : null);
          },
          "image/jpeg",
          0.72
        );
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
    img.src = srcUrl;
  });
}

function captureVideoThumbnail(srcUrl: string, maxDim: number): Promise<string | null> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "metadata";
    let settled = false;
    const finish = (url: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.onloadeddata = null;
      video.onseeked = null;
      video.onerror = null;
      video.removeAttribute("src");
      try {
        video.load();
      } catch {
        // Ignore
      }
      resolve(url);
    };

    const timer = setTimeout(() => finish(null), 1_800);

    const drawFrame = () => {
      try {
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        if (!vw || !vh) {
          finish(null);
          return;
        }
        const scale = Math.min(1, maxDim / Math.max(vw, vh));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(vw * scale));
        canvas.height = Math.max(1, Math.round(vh * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          finish(null);
          return;
        }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(
          (blob) => finish(blob ? URL.createObjectURL(blob) : null),
          "image/jpeg",
          0.72
        );
      } catch {
        finish(null);
      }
    };

    video.onloadeddata = () => {
      if (video.readyState >= 2) {
        drawFrame();
      }
    };
    video.onseeked = drawFrame;
    video.onerror = () => finish(null);
    video.src = srcUrl;
  });
}

/**
 * Releases temporary OPFS backing files and revokes media thumbnail object URLs
 * once a completed received batch tray is dismissed or superseded.
 */
export function releaseReceivedFiles(records: ReceivedFileRecord[]): void {
  if (records.length === 0) return;
  const opfsNames: string[] = [];
  for (const r of records) {
    if (r.thumbnailUrl) {
      try {
        URL.revokeObjectURL(r.thumbnailUrl);
      } catch {
        // Ignore
      }
    }
    if (r.opfsFileName) {
      opfsNames.push(r.opfsFileName);
    }
  }
  if (
    opfsNames.length > 0 &&
    typeof navigator !== "undefined" &&
    "storage" in navigator &&
    typeof navigator.storage.getDirectory === "function"
  ) {
    void navigator.storage
      .getDirectory()
      .then((root) =>
        Promise.all(opfsNames.map((name) => root.removeEntry(name).catch(() => undefined)))
      )
      .catch(() => undefined);
  }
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
