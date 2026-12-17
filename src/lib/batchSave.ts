import type { ReceivedFileRecord } from "./types";
import { enqueueBrowserDownload, triggerBrowserDownload } from "./storage";
import { buildStreamingZipBlob, deduplicateZipEntryName } from "./zip";

const EXTENSION_MIME_MAP: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  heic: "image/heic",
  heif: "image/heif",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  "3gp": "video/3gpp",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  flac: "audio/flac",
  ogg: "audio/ogg",
  pdf: "application/pdf",
  zip: "application/zip",
  txt: "text/plain",
  json: "application/json",
};

const PHOTO_LIBRARY_MIME_SET = new Set<string>([
  "image/jpeg",
  "image/png",
  "image/heic",
  "image/heif",
  "image/gif",
  "image/webp",
  "video/mp4",
  "video/quicktime",
  "video/x-m4v",
  "video/3gpp",
]);

export function inferAccurateMimeType(fileName: string, rawMime?: string): string {
  const cleaned = (rawMime || "").trim().toLowerCase();
  if (cleaned && cleaned !== "application/octet-stream") {
    return cleaned;
  }
  const dot = fileName.lastIndexOf(".");
  if (dot > 0 && dot < fileName.length - 1) {
    const ext = fileName.slice(dot + 1).toLowerCase();
    if (EXTENSION_MIME_MAP[ext]) {
      return EXTENSION_MIME_MAP[ext];
    }
  }
  return cleaned || "application/octet-stream";
}

export function isPhotoLibraryEligible(record: Pick<ReceivedFileRecord, "mimeType" | "name">): boolean {
  const mime = inferAccurateMimeType(record.name, record.mimeType);
  return PHOTO_LIBRARY_MIME_SET.has(mime);
}

export function canBrowserShareFiles(files: File[]): boolean {
  if (files.length === 0) return false;
  if (
    typeof navigator === "undefined" ||
    typeof navigator.share !== "function" ||
    typeof navigator.canShare !== "function"
  ) {
    return false;
  }
  try {
    return navigator.canShare({ files });
  } catch {
    return false;
  }
}

export interface BatchSaveCapabilities {
  canShareAllFiles: boolean;
  canShareMediaToPhotos: boolean;
  canSaveToDirectory: boolean;
  eligibleMediaCount: number;
  totalSelectedBytes: number;
  largeMobileShareWarning: boolean;
}

export function detectBatchSaveCapabilities(
  selected: ReceivedFileRecord[],
  isIOS: boolean
): BatchSaveCapabilities {
  const allFiles = selected.map((r) => r.file);
  const mediaFiles = selected.filter(isPhotoLibraryEligible).map((r) => r.file);
  const totalSelectedBytes = selected.reduce((sum, r) => sum + r.size, 0);

  const canShareAllFiles = canBrowserShareFiles(allFiles);
  const canShareMediaToPhotos = canBrowserShareFiles(mediaFiles);

  const canSaveToDirectory =
    typeof window !== "undefined" &&
    typeof (window as Window & { showDirectoryPicker?: unknown }).showDirectoryPicker === "function";

  // Warn gently on iOS when sharing very large (> 180 MB) batches through the OS share sheet
  const largeMobileShareWarning = isIOS && totalSelectedBytes > 180 * 1024 * 1024;

  return {
    canShareAllFiles,
    canShareMediaToPhotos,
    canSaveToDirectory,
    eligibleMediaCount: mediaFiles.length,
    totalSelectedBytes,
    largeMobileShareWarning,
  };
}

export interface BatchSaveProgress {
  action: "photos" | "files" | "zip";
  label: string;
  percent: number; // 0..100
}

export interface BatchSaveOutcome {
  status: "saved" | "cancelled" | "unsupported" | "error";
  message: string;
}

/**
 * Opens the native OS Share Sheet synchronously inside the user's click/tap gesture
 * with only photo/video-library-eligible File objects so iOS/Android users can tap
 * "Save X Images / Videos" in one action.
 */
