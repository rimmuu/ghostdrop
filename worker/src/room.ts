import { DurableObject } from "cloudflare:workers";
import {
  MAX_SIGNAL_BYTES,
  validateClientMessage,
  type WireDeviceMeta,
  type WirePeer,
} from "./protocol";

interface SocketAttachment {
  peerId: string;
  device: WireDeviceMeta | null;
  connectedAt: number;
  roomScope: "local-dev" | "network-bucket";
}

interface RateWindow {
  windowStart: number;
  count: number;
}

const MAX_PEERS_PER_ROOM = 32;
const RATE_LIMIT_WINDOW_MS = 10_000;
const RATE_LIMIT_MAX_MESSAGES = 80;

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

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    const peerId = crypto.randomUUID();
    const attachment: SocketAttachment = {
      peerId,
      device: null,
      connectedAt: Date.now(),
      roomScope,
    };

    // Hibernation-enabled WebSocket acceptance
    this.ctx.acceptWebSocket(server, [peerId]);
    server.serializeAttachment(attachment);

    // Send server-assigned peerId and snapshot of currently announced peers
    const existingPeers: WirePeer[] = [];
    for (const sock of activeSockets) {
      const meta = this.readAttachment(sock);
      if (meta && meta.device) {
        existingPeers.push({ id: meta.peerId, ...meta.device });
      }
    }

    this.safeSend(server, {
      type: "welcome",
      selfId: peerId,
      peers: existingPeers,
      roomScope,
    });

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

      const wirePeer: WirePeer = {
        id: attachment.peerId,
        ...validated.device,
      };

      this.broadcastExcept(ws, {
        type: wasAnnounced ? "peer-updated" : "peer-joined",
        peer: wirePeer,
      });
      return;
    }

    if (validated.type === "signal") {
      if (validated.to === attachment.peerId) return;
      // Only allow signaling after peer has announced its device metadata
      if (!attachment.device) return;

      const targets = this.ctx.getWebSockets(validated.to);
      if (targets.length === 0) return;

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

  private handleDisconnect(ws: WebSocket): void {
    const attachment = this.readAttachment(ws);
    if (!attachment) return;
    this.rateLimits.delete(attachment.peerId);
    if (attachment.device) {
      this.broadcastExcept(ws, {
        type: "peer-left",
        peerId: attachment.peerId,
      });
    }
  }

  private readAttachment(ws: WebSocket): SocketAttachment | null {
    try {
      return (ws.deserializeAttachment() as SocketAttachment | null) ?? null;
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

  private broadcastExcept(excludeWs: WebSocket, payload: unknown): void {
    const serialized = JSON.stringify(payload);
    for (const sock of this.ctx.getWebSockets()) {
      if (sock === excludeWs) continue;
      try {
        sock.send(serialized);
      } catch {
        // Ignore broken sockets; close event will clean up
      }
    }
  }

  private safeSend(ws: WebSocket, payload: unknown): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore closed socket
    }
  }
}
