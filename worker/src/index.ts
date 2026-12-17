import { DiscoveryRoom } from "./room";
import { resolveBridgeBucket } from "./protocol";

export { DiscoveryRoom };

export interface Env {
  DISCOVERY_ROOM: DurableObjectNamespace<DiscoveryRoom>;
  ROOM_HMAC_SECRET?: string;
  ALLOWED_ORIGINS?: string;
}

const FALLBACK_DEV_SECRET = "ghostdrop-dev-ephemeral-room-secret-change-in-prod";

async function hmacRoomId(secret: string, input: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(input));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function isOriginAllowed(origin: string | null, allowedEnv?: string): boolean {
  if (!origin) return true; // Non-browser health checks / direct tests
  try {
    const parsed = new URL(origin);
    // Always allow local LAN / localhost origins during development
    if (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname.startsWith("192.168.") ||
      parsed.hostname.startsWith("10.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(parsed.hostname)
    ) {
      return true;
    }
  } catch {
    return false;
  }

  if (!allowedEnv || allowedEnv.trim() === "*") return true;
  const allowList = allowedEnv
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return allowList.some((allowed) => {
    if (allowed.startsWith("*.")) {
      const suffix = allowed.slice(1);
      try {
        return new URL(origin).hostname.endsWith(suffix);
      } catch {
        return false;
      }
    }
    return origin === allowed;
  });
}

const workerHandler: ExportedHandler<Env> = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json(
        {
          service: "ghostdrop-signaling",
          version: "1.4.0",
          status: "ok",
          storage: "none",
          relay: "none",
        },
        {
          headers: {
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
          },
        }
      );
    }

    if (url.pathname !== "/ws") {
      return new Response("Not Found", { status: 404 });
    }

    const origin = request.headers.get("Origin");
    if (!isOriginAllowed(origin, env.ALLOWED_ORIGINS)) {
      return new Response("Origin not allowed", { status: 403 });
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const clientIp =
      request.headers.get("CF-Connecting-IP") ||
      request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
      null;

    const resolved = resolveBridgeBucket(
      clientIp,
      url.searchParams.get("bridge"),
      url.searchParams.get("ip"),
      url.searchParams.get("prefix")
    );

    if (!resolved.ok) {
      return new Response(resolved.reason, { status: resolved.status });
    }

    const secret = env.ROOM_HMAC_SECRET || FALLBACK_DEV_SECRET;
    const roomHash = await hmacRoomId(secret, resolved.bucketInput);

    const id = env.DISCOVERY_ROOM.idFromName(roomHash);
    const stub = env.DISCOVERY_ROOM.get(id);

    const cfInfo = (request as Request & { cf?: { asn?: number } }).cf;
    const asnStr =
      cfInfo && typeof cfInfo.asn === "number" && Number.isFinite(cfInfo.asn)
        ? String(cfInfo.asn)
        : "";

    const forwardedHeaders = new Headers(request.headers);
    forwardedHeaders.set("X-GhostDrop-Room-Scope", resolved.roomScope);
    forwardedHeaders.set("X-GhostDrop-Client-Trust", resolved.trust);
    forwardedHeaders.set("X-GhostDrop-Bridge-Kind", resolved.bridgeKind);
    forwardedHeaders.set("X-GhostDrop-Client-Ip-Family", resolved.ipFamily);
    forwardedHeaders.set("X-GhostDrop-Client-Asn", asnStr);

    return stub.fetch(
      new Request(request.url, {
        method: request.method,
        headers: forwardedHeaders,
      })
    );
  },
};

export default workerHandler;
