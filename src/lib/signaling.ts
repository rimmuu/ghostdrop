import type { ClientSignalMessage, ServerSignalMessage, WireDeviceMeta } from "./protocol";
import type {
  BridgeKind,
  ClientIpFamily,
  NetworkDiscoveryDiagnostics,
  SignalingState,
} from "./types";

const STUN_DISCOVERY_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

const STUN_DISCOVERY_TIMEOUT_MS = 2_400;
const PING_INTERVAL_MS = 25_000;
const PONG_WATCHDOG_MS = 4_000;

export interface SignalingCallbacks {
  onStateChange: (state: SignalingState) => void;
  onMessage: (msg: ServerSignalMessage) => void;
}

export interface StunEndpointDiscoveryResult {
  stunIpv4: string | null;
  globalIpv6Prefix64: string | null;
  localHostCount: number;
  localMdnsCount: number;
  localPrivateIpCount: number;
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

export function buildBridgeSignalingUrl(
  baseUrl: string,
  bridgeKind: Exclude<BridgeKind, "primary">,
  hint?: { ip?: string; prefix?: string }
): string | null {
  try {
    const parsed = new URL(baseUrl);
    if (bridgeKind === "v6-56") {
      parsed.searchParams.set("bridge", "v6-56");
      return parsed.toString();
    }
    if (bridgeKind === "v4-dualstack" && hint?.ip) {
      parsed.searchParams.set("bridge", "v4");
      parsed.searchParams.set("ip", hint.ip);
      return parsed.toString();
    }
    if (bridgeKind === "v6-dualstack" && hint?.prefix) {
      parsed.searchParams.set("bridge", "v6");
      parsed.searchParams.set("prefix", hint.prefix);
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function isPrivateOrLocalAddress(raw: string): boolean {
  const addr = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!addr) return false;
  if (addr.endsWith(".local")) return true;
  if (addr === "127.0.0.1" || addr === "::1") return true;
  if (addr.startsWith("192.168.") || addr.startsWith("10.")) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(addr)) return true;
  if (addr.startsWith("169.254.")) return true;
  if (addr.startsWith("fe80:") || addr.startsWith("fc") || addr.startsWith("fd")) return true;
  return false;
}

export function isPublicUnicastIpv4(raw: string): boolean {
  const cleaned = raw.trim().toLowerCase();
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(cleaned);
  if (!match) return false;
  const octets = match.slice(1).map((n) => Number(n));
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a >= 224) return false;
  return true;
}

export function extractGlobalIpv6Prefix64(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!cleaned || !cleaned.includes(":") || cleaned.includes(".")) return null;
  if (!/^[0-9a-f:]+$/.test(cleaned)) return null;
  if ((cleaned.match(/::/g) || []).length > 1) return null;

  const [head, tail] = cleaned.split("::");
  const headParts = head ? head.split(":").filter(Boolean) : [];
  const tailParts = tail ? tail.split(":").filter(Boolean) : [];
  let full: string[];
  if (cleaned.includes("::")) {
    const missing = 8 - headParts.length - tailParts.length;
    if (missing < 1) return null;
    full = [...headParts, ...Array<string>(missing).fill("0"), ...tailParts];
  } else {
    full = headParts;
  }
  if (full.length !== 8 || full.some((p) => p.length === 0 || p.length > 4)) return null;

  const first = parseInt(full[0], 16);
  if (!Number.isFinite(first) || first < 0x2000 || first > 0x3fff) return null;
  return full
    .slice(0, 4)
    .map((p) => p.padStart(4, "0"))
    .join(":");
}

export function parseIceCandidateLine(line: string): {
  address: string;
  type: string;
} | null {
  // RFC 5245 candidate:<foundation> <component> <proto> <priority> <ip> <port> typ <type> ...
  const parts = line.trim().split(/\s+/);
  const typIdx = parts.indexOf("typ");
  if (typIdx < 6 || typIdx + 1 >= parts.length) return null;
  const address = parts[4];
  const type = parts[typIdx + 1];
  if (!address || !type) return null;
  return { address, type };
}

/**
 * Lightweight browser-only STUN/ICE capability check used to bridge IPv4 <-> IPv6
 * dual-stack splits on hotspots (Windows Mobile Hotspot, macOS Internet Sharing,
 * iOS/Android cellular hotspots) and collect local candidate diagnostics.
 */
