import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import {
  AdaptiveTransferController,
  CHUNK_HEADER_BYTES,
  classifyPeerPair,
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
import {
  buildBridgeSignalingUrl,
  extractGlobalIpv6Prefix64,
  isPrivateOrLocalAddress,
  isPublicUnicastIpv4,
  parseIceCandidateLine,
} from "../signaling";
import { classifyIcePairLocality, chooseConnectionTiers } from "../webrtc";
import { deduplicateDiscoveredPeers } from "../useGhostDrop";
import {
  buildStreamingZipBlob,
  crc32Bytes,
  deduplicateZipEntryName,
  sanitizeZipEntryName,
} from "../zip";
import {
  buildZipArchiveFileName,
  inferAccurateMimeType,
  isPhotoLibraryEligible,
} from "../batchSave";
import type { PeerDevice } from "../types";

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

describe("v1.3 Benchmark-driven adaptive engine & v1.2 fallback", () => {
  it("classifies Safari/WebKit peer pairs accurately across iOS and desktop", () => {
    expect(classifyPeerPair(true, { os: "iPhone", browser: "Safari" })).toBe("safari-safari");
    expect(classifyPeerPair(true, { os: "iPhone", browser: "Chrome" })).toBe("safari-safari");
    expect(classifyPeerPair(true, { os: "Mac", browser: "Chrome" })).toBe("safari-mixed");
    expect(classifyPeerPair(false, { os: "iPhone", browser: "Safari" })).toBe("safari-mixed");
    expect(classifyPeerPair(false, { os: "Mac", browser: "Chrome" })).toBe("non-safari");
  });

  it("prioritizes 1x ordered, 16 KB chunks, and 256 KB buffer for Safari-to-Safari", () => {
    const ios = detectDeviceCapabilities(true, true);
    const ctrl = new AdaptiveTransferController(ios, 262_144, "v1.3-adaptive", "safari-safari");

    expect(ctrl.orderedData).toBe(true);
    expect(ctrl.dataChannelCount).toBe(1);
    expect(ctrl.currentChunkBytes + CHUNK_HEADER_BYTES).toBe(16 * 1024);
    expect(ctrl.highWatermarkBytes).toBe(256 * 1024);
    expect(ctrl.lowThresholdBytes).toBe(128 * 1024);

    // Must remain conservatively locked at 16 KB / 256 KB regardless of transient bursts
    ctrl.observeMeasuredThroughput(5 * 1024 * 1024, 5 * 1024 * 1024, 10, 2000);
    expect(ctrl.currentChunkBytes + CHUNK_HEADER_BYTES).toBe(16 * 1024);
    expect(ctrl.highWatermarkBytes).toBe(256 * 1024);
  });

  it("adapts Safari-mixed pairs strictly from measured receiver throughput with rollback", () => {
    const desktop = detectDeviceCapabilities(false, false);
    const ctrl = new AdaptiveTransferController(desktop, 262_144, "v1.3-adaptive", "safari-mixed");

    expect(ctrl.orderedData).toBe(true);
    expect(ctrl.dataChannelCount).toBe(1);
    expect(ctrl.currentChunkBytes + CHUNK_HEADER_BYTES).toBe(16 * 1024);
    expect(ctrl.highWatermarkBytes).toBe(256 * 1024);

    // Without measured receiver telemetry, never assumes or steps up
    ctrl.observeMeasuredThroughput(null, 20 * 1024 * 1024, 5, 1500);
    expect(ctrl.currentChunkBytes + CHUNK_HEADER_BYTES).toBe(16 * 1024);

    // At measured receiver 1.6 MB/s (real iPhone<->Mac baseline), stays at 16 KB / 256 KB
    ctrl.observeMeasuredThroughput(1.6 * 1024 * 1024, 1.6 * 1024 * 1024, 15, 3000);
    expect(ctrl.currentChunkBytes + CHUNK_HEADER_BYTES).toBe(16 * 1024);

    // Only probes 32 KB / 512 KB if measured receiver >= 2.5 MB/s and RTT <= 20 ms
    ctrl.observeMeasuredThroughput(3.0 * 1024 * 1024, 3.0 * 1024 * 1024, 12, 4500);
    expect(ctrl.currentChunkBytes + CHUNK_HEADER_BYTES).toBe(32 * 1024);
    expect(ctrl.highWatermarkBytes).toBe(512 * 1024);

    // If measured receiver throughput fails to improve by >= 10%, reverts to 16 KB / 256 KB and locks
    ctrl.observeMeasuredThroughput(3.1 * 1024 * 1024, 3.1 * 1024 * 1024, 12, 7000);
    expect(ctrl.currentChunkBytes + CHUNK_HEADER_BYTES).toBe(16 * 1024);
    expect(ctrl.highWatermarkBytes).toBe(256 * 1024);
  });

  it("adapts non-Safari pairs down on slow links and up on fast links using receiver throughput", () => {
    const desktop = detectDeviceCapabilities(false, false);

    // Slow Wi-Fi link (< 2 MB/s measured at receiver) steps down from 64 KB -> 16 KB / 256 KB
    const slowCtrl = new AdaptiveTransferController(desktop, 262_144, "v1.3-adaptive", "non-safari");
    expect(slowCtrl.orderedData).toBe(true);
    expect(slowCtrl.currentChunkBytes + CHUNK_HEADER_BYTES).toBe(64 * 1024);
    slowCtrl.observeMeasuredThroughput(1.2 * 1024 * 1024, 1.2 * 1024 * 1024, 25, 2000);
    expect(slowCtrl.currentChunkBytes + CHUNK_HEADER_BYTES).toBe(16 * 1024);
    expect(slowCtrl.highWatermarkBytes).toBe(256 * 1024);

    // Fast LAN link (>= 8 MB/s, RTT <= 15 ms) probes up to 128 KB / 1 MB
    const fastCtrl = new AdaptiveTransferController(desktop, 262_144, "v1.3-adaptive", "non-safari");
    fastCtrl.observeMeasuredThroughput(15 * 1024 * 1024, 15 * 1024 * 1024, 4, 2000);
    expect(fastCtrl.currentChunkBytes + CHUNK_HEADER_BYTES).toBe(128 * 1024);
    expect(fastCtrl.highWatermarkBytes).toBe(1 * 1024 * 1024);
  });

  it("preserves exact v1.2 fallback profile (2x unordered, 64 KB baseline, no 16 KB spiral)", () => {
    const ios = detectDeviceCapabilities(true, true);
    const ctrl = new AdaptiveTransferController(ios, 262_144, "v1.2-fallback", "safari-safari");
    const baseline = 64 * 1024 - CHUNK_HEADER_BYTES;

    expect(ctrl.orderedData).toBe(false);
    expect(ctrl.dataChannelCount).toBe(2);
    expect(ctrl.currentChunkBytes).toBe(baseline);
    expect(ctrl.highWatermarkBytes).toBe(512 * 1024);

    ctrl.recordBackpressureWait(2000);
    ctrl.recordBackpressureWait(2000);
    expect(ctrl.backpressurePauses).toBe(2);
    expect(ctrl.avgBackpressureWaitMs).toBe(2000);
    expect(ctrl.currentChunkBytes).toBe(baseline);
  });

  it("encodes and decodes 12-byte chunk frames losslessly (including >4 GB offsets)", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 255, 128, 0, 42]);
    const bigOffset = 5 * 1024 * 1024 * 1024 + 12345;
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

  it("tracks real-time, average, and peak transfer speeds accurately (including fast <400ms transfers)", () => {
    const fastTracker = new SpeedTracker(0, 500);
    const fastDone = fastTracker.record(1 * 1024 * 1024, 100, 1 * 1024 * 1024);
    expect(fastDone.peakBps).toBeGreaterThan(0);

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

describe("v1.4 Universal Hotspot discovery, symmetric ICE locality & deduplication", () => {
  it("classifies symmetric host-only hotspot ICE pairs (host<->prflx, prflx<->host, prflx<->prflx) as verified local", () => {
    expect(
      classifyIcePairLocality({ localType: "host", remoteType: "host", hostOnlyProbe: true })
        .isHostLan
    ).toBe(true);
    expect(
      classifyIcePairLocality({ localType: "host", remoteType: "prflx", hostOnlyProbe: true })
        .isHostLan
    ).toBe(true);
    expect(
      classifyIcePairLocality({ localType: "prflx", remoteType: "host", hostOnlyProbe: true })
        .isHostLan
    ).toBe(true);
    expect(
      classifyIcePairLocality({ localType: "prflx", remoteType: "prflx", hostOnlyProbe: true })
        .isHostLan
    ).toBe(true);
    expect(
      classifyIcePairLocality({ localType: "relay", remoteType: "host", hostOnlyProbe: true })
        .isHostLan
    ).toBe(false);
  });

  it("never promotes STUN-only public NAT pairs to verified local LAN, while allowing proven private-subnet pairs", () => {
    // Public srflx <-> srflx on STUN probe must remain NAT direct (unverified under Strict Wi-Fi)
    const publicNat = classifyIcePairLocality({
      localType: "srflx",
      remoteType: "srflx",
      localAddress: "203.0.113.10",
      remoteAddress: "203.0.113.10",
      hostOnlyProbe: false,
    });
    expect(publicNat.isHostLan).toBe(false);
    expect(publicNat.isDirectNat).toBe(true);

    // Public remote prflx during STUN probe must NOT falsely verify as LAN
    const publicPrflx = classifyIcePairLocality({
      localType: "host",
      remoteType: "prflx",
      localAddress: "172.20.10.2",
      remoteAddress: "198.51.100.7",
      hostOnlyProbe: false,
    });
    expect(publicPrflx.isHostLan).toBe(false);
    expect(publicPrflx.isDirectNat).toBe(true);

    // Private hotspot subnet (iOS 172.20.10.x / Windows 192.168.137.x) prflx <-> host IS proven local
    const privateHotspot = classifyIcePairLocality({
      localType: "prflx",
      remoteType: "host",
      localAddress: "172.20.10.1",
      remoteAddress: "172.20.10.2",
      hostOnlyProbe: false,
    });
    expect(privateHotspot.isHostLan).toBe(true);
    expect(privateHotspot.isDirectNat).toBe(false);
  });

  it("parses ICE candidate lines, builds stealth bridge URLs, and classifies private vs public addresses", () => {
    const mdns = parseIceCandidateLine(
      "candidate:1 1 udp 2122260223 a1b2c3d4-0000-4000-8000-abcdef123456.local 51234 typ host"
    );
    expect(mdns).toEqual({
      address: "a1b2c3d4-0000-4000-8000-abcdef123456.local",
      type: "host",
    });
    expect(isPrivateOrLocalAddress(mdns!.address)).toBe(true);
    expect(isPrivateOrLocalAddress("172.20.10.2")).toBe(true);
    expect(isPrivateOrLocalAddress("192.168.137.1")).toBe(true);
    expect(isPrivateOrLocalAddress("203.0.113.42")).toBe(false);

    expect(isPublicUnicastIpv4("203.0.113.42")).toBe(true);
    expect(isPublicUnicastIpv4("172.20.10.1")).toBe(false);
    expect(extractGlobalIpv6Prefix64("2404:c0:3450:2::99")).toBe("2404:00c0:3450:0002");
    expect(extractGlobalIpv6Prefix64("fe80::1")).toBeNull();

    expect(buildBridgeSignalingUrl("wss://signal.example/ws", "v6-56")).toBe(
      "wss://signal.example/ws?bridge=v6-56"
    );
    expect(
      buildBridgeSignalingUrl("wss://signal.example/ws", "v4-dualstack", { ip: "203.0.113.42" })
    ).toBe("wss://signal.example/ws?bridge=v4&ip=203.0.113.42");
    expect(
      buildBridgeSignalingUrl("wss://signal.example/ws", "v6-dualstack", {
        prefix: "2404:00c0:3450:0001",
      })
    ).toBe("wss://signal.example/ws?bridge=v6&prefix=2404%3A00c0%3A3450%3A0001");
  });

  it("deduplicates peers discovered across primary and stealth bridges and ignores self-loops", () => {
    const basePeer: PeerDevice = {
      id: "primary-1",
      instanceId: "peer-instance-aaa",
      name: "iPhone 16",
      os: "iOS",
      browser: "Safari",
      formFactor: "phone",
      lanStatus: "unverified",
      discoveredVia: "primary",
    };
    const verifiedBridgePeer: PeerDevice = {
      ...basePeer,
      id: "bridge-1",
      lanStatus: "verified",
      discoveredVia: "v6-56",
    };
    const selfEcho: PeerDevice = {
      ...basePeer,
      id: "bridge-self",
      instanceId: "local-instance-self",
      name: "MacBook Pro",
      lanStatus: "verified",
      discoveredVia: "v6-56",
    };

    const merged = deduplicateDiscoveredPeers(
      [basePeer],
      [verifiedBridgePeer, selfEcho],
      "local-instance-self"
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].id).toBe("bridge-1");
    expect(merged[0].lanStatus).toBe("verified");
  });
});

describe("v1.4.1 Hotspot 3-tier link reuse & Universal Batch Save", () => {
  it("selects 3-tier connection priority cleanly (reused local -> fresh host-only -> STUN direct)", () => {
    expect(chooseConnectionTiers(true, true)).toEqual([
      "reused-local",
      "fresh-host-only",
      "fresh-stun-direct",
    ]);
    expect(chooseConnectionTiers(true, false)).toEqual([
      "fresh-host-only",
      "fresh-stun-direct",
    ]);
    expect(chooseConnectionTiers(false, false)).toEqual(["fresh-stun-direct"]);
  });

  it("computes standard IEEE CRC-32 and sanitizes/deduplicates ZIP entry filenames safely", () => {
    const vector = new TextEncoder().encode("123456789");
    expect(crc32Bytes(vector)).toBe(0xcbf43926);

    expect(sanitizeZipEntryName("../../secret/IMG_001.HEIC")).toBe("secret_IMG_001.HEIC");
    const used = new Set<string>();
    expect(deduplicateZipEntryName("IMG_001.HEIC", used)).toBe("IMG_001.HEIC");
    expect(deduplicateZipEntryName("IMG_001.HEIC", used)).toBe("IMG_001 (1).HEIC");
    expect(deduplicateZipEntryName("img_001.heic", used)).toBe("img_001 (2).heic");
  });

  it("builds a valid PKZIP Store archive preserving exact bytes, UTF-8 names, and CRC-32", async () => {
    const payloadA = crypto.randomBytes(128 * 1024 + 37);
    const payloadB = new TextEncoder().encode("GhostDrop UTF-8 archive test — Bali 2026");

    const zipBlob = await buildStreamingZipBlob([
      { name: "IMG_1001.HEIC", file: new Blob([payloadA]), lastModified: 1735689600000 },
      { name: "IMG_1001.HEIC", file: new Blob([payloadB]), lastModified: 1735689600000 },
    ]);

    const buf = new Uint8Array(await zipBlob.arrayBuffer());
    const view = new DataView(buf.buffer);

    // Entry 1 local header
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint16(6, true)).toBe(0x0800); // UTF-8 flag
    expect(view.getUint16(8, true)).toBe(0); // Store (Method 0)
    expect(view.getUint32(14, true)).toBe(crc32Bytes(payloadA));
    expect(view.getUint32(18, true)).toBe(payloadA.byteLength);
    const name1Len = view.getUint16(26, true);
    const name1 = new TextDecoder().decode(buf.subarray(30, 30 + name1Len));
    expect(name1).toBe("IMG_1001.HEIC");
    const data1Start = 30 + name1Len;
    const data1 = buf.subarray(data1Start, data1Start + payloadA.byteLength);
    expect(Buffer.compare(Buffer.from(data1), payloadA)).toBe(0);

    // Entry 2 local header (deduplicated filename)
    const entry2Off = data1Start + payloadA.byteLength;
    expect(view.getUint32(entry2Off, true)).toBe(0x04034b50);
    expect(view.getUint32(entry2Off + 14, true)).toBe(crc32Bytes(payloadB));
    const name2Len = view.getUint16(entry2Off + 26, true);
    const name2 = new TextDecoder().decode(
      buf.subarray(entry2Off + 30, entry2Off + 30 + name2Len)
    );
    expect(name2).toBe("IMG_1001 (1).HEIC");

    // End of Central Directory signature at tail - 22
    const eocdOff = buf.byteLength - 22;
    expect(view.getUint32(eocdOff, true)).toBe(0x06054b50);
    expect(view.getUint16(eocdOff + 10, true)).toBe(2);
  });

  it("infers accurate media MIME types and identifies Photos-eligible items honestly", () => {
    expect(inferAccurateMimeType("IMG_2026.HEIC", "application/octet-stream")).toBe("image/heic");
    expect(inferAccurateMimeType("clip.MOV", "")).toBe("video/quicktime");
    expect(inferAccurateMimeType("photo.jpg", "image/jpeg")).toBe("image/jpeg");

    expect(isPhotoLibraryEligible({ name: "IMG_2026.HEIC", mimeType: "application/octet-stream" })).toBe(true);
    expect(isPhotoLibraryEligible({ name: "clip.MOV", mimeType: "" })).toBe(true);
    expect(isPhotoLibraryEligible({ name: "report.pdf", mimeType: "application/pdf" })).toBe(false);
    expect(isPhotoLibraryEligible({ name: "movie.mkv", mimeType: "video/x-matroska" })).toBe(false);
    expect(buildZipArchiveFileName(new Date(2026, 11, 17, 19, 45))).toBe(
      "GhostDrop-20261217-1945.zip"
    );
  });
});
