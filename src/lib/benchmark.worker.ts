// Dedicated Web Worker for isolated local storage (OPFS SyncAccessHandle)
// and off-main-thread SHA-256 benchmarks. Never touches user files; cleans up temp files immediately.

import { StreamingSha256 } from "./sha256";

type SyncHandle = {
  write(buffer: ArrayBufferView | ArrayBuffer, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
};

type FileHandleWithSync = FileSystemFileHandle & {
  createSyncAccessHandle?: () => Promise<SyncHandle>;
};

export interface LocalBenchmarkCaseResult {
  id: string;
  label: string;
  category: "hash" | "storage";
  bytes: number;
  durationMs: number;
  throughputBps: number;
  opsCount: number;
  status: "ok" | "skipped" | "error";
  note?: string;
}

type BenchWorkerRequest = {
  type: "run-worker-benchmarks";
  reqId: number;
  totalBytes: number;
};

type BenchWorkerResponse =
  | { type: "result"; reqId: number; results: LocalBenchmarkCaseResult[] }
  | { type: "error"; reqId: number; message: string };

const workerSelf = self as unknown as {
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent<BenchWorkerRequest>) => void) | null;
};

function makeSyntheticBuffer(size: number): Uint8Array {
  const buf = new Uint8Array(size);
  // Deterministic fast fill without crypto.getRandomValues 64 KB quota overhead
  for (let i = 0; i < size; i += 257) {
    buf[i] = (i * 31) & 0xff;
  }
  return buf;
}

async function runOpfsWriteTest(
  id: string,
  label: string,
  totalBytes: number,
  chunkSize: number,
  alternatingRandom: boolean
): Promise<LocalBenchmarkCaseResult> {
  if (
    typeof navigator === "undefined" ||
    !("storage" in navigator) ||
    typeof navigator.storage.getDirectory !== "function"
  ) {
    return {
      id,
      label,
      category: "storage",
      bytes: 0,
      durationMs: 0,
      throughputBps: 0,
      opsCount: 0,
      status: "skipped",
      note: "OPFS unavailable",
    };
  }

  let root: FileSystemDirectoryHandle | null = null;
  const tempName = `gd-bench-${id}-${Date.now()}`;
  let sync: SyncHandle | null = null;

  try {
    root = await navigator.storage.getDirectory();
    const handle = (await root.getFileHandle(tempName, { create: true })) as FileHandleWithSync;
    if (typeof handle.createSyncAccessHandle !== "function") {
      await root.removeEntry(tempName).catch(() => undefined);
      return {
        id,
        label,
        category: "storage",
        bytes: 0,
        durationMs: 0,
        throughputBps: 0,
        opsCount: 0,
        status: "skipped",
        note: "FileSystemSyncAccessHandle unsupported",
      };
    }

    sync = await handle.createSyncAccessHandle();
    try {
      sync.truncate(totalBytes);
    } catch {
      // Ignore if unsupported
    }

    const chunk = makeSyntheticBuffer(chunkSize);
    const totalChunks = Math.floor(totalBytes / chunkSize);
    const actualBytes = totalChunks * chunkSize;

    // Build write order: either sequential 0,1,2... or alternating pairs 1,0,3,2,5,4...
    // (reproduces dual-unordered alternating random-access offset pattern)
    const offsets = new Float64Array(totalChunks);
    if (!alternatingRandom) {
      for (let i = 0; i < totalChunks; i++) {
        offsets[i] = i * chunkSize;
      }
    } else {
      for (let i = 0; i < totalChunks; i += 2) {
        if (i + 1 < totalChunks) {
          offsets[i] = (i + 1) * chunkSize;
          offsets[i + 1] = i * chunkSize;
        } else {
          offsets[i] = i * chunkSize;
        }
      }
    }

    const t0 = performance.now();
    for (let i = 0; i < totalChunks; i++) {
      sync.write(chunk, { at: offsets[i] });
    }
    sync.flush();
    const elapsedMs = Math.max(0.1, performance.now() - t0);

    sync.close();
    sync = null;
    await root.removeEntry(tempName).catch(() => undefined);

    return {
      id,
      label,
      category: "storage",
      bytes: actualBytes,
      durationMs: elapsedMs,
      throughputBps: (actualBytes * 1000) / elapsedMs,
      opsCount: totalChunks,
      status: "ok",
    };
  } catch (err) {
    if (sync) {
      try {
        sync.close();
      } catch {
        // Ignore
      }
    }
    if (root) {
      await root.removeEntry(tempName).catch(() => undefined);
    }
    return {
      id,
      label,
      category: "storage",
      bytes: 0,
      durationMs: 0,
      throughputBps: 0,
      opsCount: 0,
      status: "error",
      note: err instanceof Error ? err.message : "OPFS write failed",
    };
  }
}

workerSelf.onmessage = async (event: MessageEvent<BenchWorkerRequest>) => {
  const msg = event.data;
  if (msg.type !== "run-worker-benchmarks") return;

  try {
    const results: LocalBenchmarkCaseResult[] = [];
    const totalBytes = Math.max(2 * 1024 * 1024, msg.totalBytes);

    // 1. Off-main-thread Web Worker StreamingSha256 (2 MB blocks)
    {
      const block = makeSyntheticBuffer(2 * 1024 * 1024);
      const iterations = Math.max(1, Math.floor(totalBytes / block.byteLength));
      const actualBytes = iterations * block.byteLength;
      const hasher = new StreamingSha256();
      const t0 = performance.now();
      for (let i = 0; i < iterations; i++) {
        hasher.update(block);
      }
      const hex = hasher.digestHex();
      const elapsedMs = Math.max(0.1, performance.now() - t0);
      results.push({
        id: "sha256-worker",
        label: "SHA-256 (Web Worker StreamingSha256)",
        category: "hash",
        bytes: actualBytes,
        durationMs: elapsedMs,
        throughputBps: (actualBytes * 1000) / elapsedMs,
        opsCount: iterations,
        status: "ok",
        note: `digest ${hex.slice(0, 8)}`,
      });
    }

    // 2. OPFS SyncAccessHandle Sequential 2 MB batches
    results.push(
      await runOpfsWriteTest(
        "opfs-seq-2mb",
        "OPFS Sync Sequential (2 MB batches)",
        totalBytes,
        2 * 1024 * 1024,
        false
      )
    );

    // 3. OPFS SyncAccessHandle Sequential 64 KB chunks
    results.push(
      await runOpfsWriteTest(
        "opfs-seq-64kb",
        "OPFS Sync Sequential (64 KB chunks)",
        totalBytes,
        64 * 1024,
        false
      )
    );

    // 4. OPFS SyncAccessHandle Random-Access Alternating 64 KB offsets
    results.push(
      await runOpfsWriteTest(
        "opfs-rand-64kb",
        "OPFS Sync Random-Access (64 KB alternating)",
        totalBytes,
        64 * 1024,
        true
      )
    );

    const response: BenchWorkerResponse = {
      type: "result",
      reqId: msg.reqId,
      results,
    };
    workerSelf.postMessage(response);
  } catch (err) {
    const response: BenchWorkerResponse = {
      type: "error",
      reqId: msg.reqId,
      message: err instanceof Error ? err.message : "Worker benchmark failed",
    };
    workerSelf.postMessage(response);
  }
};
