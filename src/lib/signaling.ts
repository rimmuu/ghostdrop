import type { ClientSignalMessage, ServerSignalMessage, WireDeviceMeta } from "./protocol";
import type { SignalingState } from "./types";

export interface SignalingCallbacks {
  onStateChange: (state: SignalingState) => void;
  onMessage: (msg: ServerSignalMessage) => void;
}

export function resolveSignalingUrl(): string {
  const configured = process.env.NEXT_PUBLIC_SIGNALING_URL?.trim();
  if (configured) {
    return configured;
  }
  if (typeof window !== "undefined") {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${window.location.hostname}:8787/ws`;
  }
  return "ws://localhost:8787/ws";
}

export class SignalingClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private attempt = 0;
  private closedByUser = false;
  private latestDevice: WireDeviceMeta;
  private readonly url: string;
  private readonly callbacks: SignalingCallbacks;

  constructor(url: string, initialDevice: WireDeviceMeta, callbacks: SignalingCallbacks) {
    this.url = url;
    this.latestDevice = initialDevice;
    this.callbacks = callbacks;
  }

  connect(): void {
    this.closedByUser = false;
    this.openSocket();
  }

  disconnect(): void {
    this.closedByUser = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, "Client closing");
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
  }

  updateDevice(device: WireDeviceMeta): void {
    this.latestDevice = device;
    this.send({ type: "announce", device });
  }

  send(message: ClientSignalMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private openSocket(): void {
    if (this.closedByUser) return;

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      this.callbacks.onStateChange("offline");
      return;
    }

    this.callbacks.onStateChange(this.attempt === 0 ? "connecting" : "reconnecting");

    try {
      const ws = new WebSocket(this.url);
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.attempt = 0;
        this.callbacks.onStateChange("connected");
        this.send({ type: "announce", device: this.latestDevice });

        // Lightweight text heartbeat — Cloudflare Durable Object auto-responds "pong" without waking from hibernation
        this.pingTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            try {
              this.ws.send("ping");
            } catch {
              // Handled by onclose
            }
          }
        }, 25_000);
      };

      ws.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        if (event.data === "pong") return;
        try {
          const parsed = JSON.parse(event.data) as ServerSignalMessage;
          if (parsed && typeof parsed.type === "string") {
            this.callbacks.onMessage(parsed);
          }
        } catch {
          // Ignore malformed server payload
        }
      };

      ws.onerror = () => {
        if (this.ws !== ws) return;
        this.callbacks.onStateChange("error");
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.clearTimers();
        this.ws = null;
        if (this.closedByUser) return;
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
          this.callbacks.onStateChange("offline");
          return;
        }
        this.scheduleReconnect();
      };
    } catch {
      this.callbacks.onStateChange("error");
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.closedByUser) return;
    this.attempt += 1;
    const delayMs = Math.min(12_000, 800 * Math.pow(1.6, Math.min(this.attempt - 1, 6)));
    this.callbacks.onStateChange("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.openSocket();
    }, delayMs);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }
}
