import { describe, expect, it } from "vitest";
import {
  isPublicUnicastIpv4,
  MAX_SIGNAL_BYTES,
  normalizeNetworkBucket,
  normalizePublicIpv6Prefix56,
  normalizePublicIpv6Prefix64,
  resolveBridgeBucket,
  validateClientMessage,
  validateDeviceMeta,
} from "../protocol";

describe("Signaling protocol security validation", () => {
  it("validates well-formed announce messages and strips control characters", () => {
    const result = validateClientMessage(
      JSON.stringify({
        type: "announce",
        device: {
          name: "  MacBook\u0007 Pro  ",
          os: "Mac",
          browser: "Safari",
          formFactor: "laptop",
        },
      })
    );
    expect(result).toEqual({
      type: "announce",
      device: {
        name: "MacBook Pro",
        os: "Mac",
        browser: "Safari",
        formFactor: "laptop",
      },
    });
  });

  it("rejects invalid form factors and empty device names", () => {
    expect(
      validateDeviceMeta({ name: "   ", os: "Mac", browser: "Chrome", formFactor: "laptop" })
    ).toBeNull();
    expect(
      validateDeviceMeta({ name: "Phone", os: "iOS", browser: "Safari", formFactor: "toaster" })
    ).toBeNull();
  });

  it("rejects oversized payloads (> 32 KB) to prevent file relay abuse", () => {
    const giant = JSON.stringify({
      type: "signal",
      to: "peer-2",
      channel: "transfer",
      sessionId: "s-1",
      payload: { kind: "sdp", sdpType: "offer", sdp: "v=0\r\n" + "a".repeat(MAX_SIGNAL_BYTES) },
    });
    expect(validateClientMessage(giant)).toBeNull();
  });

  it("rejects malformed SDP lacking v=0 header and unknown channels", () => {
    expect(
      validateClientMessage(
        JSON.stringify({
          type: "signal",
          to: "peer-2",
          channel: "transfer",
          sessionId: "s-1",
          payload: { kind: "sdp", sdpType: "offer", sdp: "not-a-valid-sdp" },
        })
      )
    ).toBeNull();

    expect(
      validateClientMessage(
        JSON.stringify({
          type: "signal",
          to: "peer-2",
          channel: "arbitrary-data",
          sessionId: "s-1",
          payload: { kind: "hangup" },
        })
      )
    ).toBeNull();
  });

  it("accepts valid SDP offer and ICE candidate envelopes", () => {
    const sdpMsg = validateClientMessage(
      JSON.stringify({
        type: "signal",
        to: "peer-b",
        channel: "lan-probe",
        sessionId: "lan-123",
        payload: { kind: "sdp", sdpType: "offer", sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n" },
      })
    );
    expect(sdpMsg?.type).toBe("signal");

    const iceMsg = validateClientMessage(
      JSON.stringify({
        type: "signal",
        to: "peer-b",
        channel: "transfer",
        sessionId: "tr-1",
        payload: {
          kind: "ice",
          candidate: "candidate:1 1 UDP 2122252543 abc.local 54321 typ host",
          sdpMid: "0",
          sdpMLineIndex: 0,
        },
      })
    );
    expect(iceMsg?.type).toBe("signal");
  });

  it("validates probe-verified envelopes and optional device instanceId safely", () => {
    expect(
      validateClientMessage(JSON.stringify({ type: "probe-verified", peerId: "peer-123" }))
    ).toEqual({
      type: "probe-verified",
      peerId: "peer-123",
    });

    expect(validateClientMessage(JSON.stringify({ type: "probe-verified", peerId: "   " }))).toBeNull();

    const withInstance = validateDeviceMeta({
      name: "iPhone",
      os: "iOS",
      browser: "Safari",
      formFactor: "phone",
      instanceId: "inst_abcd1234efgh",
    });
    expect(withInstance?.instanceId).toBe("inst_abcd1234efgh");

    // Invalid characters in instanceId are stripped rather than reflected
    const withBadInstance = validateDeviceMeta({
      name: "iPhone",
      os: "iOS",
      browser: "Safari",
      formFactor: "phone",
      instanceId: "bad value!@#",
    });
    expect(withBadInstance?.instanceId).toBeUndefined();
  });
});

describe("Network bucket normalization & v1.4 hotspot stealth bridges", () => {
  it("groups loopback and RFC1918 local Wi-Fi addresses into local-dev-lan", () => {
    expect(normalizeNetworkBucket("127.0.0.1")).toEqual({
      bucketInput: "local-dev-lan",
      roomScope: "local-dev",
      ipFamily: "local",
    });
    expect(normalizeNetworkBucket("192.168.1.10")).toEqual({
      bucketInput: "local-dev-lan",
      roomScope: "local-dev",
      ipFamily: "local",
    });
    expect(normalizeNetworkBucket("::ffff:192.168.1.42")).toEqual({
      bucketInput: "local-dev-lan",
      roomScope: "local-dev",
      ipFamily: "local",
    });
  });

  it("groups public IPv6 devices by /64 LAN prefix and keeps distinct public IPv4 isolated", () => {
    const a = normalizeNetworkBucket("2001:db8:abcd:12::1001");
    const b = normalizeNetworkBucket("2001:db8:abcd:12:cafe:babe:1234:5678");
    const c = normalizeNetworkBucket("2001:db8:abcd:99::1");
    expect(a.bucketInput).toBe(b.bucketInput);
    expect(a.bucketInput).not.toBe(c.bucketInput);
    expect(a.ipFamily).toBe("v6");

    const v4a = normalizeNetworkBucket("203.0.113.10");
    const v4b = normalizeNetworkBucket("203.0.113.11");
    expect(v4a.bucketInput).not.toBe(v4b.bucketInput);
    expect(v4a.ipFamily).toBe("v4");
  });

  it("validates public unicast IPv4 and global unicast IPv6 /64 and /56 prefixes strictly", () => {
    expect(isPublicUnicastIpv4("203.0.113.42")).toBe(true);
    expect(isPublicUnicastIpv4("192.168.137.1")).toBe(false);
    expect(isPublicUnicastIpv4("172.20.10.1")).toBe(false);
    expect(isPublicUnicastIpv4("10.0.0.1")).toBe(false);
    expect(isPublicUnicastIpv4("100.64.0.1")).toBe(false);
    expect(isPublicUnicastIpv4("127.0.0.1")).toBe(false);
    expect(isPublicUnicastIpv4("224.0.0.251")).toBe(false);

    // Sibling LTE/5G hotspot /64 delegations inside the same /56 match on /56
    const host56 = normalizePublicIpv6Prefix56("2404:c0:3450:0001::100");
    const client56 = normalizePublicIpv6Prefix56("2404:c0:3450:0002::200");
    const other56 = normalizePublicIpv6Prefix56("2404:c0:3450:0101::100");
    expect(host56).toBe("2404:00c0:3450:00");
    expect(host56).toBe(client56);
    expect(host56).not.toBe(other56);

    // Reject link-local, ULA, and loopback IPv6
    expect(normalizePublicIpv6Prefix64("fe80::1")).toBeNull();
    expect(normalizePublicIpv6Prefix64("fd12:3456:789a::1")).toBeNull();
    expect(normalizePublicIpv6Prefix64("::1")).toBeNull();
  });

  it("resolves stealth dual-stack and IPv6 /56 hotspot bridges while rejecting invalid cross-family hints", () => {
    // IPv6 host bridging to IPv4 hotspot client's room
    const v4Bridge = resolveBridgeBucket(
      "2404:c0:3450:0001::10",
      "v4",
      "203.0.113.42",
      null
    );
    expect(v4Bridge).toEqual({
      ok: true,
      bucketInput: "v4:203.0.113.42",
      roomScope: "network-bucket",
      ipFamily: "v6",
      trust: "stealth",
      bridgeKind: "v4-dualstack",
    });

    // IPv6 host joining server-derived /56 sibling hotspot room
    const v656Bridge = resolveBridgeBucket("2404:c0:3450:0001::10", "v6-56", null, null);
    expect(v656Bridge).toEqual({
      ok: true,
      bucketInput: "v6-56:2404:00c0:3450:00",
      roomScope: "network-bucket",
      ipFamily: "v6",
      trust: "stealth",
      bridgeKind: "v6-56",
    });

    // IPv4 client bridging to IPv6 host's /64 room
    const v6Bridge = resolveBridgeBucket("203.0.113.42", "v6", null, "2404:c0:3450:1");
    expect(v6Bridge).toEqual({
      ok: true,
      bucketInput: "v6:2404:00c0:3450:0001",
      roomScope: "network-bucket",
      ipFamily: "v4",
      trust: "stealth",
      bridgeKind: "v6-dualstack",
    });

    // Reject spoofing private IPv4, same-family bridge, or bridge in local-dev
    expect(resolveBridgeBucket("2404:c0:3450:1::1", "v4", "192.168.137.1", null).ok).toBe(false);
    expect(resolveBridgeBucket("203.0.113.42", "v4", "198.51.100.9", null).ok).toBe(false);
    expect(resolveBridgeBucket("203.0.113.42", "v6-56", null, null).ok).toBe(false);
    expect(resolveBridgeBucket("127.0.0.1", "v6-56", null, null).ok).toBe(false);
  });
});