export async function discoverStunEndpoints(): Promise<StunEndpointDiscoveryResult> {
  const empty: StunEndpointDiscoveryResult = {
    stunIpv4: null,
    globalIpv6Prefix64: null,
    localHostCount: 0,
    localMdnsCount: 0,
    localPrivateIpCount: 0,
  };

  if (typeof RTCPeerConnection === "undefined") {
    return empty;
  }

  return new Promise<StunEndpointDiscoveryResult>((resolve) => {
    let finished = false;
    let stunIpv4: string | null = null;
    let globalIpv6Prefix64: string | null = null;
    let localHostCount = 0;
    let localMdnsCount = 0;
    let localPrivateIpCount = 0;
    const seenHosts = new Set<string>();

    let pc: RTCPeerConnection | null = null;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (pc) {
        try {
          pc.onicecandidate = null;
          pc.onicegatheringstatechange = null;
          pc.close();
        } catch {
          // Ignore
        }
        pc = null;
      }
      resolve({
        stunIpv4,
        globalIpv6Prefix64,
        localHostCount,
        localMdnsCount,
        localPrivateIpCount,
      });
    };

    const timer = setTimeout(done, STUN_DISCOVERY_TIMEOUT_MS);

    try {
      pc = new RTCPeerConnection({ iceServers: STUN_DISCOVERY_SERVERS });
      pc.createDataChannel("gd-dualstack-probe");

      pc.onicecandidate = (event) => {
        if (!event.candidate) {
          done();
          return;
        }
        const parsed = parseIceCandidateLine(event.candidate.candidate);
        if (!parsed) return;

        if (parsed.type === "host") {
          const key = parsed.address.toLowerCase();
          if (!seenHosts.has(key)) {
            seenHosts.add(key);
            localHostCount += 1;
            if (key.endsWith(".local")) {
              localMdnsCount += 1;
            } else if (isPrivateOrLocalAddress(key)) {
              localPrivateIpCount += 1;
            }
          }
          if (!globalIpv6Prefix64) {
            const v6 = extractGlobalIpv6Prefix64(parsed.address);
            if (v6) globalIpv6Prefix64 = v6;
          }
        } else if (parsed.type === "srflx") {
          if (!stunIpv4 && isPublicUnicastIpv4(parsed.address)) {
            stunIpv4 = parsed.address;
          }
          if (!globalIpv6Prefix64) {
            const v6 = extractGlobalIpv6Prefix64(parsed.address);
            if (v6) globalIpv6Prefix64 = v6;
          }
        }
      };

      pc.onicegatheringstatechange = () => {
        if (pc?.iceGatheringState === "complete") {
          done();
        }
      };

      void pc
        .createOffer()
        .then((offer) => pc?.setLocalDescription(offer))
        .catch(() => done());
    } catch {
      done();
    }
  });
}

export class SignalingClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongWatchdog: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private closedByUser = false;
  private latestDevice: WireDeviceMeta | null;
  private readonly url: string;
  private readonly callbacks: SignalingCallbacks;
  private readonly autoAnnounce: boolean;

  constructor(
    url: string,
    initialDevice: WireDeviceMeta | null,
    callbacks: SignalingCallbacks,
    autoAnnounce = true
  ) {
    this.url = url;
    this.latestDevice = initialDevice;
    this.callbacks = callbacks;
    this.autoAnnounce = autoAnnounce;
  }

  connect(): void {
    this.closedByUser = false;
    this.openSocket();
  }

  reconnectNow(): void {
    this.closedByUser = false;
    this.attempt = 0;
    this.clearTimers();
    if (this.ws) {
      const prev = this.ws;
      this.ws = null;
      try {
        prev.onopen = null;
        prev.onmessage = null;
        prev.onerror = null;
        prev.onclose = null;
        prev.close(1000, "Network changed");
      } catch {
        // Ignore
      }
    }
    this.openSocket();
  }

  pingNow(): void {
    if (this.closedByUser) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
        this.reconnectNow();
      }
      return;
    }
    try {
      this.ws.send("ping");
      this.armPongWatchdog();
    } catch {
      this.reconnectNow();
    }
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
    if (this.autoAnnounce) {
      this.send({ type: "announce", device });
    }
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

  private armPongWatchdog(): void {
    if (this.pongWatchdog) clearTimeout(this.pongWatchdog);
    this.pongWatchdog = setTimeout(() => {
      this.pongWatchdog = null;
      if (!this.closedByUser) {
        this.reconnectNow();
      }
    }, PONG_WATCHDOG_MS);
  }

  private clearPongWatchdog(): void {
    if (this.pongWatchdog) {
      clearTimeout(this.pongWatchdog);
      this.pongWatchdog = null;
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
        this.clearPongWatchdog();
        this.callbacks.onStateChange("connected");
        if (this.autoAnnounce && this.latestDevice) {
          this.send({ type: "announce", device: this.latestDevice });
        }

        // Lightweight text heartbeat — Cloudflare Durable Object auto-responds "pong" without waking from hibernation
        this.pingTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            try {
              this.ws.send("ping");
            } catch {
              // Handled by onclose
            }
          }
        }, PING_INTERVAL_MS);
      };

      ws.onmessage = (event) => {
        this.clearPongWatchdog();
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
    this.clearPongWatchdog();
  }
}

