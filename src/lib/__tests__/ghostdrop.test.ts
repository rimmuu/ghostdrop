import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import {
  AdaptiveTransferController,
  detectDeviceCapabilities,
  resolveNegotiatedMaxChunk,
  SpeedTracker,
} from "../adaptive";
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

describe("v1.1 Adaptive transfer engine & speed telemetry", () => {
  it("selects conservative iOS memory bounds and larger desktop windows", () => {
    const ios = detectDeviceCapabilities(true, true);
    const desktop = detectDeviceCapabilities(false, false);

    expect(ios.recommendedReadBlockBytes).toBe(2 * 1024 * 1024);
    expect(ios.recommendedWriteBatchBytes).toBe(2 * 1024 * 1024);
    expect(ios.recommendedHighWatermarkBytes).toBe(4 * 1024 * 1024);
    expect(ios.maxSafeChunkBytes).toBe(128 * 1024);

    expect(desktop.recommendedReadBlockBytes).toBe(4 * 1024 * 1024);
    expect(desktop.recommendedHighWatermarkBytes).toBe(8 * 1024 * 1024);
    expect(desktop.maxSafeChunkBytes).toBe(256 * 1024);
  });

  it("clamps negotiated chunk size safely below SCTP maxMessageSize", () => {
    expect(resolveNegotiatedMaxChunk(262_144, 256 * 1024)).toBe(128 * 1024);
    expect(resolveNegotiatedMaxChunk(270_000, 256 * 1024)).toBe(256 * 1024);
    expect(resolveNegotiatedMaxChunk(65_536, 256 * 1024)).toBe(32 * 1024);
    expect(resolveNegotiatedMaxChunk(undefined, 128 * 1024)).toBe(64 * 1024);
  });

  it("adapts chunk size up on fast throughput and down on sustained backpressure stalls", () => {
    const desktop = detectDeviceCapabilities(false, false);
    const ctrl = new AdaptiveTransferController(desktop, 300_000);
    expect(ctrl.currentChunkBytes).toBe(64 * 1024);

    // Ramp up to 128 KB then 256 KB
    ctrl.observeThroughput(4 * 1024 * 1024, 1000);
    expect(ctrl.currentChunkBytes).toBe(128 * 1024);
    ctrl.observeThroughput(16 * 1024 * 1024, 2000);
    expect(ctrl.currentChunkBytes).toBe(256 * 1024);

    // Step down if a backpressure drain takes > 600ms
    ctrl.recordBackpressureWait(850, 3100);
    expect(ctrl.currentChunkBytes).toBe(128 * 1024);
    expect(ctrl.backpressurePauses).toBe(1);
  });

  it("tracks real-time, average, and peak transfer speeds accurately", () => {
    const tracker = new SpeedTracker(0, 500);
    const s1 = tracker.record(2 * 1024 * 1024, 500, 10 * 1024 * 1024);
    expect(Math.round(s1.averageBps / (1024 * 1024))).toBe(4);
    expect(Math.round(s1.realtimeBps / (1024 * 1024))).toBe(4);
    expect(Math.round(s1.peakBps / (1024 * 1024))).toBe(4);
    expect(s1.etaSeconds).toBeGreaterThan(1.5);

    // Burst to 10 MB/s in next 500ms window
    const s2 = tracker.record(7 * 1024 * 1024, 1000, 10 * 1024 * 1024);
    expect(Math.round(s2.averageBps / (1024 * 1024))).toBe(7);
    expect(Math.round(s2.realtimeBps / (1024 * 1024))).toBe(10);
    expect(Math.round(s2.peakBps / (1024 * 1024))).toBe(10);
  });
});
