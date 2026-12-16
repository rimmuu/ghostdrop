import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import {
  AdaptiveTransferController,
  CHUNK_HEADER_BYTES,
  decodeChunkFrame,
  detectDeviceCapabilities,
  encodeChunkFrame,
  resolveNegotiatedMaxPayload,
  SpeedTracker,
} from "../adaptive";
import {
  createIdleBenchmarkState,
  formatBenchmarkReport,
  WEBRTC_BENCHMARK_MATRIX,
} from "../benchmark";
import { deriveSafetyCode, sha256HexSync, StreamingSha256 } from "../sha256";
import { sanitizeDeviceName } from "../device";
import {
  classifyFileKind,
  formatBytes,
  formatDuration,
  formatEta,
  formatSpeed,
} from "../format";
import { getSafeMemoryLimitBytes } from "../storage";

describe("StreamingSha256", () => {
  it("matches Node crypto SHA-256 across empty, short, and multi-chunk payloads", () => {
    const emptyExpected = crypto.createHash("sha256").update("").digest("hex");
    expect(sha256HexSync("")).toBe(emptyExpected);

    const payload = "GhostDrop direct P2P encrypted file transfer verification";
    const expected = crypto.createHash("sha256").update(payload).digest("hex");
    expect(sha256HexSync(payload)).toBe(expected);

    // Multi-chunk streaming across non-aligned block boundaries (64 KB + odd sizes)
    const big = crypto.randomBytes(250_123);
    const bigExpected = crypto.createHash("sha256").update(big).digest("hex");

    const hasher = new StreamingSha256();
    let offset = 0;
    const steps = [13, 64, 1024, 65536, 7777, 131072];
    let stepIdx = 0;
    while (offset < big.length) {
      const size = steps[stepIdx % steps.length];
      stepIdx++;
      hasher.update(big.subarray(offset, Math.min(big.length, offset + size)));
      offset += size;
    }
    expect(hasher.digestHex()).toBe(bigExpected);
  });

  it("derives identical 4-digit safety codes regardless of peer order", () => {
    const fpA = "AA:BB:CC:DD:01:02:03:04";
    const fpB = "99:88:77:66:55:44:33:22";
    const code1 = deriveSafetyCode(fpA, fpB);
    const code2 = deriveSafetyCode(fpB, fpA);
    expect(code1).toBe(code2);
    expect(code1).toMatch(/^\d{4}$/);
  });
});

describe("Device & formatting helpers", () => {
  it("sanitizes device names and strips control characters", () => {
    expect(sanitizeDeviceName("  iPhone\u0000  16\nPro  ")).toBe("iPhone 16 Pro");
    expect(sanitizeDeviceName("A".repeat(60)).length).toBe(36);
  });

  it("formats sizes, speeds, ETAs, and MIME categories accurately", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1024)).toBe("1.00 KB");
    expect(formatBytes(4 * 1024 * 1024)).toBe("4.00 MB");
    expect(formatSpeed(10 * 1024 * 1024)).toBe("10.0 MB/s");
    expect(formatEta(null)).toBe("Calculating");
    expect(formatEta(0.4)).toBe("< 1s left");
    expect(formatEta(75)).toBe("1m 15s left");

    expect(classifyFileKind("image/heic", "IMG_001.heic")).toBe("image");
    expect(classifyFileKind("video/quicktime", "clip.mov")).toBe("video");
    expect(classifyFileKind("application/zip", "bundle.zip")).toBe("archive");
    expect(classifyFileKind("application/pdf", "spec.pdf")).toBe("document");
  });

  it("enforces conservative memory fallback limit on Safari", () => {
    expect(getSafeMemoryLimitBytes(true)).toBe(250 * 1024 * 1024);
    expect(getSafeMemoryLimitBytes(false)).toBe(1024 * 1024 * 1024);
  });

  it("formats elapsed transfer durations cleanly", () => {
    expect(formatDuration(0)).toBe("< 0.1s");
    expect(formatDuration(1500)).toBe("1.5s");
    expect(formatDuration(75_000)).toBe("1m 15s");
  });
});

