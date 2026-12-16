export interface DeviceCapabilities {
  isIOS: boolean;
  isSafari: boolean;
  hardwareConcurrency: number;
  deviceMemoryGb: number | null;
  supportsWebWorker: boolean;
  supportsOpfs: boolean;
  recommendedReadBlockBytes: number;
  recommendedWriteBatchBytes: number;
  initialHighWatermarkBytes: number;
  maxHighWatermarkBytes: number;
  minHighWatermarkBytes: number;
  recommendedLowThresholdBytes: number;
  maxSafeChunkBytes: number;
  dataChannelCount: number;
}

export interface SpeedSnapshot {
  realtimeBps: number;
  averageBps: number;
  peakBps: number;
  etaSeconds: number | null;
  elapsedMs: number;
}

const KB = 1024;
const MB = 1024 * 1024;

// Binary frame header: 4-byte uint32 fileIndex + 8-byte float64 byteOffset
export const CHUNK_HEADER_BYTES = 12;

export function encodeChunkFrame(
  fileIndex: number,
  byteOffset: number,
  payload: Uint8Array
): Uint8Array {
  const frame = new Uint8Array(CHUNK_HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, fileIndex, true);
  view.setFloat64(4, byteOffset, true);
  frame.set(payload, CHUNK_HEADER_BYTES);
  return frame;
}

export function decodeChunkFrame(
  frame: Uint8Array
): { fileIndex: number; byteOffset: number; payload: Uint8Array } | null {
  if (frame.byteLength < CHUNK_HEADER_BYTES) return null;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const fileIndex = view.getUint32(0, true);
  const byteOffset = view.getFloat64(4, true);
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0) return null;
  return {
    fileIndex,
    byteOffset,
    payload: frame.subarray(CHUNK_HEADER_BYTES),
  };
}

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

  const isConstrainedMobile = isIOS || (deviceMemoryGb !== null && deviceMemoryGb <= 4);

  return {
    isIOS,
    isSafari,
    hardwareConcurrency,
    deviceMemoryGb,
    supportsWebWorker: typeof Worker !== "undefined",
    supportsOpfs:
      typeof navigator !== "undefined" &&
      "storage" in navigator &&
      typeof navigator.storage?.getDirectory === "function",
    // Read-ahead blocks minimize iOS sandbox / Files IPC round-trips
    recommendedReadBlockBytes: isConstrainedMobile ? 2 * MB : 4 * MB,
    // Batch contiguous OPFS sync writes into 1-2 MB (mobile) / 4 MB (desktop) flushes
    recommendedWriteBatchBytes: isConstrainedMobile ? 2 * MB : 4 * MB,
    // BDP-aligned starting watermark prevents Wi-Fi router queue bufferbloat (4 MB spiked RTT to 46 ms!)
    initialHighWatermarkBytes: isConstrainedMobile ? 512 * KB : 1 * MB,
    minHighWatermarkBytes: 256 * KB,
    maxHighWatermarkBytes: isConstrainedMobile ? 2 * MB : 4 * MB,
    recommendedLowThresholdBytes: isConstrainedMobile ? 256 * KB : 512 * KB,
    // 64 KB is the proven cross-browser sweet spot on WebKit/dcSCTP; allow 128 KB probe on iOS and 256 KB on desktop
    maxSafeChunkBytes: isIOS ? 128 * KB : 256 * KB,
    // 2 parallel reliable unordered data channels eliminate per-stream HoL blocking & keep queues balanced
    dataChannelCount: 2,
  };
}

export function resolveNegotiatedMaxPayload(
  sctpMaxMessageSize: number | undefined,
  maxSafeChunkBytes: number
): number {
  const safeCeiling = Math.max(16 * KB, maxSafeChunkBytes) - CHUNK_HEADER_BYTES;
  if (!sctpMaxMessageSize || !Number.isFinite(sctpMaxMessageSize) || sctpMaxMessageSize <= 0) {
    return Math.min(64 * KB - CHUNK_HEADER_BYTES, safeCeiling);
  }
  const usable = Math.max(16 * KB, sctpMaxMessageSize) - CHUNK_HEADER_BYTES;
  return Math.min(usable, safeCeiling);
}

/**
 * Evidence-based Adaptive Transfer Controller (v1.2).
 *
 * Key fixes over v1.1:
 * 1. Never shrinks chunk size because of normal buffer drain times (eliminates the 16 KB death-spiral).
 * 2. Keeps 64 KB (minus 12-byte header) as the stable baseline floor whenever SCTP maxMessageSize >= 64 KB.
 * 3. Uses BDP-aligned send watermarks (`2.5 * throughput * clampedRTT`) bounded to prevent Wi-Fi bufferbloat.
 * 4. Probes larger chunks (128 KB / 256 KB) ONLY under low-RTT healthy throughput and automatically rolls
 *    back to 64 KB if throughput regresses after a step-up.
 */
export class AdaptiveTransferController {
  readonly baselineChunkBytes: number;
  readonly maxChunkBytes: number;
  readonly readBlockBytes: number;
  readonly writeBatchBytes: number;
  readonly minHighWatermarkBytes: number;
  readonly maxHighWatermarkBytes: number;
  readonly dataChannelCount: number;

  highWatermarkBytes: number;
  lowThresholdBytes: number;
  currentChunkBytes: number;
  backpressurePauses = 0;
  totalBackpressureWaitMs = 0;

  private lastAdjustAt = 0;
  private probeState: {
    previousChunkBytes: number;
    baselineBps: number;
    startedAt: number;
  } | null = null;
  private stepUpLocked = false;

