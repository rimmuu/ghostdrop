export type DeviceFormFactor = "phone" | "tablet" | "laptop" | "desktop";
export type ClientTrustLevel = "primary" | "stealth";
export type BridgeKind = "primary" | "v6-56" | "v4-dualstack" | "v6-dualstack";
export type ClientIpFamily = "v4" | "v6" | "local";

export interface WireDeviceMeta {
  name: string;
  os: string;
  browser: string;
  formFactor: DeviceFormFactor;
  instanceId?: string;
}

export interface WirePeer extends WireDeviceMeta {
  id: string;
}

export type SignalPayload =
  | { kind: "sdp"; sdpType: "offer" | "answer"; sdp: string }
  | {
      kind: "ice";
      candidate: string;
      sdpMid: string | null;
      sdpMLineIndex: number | null;
    }
  | { kind: "hangup"; reason?: string };

export type ValidatedClientMessage =
  | { type: "announce"; device: WireDeviceMeta }
  | { type: "probe-verified"; peerId: string }
  | {
      type: "signal";
      to: string;
      channel: "lan-probe" | "transfer";
      sessionId: string;
      payload: SignalPayload;
    };

export const MAX_SIGNAL_BYTES = 32 * 1024; // 32 KB hard cap — prevents file upload via signaling
const VALID_FORM_FACTORS = new Set<DeviceFormFactor>(["phone", "tablet", "laptop", "desktop"]);
const VALID_CHANNELS = new Set(["lan-probe", "transfer"]);

function cleanString(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function validateDeviceMeta(input: unknown): WireDeviceMeta | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  const name = cleanString(obj.name, 36);
  const os = cleanString(obj.os, 24) || "Device";
  const browser = cleanString(obj.browser, 24) || "Browser";
  const formFactor = obj.formFactor as DeviceFormFactor;
  const rawInstanceId = cleanString(obj.instanceId, 48);
  const instanceId =
    rawInstanceId && /^[a-zA-Z0-9_-]{8,48}$/.test(rawInstanceId) ? rawInstanceId : undefined;

  if (!name || !VALID_FORM_FACTORS.has(formFactor)) return null;
  return instanceId ? { name, os, browser, formFactor, instanceId } : { name, os, browser, formFactor };
}

export function validateClientMessage(raw: string): ValidatedClientMessage | null {
  if (raw.length > MAX_SIGNAL_BYTES) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;

  if (obj.type === "announce") {
    const device = validateDeviceMeta(obj.device);
    if (!device) return null;
    return { type: "announce", device };
  }

  if (obj.type === "probe-verified") {
    const peerId = cleanString(obj.peerId, 64);
    if (!peerId) return null;
    return { type: "probe-verified", peerId };
  }

  if (obj.type === "signal") {
    const to = cleanString(obj.to, 64);
    const channel = obj.channel;
    const sessionId = cleanString(obj.sessionId, 80);
    if (!to || typeof channel !== "string" || !VALID_CHANNELS.has(channel) || !sessionId) {
      return null;
    }

    const payload = obj.payload;
    if (!payload || typeof payload !== "object") return null;
    const p = payload as Record<string, unknown>;

    if (p.kind === "sdp") {
      if ((p.sdpType !== "offer" && p.sdpType !== "answer") || typeof p.sdp !== "string") {
        return null;
      }
      if (p.sdp.length === 0 || p.sdp.length > 24 * 1024) return null;
      // Basic SDP envelope sanity check
      if (!p.sdp.includes("v=0")) return null;
      return {
        type: "signal",
        to,
        channel: channel as "lan-probe" | "transfer",
        sessionId,
        payload: { kind: "sdp", sdpType: p.sdpType, sdp: p.sdp },
      };
    }

    if (p.kind === "ice") {
      if (typeof p.candidate !== "string" || p.candidate.length > 2048) return null;
      const sdpMid = p.sdpMid === null || typeof p.sdpMid === "string" ? p.sdpMid : null;
      const sdpMLineIndex =
        p.sdpMLineIndex === null || typeof p.sdpMLineIndex === "number"
          ? p.sdpMLineIndex
          : null;
      return {
        type: "signal",
        to,
        channel: channel as "lan-probe" | "transfer",
        sessionId,
        payload: {
          kind: "ice",
          candidate: p.candidate,
          sdpMid,
          sdpMLineIndex,
        },
      };
    }

    if (p.kind === "hangup") {
      const reason = typeof p.reason === "string" ? cleanString(p.reason, 48) : undefined;
      return {
        type: "signal",
        to,
        channel: channel as "lan-probe" | "transfer",
        sessionId,
        payload: { kind: "hangup", reason },
      };
    }
  }

  return null;
}

