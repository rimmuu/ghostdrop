// Dedicated Web Worker combining OPFS FileSystemSyncAccessHandle (supported on iOS Safari 15.2+,
// macOS Safari, Chrome, Firefox) + batched writes + off-main-thread StreamingSha256.
import { StreamingSha256 } from "./sha256";

type SyncHandle = {
  write(buffer: ArrayBufferView | ArrayBuffer, options?: { at?: number }): number;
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
      type: "write";
      reqId: number;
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

let activeMode: "opfs-sync" | "opfs-writable" | "memory" = "memory";
let opfsRoot: FileSystemDirectoryHandle | null = null;
let opfsFileName: string | undefined;
let syncHandle: SyncHandle | null = null;
let writableStream: FileSystemWritableFileStream | null = null;
let writeOffset = 0;
let memoryChunks: ArrayBuffer[] = [];
let hasher: StreamingSha256 | null = null;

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
  writeOffset = 0;
  memoryChunks = [];
  hasher = null;
}

const workerSelf = self as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<ReceiverWorkerRequest>) => void) | null;
};

workerSelf.onmessage = async (event: MessageEvent<ReceiverWorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === "open") {
      await cleanupCurrent(true);
      hasher = new StreamingSha256();
      writeOffset = 0;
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

          // Prefer synchronous OPFS AccessHandle inside Worker (fastest path & works on iOS Safari!)
          if (typeof handle.createSyncAccessHandle === "function") {
            syncHandle = await handle.createSyncAccessHandle();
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
          // Fall back cleanly if OPFS is unavailable (e.g. Private Browsing)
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
      self.postMessage(res);
      return;
    }

    if (msg.type === "write") {
      if (!hasher) throw new Error("Receiver sink not initialized");
      const bytes = new Uint8Array(msg.buffer);
      hasher.update(bytes);

      if (activeMode === "opfs-sync" && syncHandle) {
        let localOffset = 0;
        while (localOffset < bytes.byteLength) {
          const view = localOffset === 0 ? bytes : bytes.subarray(localOffset);
          const written = syncHandle.write(view, { at: writeOffset });
          if (written <= 0) {
            throw new Error("OPFS sync write made no progress");
          }
          writeOffset += written;
          localOffset += written;
        }
      } else if (activeMode === "opfs-writable" && writableStream) {
        await writableStream.write(bytes);
        writeOffset += bytes.byteLength;
      } else {
        memoryChunks.push(msg.buffer);
        writeOffset += bytes.byteLength;
      }

      const res: ReceiverWorkerResponse = { type: "written", reqId: msg.reqId };
      self.postMessage(res);
      return;
    }

    if (msg.type === "finalize") {
      if (!hasher) throw new Error("Receiver sink not initialized");
      const actualSha256 = hasher.digestHex();
      const verified = actualSha256 === msg.expectedSha256;

      if (activeMode === "opfs-sync" && syncHandle) {
        syncHandle.flush();
        syncHandle.close();
        syncHandle = null;
      } else if (activeMode === "opfs-writable" && writableStream) {
        await writableStream.close();
        writableStream = null;
      }

      if (!verified) {
        await cleanupCurrent(true);
        const res: ReceiverWorkerResponse = {
          type: "finalized",
          reqId: msg.reqId,
          verified: false,
          sha256: actualSha256,
          mode: activeMode,
        };
        self.postMessage(res);
        return;
      }

      const modeSnapshot = activeMode;
      const fileNameSnapshot = opfsFileName;
      const chunksSnapshot = modeSnapshot === "memory" ? memoryChunks : undefined;

      // Keep OPFS file intact for main thread download; reset internal handles
      opfsFileName = undefined;
      memoryChunks = [];
      hasher = null;
      writeOffset = 0;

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
      self.postMessage(res);
    }
  } catch (err) {
    const res: ReceiverWorkerResponse = {
      type: "error",
      reqId: msg.reqId,
      message: err instanceof Error ? err.message : "Receiver worker failed",
    };
    self.postMessage(res);
  }
};
