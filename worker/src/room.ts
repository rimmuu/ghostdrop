import { DurableObject } from "cloudflare:workers";
import {
  MAX_SIGNAL_BYTES,
  validateClientMessage,
  type BridgeKind,
  type ClientIpFamily,
  type ClientTrustLevel,
  type WireDeviceMeta,
  type WirePeer,
} from "./protocol";

interface SocketAttachment {
  peerId: string;
  device: WireDeviceMeta | null;
  connectedAt: number;
  roomScope: "local-dev" | "network-bucket";
  trust: ClientTrustLevel;
  bridgeKind: BridgeKind;
  ipFamily: ClientIpFamily;
  asn: string | null;
  verifiedPeers: string[];
}

interface RateWindow {
  windowStart: number;
  count: number;
}

const MAX_PEERS_PER_ROOM = 48;
const MAX_VERIFIED_PEERS_PER_SOCKET = 48;
const RATE_LIMIT_WINDOW_MS = 10_000;
const RATE_LIMIT_MAX_MESSAGES = 140;

export class DiscoveryRoom extends DurableObject {
  private rateLimits = new Map<string, RateWindow>();

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    // Zero-cost Hibernation heartbeat: auto-responds "pong" to "ping" without waking the Durable Object!
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const activeSockets = this.ctx.getWebSockets();
    if (activeSockets.length >= MAX_PEERS_PER_ROOM) {
      return new Response("Discovery room capacity reached", { status: 503 });
    }

    const roomScope =
      request.headers.get("X-GhostDrop-Room-Scope") === "local-dev"
        ? "local-dev"
        : "network-bucket";
    const trust: ClientTrustLevel =
      request.headers.get("X-GhostDrop-Client-Trust") === "stealth" ? "stealth" : "primary";
    const rawBridge = request.headers.get("X-GhostDrop-Bridge-Kind");
    const bridgeKind: BridgeKind =
      rawBridge === "v6-56" || rawBridge === "v4-dualstack" || rawBridge === "v6-dualstack"
        ? rawBridge
        : "primary";
    const rawFamily = request.headers.get("X-GhostDrop-Client-Ip-Family");
    const ipFamily: ClientIpFamily =
      rawFamily === "v4" || rawFamily === "v6" ? rawFamily : "local";
    const rawAsn = (request.headers.get("X-GhostDrop-Client-Asn") || "").trim();
    const asn = rawAsn && /^\d{1,10}$/.test(rawAsn) ? rawAsn : null;

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    const peerId = crypto.randomUUID();
    const attachment: SocketAttachment = {
      peerId,
      device: null,
      connectedAt: Date.now(),
      roomScope,
      trust,
      bridgeKind,
      ipFamily,
      asn,
      verifiedPeers: [],
    };

    // Hibernation-enabled WebSocket acceptance
    this.ctx.acceptWebSocket(server, [peerId]);
    server.serializeAttachment(attachment);

    // Build initial peer snapshot with strict trust & ASN isolation:
    // - Primary peers see other announced primary peers (same exact server-verified IP bucket)
    //   and receive anonymous IDs of same-ASN stealth peers for silent local probing.
    // - Stealth peers NEVER receive device names from signaling; they only receive anonymous
    //   peer IDs of same-ASN sockets so direct local WebRTC verification can proceed privately.
    const existingPeers: WirePeer[] = [];
    const stealthPeerIds: string[] = [];

    for (const sock of activeSockets) {
      const meta = this.readAttachment(sock);
      if (!meta) continue;
      if (trust === "primary" && meta.trust === "primary") {
        if (meta.device) {
          existingPeers.push({ id: meta.peerId, ...meta.device });
        }
      } else if (this.canStealthPair(attachment, meta)) {
        // Pair stealth <-> primary (once primary has announced) or stealth <-> stealth
        if (meta.trust === "stealth" || meta.device) {
          stealthPeerIds.push(meta.peerId);
        }
      }
    }

    this.safeSend(server, {
      type: "welcome",
      selfId: peerId,
      peers: existingPeers,
      stealthPeerIds,
      roomScope,
      clientIpFamily: ipFamily,
      bridgeKind,
    });