export function saveBatchToPhotosViaShare(
  selected: ReceivedFileRecord[]
): Promise<BatchSaveOutcome> {
  const mediaFiles = selected.filter(isPhotoLibraryEligible).map((r) => r.file);
  if (mediaFiles.length === 0) {
    return Promise.resolve({
      status: "unsupported",
      message: "No Photos-compatible images or videos are selected.",
    });
  }

  if (!canBrowserShareFiles(mediaFiles)) {
    return Promise.resolve({
      status: "unsupported",
      message:
        "This browser does not support multi-file sharing to Photos. Use Save to Files or Download as ZIP instead.",
    });
  }

  // CRITICAL for iOS Safari: invoke navigator.share() synchronously before any await
  let sharePromise: Promise<void>;
  try {
    sharePromise = navigator.share({ files: mediaFiles });
  } catch (err) {
    return Promise.resolve(mapShareError(err, "Photos"));
  }

  return sharePromise.then(
    () => ({
      status: "saved" as const,
      message: `Opened share sheet for ${mediaFiles.length} ${mediaFiles.length === 1 ? "media item" : "media items"}.`,
    }),
    (err: unknown) => mapShareError(err, "Photos")
  );
}

/**
 * Saves selected files using the cleanest native API for the current platform:
 * 1. Desktop Chrome/Edge: native File System Access directory picker (streams files directly to disk).
 * 2. iOS / Android with Web Share files support: synchronous system Share Sheet ("Save to Files").
 * 3. Universal fallback: clean staggered browser downloads preserving original filenames.
 */
export function saveBatchToFiles(
  selected: ReceivedFileRecord[],
  options: {
    isIOS: boolean;
    isSafari: boolean;
    onProgress?: (p: BatchSaveProgress) => void;
  }
): Promise<BatchSaveOutcome> {
  if (selected.length === 0) {
    return Promise.resolve({ status: "error", message: "Select at least one file to save." });
  }

  // On iOS/mobile (or when no directory picker exists and native multi-file share works),
  // invoke navigator.share() synchronously on the user tap for 1-tap "Save to Files".
  const hasDirectoryPicker =
    typeof window !== "undefined" &&
    typeof (window as Window & { showDirectoryPicker?: unknown }).showDirectoryPicker === "function";

  const files = selected.map((r) => r.file);

  if (!hasDirectoryPicker && (options.isIOS || selected.length > 1) && canBrowserShareFiles(files)) {
    let sharePromise: Promise<void>;
    try {
      sharePromise = navigator.share({ files });
    } catch (err) {
      return Promise.resolve(mapShareError(err, "Files"));
    }
    return sharePromise.then(
      () => ({
        status: "saved" as const,
        message: `Opened share sheet for ${files.length} ${files.length === 1 ? "file" : "files"}.`,
      }),
      (err: unknown) => mapShareError(err, "Files")
    );
  }

  if (hasDirectoryPicker) {
    return saveBatchToDirectory(selected, options.onProgress);
  }

  // Universal fallback: download each selected file cleanly
  return downloadIndividuallyWithProgress(selected, options.isSafari, options.onProgress);
}

interface FileSystemDirectoryHandleLike {
  getFileHandle: (
    name: string,
    opts?: { create?: boolean }
  ) => Promise<FileSystemFileHandle>;
}

async function saveBatchToDirectory(
  selected: ReceivedFileRecord[],
  onProgress?: (p: BatchSaveProgress) => void
): Promise<BatchSaveOutcome> {
  try {
    const picker = (
      window as Window & {
        showDirectoryPicker?: (opts?: { mode?: "readwrite" }) => Promise<FileSystemDirectoryHandleLike>;
      }
    ).showDirectoryPicker;
    if (!picker) {
      return { status: "unsupported", message: "Folder selection is unavailable in this browser." };
    }
    const dirHandle = await picker({ mode: "readwrite" });

    const usedNames = new Set<string>();
    const totalBytes = selected.reduce((sum, r) => sum + r.size, 0);
    let writtenBytes = 0;

    for (let i = 0; i < selected.length; i++) {
      const record = selected[i];
      const safeName = deduplicateZipEntryName(record.name, usedNames);
      onProgress?.({
        action: "files",
        label: `Saving ${i + 1} of ${selected.length}: ${safeName}`,
        percent: totalBytes > 0 ? Math.round((writtenBytes / totalBytes) * 100) : Math.round((i / selected.length) * 100),
      });

      const fileHandle = await dirHandle.getFileHandle(safeName, { create: true });
      const writable = await fileHandle.createWritable();
      try {
        // Stream in 1 MiB slices so large videos never bloat RAM
        let offset = 0;
        const SLICE = 1024 * 1024;
        while (offset < record.file.size) {
          const end = Math.min(record.file.size, offset + SLICE);
          const buf = await record.file.slice(offset, end).arrayBuffer();
          await writable.write(buf);
          offset = end;
          writtenBytes += buf.byteLength;
          onProgress?.({
            action: "files",
            label: `Saving ${i + 1} of ${selected.length}: ${safeName}`,
            percent: totalBytes > 0 ? Math.min(99, Math.round((writtenBytes / totalBytes) * 100)) : 99,
          });
        }
        await writable.close();
      } catch (writeErr) {
        try {
          await writable.abort();
        } catch {
          // Ignore
        }
        throw writeErr;
      }
    }

    onProgress?.({ action: "files", label: "Saved", percent: 100 });
    return {
      status: "saved",
      message: `Saved ${selected.length} ${selected.length === 1 ? "file" : "files"} to selected folder.`,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      return { status: "cancelled", message: "Folder selection cancelled." };
    }
    return {
      status: "error",
      message:
        err instanceof Error
          ? `Could not save to folder: ${err.message}`
          : "Could not save files to the selected folder.",
    };
  }
}