export interface SignalingHubCallbacks {
  onStateChange: (state: SignalingState) => void;
  onDiagnosticsChange: (diagnostics: NetworkDiscoveryDiagnostics) => void;
  onChannelMessage: (channel: BridgeKind, selfId: string | null, msg: ServerSignalMessage) => void;
  onChannelReset: (channel: BridgeKind) => void;
}

/**
 * Coordinates the primary signaling socket alongside optional ASN-scoped stealth
 * bridge sockets (IPv6 /56 sibling prefixes and IPv4 <-> IPv6 dual-stack STUN bridges)
 * so hotspot hosts and clients discover each other automatically without leaking
 * device metadata to unrelated peers.
 */
export class SignalingHub {
  private readonly baseUrl: string;
  private readonly callbacks: SignalingHubCallbacks;
  private primary: SignalingClient;
  private bridges = new Map<Exclude<BridgeKind, "primary">, SignalingClient>();
  private selfIds = new Map<BridgeKind, string>();
  private peerChannels = new Map<string, BridgeKind>();
  private destroyed = false;
  private bridgeEpoch = 0;
  private diagnostics: NetworkDiscoveryDiagnostics = {
    clientIpFamily: "local",
    roomScope: "local-dev",
    activeBridges: [],
    stunProbeComplete: false,
    localHostCount: 0,
    localMdnsCount: 0,
    localPrivateIpCount: 0,
    hasStunIpv4: false,
    hasGlobalIpv6: false,
  };

  constructor(
    baseUrl: string,
    initialDevice: WireDeviceMeta,
    callbacks: SignalingHubCallbacks
  ) {
    this.baseUrl = baseUrl;
    this.callbacks = callbacks;

    this.primary = new SignalingClient(baseUrl, initialDevice, {
      onStateChange: (state) => {
        if (state === "offline" || state === "error") {
          this.closeAllBridges();
          this.clearChannelPeers("primary");
        }
        this.callbacks.onStateChange(state);
      },
      onMessage: (msg) => {
        this.handleChannelMessage("primary", msg);
      },
    });
  }

  connect(): void {
    this.destroyed = false;
    this.primary.connect();
  }

  disconnect(): void {
    this.destroyed = true;
    this.bridgeEpoch += 1;
    this.closeAllBridges();
    this.primary.disconnect();
    this.peerChannels.clear();
    this.selfIds.clear();
  }

  reconnectForNetworkChange(): void {
    if (this.destroyed) return;
    this.bridgeEpoch += 1;
    this.closeAllBridges();
    this.clearChannelPeers("primary");
    this.callbacks.onChannelReset("primary");
    this.primary.reconnectNow();
  }

  refreshOnResume(): void {
    if (this.destroyed) return;
    this.primary.pingNow();
    for (const sock of this.bridges.values()) {
      sock.pingNow();
    }
  }

  updateDevice(device: WireDeviceMeta): void {
    this.primary.updateDevice(device);
  }

  getSelfId(channel: BridgeKind = "primary"): string | null {
    return this.selfIds.get(channel) ?? null;
  }

  getPeerChannel(peerId: string): BridgeKind {
    return this.peerChannels.get(peerId) ?? "primary";
  }

  send(message: ClientSignalMessage): boolean {
    if (message.type === "announce") {
      return this.primary.send(message);
    }
    const targetPeerId = message.type === "probe-verified" ? message.peerId : message.to;
    const channel = this.peerChannels.get(targetPeerId) ?? "primary";
    if (channel === "primary") {
      return this.primary.send(message);
    }
    const bridge = this.bridges.get(channel);
    return bridge ? bridge.send(message) : false;
  }

