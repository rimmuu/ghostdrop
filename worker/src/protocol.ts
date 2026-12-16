export type DeviceFormFactor = "phone" | "tablet" | "laptop" | "desktop";

export interface WireDeviceMeta {
  name: string;
  os: string;
  browser: string;
  formFactor: DeviceFormFactor;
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

  if (!name || !VALID_FORM_FACTORS.has(formFactor)) return null;
  return { name, os, browser, formFactor };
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

export function normalizeNetworkBucket(rawIp: string | null): {
  bucketInput: string;
  roomScope: "local-dev" | "network-bucket";
} {
  const ip = (rawIp || "").trim().toLowerCase();
  if (!ip) {
    return { bucketInput: "local-dev-lan", roomScope: "local-dev" };
  }

  // Strip IPv4-mapped IPv6 prefix
  const cleaned = ip.startsWith("::ffff:") ? ip.slice(7) : ip;

  // Group RFC1918 / loopback / link-local addresses together in local development so
  // localhost + 192.168.x.x devices on the same home Wi-Fi discover each other seamlessly.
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
    return { bucketInput: "local-dev-lan", roomScope: "local-dev" };
  }

  // IPv6 public address: group by /64 LAN prefix (first 4 hextets) so SLAAC devices on one router match
  if (cleaned.includes(":")) {
    const expanded = expandIpv6Prefix64(cleaned);
    return { bucketInput: `v6:${expanded}`, roomScope: "network-bucket" };
  }

  // Public IPv4 address
  return { bucketInput: `v4:${cleaned}`, roomScope: "network-bucket" };
}

function expandIpv6Prefix64(addr: string): string {
  const [head, tail] = addr.split("::");
  const headParts = head ? head.split(":").filter(Boolean) : [];
  const tailParts = tail ? tail.split(":").filter(Boolean) : [];
  const missing = Math.max(0, 8 - headParts.length - tailParts.length);
  const full = [
    ...headParts,
    ...Array<string>(missing).fill("0"),
    ...tailParts,
  ].slice(0, 8);
  return full
    .slice(0, 4)
    .map((part) => part.padStart(4, "0"))
    .join(":");
}
