// Dedicated Web Worker combining random-access OPFS FileSystemSyncAccessHandle
// (native on iOS Safari 15.2+, macOS Safari, Chrome, Firefox) + off-main-thread StreamingSha256.
//
// Supports out-of-order reliable DataChannel writes directly to their exact byteOffset on disk
// with ZERO extra RAM buffering, computing sequential SHA-256 on the fly when chunks arrive
// in order and finishing any out-of-order tail sequentially via syncHandle.read() on finalize!

import { StreamingSha256 } from "./sha256";

type SyncHandle = {
  write(buffer: ArrayBufferView | ArrayBuffer, options?: { at?: number }): number;
  read(buffer: ArrayBufferView | ArrayBuffer, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
};

type FileHandleWithSync = FileSystemFileHandle & {
  createSyncAccessHandle?: () => Promise<SyncHandle>;
};

type ReceiverWorkerRequest =
  | {
      type: "open";
      reqId: number;
      fileId: string;
      expectedSize: number;
      memoryFallbackLimit: number;
    }
  | {
      type: "write-at";
      reqId: number;
      byteOffset: number;
      buffer: ArrayBuffer;
    }
  | {
      type: "finalize";
      reqId: number;
      expectedSha256: string;
    }
  | {
      type: "abort";
      reqId: number;
    };

type ReceiverWorkerResponse =
  | {
      type: "opened";
      reqId: number;
      mode: "opfs-sync" | "opfs-writable" | "memory";
      opfsFileName?: string;
    }
  | {
      type: "written";
      reqId: number;
    }
  | {
      type: "finalized";
      reqId: number;
      verified: boolean;
      sha256: string;
      mode: "opfs-sync" | "opfs-writable" | "memory";
      opfsFileName?: string;
      memoryChunks?: ArrayBuffer[];
    }
  | {
      type: "aborted";
      reqId: number;
    }
  | {
      type: "error";
      reqId: number;
      message: string;
    };

const workerSelf = self as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<ReceiverWorkerRequest>) => void) | null;
};

let activeMode: "opfs-sync" | "opfs-writable" | "memory" = "memory";
let opfsRoot: FileSystemDirectoryHandle | null = null;
let opfsFileName: string | undefined;
let syncHandle: SyncHandle | null = null;
let writableStream: FileSystemWritableFileStream | null = null;
let expectedFileSize = 0;

// In-order incremental hash progress (in opfs-sync mode, out-of-order chunks write straight
// to disk and we finish hashing sequentially from hashedUpTo -> expectedFileSize on finalize)
let hasher: StreamingSha256 | null = null;
let hashedUpTo = 0;
let sawOutOfOrderInSync = false;

// Fallback reorder buffer for sequential-only sinks (opfs-writable / memory)
let nextSequentialOffset = 0;
let reorderMap = new Map<number, Uint8Array>();
let memoryChunks: ArrayBuffer[] = [];

async function cleanupCurrent(removeOpfsFile: boolean): Promise<void> {
  if (syncHandle) {
    try {
      syncHandle.close();
    } catch {
      // Ignore close errors
    }
    syncHandle = null;
  }
  if (writableStream) {
    try {
      await writableStream.abort();
    } catch {
      // Ignore abort errors
    }
    writableStream = null;
  }
  if (removeOpfsFile && opfsRoot && opfsFileName) {
    try {
      await opfsRoot.removeEntry(opfsFileName);
    } catch {
      // Ignore cleanup errors
    }
  }
  opfsFileName = undefined;
  expectedFileSize = 0;
  hashedUpTo = 0;
  sawOutOfOrderInSync = false;
  nextSequentialOffset = 0;
  reorderMap.clear();
  memoryChunks = [];
  hasher = null;
}

async function drainSequentialFallback(): Promise<void> {
  while (reorderMap.has(nextSequentialOffset)) {
    const chunk = reorderMap.get(nextSequentialOffset)!;
    reorderMap.delete(nextSequentialOffset);
    if (hasher) hasher.update(chunk);

    if (activeMode === "opfs-writable" && writableStream) {
      await writableStream.write(chunk as unknown as BufferSource);
    } else {
      const exactBuffer =
        chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength
          ? (chunk.buffer as ArrayBuffer)
          : (chunk.slice().buffer as ArrayBuffer);
      memoryChunks.push(exactBuffer);
    }
    nextSequentialOffset += chunk.byteLength;
  }
}