  private handleChannelMessage(channel: BridgeKind, msg: ServerSignalMessage): void {
    if (msg.type === "welcome") {
      this.selfIds.set(channel, msg.selfId);
      this.clearChannelPeers(channel);
      for (const p of msg.peers) {
        this.peerChannels.set(p.id, channel);
      }
      for (const spId of msg.stealthPeerIds ?? []) {
        this.peerChannels.set(spId, channel);
      }

      if (channel === "primary") {
        const ipFamily: ClientIpFamily = msg.clientIpFamily ?? (msg.roomScope === "local-dev" ? "local" : "v4");
        this.diagnostics = {
          ...this.diagnostics,
          clientIpFamily: ipFamily,
          roomScope: msg.roomScope,
        };
        this.emitDiagnostics();
        void this.setupBridgesForPrimary(msg.roomScope, ipFamily);
      } else {
        this.syncActiveBridgeList();
      }
    } else if (msg.type === "peer-joined" || msg.type === "peer-updated") {
      this.peerChannels.set(msg.peer.id, channel);
    } else if (msg.type === "stealth-peer-joined") {
      this.peerChannels.set(msg.peerId, channel);
    } else if (msg.type === "peer-left") {
      if (this.peerChannels.get(msg.peerId) === channel) {
        this.peerChannels.delete(msg.peerId);
      }
    }

    this.callbacks.onChannelMessage(channel, this.selfIds.get(channel) ?? null, msg);
  }

  private async setupBridgesForPrimary(
    roomScope: "local-dev" | "network-bucket",
    ipFamily: ClientIpFamily
  ): Promise<void> {
    const epoch = ++this.bridgeEpoch;
    this.closeAllBridges();

    // Always gather local candidate / STUN telemetry for hotspot diagnostics
    const stunPromise = discoverStunEndpoints();

    if (roomScope === "network-bucket" && ipFamily === "v6") {
      // Immediately open server-derived IPv6 /56 stealth bridge for cellular LTE/5G hotspots
      // where the host phone and tethered clients receive sibling /64 prefixes.
      this.openBridge("v6-56");
    }

    const stun = await stunPromise;
    if (this.destroyed || epoch !== this.bridgeEpoch) return;

    this.diagnostics = {
      ...this.diagnostics,
      stunProbeComplete: true,
      localHostCount: stun.localHostCount,
      localMdnsCount: stun.localMdnsCount,
      localPrivateIpCount: stun.localPrivateIpCount,
      hasStunIpv4: stun.stunIpv4 !== null,
      hasGlobalIpv6: stun.globalIpv6Prefix64 !== null,
    };

    if (roomScope === "network-bucket") {
      if (ipFamily === "v6" && stun.stunIpv4) {
        this.openBridge("v4-dualstack", { ip: stun.stunIpv4 });
      } else if (ipFamily === "v4" && stun.globalIpv6Prefix64) {
        this.openBridge("v6-dualstack", { prefix: stun.globalIpv6Prefix64 });
      }
    }

    this.syncActiveBridgeList();
  }

  private openBridge(
    kind: Exclude<BridgeKind, "primary">,
    hint?: { ip?: string; prefix?: string }
  ): void {
    const url = buildBridgeSignalingUrl(this.baseUrl, kind, hint);
    if (!url || this.bridges.has(kind)) return;

    // Stealth sockets never broadcast announce metadata through signaling (autoAnnounce = false)
    const sock = new SignalingClient(
      url,
      null,
      {
        onStateChange: (state) => {
          if (state === "offline" || state === "error") {
            this.clearChannelPeers(kind);
            this.callbacks.onChannelReset(kind);
          }
        },
        onMessage: (msg) => {
          this.handleChannelMessage(kind, msg);
        },
      },
      false
    );
    this.bridges.set(kind, sock);
    sock.connect();
    this.syncActiveBridgeList();
  }

  private closeAllBridges(): void {
    for (const [kind, sock] of this.bridges.entries()) {
      sock.disconnect();
      this.clearChannelPeers(kind);
      this.selfIds.delete(kind);
      this.callbacks.onChannelReset(kind);
    }
    this.bridges.clear();
    this.syncActiveBridgeList();
  }

  private clearChannelPeers(channel: BridgeKind): void {
    for (const [peerId, ch] of this.peerChannels.entries()) {
      if (ch === channel) {
        this.peerChannels.delete(peerId);
      }
    }
  }

  private syncActiveBridgeList(): void {
    this.diagnostics = {
      ...this.diagnostics,
      activeBridges: Array.from(this.bridges.keys()),
    };
    this.emitDiagnostics();
  }

  private emitDiagnostics(): void {
    this.callbacks.onDiagnosticsChange({ ...this.diagnostics });
  }
}