export function isPublicUnicastIpv4(raw: string): boolean {
  const cleaned = raw.trim().toLowerCase();
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(cleaned);
  if (!match) return false;
  const octets = match.slice(1).map((n) => Number(n));
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT shared space
  if (a === 169 && b === 254) return false; // Link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // RFC1918
  if (a === 192 && b === 168) return false; // RFC1918
  if (a >= 224) return false; // Multicast / reserved
  return true;
}

export function normalizePublicIpv6Prefix64(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || !cleaned.includes(":") || cleaned.includes(".")) return null;
  if (!/^[0-9a-f:]+$/.test(cleaned)) return null;
  if ((cleaned.match(/::/g) || []).length > 1) return null;

  const full = expandIpv6Hextets(cleaned);
  if (!full) return null;
  const firstHextet = parseInt(full[0], 16);
  // Global unicast IPv6 strictly lives in 2000::/3 (0x2000..0x3fff)
  if (!Number.isFinite(firstHextet) || firstHextet < 0x2000 || firstHextet > 0x3fff) {
    return null;
  }
  return full.slice(0, 4).join(":");
}

export function normalizePublicIpv6Prefix56(raw: string): string | null {
  const prefix64 = normalizePublicIpv6Prefix64(raw);
  if (!prefix64) return null;
  const parts = prefix64.split(":");
  if (parts.length !== 4) return null;
  // First 56 bits = first 3 hextets (48 bits) + upper 8 bits of 4th hextet
  return `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3].slice(0, 2)}`;
}

