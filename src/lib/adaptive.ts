export interface DeviceCapabilities {
  isIOS: boolean;
  isSafari: boolean;
  hardwareConcurrency: number;
  deviceMemoryGb: number | null;
  supportsWebWorker: boolean;
  supportsOpfs: boolean;
  recommendedReadBlockBytes: number;
  recommendedWriteBatchBytes: number;
  recommendedHighWatermarkBytes: number;
  recommendedLowThresholdBytes: number;
  maxSafeChunkBytes: number;
}

export interface SpeedSnapshot {
  realtimeBps: number;
  averageBps: number;
  peakBps: number;
  etaSeconds: number | null;
  elapsedMs: number;
}

export interface AdaptiveConfig {
  initialChunkBytes: number;
  minChunkBytes: number;
  maxChunkBytes: number;
  readBlockBytes: number;
  writeBatchBytes: number;
  highWatermarkBytes: number;
  lowThresholdBytes: number;
}

const KB = 1024;
const MB = 1024 * 1024;

export function detectDeviceCapabilities(
  isIOS: boolean,
  isSafari: boolean
): DeviceCapabilities {
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const hardwareConcurrency = nav?.hardwareConcurrency || 4;
  const rawMemory =
    nav && "deviceMemory" in nav
      ? Number((nav as Navigator & { deviceMemory?: number }).deviceMemory)
      : NaN;
  const deviceMemoryGb = Number.isFinite(rawMemory) && rawMemory > 0 ? rawMemory : null;

  const supportsWebWorker = typeof Worker !== "undefined";
  const supportsOpfs =
    typeof navigator !== "undefined" &&
    "storage" in navigator &&
    typeof navigator.storage?.getDirectory === "function";

  // Constrained mobile devices (e.g. older iPhones like iPhone XR with 3 GB RAM or <=4 GB Android)
  const isConstrainedMobile = isIOS || (deviceMemoryGb !== null && deviceMemoryGb <= 4);

  return {
    isIOS,
    isSafari,
    hardwareConcurrency,
    deviceMemoryGb,
    supportsWebWorker,
    supportsOpfs,
    // Read-ahead block sizes eliminate per-64KB disk/Photos IPC round-trips
    recommendedReadBlockBytes: isConstrainedMobile ? 2 * MB : 4 * MB,
    // Batch OPFS writes into single 2 MB (mobile) / 4 MB (desktop) flushes
    recommendedWriteBatchBytes: isConstrainedMobile ? 2 * MB : 4 * MB,
    // Stay well below Chrome/Safari 16 MB SCTP send-queue limit while keeping Wi-Fi pipe saturated
    recommendedHighWatermarkBytes: isConstrainedMobile ? 4 * MB : 8 * MB,
    recommendedLowThresholdBytes: isConstrainedMobile ? 2 * MB : 4 * MB,
    // Safari/iOS WebKit performs reliably up to 128 KB when SCTP advertises >= 256 KB; desktop up to 256 KB
    maxSafeChunkBytes: isIOS ? 128 * KB : 256 * KB,
  };
}

export function resolveNegotiatedMaxChunk(
  sctpMaxMessageSize: number | undefined,
  maxSafeChunkBytes: number
): number {
  const fallback = 64 * KB;
  if (!sctpMaxMessageSize || !Number.isFinite(sctpMaxMessageSize) || sctpMaxMessageSize <= 0) {
    return Math.min(fallback, maxSafeChunkBytes);
  }
  // Reserve 4 KB headroom below SCTP negotiated ceiling to avoid accidental boundary overflow
  const usable = Math.max(16 * KB, sctpMaxMessageSize - 4 * KB);
  // Snap cleanly to power-of-two chunk steps (16 KB, 32 KB, 64 KB, 128 KB, 256 KB)
  const steps = [256 * KB, 128 * KB, 64 * KB, 32 * KB, 16 * KB];
  const capped = Math.min(usable, maxSafeChunkBytes);
  for (const step of steps) {
    if (step <= capped) return step;
  }
  return 16 * KB;
}

export class AdaptiveTransferController {
  readonly minChunkBytes = 16 * KB;
  readonly maxChunkBytes: number;
  readonly readBlockBytes: number;
  readonly writeBatchBytes: number;
  highWatermarkBytes: number;
  lowThresholdBytes: number;
  currentChunkBytes: number;
  backpressurePauses = 0;
  totalBackpressureWaitMs = 0;

  private lastAdjustAt = 0;

