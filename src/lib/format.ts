export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[unitIndex]}`;
}

export function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "0 KB/s";
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) {
    return "Calculating";
  }
  if (seconds < 1) return "< 1s left";
  if (seconds < 60) return `${Math.ceil(seconds)}s left`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.ceil(seconds % 60);
  if (mins < 60) {
    return `${mins}m ${secs.toString().padStart(2, "0")}s left`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m left`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "< 0.1s";
  const sec = ms / 1000;
  if (sec < 10) return `${sec.toFixed(1)}s`;
  if (sec < 60) return `${Math.round(sec)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${rem.toString().padStart(2, "0")}s`;
}

export function classifyFileKind(
  mimeType: string,
  fileName: string
): "image" | "video" | "audio" | "archive" | "document" | "other" {
  const lowerMime = mimeType.toLowerCase();
  const lowerName = fileName.toLowerCase();
  if (lowerMime.startsWith("image/") || /\.(png|jpe?g|webp|heic|gif|svg|avif)$/.test(lowerName)) {
    return "image";
  }
  if (lowerMime.startsWith("video/") || /\.(mp4|mov|m4v|webm|mkv|avi)$/.test(lowerName)) {
    return "video";
  }
  if (lowerMime.startsWith("audio/") || /\.(mp3|m4a|wav|flac|ogg|aac)$/.test(lowerName)) {
    return "audio";
  }
  if (
    /zip|tar|gzip|7z|rar|compressed/.test(lowerMime) ||
    /\.(zip|tar|gz|tgz|7z|rar|bz2|xz)$/.test(lowerName)
  ) {
    return "archive";
  }
  if (
    /pdf|msword|officedocument|text\/|json|csv|markdown/.test(lowerMime) ||
    /\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|json|pages|numbers|key)$/.test(lowerName)
  ) {
    return "document";
  }
  return "other";
}