export function normalizeNetworkBucket(rawIp: string | null): {
  bucketInput: string;
  roomScope: "local-dev" | "network-bucket";
  ipFamily: ClientIpFamily;
} {
  const ip = (rawIp || "").trim().toLowerCase();
  if (!ip) {
    return { bucketInput: "local-dev-lan", roomScope: "local-dev", ipFamily: "local" };
  }

  // Strip IPv4-mapped IPv6 prefix
  const cleaned = ip.startsWith("::ffff:") ? ip.slice(7) : ip;

  // Group RFC1918 / loopback / link-local addresses together in local development so
  // localhost + local Wi-Fi devices discover each other seamlessly during development.
  if (
    cleaned === "127.0.0.1" ||
    cleaned === "::1" ||
    cleaned.startsWith("192.168.") ||
    cleaned.startsWith("10.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(cleaned) ||
    cleaned.startsWith("fe80:") ||
    cleaned.startsWith("fc") ||
    cleaned.startsWith("fd")
  ) {
    return { bucketInput: "local-dev-lan", roomScope: "local-dev", ipFamily: "local" };
  }

  // IPv6 public address: group by /64 LAN prefix (first 4 hextets) so SLAAC devices on one router match
  if (cleaned.includes(":")) {
    const expanded = expandIpv6Prefix64(cleaned);
    return { bucketInput: `v6:${expanded}`, roomScope: "network-bucket", ipFamily: "v6" };
  }

  // Public IPv4 address
  return { bucketInput: `v4:${cleaned}`, roomScope: "network-bucket", ipFamily: "v4" };
}

export function resolveBridgeBucket(
  rawClientIp: string | null,
  bridgeParam: string | null,
  hintIp: string | null,
  hintPrefix: string | null
): {
  ok: true;
  bucketInput: string;
  roomScope: "local-dev" | "network-bucket";
  ipFamily: ClientIpFamily;
  trust: ClientTrustLevel;
  bridgeKind: BridgeKind;
} | {
  ok: false;
  status: number;
  reason: string;
} {
  const primary = normalizeNetworkBucket(rawClientIp);

  if (!bridgeParam) {
    return {
      ok: true,
      bucketInput: primary.bucketInput,
      roomScope: primary.roomScope,
      ipFamily: primary.ipFamily,
      trust: "primary",
      bridgeKind: "primary",
    };
  }

  if (primary.roomScope === "local-dev") {
    return {
      ok: false,
      status: 400,
      reason: "Bridge sockets are not needed in local development scope",
    };
  }

  if (bridgeParam === "v6-56") {
    if (primary.ipFamily !== "v6" || !rawClientIp) {
      return {
        ok: false,
        status: 400,
        reason: "IPv6 /56 bridge requires a public IPv6 client connection",
      };
    }
    const prefix56 = normalizePublicIpv6Prefix56(rawClientIp);
    if (!prefix56) {
      return {
        ok: false,
        status: 400,
        reason: "Invalid public IPv6 prefix for /56 bridge",
      };
    }
    return {
      ok: true,
      bucketInput: `v6-56:${prefix56}`,
      roomScope: "network-bucket",
      ipFamily: "v6",
      trust: "stealth",
      bridgeKind: "v6-56",
    };
  }

  if (bridgeParam === "v4") {
    if (primary.ipFamily !== "v6") {
      return {
        ok: false,
        status: 400,
        reason: "IPv4 dual-stack bridge is only valid from an IPv6 client",
      };
    }
    const candidateIp = (hintIp || "").trim().toLowerCase();
    if (!isPublicUnicastIpv4(candidateIp)) {
      return {
        ok: false,
        status: 400,
        reason: "Invalid public IPv4 address for dual-stack bridge",
      };
    }
    return {
      ok: true,
      bucketInput: `v4:${candidateIp}`,
      roomScope: "network-bucket",
      ipFamily: "v6",
      trust: "stealth",
      bridgeKind: "v4-dualstack",
    };
  }

  if (bridgeParam === "v6") {
    if (primary.ipFamily !== "v4") {
      return {
        ok: false,
        status: 400,
        reason: "IPv6 dual-stack bridge is only valid from an IPv4 client",
      };
    }
    const normalizedPrefix = normalizePublicIpv6Prefix64(hintPrefix || "");
    if (!normalizedPrefix) {
      return {
        ok: false,
        status: 400,
        reason: "Invalid public IPv6 /64 prefix for dual-stack bridge",
      };
    }
    return {
      ok: true,
      bucketInput: `v6:${normalizedPrefix}`,
      roomScope: "network-bucket",
      ipFamily: "v4",
      trust: "stealth",
      bridgeKind: "v6-dualstack",
    };
  }

  return {
    ok: false,
    status: 400,
    reason: "Unsupported bridge mode",
  };
}

function expandIpv6Hextets(addr: string): string[] | null {
  const [head, tail] = addr.split("::");
  const headParts = head ? head.split(":").filter(Boolean) : [];
  const tailParts = tail ? tail.split(":").filter(Boolean) : [];
  if (addr.includes("::")) {
    const missing = 8 - headParts.length - tailParts.length;
    if (missing < 1) return null;
    const full = [
      ...headParts,
      ...Array<string>(missing).fill("0"),
      ...tailParts,
    ];
    if (full.length !== 8 || full.some((p) => p.length === 0 || p.length > 4)) return null;
    return full.map((part) => part.padStart(4, "0"));
  }
  if (headParts.length === 4) {
    // Allow shorthand 4-hextet /64 prefix input like "2001:db8:abcd:0012"
    if (headParts.some((p) => p.length === 0 || p.length > 4)) return null;
    return [...headParts.map((part) => part.padStart(4, "0")), "0000", "0000", "0000", "0000"];
  }
  if (headParts.length !== 8 || headParts.some((p) => p.length === 0 || p.length > 4)) {
    return null;
  }
  return headParts.map((part) => part.padStart(4, "0"));
}

function expandIpv6Prefix64(addr: string): string {
  const full = expandIpv6Hextets(addr);
  if (full) {
    return full.slice(0, 4).join(":");
  }
  const [head, tail] = addr.split("::");
  const headParts = head ? head.split(":").filter(Boolean) : [];
  const tailParts = tail ? tail.split(":").filter(Boolean) : [];
  const missing = Math.max(0, 8 - headParts.length - tailParts.length);
  const fallback = [
    ...headParts,
    ...Array<string>(missing).fill("0"),
    ...tailParts,
  ].slice(0, 8);
  return fallback
    .slice(0, 4)
    .map((part) => part.padStart(4, "0"))
    .join(":");
}
