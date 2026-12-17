// Zero-dependency, memory-efficient streaming ZIP (Store / Method 0 + ZIP64) builder.
// Streams each input File in 1 MiB slices to compute IEEE CRC-32 and composes the final
// ZIP Blob using zero-copy File references alongside compact binary headers — preserving
// original filenames (UTF-8), timestamps, media quality, metadata, and bit-for-bit integrity
// while keeping JS heap usage minimal even for large photo/video batches on mobile Safari.

const CRC_SLICE_BYTES = 1024 * 1024; // 1 MiB slice per CRC-32 pass
const UINT32_MAX = 0xffffffff;

// Precomputed IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32Update(crc: number, data: Uint8Array): number {
  let c = crc >>> 0;
  for (let i = 0; i < data.byteLength; i++) {
    c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

export function crc32Bytes(data: Uint8Array): number {
  return (crc32Update(0xffffffff, data) ^ 0xffffffff) >>> 0;
}

export function sanitizeZipEntryName(rawName: string): string {
  const base = rawName
    .replace(/\\/g, "/")
    .split("/")
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .join("_")
    .replace(/[\u0000-\u001F\u007F:*?"<>|]/g, "_")
    .trim();
  return base || "file";
}

export function deduplicateZipEntryName(rawName: string, usedLower: Set<string>): string {
  const clean = sanitizeZipEntryName(rawName);
  const lower = clean.toLowerCase();
  if (!usedLower.has(lower)) {
    usedLower.add(lower);
    return clean;
  }

  const dotIdx = clean.lastIndexOf(".");
  const stem = dotIdx > 0 ? clean.slice(0, dotIdx) : clean;
  const ext = dotIdx > 0 ? clean.slice(dotIdx) : "";

  let counter = 1;
  while (counter < 10_000) {
    const candidate = `${stem} (${counter})${ext}`;
    const candidateLower = candidate.toLowerCase();
    if (!usedLower.has(candidateLower)) {
      usedLower.add(candidateLower);
      return candidate;
    }
    counter += 1;
  }
  const fallback = `${stem}_${Date.now()}${ext}`;
  usedLower.add(fallback.toLowerCase());
  return fallback;
}

function toDosDateTime(timestampMs: number): { dosTime: number; dosDate: number } {
  const d = new Date(Number.isFinite(timestampMs) && timestampMs > 0 ? timestampMs : Date.now());
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function writeUint64LE(view: DataView, byteOffset: number, value: number): void {
  const lo = value >>> 0;
  const hi = Math.floor(value / 0x100000000) >>> 0;
  view.setUint32(byteOffset, lo, true);
  view.setUint32(byteOffset + 4, hi, true);
}

export interface ZipProgressEvent {
  fileIndex: number;
  totalFiles: number;
  fileName: string;
  processedBytes: number;
  totalBytes: number;
}

export interface ZipEntrySource {
  name: string;
  file: Blob;
  lastModified?: number;
}

interface CentralDirMeta {
  nameBytes: Uint8Array;
  crc32: number;
  size: number;
  localHeaderOffset: number;
  dosTime: number;
  dosDate: number;
  useZip64: boolean;
}

async function computeBlobCrc32Streaming(
  blob: Blob,
  onChunk: (chunkBytes: number) => void
): Promise<number> {
  let crc = 0xffffffff;
  let offset = 0;
  while (offset < blob.size) {
    const end = Math.min(blob.size, offset + CRC_SLICE_BYTES);
    const buf = await blob.slice(offset, end).arrayBuffer();
    const bytes = new Uint8Array(buf);
    crc = crc32Update(crc, bytes);
    offset = end;
    onChunk(bytes.byteLength);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds a standard PKZIP / ZIP64 Store (Method 0) archive Blob from a batch of
 * Blob/File entries using 1 MiB streaming CRC-32 slices and zero-copy Blob assembly.
 */
export async function buildStreamingZipBlob(
  entries: ZipEntrySource[],
  onProgress?: (progress: ZipProgressEvent) => void
): Promise<Blob> {
  const encoder = new TextEncoder();
  const usedNames = new Set<string>();
  const totalBytes = entries.reduce((sum, e) => sum + e.file.size, 0);
  let processedBytes = 0;

  const blobParts: BlobPart[] = [];
  const centralEntries: CentralDirMeta[] = [];
  let currentOffset = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const uniqueName = deduplicateZipEntryName(entry.name, usedNames);
    const nameBytes = encoder.encode(uniqueName);
    const size = entry.file.size;
    const { dosTime, dosDate } = toDosDateTime(entry.lastModified ?? Date.now());

    onProgress?.({
      fileIndex: i,
      totalFiles: entries.length,
      fileName: uniqueName,
      processedBytes,
      totalBytes,
    });

    const crc = await computeBlobCrc32Streaming(entry.file, (chunkLen) => {
      processedBytes += chunkLen;
      onProgress?.({
        fileIndex: i,
        totalFiles: entries.length,
        fileName: uniqueName,
        processedBytes,
        totalBytes,
      });
    });

    const localHeaderOffset = currentOffset;
    const needsZip64Size = size >= UINT32_MAX;
    const needsZip64Offset = localHeaderOffset >= UINT32_MAX;
    const useZip64 = needsZip64Size || needsZip64Offset;

    // Local File Header (30 bytes + filename + optional 20-byte ZIP64 extra field)
    const localExtraLen = needsZip64Size ? 20 : 0;
    const localHeader = new Uint8Array(30 + nameBytes.byteLength + localExtraLen);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, useZip64 ? 45 : 20, true); // Version needed (4.5 for ZIP64, 2.0 otherwise)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag (bit 11)
    lv.setUint16(8, 0, true); // Method 0: Store (lossless, zero re-compression)
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, needsZip64Size ? UINT32_MAX : size, true);
    lv.setUint32(22, needsZip64Size ? UINT32_MAX : size, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, localExtraLen, true);
    localHeader.set(nameBytes, 30);

    if (needsZip64Size) {
      const extraOff = 30 + nameBytes.byteLength;
      lv.setUint16(extraOff, 0x0001, true); // ZIP64 extra header ID
      lv.setUint16(extraOff + 2, 16, true); // Payload length
      writeUint64LE(lv, extraOff + 4, size); // Uncompressed size
      writeUint64LE(lv, extraOff + 12, size); // Compressed size
    }

    blobParts.push(localHeader);
    // Keep original disk-backed File/Blob reference without copying bytes into JS heap
    blobParts.push(entry.file);

    currentOffset += localHeader.byteLength + size;
    centralEntries.push({
      nameBytes,
      crc32: crc,
      size,
      localHeaderOffset,
      dosTime,
      dosDate,
      useZip64,
    });
  }

  const centralDirOffset = currentOffset;
  let centralDirSize = 0;
  let anyZip64 = centralDirOffset >= UINT32_MAX || centralEntries.length >= 0xffff;

  for (const meta of centralEntries) {
    const needsSize64 = meta.size >= UINT32_MAX;
    const needsOffset64 = meta.localHeaderOffset >= UINT32_MAX;
    const extraFields: number[] = [];
    if (needsSize64) {
      extraFields.push(meta.size, meta.size);
    }
    if (needsOffset64) {
      extraFields.push(meta.localHeaderOffset);
    }
    const extraPayloadBytes = extraFields.length * 8;
    const extraTotalLen = extraPayloadBytes > 0 ? 4 + extraPayloadBytes : 0;
    if (extraTotalLen > 0) anyZip64 = true;

    const cd = new Uint8Array(46 + meta.nameBytes.byteLength + extraTotalLen);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central file header signature
    cv.setUint16(4, meta.useZip64 || extraTotalLen > 0 ? 45 : 20, true); // Version made by
    cv.setUint16(6, meta.useZip64 || extraTotalLen > 0 ? 45 : 20, true); // Version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 filename flag
    cv.setUint16(10, 0, true); // Method 0: Store
    cv.setUint16(12, meta.dosTime, true);
    cv.setUint16(14, meta.dosDate, true);
    cv.setUint32(16, meta.crc32, true);
    cv.setUint32(20, needsSize64 ? UINT32_MAX : meta.size, true);
    cv.setUint32(24, needsSize64 ? UINT32_MAX : meta.size, true);
    cv.setUint16(28, meta.nameBytes.byteLength, true);
    cv.setUint16(30, extraTotalLen, true);
    cv.setUint16(32, 0, true); // Comment length
    cv.setUint16(34, 0, true); // Disk number start
    cv.setUint16(36, 0, true); // Internal attributes
    cv.setUint32(38, 0, true); // External attributes
    cv.setUint32(42, needsOffset64 ? UINT32_MAX : meta.localHeaderOffset, true);
    cd.set(meta.nameBytes, 46);

    if (extraTotalLen > 0) {
      let ptr = 46 + meta.nameBytes.byteLength;
      cv.setUint16(ptr, 0x0001, true);
      cv.setUint16(ptr + 2, extraPayloadBytes, true);
      ptr += 4;
      for (const val of extraFields) {
        writeUint64LE(cv, ptr, val);
        ptr += 8;
      }
    }

    blobParts.push(cd);
    centralDirSize += cd.byteLength;
  }

  if (anyZip64 || centralDirSize >= UINT32_MAX) {
    const zip64EocdOffset = centralDirOffset + centralDirSize;
    // ZIP64 End of Central Directory Record (56 bytes)
    const z64 = new Uint8Array(56);
    const zv = new DataView(z64.buffer);
    zv.setUint32(0, 0x06064b50, true);
    writeUint64LE(zv, 4, 44);
    zv.setUint16(12, 45, true);
    zv.setUint16(14, 45, true);
    zv.setUint32(16, 0, true);
    zv.setUint32(20, 0, true);
    writeUint64LE(zv, 24, centralEntries.length);
    writeUint64LE(zv, 32, centralEntries.length);
    writeUint64LE(zv, 40, centralDirSize);
    writeUint64LE(zv, 48, centralDirOffset);
    blobParts.push(z64);

    // ZIP64 End of Central Directory Locator (20 bytes)
    const loc = new Uint8Array(20);
    const lv = new DataView(loc.buffer);
    lv.setUint32(0, 0x07064b50, true);
    lv.setUint32(4, 0, true);
    writeUint64LE(lv, 8, zip64EocdOffset);
    lv.setUint32(16, 1, true);
    blobParts.push(loc);
  }

  // Standard End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, Math.min(0xffff, centralEntries.length), true);
  ev.setUint16(10, Math.min(0xffff, centralEntries.length), true);
  ev.setUint32(12, Math.min(UINT32_MAX, centralDirSize), true);
  ev.setUint32(16, Math.min(UINT32_MAX, centralDirOffset), true);
  ev.setUint16(20, 0, true);
  blobParts.push(eocd);

  return new Blob(blobParts, { type: "application/zip" });
}