describe("v1.2 Dual-plane adaptive transfer engine & speed telemetry", () => {
  it("selects BDP-aligned mobile watermarks without 4 MB Wi-Fi bufferbloat", () => {
    const ios = detectDeviceCapabilities(true, true);
    const desktop = detectDeviceCapabilities(false, false);

    expect(ios.initialHighWatermarkBytes).toBe(512 * 1024);
    expect(ios.maxHighWatermarkBytes).toBe(2 * 1024 * 1024);
    expect(ios.maxSafeChunkBytes).toBe(128 * 1024);
    expect(ios.dataChannelCount).toBe(2);

    expect(desktop.initialHighWatermarkBytes).toBe(1 * 1024 * 1024);
    expect(desktop.maxHighWatermarkBytes).toBe(4 * 1024 * 1024);
    expect(desktop.maxSafeChunkBytes).toBe(256 * 1024);
  });

  it("encodes and decodes 12-byte unordered chunk frames losslessly (including >4 GB offsets)", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 255, 128, 0, 42]);
    const bigOffset = 5 * 1024 * 1024 * 1024 + 12345; // > 4 GB offset
    const frame = encodeChunkFrame(3, bigOffset, payload);
    expect(frame.byteLength).toBe(CHUNK_HEADER_BYTES + payload.byteLength);

    const decoded = decodeChunkFrame(frame);
    expect(decoded).not.toBeNull();
    expect(decoded!.fileIndex).toBe(3);
    expect(decoded!.byteOffset).toBe(bigOffset);
    expect(Array.from(decoded!.payload)).toEqual(Array.from(payload));
  });

  it("reserves 12-byte header space inside negotiated SCTP maxMessageSize", () => {
    expect(resolveNegotiatedMaxPayload(262_144, 256 * 1024)).toBe(
      256 * 1024 - CHUNK_HEADER_BYTES
    );
    expect(resolveNegotiatedMaxPayload(262_144, 128 * 1024)).toBe(
      128 * 1024 - CHUNK_HEADER_BYTES
    );
    expect(resolveNegotiatedMaxPayload(65_536, 256 * 1024)).toBe(
      64 * 1024 - CHUNK_HEADER_BYTES
    );
  });

  it("NEVER falls into a 16 KB death-spiral during long backpressure waits", () => {
    const ios = detectDeviceCapabilities(true, true);
    const ctrl = new AdaptiveTransferController(ios, 262_144);
    const baseline = 64 * 1024 - CHUNK_HEADER_BYTES;
    expect(ctrl.currentChunkBytes).toBe(baseline);

    // Simulate repeated 2000ms buffer drains (the exact v1.1 regression condition)
    ctrl.recordBackpressureWait(2000);
    ctrl.recordBackpressureWait(2000);
    ctrl.recordBackpressureWait(2000);
    expect(ctrl.backpressurePauses).toBe(3);
    expect(ctrl.avgBackpressureWaitMs).toBe(2000);
    // Must stay at optimal 64 KB baseline instead of collapsing to 16 KB!
    expect(ctrl.currentChunkBytes).toBe(baseline);
  });

  it("probes 128 KB under low-RTT high throughput and rolls back cleanly if throughput drops", () => {
    const ios = detectDeviceCapabilities(true, true);
    const ctrl = new AdaptiveTransferController(ios, 262_144);
    const baseline64 = 64 * 1024 - CHUNK_HEADER_BYTES;
    const tier128 = 128 * 1024 - CHUNK_HEADER_BYTES;

    // Under high RTT (46 ms) or low throughput, stays stably at 64 KB
    ctrl.observeMetrics(1 * 1024 * 1024, 46, 1500);
    expect(ctrl.currentChunkBytes).toBe(baseline64);

    // Under healthy low RTT (12 ms) and >= 4 MB/s, probes 128 KB
    ctrl.observeMetrics(6 * 1024 * 1024, 12, 3000);
    expect(ctrl.currentChunkBytes).toBe(tier128);

    // If throughput drops > 10% after 2s probe, rolls back to 64 KB and locks
    ctrl.observeMetrics(4.5 * 1024 * 1024, 12, 5500);
    expect(ctrl.currentChunkBytes).toBe(baseline64);

    // Does not oscillate back up after locking
    ctrl.observeMetrics(8 * 1024 * 1024, 10, 7500);
    expect(ctrl.currentChunkBytes).toBe(baseline64);
  });

  it("tracks real-time, average, and peak transfer speeds accurately", () => {
    const tracker = new SpeedTracker(0, 500);
    const s1 = tracker.record(2 * 1024 * 1024, 500, 10 * 1024 * 1024);
    expect(Math.round(s1.averageBps / (1024 * 1024))).toBe(4);
    expect(Math.round(s1.realtimeBps / (1024 * 1024))).toBe(4);
    expect(Math.round(s1.peakBps / (1024 * 1024))).toBe(4);
    expect(s1.etaSeconds).toBeGreaterThan(1.5);

    const s2 = tracker.record(7 * 1024 * 1024, 1000, 10 * 1024 * 1024);
    expect(Math.round(s2.averageBps / (1024 * 1024))).toBe(7);
    expect(Math.round(s2.realtimeBps / (1024 * 1024))).toBe(10);
    expect(Math.round(s2.peakBps / (1024 * 1024))).toBe(10);
  });
});