workerSelf.onmessage = async (event: MessageEvent<ReceiverWorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === "open") {
      await cleanupCurrent(true);
      expectedFileSize = msg.expectedSize;
      hasher = new StreamingSha256();
      hashedUpTo = 0;
      sawOutOfOrderInSync = false;
      nextSequentialOffset = 0;
      reorderMap = new Map();
      memoryChunks = [];

      let opened = false;

      if (
        typeof navigator !== "undefined" &&
        "storage" in navigator &&
        typeof navigator.storage.getDirectory === "function"
      ) {
        try {
          opfsRoot = await navigator.storage.getDirectory();
          const safeName = `gd-${msg.fileId.replace(/[^a-zA-Z0-9_-]/g, "")}-${Date.now()}`;
          const handle = (await opfsRoot.getFileHandle(safeName, {
            create: true,
          })) as FileHandleWithSync;

          if (typeof handle.createSyncAccessHandle === "function") {
            syncHandle = await handle.createSyncAccessHandle();
            // Pre-allocate exact file size so out-of-order writes avoid filesystem fragmentation
            if (expectedFileSize > 0 && typeof syncHandle.truncate === "function") {
              try {
                syncHandle.truncate(expectedFileSize);
              } catch {
                // Non-fatal if browser ignores pre-truncation
              }
            }
            activeMode = "opfs-sync";
            opfsFileName = safeName;
            opened = true;
          } else if (typeof handle.createWritable === "function") {
            writableStream = await handle.createWritable();
            activeMode = "opfs-writable";
            opfsFileName = safeName;
            opened = true;
          }
        } catch {
          opfsRoot = null;
          opfsFileName = undefined;
        }
      }

      if (!opened) {
        if (msg.expectedSize > msg.memoryFallbackLimit) {
          throw new Error(
            `This browser cannot stream files larger than ${Math.round(
              msg.memoryFallbackLimit / (1024 * 1024)
            )} MB to disk in this mode (for example, Private Browsing). Use a regular browser tab or split the file.`
          );
        }
        activeMode = "memory";
      }

      const res: ReceiverWorkerResponse = {
        type: "opened",
        reqId: msg.reqId,
        mode: activeMode,
        opfsFileName,
      };
      workerSelf.postMessage(res);
      return;
    }

    if (msg.type === "write-at") {
      if (!hasher) throw new Error("Receiver sink not initialized");
      const bytes = new Uint8Array(msg.buffer);

      if (activeMode === "opfs-sync" && syncHandle) {
        // Write directly at exact byteOffset on flash — zero RAM reorder queue!
        let localOffset = 0;
        while (localOffset < bytes.byteLength) {
          const view = localOffset === 0 ? bytes : bytes.subarray(localOffset);
          const written = syncHandle.write(view, { at: msg.byteOffset + localOffset });
          if (written <= 0) {
            throw new Error("OPFS sync write made no progress");
          }
          localOffset += written;
        }

        // Hash inline whenever packets arrive contiguously in order
        if (!sawOutOfOrderInSync && msg.byteOffset === hashedUpTo) {
          hasher.update(bytes);
          hashedUpTo += bytes.byteLength;
        } else if (msg.byteOffset > hashedUpTo) {
          sawOutOfOrderInSync = true;
        }
      } else {
        // Sequential-only fallback: buffer any out-of-order chunk until gap closes
        reorderMap.set(msg.byteOffset, bytes);
        await drainSequentialFallback();
      }

      const res: ReceiverWorkerResponse = { type: "written", reqId: msg.reqId };
      workerSelf.postMessage(res);
      return;
    }

    if (msg.type === "finalize") {
      if (!hasher) throw new Error("Receiver sink not initialized");

      if (activeMode === "opfs-sync" && syncHandle) {
        // Complete sequential SHA-256 across any out-of-order tail directly from OPFS flash
        if (hashedUpTo < expectedFileSize) {
          const readBuf = new Uint8Array(4 * 1024 * 1024);
          let pos = hashedUpTo;
          while (pos < expectedFileSize) {
            const toRead = Math.min(readBuf.byteLength, expectedFileSize - pos);
            const slice = toRead === readBuf.byteLength ? readBuf : readBuf.subarray(0, toRead);
            const readCount = syncHandle.read(slice, { at: pos });
            if (readCount <= 0) {
              throw new Error("Unexpected EOF while verifying OPFS file integrity");
            }
            hasher.update(readCount === toRead ? slice : slice.subarray(0, readCount));
            pos += readCount;
          }
          hashedUpTo = pos;
        }

        syncHandle.flush();
        syncHandle.close();
        syncHandle = null;
      } else {
        await drainSequentialFallback();
        if (writableStream) {
          await writableStream.close();
          writableStream = null;
        }
      }

      const actualSha256 = hasher.digestHex();
      const verified = actualSha256 === msg.expectedSha256;

      if (!verified) {
        await cleanupCurrent(true);
        const res: ReceiverWorkerResponse = {
          type: "finalized",
          reqId: msg.reqId,
          verified: false,
          sha256: actualSha256,
          mode: activeMode,
        };
        workerSelf.postMessage(res);
        return;
      }

      const modeSnapshot = activeMode;
      const fileNameSnapshot = opfsFileName;
      const chunksSnapshot = modeSnapshot === "memory" ? memoryChunks : undefined;

      opfsFileName = undefined;
      memoryChunks = [];
      reorderMap.clear();
      hasher = null;
      hashedUpTo = 0;
      sawOutOfOrderInSync = false;
      nextSequentialOffset = 0;

      const res: ReceiverWorkerResponse = {
        type: "finalized",
        reqId: msg.reqId,
        verified: true,
        sha256: actualSha256,
        mode: modeSnapshot,
        opfsFileName: fileNameSnapshot,
        memoryChunks: chunksSnapshot,
      };
      if (chunksSnapshot && chunksSnapshot.length > 0) {
        workerSelf.postMessage(res, chunksSnapshot);
      } else {
        workerSelf.postMessage(res);
      }
      return;
    }

    if (msg.type === "abort") {
      await cleanupCurrent(true);
      const res: ReceiverWorkerResponse = { type: "aborted", reqId: msg.reqId };
      workerSelf.postMessage(res);
    }
  } catch (err) {
    const res: ReceiverWorkerResponse = {
      type: "error",
      reqId: msg.reqId,
      message: err instanceof Error ? err.message : "Receiver worker failed",
    };
    workerSelf.postMessage(res);
  }
};
