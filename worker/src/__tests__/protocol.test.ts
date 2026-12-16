import { describe, expect, it } from "vitest";
import {
  MAX_SIGNAL_BYTES,
  normalizeNetworkBucket,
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
});

describe("Network bucket normalization", () => {
  it("groups loopback and RFC1918 local Wi-Fi addresses into local-dev-lan", () => {
    expect(normalizeNetworkBucket("127.0.0.1")).toEqual({
      bucketInput: "local-dev-lan",
      roomScope: "local-dev",
    });
    expect(normalizeNetworkBucket("192.168.1.10")).toEqual({
      bucketInput: "local-dev-lan",
      roomScope: "local-dev",
    });
    expect(normalizeNetworkBucket("::ffff:192.168.1.42")).toEqual({
      bucketInput: "local-dev-lan",
      roomScope: "local-dev",
    });
  });

  it("groups public IPv6 devices by /64 LAN prefix and keeps distinct public IPv4 isolated", () => {
    const a = normalizeNetworkBucket("2001:db8:abcd:12::1001");
    const b = normalizeNetworkBucket("2001:db8:abcd:12:cafe:babe:1234:5678");
    const c = normalizeNetworkBucket("2001:db8:abcd:99::1");
    expect(a.bucketInput).toBe(b.bucketInput);
    expect(a.bucketInput).not.toBe(c.bucketInput);

    expect(normalizeNetworkBucket("203.0.113.10").bucketInput).not.toBe(
      normalizeNetworkBucket("203.0.113.11").bucketInput
    );
  });
});