  constructor(caps: DeviceCapabilities, sctpMaxMessageSize?: number) {
    this.maxChunkBytes = resolveNegotiatedMaxPayload(
      sctpMaxMessageSize,
      caps.maxSafeChunkBytes
    );
    // Stable baseline = 64 KB (or SCTP ceiling if peer advertises < 64 KB)
    this.baselineChunkBytes = Math.min(64 * KB - CHUNK_HEADER_BYTES, this.maxChunkBytes);
    this.currentChunkBytes = this.baselineChunkBytes;
    this.readBlockBytes = caps.recommendedReadBlockBytes;
    this.writeBatchBytes = caps.recommendedWriteBatchBytes;
    this.minHighWatermarkBytes = caps.minHighWatermarkBytes;
    this.maxHighWatermarkBytes = caps.maxHighWatermarkBytes;
    this.highWatermarkBytes = caps.initialHighWatermarkBytes;
    this.lowThresholdBytes = caps.recommendedLowThresholdBytes;
    this.dataChannelCount = caps.dataChannelCount;
  }

  get avgBackpressureWaitMs(): number {
    if (this.backpressurePauses === 0) return 0;
    return Math.round(this.totalBackpressureWaitMs / this.backpressurePauses);
  }

  recordBackpressureWait(waitMs: number): void {
    this.backpressurePauses += 1;
    this.totalBackpressureWaitMs += Math.max(0, waitMs);
  }

  /**
   * Adjusts BDP-aligned send buffer watermark and safely probes larger chunks only when
   * link latency is healthy and throughput improves. Never drops below 64 KB baseline
   * unless SCTP itself forced a smaller maxMessageSize.
   */
  observeMetrics(realtimeBps: number, rttMs: number | null, nowMs: number): void {
    if (nowMs - this.lastAdjustAt < 1000) return;

    // 1. Dynamically align send watermark to Bandwidth-Delay Product (avoiding Wi-Fi bufferbloat)
    if (realtimeBps > 0) {
      // Clamp RTT used in BDP calculation to [10 ms, 45 ms] so bufferbloat doesn't self-amplify
      const effectiveRttSec = Math.min(0.045, Math.max(0.01, (rttMs ?? 20) / 1000));
      const bdpBytes = realtimeBps * effectiveRttSec;
      const targetHigh = Math.min(
        this.maxHighWatermarkBytes,
        Math.max(this.minHighWatermarkBytes, Math.round((bdpBytes * 3) / (64 * KB)) * (64 * KB))
      );
      // Smoothly move watermark toward BDP target
      this.highWatermarkBytes = Math.round(this.highWatermarkBytes * 0.6 + targetHigh * 0.4);
      this.highWatermarkBytes = Math.min(
        this.maxHighWatermarkBytes,
        Math.max(this.minHighWatermarkBytes, this.highWatermarkBytes)
      );
      this.lowThresholdBytes = Math.max(
        128 * KB,
        Math.floor(this.highWatermarkBytes * 0.5)
      );
    }

    // 2. Evaluate an active chunk step-up probe after 2 seconds
    if (this.probeState && nowMs - this.probeState.startedAt >= 2000) {
      if (realtimeBps < this.probeState.baselineBps * 0.9) {
        // Throughput regressed after stepping up — revert cleanly and lock at previous size
        this.currentChunkBytes = this.probeState.previousChunkBytes;
        this.stepUpLocked = true;
      }
      this.probeState = null;
      this.lastAdjustAt = nowMs;
      return;
    }

    // 3. Probe next chunk tier ONLY when latency is low and throughput is strong
    const healthyLatency = rttMs === null || rttMs <= 30;
    if (!this.stepUpLocked && !this.probeState && healthyLatency) {
      const tier128 = Math.min(128 * KB - CHUNK_HEADER_BYTES, this.maxChunkBytes);
      const tier256 = Math.min(256 * KB - CHUNK_HEADER_BYTES, this.maxChunkBytes);

      if (realtimeBps >= 4 * MB && this.currentChunkBytes < tier128) {
        this.probeState = {
          previousChunkBytes: this.currentChunkBytes,
          baselineBps: realtimeBps,
          startedAt: nowMs,
        };
        this.currentChunkBytes = tier128;
        this.lastAdjustAt = nowMs;
        return;
      }

      if (realtimeBps >= 14 * MB && this.currentChunkBytes < tier256) {
        this.probeState = {
          previousChunkBytes: this.currentChunkBytes,
          baselineBps: realtimeBps,
          startedAt: nowMs,
        };
        this.currentChunkBytes = tier256;
        this.lastAdjustAt = nowMs;
        return;
      }
    }

    this.lastAdjustAt = nowMs;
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

  constructor(startTimeMs: number, windowMs = 800) {
    this.startTimeMs = startTimeMs;
    this.windowMs = windowMs;
    this.samples.push({ timeMs: startTimeMs, bytes: 0 });
  }

  record(cumulativeBytes: number, nowMs: number, expectedTotalBytes: number): SpeedSnapshot {
    this.totalBytes = Math.max(this.totalBytes, cumulativeBytes);
    this.samples.push({ timeMs: nowMs, bytes: this.totalBytes });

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
      windowSpanMs >= 150 ? (windowDeltaBytes * 1000) / windowSpanMs : averageBps;

    // Require >= 400ms elapsed so initial local send-buffer burst does not inflate Peak speed
    if (elapsedMs >= 400 && realtimeBps > this.peakBps) {
      this.peakBps = realtimeBps;
    } else if (elapsedMs >= 400 && averageBps > this.peakBps) {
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