async function downloadIndividuallyWithProgress(
  selected: ReceivedFileRecord[],
  isSafari: boolean,
  onProgress?: (p: BatchSaveProgress) => void
): Promise<BatchSaveOutcome> {
  try {
    for (let i = 0; i < selected.length; i++) {
      const record = selected[i];
      onProgress?.({
        action: "files",
        label: `Downloading ${i + 1} of ${selected.length}: ${record.name}`,
        percent: Math.round(((i + 1) / selected.length) * 100),
      });
      if (selected.length === 1) {
        triggerBrowserDownload(record.file, record.name);
      } else {
        enqueueBrowserDownload(record.file, record.name, isSafari);
      }
    }
    return {
      status: "saved",
      message: `Started download for ${selected.length} ${selected.length === 1 ? "file" : "files"}.`,
    };
  } catch {
    return {
      status: "error",
      message: "Browser blocked the file download. Try Download as ZIP instead.",
    };
  }
}

export function buildZipArchiveFileName(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `GhostDrop-${stamp}.zip`;
}

export async function downloadBatchAsZip(
  selected: ReceivedFileRecord[],
  onProgress?: (p: BatchSaveProgress) => void
): Promise<BatchSaveOutcome> {
  if (selected.length === 0) {
    return { status: "error", message: "Select at least one file to pack into ZIP." };
  }

  try {
    const zipBlob = await buildStreamingZipBlob(
      selected.map((r) => ({
        name: r.name,
        file: r.file,
        lastModified: r.file.lastModified,
      })),
      (prog) => {
        const pct =
          prog.totalBytes > 0
            ? Math.min(99, Math.round((prog.processedBytes / prog.totalBytes) * 100))
            : Math.round(((prog.fileIndex + 1) / prog.totalFiles) * 99);
        onProgress?.({
          action: "zip",
          label: `Packing ${prog.fileIndex + 1} of ${prog.totalFiles}: ${prog.fileName}`,
          percent: pct,
        });
      }
    );

    const zipName = buildZipArchiveFileName();
    onProgress?.({ action: "zip", label: `Downloading ${zipName}`, percent: 100 });
    triggerBrowserDownload(zipBlob, zipName);

    return {
      status: "saved",
      message: `Created ${zipName} (${selected.length} ${selected.length === 1 ? "file" : "files"}, original quality preserved).`,
    };
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof Error
          ? `Could not create ZIP archive: ${err.message}`
          : "Could not create ZIP archive on this device.",
    };
  }
}

function mapShareError(err: unknown, target: "Photos" | "Files"): BatchSaveOutcome {
  if (err instanceof DOMException && err.name === "AbortError") {
    return { status: "cancelled", message: "Share cancelled." };
  }
  if (err instanceof DOMException && err.name === "NotAllowedError") {
    return {
      status: "error",
      message: `The browser blocked the ${target} share sheet (too many/large files or expired tap). Try Download as ZIP or select fewer items.`,
    };
  }
  return {
    status: "error",
    message: `Could not open ${target} share sheet. Try Download as ZIP instead.`,
  };
}