  constructor(caps: DeviceCapabilities, sctpMaxMessageSize?: number) {
    this.maxChunkBytes = resolveNegotiatedMaxChunk(
      sctpMaxMessageSize,
      caps.maxSafeChunkBytes
    );
    this.currentChunkBytes = Math.min(64 * KB, this.maxChunkBytes);
    this.readBlockBytes = caps.recommendedReadBlockBytes;
    this.writeBatchBytes = caps.recommendedWriteBatchBytes;
    this.highWatermarkBytes = caps.recommendedHighWatermarkBytes;
    this.lowThresholdBytes = caps.recommendedLowThresholdBytes;
  }

  recordBackpressureWait(waitMs: number, nowMs: number): void {
    this.backpressurePauses += 1;
    this.totalBackpressureWaitMs += Math.max(0, waitMs);

    // If a single drain wait exceeds 600ms, step chunk size down slightly to keep SCTP responsive
    if (waitMs > 600 && nowMs - this.lastAdjustAt > 900) {
      this.currentChunkBytes = Math.max(
        this.minChunkBytes,
        Math.floor(this.currentChunkBytes / 2)
      );
      this.lastAdjustAt = nowMs;
    }
  }

  observeThroughput(realtimeBps: number, nowMs: number): void {
    if (nowMs - this.lastAdjustAt < 800) return;

    // Ramp up smoothly when pipe is healthy (> 2 MB/s -> 128 KB, > 12 MB/s -> 256 KB if permitted)
    if (realtimeBps >= 12 * MB && this.currentChunkBytes < this.maxChunkBytes) {
      this.currentChunkBytes = Math.min(this.maxChunkBytes, this.currentChunkBytes * 2);
      this.lastAdjustAt = nowMs;
    } else if (
      realtimeBps >= 2 * MB &&
      this.currentChunkBytes < Math.min(128 * KB, this.maxChunkBytes)
    ) {
      this.currentChunkBytes = Math.min(128 * KB, this.maxChunkBytes);
      this.lastAdjustAt = nowMs;
    } else if (realtimeBps > 0 && realtimeBps < 300 * KB && this.currentChunkBytes > 32 * KB) {
      this.currentChunkBytes = 32 * KB;
      this.lastAdjustAt = nowMs;
    }
  }
}

interface SamplePoint {
  timeMs: number;
  bytes: number;
}

export class SpeedTracker {
  private readonly startTimeMs: number;
  private readonly windowMs: number;
  private samples: SamplePoint[] = [];
  private totalBytes = 0;
  private peakBps = 0;

  constructor(startTimeMs: number, windowMs = 700) {
    this.startTimeMs = startTimeMs;
    this.windowMs = windowMs;
    this.samples.push({ timeMs: startTimeMs, bytes: 0 });
  }

  record(cumulativeBytes: number, nowMs: number, expectedTotalBytes: number): SpeedSnapshot {
    this.totalBytes = Math.max(this.totalBytes, cumulativeBytes);
    this.samples.push({ timeMs: nowMs, bytes: this.totalBytes });

    // Prune samples older than the sliding window while keeping at least the anchor just outside window
    const cutoff = nowMs - this.windowMs;
    while (this.samples.length > 2 && this.samples[1].timeMs <= cutoff) {
      this.samples.shift();
    }

    const elapsedMs = Math.max(1, nowMs - this.startTimeMs);
    const averageBps = (this.totalBytes * 1000) / elapsedMs;

    const oldest = this.samples[0];
    const windowSpanMs = Math.max(1, nowMs - oldest.timeMs);
    const windowDeltaBytes = Math.max(0, this.totalBytes - oldest.bytes);
    const realtimeBps =
      windowSpanMs >= 120 ? (windowDeltaBytes * 1000) / windowSpanMs : averageBps;

    // Require at least 200ms elapsed before locking peak so initial burst into local buffer doesn't skew peak
    if (elapsedMs >= 200 && realtimeBps > this.peakBps) {
      this.peakBps = realtimeBps;
    } else if (averageBps > this.peakBps && elapsedMs >= 150) {
      this.peakBps = averageBps;
    }

    const remainingBytes = Math.max(0, expectedTotalBytes - this.totalBytes);
    const effectiveRate = realtimeBps > 0 ? realtimeBps * 0.65 + averageBps * 0.35 : averageBps;
    const etaSeconds = effectiveRate > 0 ? remainingBytes / effectiveRate : null;

    return {
      realtimeBps,
      averageBps,
      peakBps: this.peakBps,
      etaSeconds,
      elapsedMs,
    };
  }
}
