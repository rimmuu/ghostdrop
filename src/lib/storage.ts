// Memory-safe file receiver supporting Origin Private File System (OPFS) streaming
// with automatic graceful fallback to chunked Blob assembly on browsers without createWritable.

export interface FileSink {
  mode: "opfs" | "memory";
  write(chunk: Uint8Array): Promise<void>;
  finalizeAndDownload(fileName: string, mimeType: string): Promise<void>;
  abort(): Promise<void>;
}

const SAFARI_MEMORY_FALLBACK_SOFT_LIMIT = 250 * 1024 * 1024; // 250 MB safety threshold

export function getSafeMemoryLimitBytes(isSafari: boolean): number {
  return isSafari ? SAFARI_MEMORY_FALLBACK_SOFT_LIMIT : 1024 * 1024 * 1024;
}

export async function createFileSink(
  fileId: string,
  expectedSize: number,
  isSafari: boolean
): Promise<FileSink> {
  // Prefer Origin Private File System (OPFS) streaming so large files don't exhaust mobile Safari RAM.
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
        const writable = await handle.createWritable();
        let closed = false;

        return {
          mode: "opfs",
          async write(chunk: Uint8Array) {
            const copy = new Uint8Array(chunk.byteLength);
            copy.set(chunk);
            await writable.write(copy);
          },
          async finalizeAndDownload(fileName: string, mimeType: string) {
            if (!closed) {
              await writable.close();
              closed = true;
            }
            const file = await handle.getFile();
            const typedBlob =
              mimeType && file.type !== mimeType
                ? new Blob([file], { type: mimeType })
                : file;
            triggerBrowserDownload(typedBlob, fileName);
            // Delay OPFS cleanup slightly so Safari finishes copying from blob URL
            setTimeout(() => {
              root.removeEntry(safeName).catch(() => undefined);
            }, 60_000);
          },
          async abort() {
            try {
              if (!closed) {
                await writable.abort();
                closed = true;
              }
            } catch {
              // Ignore abort errors
            }
            try {
              await root.removeEntry(safeName);
            } catch {
              // Ignore cleanup errors
            }
          },
        };
      }
    } catch {
      // Fall back cleanly to memory chunked Blob sink
    }
  }

  const limit = getSafeMemoryLimitBytes(isSafari);
  if (expectedSize > limit) {
    throw new Error(
      `This browser cannot stream files larger than ${Math.round(limit / (1024 * 1024))} MB to disk without exhausting memory. Try a modern browser with OPFS support or split the file.`
    );
  }

  const chunks: ArrayBuffer[] = [];

  return {
    mode: "memory",
    async write(chunk: Uint8Array) {
      const copy = new Uint8Array(chunk.byteLength);
      copy.set(chunk);
      chunks.push(copy.buffer);
    },
    async finalizeAndDownload(fileName: string, mimeType: string) {
      const blob = new Blob(chunks, {
        type: mimeType || "application/octet-stream",
      });
      chunks.length = 0;
      triggerBrowserDownload(blob, fileName);
    },
    async abort() {
      chunks.length = 0;
    },
  };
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
  }, 45_000);
}