describe("Diagnostic benchmark suite", () => {
  it("isolates ordered, single unordered, dual unordered, chunk sizes, buffer sizes, and yields", () => {
    expect(WEBRTC_BENCHMARK_MATRIX.length).toBe(9);
    const hasOrdered = WEBRTC_BENCHMARK_MATRIX.some((c) => c.ordered && c.channels === 1);
    const hasSingleUnordered = WEBRTC_BENCHMARK_MATRIX.some(
      (c) => !c.ordered && c.channels === 1
    );
    const hasDualUnordered = WEBRTC_BENCHMARK_MATRIX.some(
      (c) => !c.ordered && c.channels === 2
    );
    const chunkSizes = new Set(WEBRTC_BENCHMARK_MATRIX.map((c) => c.chunkBytes));
    const bufferSizes = new Set(WEBRTC_BENCHMARK_MATRIX.map((c) => c.highWatermarkBytes));
    const hasNoYield = WEBRTC_BENCHMARK_MATRIX.some((c) => !c.yieldPer256Kb);

    expect(hasOrdered).toBe(true);
    expect(hasSingleUnordered).toBe(true);
    expect(hasDualUnordered).toBe(true);
    expect(hasNoYield).toBe(true);
    expect(chunkSizes.has(16 * 1024)).toBe(true);
    expect(chunkSizes.has(64 * 1024)).toBe(true);
    expect(chunkSizes.has(128 * 1024)).toBe(true);
    expect(chunkSizes.has(256 * 1024)).toBe(true);
    expect(bufferSizes.has(256 * 1024)).toBe(true);
    expect(bufferSizes.has(1024 * 1024)).toBe(true);
    expect(bufferSizes.has(4 * 1024 * 1024)).toBe(true);
  });

  it("formats a complete copyable diagnostic report", () => {
    const state = {
      ...createIdleBenchmarkState(),
      phase: "completed" as const,
      role: "sender" as const,
      peerName: "iPhone 16 Pro Max",
      connectionMeta: {
        icePath: "Direct LAN (host ↔ host)",
        protocol: "UDP",
        sctpMaxMessageBytes: 262_144,
        initialRttMs: 14,
      },
      localResults: [
        {
          id: "sha256-worker",
          label: "SHA-256 (Web Worker StreamingSha256)",
          category: "hash" as const,
          bytes: 16 * 1024 * 1024,
          durationMs: 160,
          throughputBps: 100 * 1024 * 1024,
          opsCount: 8,
          status: "ok" as const,
        },
      ],
    };
    const report = formatBenchmarkReport(state, "iPhone XR (iPhone Safari)");
    expect(report).toContain("GhostDrop Diagnostic Benchmark Report");
    expect(report).toContain("Direct LAN (host ↔ host)");
    expect(report).toContain("SHA-256 (Web Worker StreamingSha256)");
  });
});
