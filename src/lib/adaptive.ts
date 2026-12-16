import type { TransportProfile } from "./types";

export type PeerPairKind = "safari-safari" | "safari-mixed" | "non-safari";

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

export function isPeerWebKitSafari(peer?: { os: string; browser: string }): boolean {
  if (!peer) return false;
  return (
    peer.os === "iPhone" ||
    peer.os === "iPad" ||
    peer.browser.toLowerCase() === "safari"
  );
}

export function classifyPeerPair(
  localIsSafariOrIOS: boolean,
  peer?: { os: string; browser: string }
): PeerPairKind {
  const peerSafari = isPeerWebKitSafari(peer);
  if (localIsSafariOrIOS && peerSafari) return "safari-safari";
  if (localIsSafariOrIOS || peerSafari) return "safari-mixed";
  return "non-safari";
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
    recommendedReadBlockBytes: isConstrainedMobile ? 2 * MB : 4 * MB,
    recommendedWriteBatchBytes: isConstrainedMobile ? 2 * MB : 4 * MB,
    // Defaults used by v1.2 fallback; v1.3 Adaptive overrides conservatively per pairKind
    initialHighWatermarkBytes: isConstrainedMobile ? 512 * KB : 1 * MB,
    minHighWatermarkBytes: 256 * KB,
    maxHighWatermarkBytes: isConstrainedMobile ? 2 * MB : 4 * MB,
    recommendedLowThresholdBytes: isConstrainedMobile ? 256 * KB : 512 * KB,
    maxSafeChunkBytes: isIOS ? 128 * KB : 256 * KB,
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
 * Benchmark-Driven Adaptive Transfer Controller (v1.3) with v1.2 Fallback.
 *
 * Physical-device benchmark evidence (iPhone XR, iPhone 16 Pro Max, Mac Chrome):
 * - Single ordered DataChannel + 16 KB chunks + 256 KB buffer outperformed larger
 *   chunks, larger buffers, and dual unordered channels across all three real Wi-Fi pairs.
 * - On non-Safari desktop links, single ordered 64 KB chunks saturate 20+ MB/s with zero
 *   out-of-order OPFS flushes.
 *
 * v1.3 Adaptive strategy:
 * - Always uses 1 ordered bulk data channel (zero out-of-order OPFS churn, single-pass SHA-256).
 * - safari-safari: conservatively locks 16 KB chunks / 256 KB buffer (proven highest on physical iPhones).
 * - safari-mixed: starts at 16 KB / 256 KB; only probes 32 KB / 512 KB if ACTUAL measured receiver
 *   throughput >= 2.5 MB/s and RTT <= 20 ms, reverting if receiver throughput doesn't improve >= 10%.
 * - non-safari: starts at 64 KB / 512 KB; adapts both down (16 KB / 256 KB if receiver < 2 MB/s)
 *   and up (128 KB / 1 MB if receiver >= 8 MB/s & RTT <= 15 ms), reverting unless receiver throughput
 *   actually improves >= 10%.
 * - v1.2-fallback: preserves exact v1.2 dual unordered channels & 64 KB / 512 KB-2 MB BDP behavior.
 */
export class AdaptiveTransferController {
  readonly profile: TransportProfile;
  readonly pairKind: PeerPairKind;
  readonly profileLabel: string;
  readonly orderedData: boolean;
  readonly dataChannelCount: number;
  readonly baselineChunkBytes: number;
  readonly maxChunkBytes: number;
  readonly readBlockBytes: number;
  readonly writeBatchBytes: number;
  readonly minHighWatermarkBytes: number;
  readonly maxHighWatermarkBytes: number;

  highWatermarkBytes: number;
  lowThresholdBytes: number;
  currentChunkBytes: number;
  burstYieldBytes: number;
  backpressurePauses = 0;
  totalBackpressureWaitMs = 0;

  private lastAdjustAt = 0;
  private probeState: {
    previousChunkBytes: number;
    previousHighWatermarkBytes: number;
    baselineRecvBps: number;
    startedAt: number;
  } | null = null;
  private adaptationLocked = false;

  constructor(
    caps: DeviceCapabilities,
    sctpMaxMessageSize?: number,
    profile: TransportProfile = "v1.3-adaptive",
    pairKind: PeerPairKind = "non-safari"
  ) {
    this.profile = profile;
    this.pairKind = pairKind;
    this.readBlockBytes = caps.recommendedReadBlockBytes;
    this.writeBatchBytes = caps.recommendedWriteBatchBytes;

    if (profile === "v1.2-fallback") {
      this.profileLabel = "v1.2 Fallback (2x Unordered)";
      this.orderedData = false;
      this.dataChannelCount = caps.dataChannelCount;
      this.maxChunkBytes = resolveNegotiatedMaxPayload(
        sctpMaxMessageSize,
        caps.maxSafeChunkBytes
      );
      this.baselineChunkBytes = Math.min(64 * KB - CHUNK_HEADER_BYTES, this.maxChunkBytes);
      this.currentChunkBytes = this.baselineChunkBytes;
      this.minHighWatermarkBytes = caps.minHighWatermarkBytes;
      this.maxHighWatermarkBytes = caps.maxHighWatermarkBytes;
      this.highWatermarkBytes = caps.initialHighWatermarkBytes;
      this.lowThresholdBytes = caps.recommendedLowThresholdBytes;
      this.burstYieldBytes = 256 * KB;
      return;
    }

    // v1.3 Adaptive — Single Ordered DataChannel (zero out-of-order writes, zero excessive buffering)
    this.orderedData = true;
    this.dataChannelCount = 1;

    if (pairKind === "safari-safari") {
      this.profileLabel = "v1.3 Adaptive (Safari 16 KB)";
      this.maxChunkBytes = 16 * KB - CHUNK_HEADER_BYTES;
      this.baselineChunkBytes = 16 * KB - CHUNK_HEADER_BYTES;
      this.currentChunkBytes = this.baselineChunkBytes;
      this.minHighWatermarkBytes = 256 * KB;
      this.maxHighWatermarkBytes = 256 * KB;
      this.highWatermarkBytes = 256 * KB;
      this.lowThresholdBytes = 128 * KB;
      this.burstYieldBytes = 128 * KB;
      this.adaptationLocked = true;
    } else if (pairKind === "safari-mixed") {
      this.profileLabel = "v1.3 Adaptive (Cross-Safari)";
      this.maxChunkBytes = resolveNegotiatedMaxPayload(sctpMaxMessageSize, 64 * KB);
      this.baselineChunkBytes = Math.min(16 * KB - CHUNK_HEADER_BYTES, this.maxChunkBytes);
      this.currentChunkBytes = this.baselineChunkBytes;
      this.minHighWatermarkBytes = 256 * KB;
      this.maxHighWatermarkBytes = 512 * KB;
      this.highWatermarkBytes = 256 * KB;
      this.lowThresholdBytes = 128 * KB;
      this.burstYieldBytes = 128 * KB;
    } else {
      this.profileLabel = "v1.3 Adaptive (Ordered)";
      this.maxChunkBytes = resolveNegotiatedMaxPayload(
        sctpMaxMessageSize,
        caps.maxSafeChunkBytes
      );
      this.baselineChunkBytes = Math.min(64 * KB - CHUNK_HEADER_BYTES, this.maxChunkBytes);
      this.currentChunkBytes = this.baselineChunkBytes;
      this.minHighWatermarkBytes = 256 * KB;
      this.maxHighWatermarkBytes = 2 * MB;
      this.highWatermarkBytes = 512 * KB;
      this.lowThresholdBytes = 256 * KB;
      this.burstYieldBytes = 256 * KB;
    }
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
   * Adapts transport parameters based on ACTUAL measured receiver wire throughput
   * (for v1.3) or local BDP metrics (for v1.2 fallback).
   */
  observeMeasuredThroughput(
    measuredReceiverBps: number | null,
    localSenderBps: number,
    rttMs: number | null,
    nowMs: number
  ): void {
    if (this.profile === "v1.2-fallback") {
      this.observeLegacyV12(localSenderBps, rttMs, nowMs);
      return;
    }

    // Never adapt without real measured receiver throughput (no assumptions!)
    if (this.adaptationLocked || measuredReceiverBps === null || measuredReceiverBps <= 0) {
      return;
    }
    if (nowMs - this.lastAdjustAt < 1200) return;

    // 1. Evaluate active probe after 2.2s using ACTUAL receiver throughput
    if (this.probeState && nowMs - this.probeState.startedAt >= 2200) {
      // Require genuine >= 10% measured receiver throughput improvement to keep a larger profile
      if (measuredReceiverBps < this.probeState.baselineRecvBps * 1.1) {
        this.currentChunkBytes = this.probeState.previousChunkBytes;
        this.highWatermarkBytes = this.probeState.previousHighWatermarkBytes;
        this.lowThresholdBytes = Math.max(128 * KB, Math.floor(this.highWatermarkBytes * 0.5));
        this.burstYieldBytes = Math.min(256 * KB, this.lowThresholdBytes);
        this.adaptationLocked = true;
      }
      this.probeState = null;
      this.lastAdjustAt = nowMs;
      return;
    }

    if (this.probeState) return;

    // 2. Pair-specific conservative, receiver-measured transitions
    if (this.pairKind === "safari-mixed") {
      const tier32 = Math.min(32 * KB - CHUNK_HEADER_BYTES, this.maxChunkBytes);
      const lowLatency = rttMs !== null && rttMs <= 20;
      if (
        lowLatency &&
        measuredReceiverBps >= 2.5 * MB &&
        this.currentChunkBytes < tier32
      ) {
        this.startProbe(tier32, 512 * KB, measuredReceiverBps, nowMs);
      }
      this.lastAdjustAt = nowMs;
      return;
    }

    // non-safari pair: adapt down on slow/congested Wi-Fi, or cautiously probe up on fast LAN
    const tier16 = 16 * KB - CHUNK_HEADER_BYTES;
    const tier128 = Math.min(128 * KB - CHUNK_HEADER_BYTES, this.maxChunkBytes);

    if (measuredReceiverBps < 2 * MB && this.currentChunkBytes > tier16) {
      this.startProbe(tier16, 256 * KB, measuredReceiverBps, nowMs);
      this.lastAdjustAt = nowMs;
      return;
    }

    const veryFastLan = (rttMs === null || rttMs <= 15) && measuredReceiverBps >= 8 * MB;
    if (veryFastLan && this.currentChunkBytes < tier128) {
      this.startProbe(tier128, 1 * MB, measuredReceiverBps, nowMs);
      this.lastAdjustAt = nowMs;
      return;
    }

    this.lastAdjustAt = nowMs;
  }

  private startProbe(
    nextChunkBytes: number,
    nextHighWatermarkBytes: number,
    baselineRecvBps: number,
    nowMs: number
  ): void {
    this.probeState = {
      previousChunkBytes: this.currentChunkBytes,
      previousHighWatermarkBytes: this.highWatermarkBytes,
      baselineRecvBps,
      startedAt: nowMs,
    };
    this.currentChunkBytes = nextChunkBytes;
    this.highWatermarkBytes = Math.min(
      this.maxHighWatermarkBytes,
      Math.max(this.minHighWatermarkBytes, nextHighWatermarkBytes)
    );
    this.lowThresholdBytes = Math.max(128 * KB, Math.floor(this.highWatermarkBytes * 0.5));
    this.burstYieldBytes = Math.min(256 * KB, this.lowThresholdBytes);
  }

  private observeLegacyV12(
    realtimeBps: number,
    rttMs: number | null,
    nowMs: number
  ): void {
    if (nowMs - this.lastAdjustAt < 1000) return;

    if (realtimeBps > 0) {
      const effectiveRttSec = Math.min(0.045, Math.max(0.01, (rttMs ?? 20) / 1000));
      const bdpBytes = realtimeBps * effectiveRttSec;
      const targetHigh = Math.min(
        this.maxHighWatermarkBytes,
        Math.max(this.minHighWatermarkBytes, Math.round((bdpBytes * 3) / (64 * KB)) * (64 * KB))
      );
      this.highWatermarkBytes = Math.round(this.highWatermarkBytes * 0.6 + targetHigh * 0.4);
      this.highWatermarkBytes = Math.min(
        this.maxHighWatermarkBytes,
        Math.max(this.minHighWatermarkBytes, this.highWatermarkBytes)
      );
      this.lowThresholdBytes = Math.max(128 * KB, Math.floor(this.highWatermarkBytes * 0.5));
    }

    if (this.probeState && nowMs - this.probeState.startedAt >= 2000) {
      if (realtimeBps < this.probeState.baselineRecvBps * 0.9) {
        this.currentChunkBytes = this.probeState.previousChunkBytes;
        this.adaptationLocked = true;
      }
      this.probeState = null;
      this.lastAdjustAt = nowMs;
      return;
    }

    const healthyLatency = rttMs === null || rttMs <= 30;
    if (!this.adaptationLocked && !this.probeState && healthyLatency) {
      const tier128 = Math.min(128 * KB - CHUNK_HEADER_BYTES, this.maxChunkBytes);
      const tier256 = Math.min(256 * KB - CHUNK_HEADER_BYTES, this.maxChunkBytes);

      if (realtimeBps >= 4 * MB && this.currentChunkBytes < tier128) {
        this.probeState = {
          previousChunkBytes: this.currentChunkBytes,
          previousHighWatermarkBytes: this.highWatermarkBytes,
          baselineRecvBps: realtimeBps,
          startedAt: nowMs,
        };
        this.currentChunkBytes = tier128;
        this.lastAdjustAt = nowMs;
        return;
      }

      if (realtimeBps >= 14 * MB && this.currentChunkBytes < tier256) {
        this.probeState = {
          previousChunkBytes: this.currentChunkBytes,
          previousHighWatermarkBytes: this.highWatermarkBytes,
          baselineRecvBps: realtimeBps,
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

    // Require >= 400ms elapsed so initial local buffer bursts don't skew peak,
    // and ensure short completed transfers still record a truthful peak.
    if (elapsedMs >= 400 || (expectedTotalBytes > 0 && this.totalBytes >= expectedTotalBytes)) {
      if (realtimeBps > this.peakBps) this.peakBps = realtimeBps;
      if (averageBps > this.peakBps) this.peakBps = averageBps;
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
