import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { deriveSafetyCode, sha256HexSync, StreamingSha256 } from "../sha256";
import { sanitizeDeviceName } from "../device";
import { classifyFileKind, formatBytes, formatEta, formatSpeed } from "../format";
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
});