    // Notify eligible same-ASN peers of a newly joined stealth socket using ONLY its opaque peerId
    if (trust === "stealth") {
      for (const sock of activeSockets) {
        const meta = this.readAttachment(sock);
        if (!meta) continue;
        if (this.canStealthPair(attachment, meta)) {
          this.safeSend(sock, {
            type: "stealth-peer-joined",
            peerId,
          });
        }
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Reject binary frames immediately — file data must NEVER traverse signaling!
    if (typeof message !== "string") {
      this.safeSend(ws, {
        type: "error",
        code: "BINARY_FORBIDDEN",
        message: "Binary payloads are forbidden on signaling connections.",
      });
      ws.close(1003, "Binary frames forbidden");
      return;
    }

    if (message.length > MAX_SIGNAL_BYTES) {
      this.safeSend(ws, {
        type: "error",
        code: "PAYLOAD_TOO_LARGE",
        message: "Signaling frame exceeded maximum allowed size.",
      });
      return;
    }

    const attachment = this.readAttachment(ws);
    if (!attachment) {
      ws.close(1008, "Missing session state");
      return;
    }

    if (!this.allowMessage(attachment.peerId)) {
      this.safeSend(ws, {
        type: "error",
        code: "RATE_LIMITED",
        message: "Too many signaling messages. Please slow down.",
      });
      return;
    }

    const validated = validateClientMessage(message);
    if (!validated) {
      this.safeSend(ws, {
        type: "error",
        code: "INVALID_MESSAGE",
        message: "Malformed signaling message.",
      });
      return;
    }

    if (validated.type === "announce") {
      const wasAnnounced = attachment.device !== null;
      const updated: SocketAttachment = {
        ...attachment,
        device: validated.device,
      };
      ws.serializeAttachment(updated);

      // Stealth sockets NEVER broadcast device metadata through the signaling server;
      // they exchange device identity exclusively over the encrypted local WebRTC probe channel.
      if (updated.trust === "stealth") {
        return;
      }

      const wirePeer: WirePeer = {
        id: updated.peerId,
        ...validated.device,
      };

      for (const sock of this.ctx.getWebSockets()) {
        if (sock === ws) continue;
        const meta = this.readAttachment(sock);
        if (!meta) continue;
        if (meta.trust === "primary") {
          this.safeSend(sock, {
            type: wasAnnounced ? "peer-updated" : "peer-joined",
            peer: wirePeer,
          });
        } else if (!wasAnnounced && this.canStealthPair(updated, meta)) {
          // Reveal ONLY the opaque peerId to waiting same-ASN stealth peers
          this.safeSend(sock, {
            type: "stealth-peer-joined",
            peerId: updated.peerId,
          });
        }
      }
      return;
    }

    if (validated.type === "probe-verified") {
      if (validated.peerId === attachment.peerId) return;
      const targets = this.ctx.getWebSockets(validated.peerId);
      if (targets.length === 0) return;

      const targetMeta = this.readAttachment(targets[0]);
      if (!targetMeta) return;
      if (
        (attachment.trust === "stealth" || targetMeta.trust === "stealth") &&
        !this.canStealthPair(attachment, targetMeta)
      ) {
        return;
      }

      if (!attachment.verifiedPeers.includes(validated.peerId)) {
        const nextVerified = [
          ...attachment.verifiedPeers.slice(-(MAX_VERIFIED_PEERS_PER_SOCKET - 1)),
          validated.peerId,
        ];
        ws.serializeAttachment({
          ...attachment,
          verifiedPeers: nextVerified,
        });
      }
      return;
    }

    if (validated.type === "signal") {
      if (validated.to === attachment.peerId) return;
      // Primary sockets must announce before signaling; stealth sockets may run lan-probe immediately
      if (attachment.trust === "primary" && !attachment.device) return;

      const targets = this.ctx.getWebSockets(validated.to);
      if (targets.length === 0) return;

      const targetMeta = this.readAttachment(targets[0]);
      if (!targetMeta) return;

      // Enforce strict security gating when either peer is on a stealth bridge socket:
      // 1. Both peers must share the same server-verified ISP/carrier ASN in production.
      // 2. `transfer` signaling is strictly blocked until BOTH sides independently report
      //    `probe-verified` (proving direct local WebRTC reachability).
      if (attachment.trust === "stealth" || targetMeta.trust === "stealth") {
        if (!this.canStealthPair(attachment, targetMeta)) return;
        if (validated.channel === "transfer") {
          const senderVerifiedTarget = attachment.verifiedPeers.includes(targetMeta.peerId);
          const targetVerifiedSender = targetMeta.verifiedPeers.includes(attachment.peerId);
          if (!senderVerifiedTarget || !targetVerifiedSender) {
            this.safeSend(ws, {
              type: "error",
              code: "PEER_NOT_VERIFIED",
              peerId: targetMeta.peerId,
              message:
                "Local verification is still completing on both devices. Re-verifying local link.",
            });
            return;
          }
        }
      }

      // Authoritatively stamp `from` with server-assigned peerId (prevents peer impersonation)
      const envelope = {
        type: "signal",
        from: attachment.peerId,
        channel: validated.channel,
        sessionId: validated.sessionId,
        payload: validated.payload,
      };

      for (const targetWs of targets) {
        this.safeSend(targetWs, envelope);
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.handleDisconnect(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.handleDisconnect(ws);
  }

  private canStealthPair(a: SocketAttachment, b: SocketAttachment): boolean {
    if (a.peerId === b.peerId) return false;
    // In production network buckets, require matching server-verified ISP/carrier ASN
    if (a.roomScope !== "local-dev" || b.roomScope !== "local-dev") {
      if (!a.asn || !b.asn || a.asn !== b.asn) return false;
    }
    // Never pair two primary sockets via stealth path (primary uses direct discovery)
    if (a.trust === "primary" && b.trust === "primary") return false;
    return true;
  }

  private handleDisconnect(ws: WebSocket): void {
    const attachment = this.readAttachment(ws);
    if (!attachment) return;
    this.rateLimits.delete(attachment.peerId);

    const shouldNotify = attachment.trust === "stealth" || attachment.device !== null;
    if (!shouldNotify) return;

    for (const sock of this.ctx.getWebSockets()) {
      if (sock === ws) continue;
      const meta = this.readAttachment(sock);
      if (!meta) continue;
      if (attachment.trust === "primary" && meta.trust === "primary") {
        this.safeSend(sock, {
          type: "peer-left",
          peerId: attachment.peerId,
        });
      } else if (this.canStealthPair(attachment, meta)) {
        this.safeSend(sock, {
          type: "peer-left",
          peerId: attachment.peerId,
        });
      }
    }
  }

  private readAttachment(ws: WebSocket): SocketAttachment | null {
    try {
      const raw = ws.deserializeAttachment() as Partial<SocketAttachment> | null;
      if (!raw || typeof raw.peerId !== "string") return null;
      return {
        peerId: raw.peerId,
        device: raw.device ?? null,
        connectedAt: typeof raw.connectedAt === "number" ? raw.connectedAt : 0,
        roomScope: raw.roomScope === "local-dev" ? "local-dev" : "network-bucket",
        trust: raw.trust === "stealth" ? "stealth" : "primary",
        bridgeKind:
          raw.bridgeKind === "v6-56" ||
          raw.bridgeKind === "v4-dualstack" ||
          raw.bridgeKind === "v6-dualstack"
            ? raw.bridgeKind
            : "primary",
        ipFamily: raw.ipFamily === "v4" || raw.ipFamily === "v6" ? raw.ipFamily : "local",
        asn: typeof raw.asn === "string" ? raw.asn : null,
        verifiedPeers: Array.isArray(raw.verifiedPeers) ? raw.verifiedPeers : [],
      };
    } catch {
      return null;
    }
  }

  private allowMessage(peerId: string): boolean {
    const now = Date.now();
    const existing = this.rateLimits.get(peerId);
    if (!existing || now - existing.windowStart >= RATE_LIMIT_WINDOW_MS) {
      this.rateLimits.set(peerId, { windowStart: now, count: 1 });
      return true;
    }
    if (existing.count >= RATE_LIMIT_MAX_MESSAGES) {
      return false;
    }
    existing.count += 1;
    return true;
  }

  private safeSend(ws: WebSocket, payload: unknown): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore closed socket
    }
  }
}
