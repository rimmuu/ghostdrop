import {
  AdaptiveTransferController,
  CHUNK_HEADER_BYTES,
  classifyPeerPair,
  decodeChunkFrame,
  detectDeviceCapabilities,
  encodeChunkFrame,
  SpeedTracker,
  type DeviceCapabilities,
  type PeerPairKind,
} from "./adaptive";
import { deriveSafetyCode } from "./sha256";
import { isPrivateOrLocalAddress, parseIceCandidateLine } from "./signaling";
import { BatchedFileReceiver, SenderHashSession } from "./storage";
import type { ClientSignalMessage, WireDeviceMeta } from "./protocol";
import type {
  ActiveTransfer,
  FileManifestItem,
  FileProgressEntry,
  IncomingTransferOffer,
  LanTrustStatus,
  PeerDevice,
  ProbeDiagnosis,
  TransferDiagnostics,
  TransportProfile,
} from "./types";

// Zero-cost STUN-only ICE config — NEVER uses paid TURN relays.
const DIRECT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

// Host-only ICE config used strictly for active same-LAN mDNS verification.
const HOST_ONLY_ICE_SERVERS: RTCIceServer[] = [];

const CONTROL_CHANNEL_LABEL = "ghostdrop-control";
const DATA_CHANNEL_PREFIX = "ghostdrop-data-";
const ORDERED_DATA_CHANNEL_LABEL = "ghostdrop-data-ord";

const LAN_PROBE_TIMEOUT_MS = 7_500;
const STUN_DIAGNOSTIC_PROBE_TIMEOUT_MS = 6_000;
const CONNECT_TIMEOUT_MS = 18_000;
const PROGRESS_EMIT_INTERVAL_MS = 200;
const DIAGNOSTICS_REFRESH_MS = 1_000;

type SendSignalFn = (msg: ClientSignalMessage) => boolean;

type ControlMessage =
  | {
      type: "offer";
      transferId: string;
      files: FileManifestItem[];
      totalBytes: number;
      maxChunkBytes?: number;
      transportProfile?: TransportProfile;
      profileLabel?: string;
    }
  | { type: "accept"; transferId: string; maxChunkBytes?: number }
  | { type: "decline"; transferId: string }
  | { type: "cancel"; transferId: string }
  | {
      type: "file-start";
      fileIndex: number;
      fileId: string;
      name: string;
      size: number;
      mimeType: string;
    }
  | { type: "file-end"; fileIndex: number; fileId: string; sha256: string }
  | { type: "file-ack"; fileId: string; verified: boolean; error?: string }
  | {
      type: "telemetry";
      chunkBytes: number;
      highWatermarkBytes: number;
      backpressurePauses: number;
    }
  | {
      type: "recv-telemetry";
      receiverWireBps: number;
      receiverAvgBps: number;
      bytesReceived: number;
    }
  | { type: "transfer-complete"; transferId: string };

interface CandidatePairDiagnostics {
  isHostLan: boolean;
  isDirectNat: boolean;
  hasPair: boolean;
  localType: string;
  remoteType: string;
  protocol: string;
  rttMs: number | null;
  icePath: string;
}

/**
 * Classifies an active WebRTC candidate pair symmetrically for both hotspot hosts
 * and connected clients. Never promotes STUN-only public NAT pairs to verified LAN.
 */
export function classifyIcePairLocality(params: {
  localType: string;
  remoteType: string;
  localAddress?: string | null;
  remoteAddress?: string | null;
  hostOnlyProbe: boolean;
}): {
  isHostLan: boolean;
  isDirectNat: boolean;
  icePath: string;
} {
  const { localType, remoteType, localAddress, remoteAddress, hostOnlyProbe } = params;

  if (localType === "relay" || remoteType === "relay") {
    return {
      isHostLan: false,
      isDirectNat: false,
      icePath: `Relayed (${localType} ↔ ${remoteType})`,
    };
  }

  const localIsPrivate = localAddress ? isPrivateOrLocalAddress(localAddress) : false;
  const remoteIsPrivate = remoteAddress ? isPrivateOrLocalAddress(remoteAddress) : false;

  // On a host-only probe (iceServers: []), no external STUN/TURN server exists:
  // any connected host/prflx pair (including asymmetric prflx <-> host on hotspot bridges)
  // proves direct local reachability without traversing the internet.
  if (hostOnlyProbe) {
    const isHostOrPrflx =
      (localType === "host" || localType === "prflx") &&
      (remoteType === "host" || remoteType === "prflx");
    return {
      isHostLan: isHostOrPrflx,
      isDirectNat: false,
      icePath: isHostOrPrflx
        ? `Direct LAN (${localType} ↔ ${remoteType})`
        : `${localType} ↔ ${remoteType}`,
    };
  }

  // With STUN enabled (transfers or Stage B diagnostic probes):
  // - host <-> host is direct local LAN.
  // - host <-> prflx or prflx <-> host is direct local LAN ONLY when the remote address
  //   is explicitly proven to be a private/local subnet address (prevents CGNAT false positives).
  // - Both endpoints explicitly private/local is also direct local LAN.
  const isSymmetricHostPrflx =
    (localType === "host" && remoteType === "prflx") ||
    (localType === "prflx" && remoteType === "host");

  const isHostLan =
    (localType === "host" && remoteType === "host") ||
    (isSymmetricHostPrflx && remoteIsPrivate) ||
    (localIsPrivate && remoteIsPrivate);

  if (isHostLan) {
    return {
      isHostLan: true,
      isDirectNat: false,
      icePath: `Direct LAN (${localType} ↔ ${remoteType})`,
    };
  }

  const isDirectNat =
    localType === "srflx" ||
    remoteType === "srflx" ||
    localType === "prflx" ||
    remoteType === "prflx";

  return {
    isHostLan: false,
    isDirectNat,
    icePath: isDirectNat
      ? `NAT direct (${localType} ↔ ${remoteType})`
      : `${localType} ↔ ${remoteType}`,
  };
}

function extractSdpFingerprint(sdp?: string): string | null {
  if (!sdp) return null;
  const match = sdp.match(/a=fingerprint:sha-256\s+([0-9A-Fa-f:]+)/);
  return match ? match[1] : null;
}

function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `gd-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Zero-delay macrotask yield via MessageChannel (avoids setTimeout(0)'s 4 ms clamp
 * while allowing Safari/WebKit to flush SCTP sockets and refresh dc.bufferedAmount).
 */
function createMacrotaskYielder(): { yieldNow: () => Promise<void>; close: () => void } {
  if (typeof MessageChannel === "undefined") {
    return {
      yieldNow: () => new Promise((r) => setTimeout(r, 0)),
      close: () => undefined,
    };
  }
  const channel = new MessageChannel();
  let resolver: (() => void) | null = null;
  channel.port1.onmessage = () => {
    const fn = resolver;
    resolver = null;
    fn?.();
  };
  return {
    yieldNow: () =>
      new Promise<void>((resolve) => {
        resolver = resolve;
        channel.port2.postMessage(null);
      }),
    close: () => {
      resolver = null;
      channel.port1.onmessage = null;
      try {
        channel.port1.close();
        channel.port2.close();
      } catch {
        // Ignore
      }
    },
  };
}

async function inspectCandidatePair(
  pc: RTCPeerConnection,
  allowHostPrflx = false
): Promise<CandidatePairDiagnostics> {
  try {
    const stats = await pc.getStats();
    let selectedPair: Record<string, unknown> | null = null;

    stats.forEach((report) => {
      if (report.type === "transport" && report.selectedCandidatePairId) {
        const pair = stats.get(report.selectedCandidatePairId);
        if (pair) selectedPair = pair as unknown as Record<string, unknown>;
      }
    });

    if (!selectedPair) {
      stats.forEach((report) => {
        if (
          report.type === "candidate-pair" &&
          (report.nominated || report.state === "succeeded")
        ) {
          selectedPair = report as unknown as Record<string, unknown>;
        }
      });
    }

    if (!selectedPair) {
      return {
        isHostLan: false,
        isDirectNat: false,
        hasPair: false,
        localType: "unknown",
        remoteType: "unknown",
        protocol: "unknown",
        rttMs: null,
        icePath: "Negotiating",
      };
    }

    const local = stats.get(selectedPair["localCandidateId"] as string) as
      | Record<string, unknown>
      | undefined;
    const remote = stats.get(selectedPair["remoteCandidateId"] as string) as
      | Record<string, unknown>
      | undefined;

    const localType = String(local?.["candidateType"] || "unknown");
    const remoteType = String(remote?.["candidateType"] || "unknown");
    const localAddress =
      typeof local?.["address"] === "string"
        ? local["address"]
        : typeof local?.["ip"] === "string"
          ? local["ip"]
          : null;
    const remoteAddress =
      typeof remote?.["address"] === "string"
        ? remote["address"]
        : typeof remote?.["ip"] === "string"
          ? remote["ip"]
          : null;
    const protocol = String(local?.["protocol"] || remote?.["protocol"] || "udp").toUpperCase();
    const rttSec =
      typeof selectedPair["currentRoundTripTime"] === "number"
        ? (selectedPair["currentRoundTripTime"] as number)
        : null;
    const rttMs = rttSec !== null ? Math.round(rttSec * 1000) : null;

    const classified = classifyIcePairLocality({
      localType,
      remoteType,
      localAddress,
      remoteAddress,
      hostOnlyProbe: allowHostPrflx,
    });

    return {
      isHostLan: classified.isHostLan,
      isDirectNat: classified.isDirectNat,
      hasPair: true,
      localType,
      remoteType,
      protocol,
      rttMs,
      icePath: classified.icePath,
    };
  } catch {
    return {
      isHostLan: false,
      isDirectNat: false,
      hasPair: false,
      localType: "unknown",
      remoteType: "unknown",
      protocol: "unknown",
      rttMs: null,
      icePath: "Unavailable",
    };
  }
}

export interface LanProbeResultMeta {
  rttMs?: number;
  diagnosis?: ProbeDiagnosis;
  icePath?: string;
  revealedDevice?: WireDeviceMeta;
}

interface LanProbeSession {
  pc: RTCPeerConnection;
  peerId: string;
  sessionId: string;
  stage: "host-only" | "stun-diagnostic";
  isStealth: boolean;
  isInitiator: boolean;
  localHostCount: number;
  remoteHostCount: number;
  localVerified: boolean;
  verifiedRttMs?: number;
  verifiedIcePath?: string;
  revealedDevice?: WireDeviceMeta;
  timer: ReturnType<typeof setTimeout>;
  closeTimer: ReturnType<typeof setTimeout> | null;
  pendingIce: RTCIceCandidateInit[];
  remoteSet: boolean;
  resolved: boolean;
}

function parseLanHelloDevice(raw: unknown): WireDeviceMeta | null {
  if (typeof raw !== "string" || raw.length > 2048 || !raw.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(raw) as { type?: unknown; device?: Record<string, unknown> };
    if (parsed?.type !== "lan-hello" || !parsed.device || typeof parsed.device !== "object") {
      return null;
    }
    const d = parsed.device;
    const name =
      typeof d.name === "string"
        ? d.name.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 36)
        : "";
    const os = typeof d.os === "string" ? d.os.trim().slice(0, 24) || "Device" : "Device";
    const browser =
      typeof d.browser === "string" ? d.browser.trim().slice(0, 24) || "Browser" : "Browser";
    const ff = d.formFactor;
    if (
      !name ||
      (ff !== "phone" && ff !== "tablet" && ff !== "laptop" && ff !== "desktop")
    ) {
      return null;
    }
    const instanceId =
      typeof d.instanceId === "string" && /^[a-zA-Z0-9_-]{8,48}$/.test(d.instanceId)
        ? d.instanceId
        : undefined;
    return instanceId ? { name, os, browser, formFactor: ff, instanceId } : { name, os, browser, formFactor: ff };
  } catch {
    return null;
  }
}

interface ActiveTransferSession {
  transferId: string;
  peerId: string;
  direction: "sending" | "receiving";
  pc: RTCPeerConnection;
  controlDc: RTCDataChannel | null;
  dataDcs: RTCDataChannel[];
  offerSent: boolean;
  pendingIce: RTCIceCandidateInit[];
  remoteSet: boolean;
  cancelled: boolean;
  caps: DeviceCapabilities;
  profile: TransportProfile;
  pairKind: PeerPairKind;
  adaptive: AdaptiveTransferController;
  speedTracker: SpeedTracker | null;
  lastMeasuredReceiverBps: number | null;
  diagnostics: TransferDiagnostics;
  lastEmitAt: number;
  lastDiagnosticsAt: number;
  // Sender backpressure wakeup hook (single persistent handler, zero add/remove churn)
  drainWakeup: (() => void) | null;
  yielder: { yieldNow: () => Promise<void>; close: () => void };
  // Sender resources
  filesToSend?: Map<string, File>;
  senderHasher?: SenderHashSession;
  connectTimer: ReturnType<typeof setTimeout> | null;
  wakeLock: WakeLockSentinel | null;
  // Receiver resources
  manifest?: FileManifestItem[];
  receiver?: BatchedFileReceiver;
  fileReady: boolean;
  earlyFrames: Uint8Array[];
  currentFileIndex: number;
  currentFileId?: string;
  currentFileName?: string;
  currentFileMime?: string;
  currentFileSize: number;
  currentFileBytes: number;
  fileBytesCompleteResolver: (() => void) | null;
  controlChain: Promise<void>;
  // Sender file-ack waiters
  ackResolvers: Map<string, (ack: { verified: boolean; error?: string }) => void>;
  // Transfer ICE telemetry for clear hotspot failure diagnostics
  localHostCandidates: number;
  localSrflxCandidates: number;
  remoteCandidates: number;
  // Totals
  bytesTransferred: number;
  totalBytes: number;
  lanVerified: boolean;
  safetyCode: string | null;
}

export interface WebRtcManagerCallbacks {
  sendSignal: SendSignalFn;
  getPeer: (peerId: string) => PeerDevice | undefined;
  getLocalDeviceMeta: () => WireDeviceMeta;
  isStealthPeer: (peerId: string) => boolean;
  isSafari: () => boolean;
  isIOS: () => boolean;
  getTransportProfile: () => TransportProfile;
  onLanStatusUpdate: (
    peerId: string,
    status: LanTrustStatus,
    meta?: LanProbeResultMeta
  ) => void;
  onIncomingOffer: (offer: IncomingTransferOffer | null) => void;
  onTransferUpdate: (transfer: ActiveTransfer | null) => void;
}

export class GhostDropWebRtcManager {
  private readonly callbacks: WebRtcManagerCallbacks;
  private probes = new Map<string, LanProbeSession>();
  private transfer: ActiveTransferSession | null = null;
  private transferState: ActiveTransfer | null = null;

  constructor(callbacks: WebRtcManagerCallbacks) {
    this.callbacks = callbacks;
  }

  destroy(): void {
    for (const probe of this.probes.values()) {
      this.cleanupProbe(probe);
    }
    this.probes.clear();
    if (this.transfer) {
      void this.teardownTransfer(this.transfer, false);
      this.transfer = null;
    }
  }

  // =========================================================================
  // 1. ACTIVE LOCAL LAN / HOTSPOT VERIFICATION PROBE (TWO-STAGE + STEALTH)
  // =========================================================================

  startLanProbe(
    selfId: string,
    peerId: string,
    options?: { isStealth?: boolean; forceInitiate?: boolean }
  ): void {
    const isStealth = Boolean(options?.isStealth);
    const forceInitiate = Boolean(options?.forceInitiate);
    if (typeof RTCPeerConnection === "undefined") {
      if (!isStealth) {
        this.callbacks.onLanStatusUpdate(peerId, "unverified", {
          diagnosis: "no-local-candidates",
        });
      }
      return;
    }
    if (!forceInitiate && selfId >= peerId) return;
    if (this.probes.has(peerId)) return;

    const sessionId = `lan-${randomId()}`;
    const pc = new RTCPeerConnection({ iceServers: HOST_ONLY_ICE_SERVERS });

    const probe: LanProbeSession = {
      pc,
      peerId,
      sessionId,
      stage: "host-only",
      isStealth,
      isInitiator: true,
      localHostCount: 0,
      remoteHostCount: 0,
      localVerified: false,
      pendingIce: [],
      remoteSet: false,
      resolved: false,
      closeTimer: null,
      timer: setTimeout(() => {
        if (!probe.resolved) {
          this.handleProbeFailureOrFallback(probe, "timeout");
        }
      }, LAN_PROBE_TIMEOUT_MS),
    };

    this.probes.set(peerId, probe);

    const dc = pc.createDataChannel("ghostdrop-lan-probe", { ordered: true });
    this.attachProbeHandlers(probe, dc);

    void (async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (offer.sdp) {
          this.callbacks.sendSignal({
            type: "signal",
            to: peerId,
            channel: "lan-probe",
            sessionId,
            payload: { kind: "sdp", sdpType: "offer", sdp: offer.sdp },
          });
        }
      } catch {
        this.handleProbeFailureOrFallback(probe, "isolated");
      }
    })();
  }

  private startStunDiagnosticProbe(
    peerId: string,
    priorLocalHostCount: number,
    priorRemoteHostCount: number
  ): void {
    if (typeof RTCPeerConnection === "undefined") return;
    if (this.callbacks.isStealthPeer(peerId)) return;

    const existing = this.probes.get(peerId);
    if (existing) {
      this.cleanupProbe(existing);
      this.probes.delete(peerId);
    }

    const sessionId = `lan-stun-${randomId()}`;
    const pc = new RTCPeerConnection({
      iceServers: DIRECT_ICE_SERVERS,
      iceCandidatePoolSize: 2,
    });

    const probe: LanProbeSession = {
      pc,
      peerId,
      sessionId,
      stage: "stun-diagnostic",
      isStealth: false,
      isInitiator: true,
      localHostCount: priorLocalHostCount,
      remoteHostCount: priorRemoteHostCount,
      localVerified: false,
      pendingIce: [],
      remoteSet: false,
      resolved: false,
      closeTimer: null,
      timer: setTimeout(() => {
        if (!probe.resolved) {
          this.handleProbeFailureOrFallback(probe, "timeout");
        }
      }, STUN_DIAGNOSTIC_PROBE_TIMEOUT_MS),
    };

    this.probes.set(peerId, probe);

    const dc = pc.createDataChannel("ghostdrop-lan-probe", { ordered: true });
    this.attachProbeHandlers(probe, dc);

    void (async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (offer.sdp) {
          this.callbacks.sendSignal({
            type: "signal",
            to: peerId,
            channel: "lan-probe",
            sessionId,
            payload: { kind: "sdp", sdpType: "offer", sdp: offer.sdp },
          });
        }
      } catch {
        this.handleProbeFailureOrFallback(probe, "isolated");
      }
    })();
  }

  cancelLanProbe(peerId: string): void {
    const existing = this.probes.get(peerId);
    if (existing) {
      this.cleanupProbe(existing);
      this.probes.delete(peerId);
    }
  }

  async handleLanProbeSignal(
    fromPeerId: string,
    sessionId: string,
    payload:
      | { kind: "sdp"; sdpType: "offer" | "answer"; sdp: string }
      | {
          kind: "ice";
          candidate: string;
          sdpMid: string | null;
          sdpMLineIndex: number | null;
        }
      | { kind: "hangup"; reason?: string }
  ): Promise<void> {
    if (typeof RTCPeerConnection === "undefined") return;

    if (payload.kind === "hangup") {
      this.cancelLanProbe(fromPeerId);
      return;
    }

    let probe = this.probes.get(fromPeerId);

    if (payload.kind === "sdp" && payload.sdpType === "offer") {
      const isStealth = this.callbacks.isStealthPeer(fromPeerId);
      const isStunStage = sessionId.startsWith("lan-stun-");
      // Security: never run STUN diagnostic probes against unverified stealth bridge peers
      if (isStealth && isStunStage) {
        return;
      }

      if (probe) {
        this.cleanupProbe(probe);
        this.probes.delete(fromPeerId);
      }
      const pc = new RTCPeerConnection(
        isStunStage
          ? { iceServers: DIRECT_ICE_SERVERS, iceCandidatePoolSize: 2 }
          : { iceServers: HOST_ONLY_ICE_SERVERS }
      );
      probe = {
        pc,
        peerId: fromPeerId,
        sessionId,
        stage: isStunStage ? "stun-diagnostic" : "host-only",
        isStealth,
        isInitiator: false,
        localHostCount: 0,
        remoteHostCount: 0,
        localVerified: false,
        pendingIce: [],
        remoteSet: false,
        resolved: false,
        closeTimer: null,
        timer: setTimeout(() => {
          if (probe && !probe.resolved) {
            this.handleProbeFailureOrFallback(probe, "timeout");
          }
        }, isStunStage ? STUN_DIAGNOSTIC_PROBE_TIMEOUT_MS : LAN_PROBE_TIMEOUT_MS),
      };
      this.probes.set(fromPeerId, probe);
      this.attachProbeHandlers(probe, null);

      try {
        await pc.setRemoteDescription({ type: "offer", sdp: payload.sdp });
        probe.remoteSet = true;
        await this.flushProbeIce(probe);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (answer.sdp) {
          this.callbacks.sendSignal({
            type: "signal",
            to: fromPeerId,
            channel: "lan-probe",
            sessionId,
            payload: { kind: "sdp", sdpType: "answer", sdp: answer.sdp },
          });
        }
      } catch {
        this.handleProbeFailureOrFallback(probe, "isolated");
      }
      return;
    }

    if (!probe || probe.sessionId !== sessionId) return;

    if (payload.kind === "sdp" && payload.sdpType === "answer") {
      try {
        await probe.pc.setRemoteDescription({ type: "answer", sdp: payload.sdp });
        probe.remoteSet = true;
        await this.flushProbeIce(probe);
      } catch {
        this.handleProbeFailureOrFallback(probe, "isolated");
      }
      return;
    }

    if (payload.kind === "ice") {
      const parsed = parseIceCandidateLine(payload.candidate);
      if (probe.stage === "host-only") {
        if (!payload.candidate.includes(" typ host")) return;
        probe.remoteHostCount += 1;
      } else if (parsed?.type === "host") {
        probe.remoteHostCount += 1;
      }
      const candidateInit: RTCIceCandidateInit = {
        candidate: payload.candidate,
        sdpMid: payload.sdpMid,
        sdpMLineIndex: payload.sdpMLineIndex,
      };
      if (probe.remoteSet) {
        try {
          await probe.pc.addIceCandidate(candidateInit);
        } catch {
          // Ignore stale/invalid candidates
        }
      } else {
        probe.pendingIce.push(candidateInit);
      }
    }
  }

  private attachProbeHandlers(probe: LanProbeSession, initiatorDc: RTCDataChannel | null): void {
    const { pc, peerId, sessionId } = probe;

    pc.onicecandidate = (event) => {
      if (!event.candidate || !event.candidate.candidate) return;
      const candStr = event.candidate.candidate;
      if (probe.stage === "host-only") {
        if (!candStr.includes(" typ host")) return;
        probe.localHostCount += 1;
      } else if (candStr.includes(" typ host")) {
        probe.localHostCount += 1;
      }
      this.callbacks.sendSignal({
        type: "signal",
        to: peerId,
        channel: "lan-probe",
        sessionId,
        payload: {
          kind: "ice",
          candidate: candStr,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
        },
      });
    };

    let verifying = false;
    const scheduleCleanClose = (delayMs: number) => {
      if (probe.closeTimer) clearTimeout(probe.closeTimer);
      probe.closeTimer = setTimeout(() => {
        this.cleanupProbe(probe);
        if (this.probes.get(peerId) === probe) {
          this.probes.delete(peerId);
        }
      }, delayMs);
    };

    const verifyAndFinish = async () => {
      if (probe.resolved || verifying) return;
      verifying = true;

      const hostOnlyMode = probe.stage === "host-only";

      for (let attempt = 0; attempt < 10; attempt++) {
        if (probe.resolved) return;
        const check = await inspectCandidatePair(pc, hostOnlyMode);
        if (check.isHostLan) {
          probe.resolved = true;
          probe.localVerified = true;
          probe.verifiedRttMs = check.rttMs ?? undefined;
          probe.verifiedIcePath = check.icePath;

          this.callbacks.sendSignal({
            type: "probe-verified",
            peerId,
          });
          this.callbacks.onLanStatusUpdate(peerId, "verified", {
            rttMs: probe.verifiedRttMs,
            diagnosis: "verified-local",
            icePath: check.icePath,
            revealedDevice: probe.revealedDevice,
          });

          // Give encrypted lan-hello metadata exchange time to finish before closing
          scheduleCleanClose(probe.revealedDevice ? 250 : 700);
          return;
        }
        if (check.hasPair) {
          if (!hostOnlyMode && check.isDirectNat && !probe.isStealth) {
            probe.resolved = true;
            this.callbacks.onLanStatusUpdate(peerId, "unverified", {
              rttMs: check.rttMs ?? undefined,
              diagnosis: "nat-direct",
              icePath: check.icePath,
            });
            scheduleCleanClose(250);
            return;
          }
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }

      if (!probe.resolved) {
        this.handleProbeFailureOrFallback(probe, "isolated");
      }
    };

    const bindChannel = (dc: RTCDataChannel) => {
      dc.onopen = () => {
        try {
          // Exchange device metadata directly over the encrypted local WebRTC channel
          // (never exposed via signaling for stealth dual-stack / IPv6 /56 bridge peers)
          dc.send(
            JSON.stringify({
              type: "lan-hello",
              device: this.callbacks.getLocalDeviceMeta(),
            })
          );
        } catch {
          // Ignore send errors on closing channel
        }
        void verifyAndFinish();
      };
      dc.onmessage = (event) => {
        const revealed = parseLanHelloDevice(event.data);
        if (revealed) {
          probe.revealedDevice = revealed;
          if (probe.localVerified) {
            this.callbacks.onLanStatusUpdate(peerId, "verified", {
              rttMs: probe.verifiedRttMs,
              diagnosis: "verified-local",
              icePath: probe.verifiedIcePath,
              revealedDevice: revealed,
            });
            scheduleCleanClose(200);
            return;
          }
        }
        void verifyAndFinish();
      };
    };

    if (initiatorDc) {
      bindChannel(initiatorDc);
    } else {
      pc.ondatachannel = (event) => {
        bindChannel(event.channel);
      };
    }

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === "failed") {
        this.handleProbeFailureOrFallback(probe, "isolated");
      }
    };
  }

  private async flushProbeIce(probe: LanProbeSession): Promise<void> {
    while (probe.pendingIce.length > 0) {
      const next = probe.pendingIce.shift();
      if (!next) continue;
      try {
        await probe.pc.addIceCandidate(next);
      } catch {
        // Ignore
      }
    }
  }

  private handleProbeFailureOrFallback(
    probe: LanProbeSession,
    reason: "timeout" | "isolated"
  ): void {
    if (probe.resolved) return;
    probe.resolved = true;

    const { peerId, stage, isStealth, isInitiator, localHostCount, remoteHostCount } = probe;
    this.cleanupProbe(probe);
    if (this.probes.get(peerId) === probe) {
      this.probes.delete(peerId);
    }

    // Stealth bridge peers stay strictly silent and invisible on host-only failure
    if (isStealth) {
      return;
    }

    // For primary-room peers whose host-only mDNS probe failed (common on hotspots
    // blocking UDP 5353 multicast), run Stage B STUN-assisted diagnostic probe to
    // determine whether a direct private-subnet or NAT-hairpin P2P path exists.
    if (stage === "host-only" && isInitiator) {
      this.startStunDiagnosticProbe(peerId, localHostCount, remoteHostCount);
      return;
    }

    const diagnosis: ProbeDiagnosis =
      localHostCount === 0
        ? "no-local-candidates"
        : reason === "timeout" && stage === "host-only"
          ? "timeout"
          : "isolated";

    this.callbacks.onLanStatusUpdate(peerId, "unverified", { diagnosis });
  }

  private cleanupProbe(probe: LanProbeSession): void {
    clearTimeout(probe.timer);
    if (probe.closeTimer) {
      clearTimeout(probe.closeTimer);
      probe.closeTimer = null;
    }
    try {
      probe.pc.onicecandidate = null;
      probe.pc.ondatachannel = null;
      probe.pc.oniceconnectionstatechange = null;
      probe.pc.close();
    } catch {
      // Ignore
    }
  }

  // =========================================================================
  // 2. DUAL-PLANE RELIABLE UNORDERED P2P FILE TRANSFER ENGINE (v1.2)
  // =========================================================================

  async sendFilesToPeer(peer: PeerDevice, files: File[]): Promise<void> {
    if (files.length === 0) return;

    if (this.transfer) {
      await this.cancelActiveTransfer();
    }

    const transferId = randomId();
    const manifest: FileManifestItem[] = [];
    const fileMap = new Map<string, File>();
    let totalBytes = 0;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const fileId = `f-${i}-${randomId().slice(0, 8)}`;
      manifest.push({
        id: fileId,
        name: file.name || `file-${i + 1}`,
        size: file.size,
        type: file.type || "application/octet-stream",
      });
      fileMap.set(fileId, file);
      totalBytes += file.size;
    }

    const caps = detectDeviceCapabilities(this.callbacks.isIOS(), this.callbacks.isSafari());
    const profile = this.callbacks.getTransportProfile();
    const pairKind = classifyPeerPair(
      this.callbacks.isIOS() || this.callbacks.isSafari(),
      peer
    );
    const adaptive = new AdaptiveTransferController(caps, undefined, profile, pairKind);
    const senderHasher = new SenderHashSession();

    const pc = new RTCPeerConnection({
      iceServers: DIRECT_ICE_SERVERS,
      iceCandidatePoolSize: 2,
    });

    // Plane 1: Dedicated ordered control channel (never blocked behind file chunks)
    const controlDc = pc.createDataChannel(CONTROL_CHANNEL_LABEL, { ordered: true });

    // Plane 2: Benchmark-driven single ordered channel (v1.3) OR 2 unordered channels (v1.2 fallback)
    const dataDcs: RTCDataChannel[] = [];
    const perChannelLow = Math.max(
      64 * 1024,
      Math.floor(adaptive.lowThresholdBytes / adaptive.dataChannelCount)
    );
    if (adaptive.orderedData) {
      const ordDc = pc.createDataChannel(ORDERED_DATA_CHANNEL_LABEL, { ordered: true });
      ordDc.binaryType = "arraybuffer";
      ordDc.bufferedAmountLowThreshold = perChannelLow;
      dataDcs.push(ordDc);
    } else {
      for (let idx = 0; idx < adaptive.dataChannelCount; idx++) {
        const dataDc = pc.createDataChannel(`${DATA_CHANNEL_PREFIX}${idx}`, {
          ordered: false,
        });
        dataDc.binaryType = "arraybuffer";
        dataDc.bufferedAmountLowThreshold = perChannelLow;
        dataDcs.push(dataDc);
      }
    }

    const initialDiagnostics: TransferDiagnostics = {
      transportProfile: profile,
      profileLabel: adaptive.profileLabel,
      icePath: "Negotiating",
      localCandidateType: "unknown",
      remoteCandidateType: "unknown",
      protocol: "UDP",
      rttMs: peer.lanRttMs ?? null,
      sctpMaxMessageBytes: null,
      dataChannelCount: adaptive.dataChannelCount,
      unorderedData: !adaptive.orderedData,
      activeChunkBytes: adaptive.currentChunkBytes + CHUNK_HEADER_BYTES,
      highWatermarkBytes: adaptive.highWatermarkBytes,
      backpressurePauses: 0,
      avgBackpressureWaitMs: 0,
      receiverFlushes: 0,
      receiverQueueDepth: 0,
      receiverPeakQueueDepth: 0,
      outOfOrderChunks: 0,
      hashEngine: senderHasher.engine,
      storageEngine: "stream-slice",
    };

    const session: ActiveTransferSession = {
      transferId,
      peerId: peer.id,
      direction: "sending",
      pc,
      controlDc,
      dataDcs,
      offerSent: false,
      pendingIce: [],
      remoteSet: false,
      cancelled: false,
      caps,
      profile,
      pairKind,
      adaptive,
      speedTracker: null,
      lastMeasuredReceiverBps: null,
      diagnostics: initialDiagnostics,
      lastEmitAt: 0,
      lastDiagnosticsAt: 0,
      drainWakeup: null,
      yielder: createMacrotaskYielder(),
      filesToSend: fileMap,
      senderHasher,
      connectTimer: null,
      wakeLock: null,
      fileReady: false,
      earlyFrames: [],
      currentFileIndex: -1,
      currentFileSize: 0,
      currentFileBytes: 0,
      fileBytesCompleteResolver: null,
      controlChain: Promise.resolve(),
      ackResolvers: new Map(),
      localHostCandidates: 0,
      localSrflxCandidates: 0,
      remoteCandidates: 0,
      bytesTransferred: 0,
      totalBytes,
      lanVerified: peer.lanStatus === "verified",
      safetyCode: null,
    };

    this.transfer = session;
    this.emitTransferState({
      transferId,
      peerId: peer.id,
      peerName: peer.name,
      direction: "sending",
      status: "connecting",
      files: manifest.map((f) => ({
        ...f,
        transferredBytes: 0,
        status: "pending",
      })),
      totalBytes,
      transferredBytes: 0,
      bytesPerSecond: 0,
      averageBytesPerSecond: 0,
      peakBytesPerSecond: 0,
      elapsedMs: 0,
      etaSeconds: null,
      safetyCode: null,
      lanVerified: session.lanVerified,
      diagnostics: initialDiagnostics,
      startedAt: Date.now(),
    });

    await this.acquireWakeLock(session);
    this.attachTransferPcHandlers(session, peer.name);

    session.connectTimer = setTimeout(() => {
      if (this.transfer === session && this.transferState?.status === "connecting") {
        this.failTransfer(
          session,
          this.describeDirectFailure(session, peer.name, true)
        );
      }
    }, CONNECT_TIMEOUT_MS);

    const maybeSendOffer = () => {
      if (this.transfer !== session || session.cancelled || session.offerSent) return;
      if (controlDc.readyState !== "open") return;
      const openDataCount = dataDcs.filter((d) => d.readyState === "open").length;
      if (openDataCount === 0) return;

      session.offerSent = true;
      this.clearConnectTimer(session);

      const negotiatedMax = pc.sctp?.maxMessageSize;
      session.adaptive = new AdaptiveTransferController(
        caps,
        negotiatedMax,
        session.profile,
        session.pairKind
      );
      this.applyLowThresholds(session);

      void this.refreshConnectionDiagnostics(session).then(() => {
        if (this.transfer !== session || session.cancelled) return;
        this.patchTransferState({
          status: "waiting-accept",
          safetyCode: session.safetyCode,
          lanVerified: session.lanVerified,
          diagnostics: { ...session.diagnostics },
        });
        this.sendControl(controlDc, {
          type: "offer",
          transferId,
          files: manifest,
          totalBytes,
          maxChunkBytes: session.adaptive.maxChunkBytes + CHUNK_HEADER_BYTES,
          transportProfile: session.profile,
          profileLabel: session.adaptive.profileLabel,
        });
      });
    };

    controlDc.onopen = maybeSendOffer;
    controlDc.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      this.handleSenderControlMessage(session, event.data, manifest);
    };
    controlDc.onclose = () => {
      if (
        this.transfer === session &&
        !session.cancelled &&
        this.transferState &&
        !["completed", "declined", "cancelled", "error"].includes(this.transferState.status)
      ) {
        this.failTransfer(
          session,
          "Connection closed before transfer finished. Keep GhostDrop open on both devices."
        );
      }
    };

    for (const d of dataDcs) {
      d.onopen = maybeSendOffer;
      // Single persistent bufferedamountlow listener per channel (zero add/remove churn!)
      d.onbufferedamountlow = () => {
        if (session.drainWakeup && this.totalBufferedAmount(session) <= session.adaptive.lowThresholdBytes) {
          const wake = session.drainWakeup;
          session.drainWakeup = null;
          wake();
        }
      };
      d.onclose = () => {
        if (session.drainWakeup) {
          const wake = session.drainWakeup;
          session.drainWakeup = null;
          wake();
        }
      };
    }

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (offer.sdp) {
        const sent = this.callbacks.sendSignal({
          type: "signal",
          to: peer.id,
          channel: "transfer",
          sessionId: transferId,
          payload: { kind: "sdp", sdpType: "offer", sdp: offer.sdp },
        });
        if (!sent) {
          this.failTransfer(
            session,
            "Signaling connection is offline. Reconnect to Wi-Fi and try again."
          );
        }
      }
    } catch {
      this.failTransfer(session, "Could not start WebRTC connection on this browser.");
    }
  }

  async handleTransferSignal(
    fromPeerId: string,
    sessionId: string,
    payload:
      | { kind: "sdp"; sdpType: "offer" | "answer"; sdp: string }
      | {
          kind: "ice";
          candidate: string;
          sdpMid: string | null;
          sdpMLineIndex: number | null;
        }
      | { kind: "hangup"; reason?: string }
  ): Promise<void> {
    if (payload.kind === "hangup") {
      if (this.transfer && this.transfer.transferId === sessionId) {
        this.callbacks.onIncomingOffer(null);
        this.patchTransferState({ status: "cancelled" });
        await this.teardownTransfer(this.transfer, false);
        this.transfer = null;
      }
      return;
    }

    if (payload.kind === "sdp" && payload.sdpType === "offer") {
      const peer = this.callbacks.getPeer(fromPeerId);
      if (!peer) return;

      if (
        this.transfer &&
        this.transferState &&
        ["connecting", "waiting-accept", "transferring", "verifying"].includes(
          this.transferState.status
        )
      ) {
        this.callbacks.sendSignal({
          type: "signal",
          to: fromPeerId,
          channel: "transfer",
          sessionId,
          payload: { kind: "hangup", reason: "busy" },
        });
        return;
      }

      if (this.transfer) {
        await this.teardownTransfer(this.transfer, false);
        this.transfer = null;
      }

      const caps = detectDeviceCapabilities(this.callbacks.isIOS(), this.callbacks.isSafari());
      const profile = this.callbacks.getTransportProfile();
      const pairKind = classifyPeerPair(
        this.callbacks.isIOS() || this.callbacks.isSafari(),
        peer
      );
      const adaptive = new AdaptiveTransferController(caps, undefined, profile, pairKind);
      const receiver = new BatchedFileReceiver(
        adaptive.writeBatchBytes,
        this.callbacks.isSafari()
      );
      const pc = new RTCPeerConnection({
      iceServers: DIRECT_ICE_SERVERS,
      iceCandidatePoolSize: 2,
    });

      const initialDiagnostics: TransferDiagnostics = {
        transportProfile: profile,
        profileLabel: adaptive.profileLabel,
        icePath: "Negotiating",
        localCandidateType: "unknown",
        remoteCandidateType: "unknown",
        protocol: "UDP",
        rttMs: peer.lanRttMs ?? null,
        sctpMaxMessageBytes: null,
        dataChannelCount: 0,
        unorderedData: !adaptive.orderedData,
        activeChunkBytes: adaptive.currentChunkBytes + CHUNK_HEADER_BYTES,
        highWatermarkBytes: adaptive.highWatermarkBytes,
        backpressurePauses: 0,
        avgBackpressureWaitMs: 0,
        receiverFlushes: 0,
        receiverQueueDepth: 0,
        receiverPeakQueueDepth: 0,
        outOfOrderChunks: 0,
        hashEngine: receiver.hashEngine,
        storageEngine: receiver.activeMode,
      };

      const session: ActiveTransferSession = {
        transferId: sessionId,
        peerId: fromPeerId,
        direction: "receiving",
        pc,
        controlDc: null,
        dataDcs: [],
        offerSent: false,
        pendingIce: [],
        remoteSet: false,
        cancelled: false,
        caps,
        profile,
        pairKind,
        adaptive,
        speedTracker: null,
        lastMeasuredReceiverBps: null,
        diagnostics: initialDiagnostics,
        lastEmitAt: 0,
        lastDiagnosticsAt: 0,
        drainWakeup: null,
        yielder: createMacrotaskYielder(),
        receiver,
        connectTimer: null,
        wakeLock: null,
        fileReady: false,
        earlyFrames: [],
        currentFileIndex: -1,
        currentFileSize: 0,
        currentFileBytes: 0,
        fileBytesCompleteResolver: null,
        controlChain: Promise.resolve(),
        ackResolvers: new Map(),
        localHostCandidates: 0,
        localSrflxCandidates: 0,
        remoteCandidates: 0,
        bytesTransferred: 0,
        totalBytes: 0,
        lanVerified: peer.lanStatus === "verified",
        safetyCode: null,
      };
      this.transfer = session;
      this.attachTransferPcHandlers(session, peer.name);

      pc.ondatachannel = (event) => {
        const dc = event.channel;
        dc.binaryType = "arraybuffer";

        const negotiatedMax = pc.sctp?.maxMessageSize;
        session.adaptive = new AdaptiveTransferController(
          caps,
          negotiatedMax,
          session.profile,
          session.pairKind
        );

        if (dc.label === CONTROL_CHANNEL_LABEL || dc.label === "ghostdrop-transfer") {
          session.controlDc = dc;
          dc.onmessage = (msgEvent) => {
            if (typeof msgEvent.data === "string") {
              this.handleReceiverControlMessage(session, peer, msgEvent.data);
            }
          };
          dc.onclose = () => {
            if (
              this.transfer === session &&
              !session.cancelled &&
              this.transferState &&
              !["completed", "declined", "cancelled", "error"].includes(
                this.transferState.status
              )
            ) {
              this.failTransfer(
                session,
                "Sender disconnected before transfer completed."
              );
            }
          };
        } else if (dc.label.startsWith(DATA_CHANNEL_PREFIX)) {
          session.dataDcs.push(dc);
          session.diagnostics.dataChannelCount = session.dataDcs.length;
          session.diagnostics.unorderedData = !dc.ordered;
          dc.onmessage = (msgEvent) => {
            if (msgEvent.data instanceof ArrayBuffer) {
              this.handleReceiverBinaryFrame(session, new Uint8Array(msgEvent.data));
            } else if (msgEvent.data instanceof Blob) {
              void (msgEvent.data as Blob).arrayBuffer().then((buf) => {
                this.handleReceiverBinaryFrame(session, new Uint8Array(buf));
              });
            }
          };
        }
      };

      try {
        await pc.setRemoteDescription({ type: "offer", sdp: payload.sdp });
        session.remoteSet = true;
        await this.flushTransferIce(session);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (answer.sdp) {
          this.callbacks.sendSignal({
            type: "signal",
            to: fromPeerId,
            channel: "transfer",
            sessionId,
            payload: { kind: "sdp", sdpType: "answer", sdp: answer.sdp },
          });
        }
      } catch {
        await this.teardownTransfer(session, true);
        if (this.transfer === session) this.transfer = null;
      }
      return;
    }

    const session = this.transfer;
    if (!session || session.transferId !== sessionId) return;

    if (payload.kind === "sdp" && payload.sdpType === "answer") {
      try {
        await session.pc.setRemoteDescription({ type: "answer", sdp: payload.sdp });
        session.remoteSet = true;
        await this.flushTransferIce(session);
      } catch {
        this.failTransfer(session, "Failed to negotiate direct WebRTC session.");
      }
      return;
    }

    if (payload.kind === "ice") {
      session.remoteCandidates += 1;
      const init: RTCIceCandidateInit = {
        candidate: payload.candidate,
        sdpMid: payload.sdpMid,
        sdpMLineIndex: payload.sdpMLineIndex,
      };
      if (session.remoteSet) {
        try {
          await session.pc.addIceCandidate(init);
        } catch {
          // Ignore stale ICE
        }
      } else {
        session.pendingIce.push(init);
      }
    }
  }

  async acceptIncomingOffer(transferId: string): Promise<void> {
    const session = this.transfer;
    if (!session || session.transferId !== transferId || !session.controlDc || !session.manifest) {
      return;
    }
    const peer = this.callbacks.getPeer(session.peerId);
    this.callbacks.onIncomingOffer(null);
    await this.acquireWakeLock(session);

    const now = performance.now();
    session.speedTracker = new SpeedTracker(now);
    session.lastEmitAt = now;
    session.lastDiagnosticsAt = now;

    this.emitTransferState({
      transferId,
      peerId: session.peerId,
      peerName: peer?.name || "Nearby device",
      direction: "receiving",
      status: "transferring",
      files: session.manifest.map((f) => ({
        ...f,
        transferredBytes: 0,
        status: "pending",
      })),
      totalBytes: session.totalBytes,
      transferredBytes: 0,
      bytesPerSecond: 0,
      averageBytesPerSecond: 0,
      peakBytesPerSecond: 0,
      elapsedMs: 0,
      etaSeconds: null,
      safetyCode: session.safetyCode,
      lanVerified: session.lanVerified,
      storageMode: session.receiver?.activeMode,
      diagnostics: { ...session.diagnostics },
      startedAt: Date.now(),
    });

    this.sendControl(session.controlDc, {
      type: "accept",
      transferId,
      maxChunkBytes: session.adaptive.maxChunkBytes + CHUNK_HEADER_BYTES,
    });
  }

  async declineIncomingOffer(transferId: string): Promise<void> {
    const session = this.transfer;
    this.callbacks.onIncomingOffer(null);
    if (!session || session.transferId !== transferId) return;
    if (session.controlDc && session.controlDc.readyState === "open") {
      this.sendControl(session.controlDc, { type: "decline", transferId });
    }
    await this.teardownTransfer(session, false);
    if (this.transfer === session) {
      this.transfer = null;
    }
  }

  async cancelActiveTransfer(): Promise<void> {
    const session = this.transfer;
    this.callbacks.onIncomingOffer(null);
    if (!session) return;
    session.cancelled = true;
    if (session.drainWakeup) {
      const wake = session.drainWakeup;
      session.drainWakeup = null;
      wake();
    }
    if (session.fileBytesCompleteResolver) {
      const resolve = session.fileBytesCompleteResolver;
      session.fileBytesCompleteResolver = null;
      resolve();
    }
    if (session.controlDc && session.controlDc.readyState === "open") {
      this.sendControl(session.controlDc, { type: "cancel", transferId: session.transferId });
    }
    this.patchTransferState({ status: "cancelled" });
    await this.teardownTransfer(session, true);
    if (this.transfer === session) {
      this.transfer = null;
    }
  }

  dismissTransferSummary(): void {
    this.transferState = null;
    this.callbacks.onTransferUpdate(null);
  }

  // =========================================================================
  // SENDER PIPELINED ENGINE (BDP WATERMARKS + PARALLEL UNORDERED CHANNELS)
  // =========================================================================

  private handleSenderControlMessage(
    session: ActiveTransferSession,
    raw: string,
    manifest: FileManifestItem[]
  ): void {
    let msg: ControlMessage;
    try {
      msg = JSON.parse(raw) as ControlMessage;
    } catch {
      return;
    }

    if (msg.type === "decline" && msg.transferId === session.transferId) {
      session.cancelled = true;
      this.patchTransferState({ status: "declined" });
      void this.teardownTransfer(session, false);
      if (this.transfer === session) this.transfer = null;
      return;
    }

    if (msg.type === "cancel" && msg.transferId === session.transferId) {
      session.cancelled = true;
      if (session.drainWakeup) {
        const wake = session.drainWakeup;
        session.drainWakeup = null;
        wake();
      }
      this.patchTransferState({ status: "cancelled" });
      void this.teardownTransfer(session, false);
      if (this.transfer === session) this.transfer = null;
      return;
    }

    if (msg.type === "accept" && msg.transferId === session.transferId) {
      if (msg.maxChunkBytes && Number.isFinite(msg.maxChunkBytes)) {
        const clampedMax = Math.min(session.caps.maxSafeChunkBytes, msg.maxChunkBytes);
        session.adaptive = new AdaptiveTransferController(
          { ...session.caps, maxSafeChunkBytes: clampedMax },
          session.pc.sctp?.maxMessageSize,
          session.profile,
          session.pairKind
        );
        this.applyLowThresholds(session);
      }
      void this.streamAllFiles(session, manifest);
      return;
    }

    if (msg.type === "recv-telemetry") {
      if (Number.isFinite(msg.receiverWireBps) && msg.receiverWireBps > 0) {
        session.lastMeasuredReceiverBps = msg.receiverWireBps;
        session.diagnostics.receiverMeasuredBps = msg.receiverWireBps;
      }
      return;
    }

    if (msg.type === "file-ack") {
      const resolver = session.ackResolvers.get(msg.fileId);
      if (resolver) {
        session.ackResolvers.delete(msg.fileId);
        resolver({ verified: msg.verified, error: msg.error });
      }
    }
  }

  private totalBufferedAmount(session: ActiveTransferSession): number {
    let total = 0;
    for (const dc of session.dataDcs) {
      if (dc.readyState === "open") {
        total += dc.bufferedAmount;
      }
    }
    return total;
  }

  private pickLeastBufferedDataChannel(session: ActiveTransferSession): RTCDataChannel | null {
    let best: RTCDataChannel | null = null;
    for (const dc of session.dataDcs) {
      if (dc.readyState !== "open") continue;
      if (!best || dc.bufferedAmount < best.bufferedAmount) {
        best = dc;
      }
    }
    return best;
  }

  private applyLowThresholds(session: ActiveTransferSession): void {
    const openCount = Math.max(
      1,
      session.dataDcs.filter((d) => d.readyState === "open").length || session.dataDcs.length
    );
    const perChannelLow = Math.max(
      64 * 1024,
      Math.floor(session.adaptive.lowThresholdBytes / openCount)
    );
    for (const dc of session.dataDcs) {
      try {
        dc.bufferedAmountLowThreshold = perChannelLow;
      } catch {
        // Ignore on closing channels
      }
    }
  }

  private async streamAllFiles(
    session: ActiveTransferSession,
    manifest: FileManifestItem[]
  ): Promise<void> {
    const controlDc = session.controlDc;
    if (!controlDc || controlDc.readyState !== "open" || !session.filesToSend || !session.senderHasher) {
      return;
    }

    const startNow = performance.now();
    session.speedTracker = new SpeedTracker(startNow);
    session.lastEmitAt = startNow;
    session.lastDiagnosticsAt = startNow;
    this.patchTransferState({ status: "transferring" });

    try {
      const readBlockBytes = session.adaptive.readBlockBytes;

      for (let fileIdx = 0; fileIdx < manifest.length; fileIdx++) {
        const item = manifest[fileIdx];
        if (session.cancelled) return;
        const file = session.filesToSend.get(item.id);
        if (!file) throw new Error(`Missing local file ${item.name}`);

        this.updateFileEntry(item.id, { status: "active" });
        session.senderHasher.startFile();

        this.sendControl(controlDc, {
          type: "file-start",
          fileIndex: fileIdx,
          fileId: item.id,
          name: item.name,
          size: item.size,
          mimeType: item.type,
        });

        let blockOffset = 0;
        let fileTransferred = 0;
        let burstBytesSinceYield = 0;

        let nextBlockPromise: Promise<ArrayBuffer> | null =
          file.size > 0
            ? file.slice(0, Math.min(readBlockBytes, file.size)).arrayBuffer()
            : null;

        while (nextBlockPromise) {
          if (session.cancelled || controlDc.readyState !== "open") return;

          const currentBlock = await nextBlockPromise;
          if (session.cancelled || controlDc.readyState !== "open") return;

          const currentBlockFileStart = blockOffset;
          blockOffset += currentBlock.byteLength;
          nextBlockPromise =
            blockOffset < file.size
              ? file
                  .slice(blockOffset, Math.min(blockOffset + readBlockBytes, file.size))
                  .arrayBuffer()
              : null;

          // Hash full 2-4 MB block asynchronously in Hash Web Worker
          session.senderHasher.updateBlock(currentBlock);

          const blockBytes = new Uint8Array(currentBlock);
          let pos = 0;

          while (pos < blockBytes.byteLength) {
            if (session.cancelled || controlDc.readyState !== "open") return;

            if (this.totalBufferedAmount(session) > session.adaptive.highWatermarkBytes) {
              const pauseStart = performance.now();
              await this.waitForBackpressure(session);
              if (session.cancelled || controlDc.readyState !== "open") return;
              session.adaptive.recordBackpressureWait(performance.now() - pauseStart);
              burstBytesSinceYield = 0;
            } else if (burstBytesSinceYield >= session.adaptive.burstYieldBytes) {
              // Yield briefly (< 0.1 ms) via MessageChannel so Safari/WebKit flushes SCTP packets
              // and refreshes dc.bufferedAmount without blocking the main thread
              burstBytesSinceYield = 0;
              await session.yielder.yieldNow();
              if (session.cancelled || controlDc.readyState !== "open") return;
            }

            const dataDc = this.pickLeastBufferedDataChannel(session);
            if (!dataDc) {
              throw new Error("All peer data channels closed unexpectedly.");
            }

            const payloadLen = Math.min(
              session.adaptive.currentChunkBytes,
              blockBytes.byteLength - pos
            );
            const byteOffset = currentBlockFileStart + pos;
            const frame = encodeChunkFrame(
              fileIdx,
              byteOffset,
              blockBytes.subarray(pos, pos + payloadLen)
            );

            dataDc.send(frame as unknown as ArrayBufferView<ArrayBuffer>);

            pos += payloadLen;
            fileTransferred += payloadLen;
            burstBytesSinceYield += payloadLen;
            session.bytesTransferred += payloadLen;

            this.maybeEmitProgress(session, item.id, fileTransferred, false);
          }
        }

        // Wait for Hash Web Worker to finalize SHA-256 while remaining SCTP buffer drains
        this.patchTransferState({ status: "verifying" });
        const sha256 = await session.senderHasher.digestHex();
        if (session.cancelled || controlDc.readyState !== "open") return;

        const ackPromise = new Promise<{ verified: boolean; error?: string }>((resolve) => {
          session.ackResolvers.set(item.id, resolve);
        });

        this.sendControl(controlDc, {
          type: "file-end",
          fileIndex: fileIdx,
          fileId: item.id,
          sha256,
        });

        const ack = await ackPromise;
        if (session.cancelled) return;
        if (!ack.verified) {
          throw new Error(ack.error || `Integrity verification failed for ${item.name}`);
        }

        this.updateFileEntry(item.id, {
          status: "done",
          transferredBytes: item.size,
          sha256,
          verified: true,
        });

        if (fileIdx < manifest.length - 1) {
          this.patchTransferState({ status: "transferring" });
        }
      }

      // Send final truthful sender telemetry before completing
      this.sendSenderTelemetry(session);
      this.sendControl(controlDc, {
        type: "transfer-complete",
        transferId: session.transferId,
      });

      const finalSpeed = session.speedTracker.record(
        session.totalBytes,
        performance.now(),
        session.totalBytes
      );

      this.syncDiagnosticsSnapshot(session);
      this.patchTransferState({
        status: "completed",
        transferredBytes: session.totalBytes,
        bytesPerSecond: finalSpeed.realtimeBps,
        averageBytesPerSecond: finalSpeed.averageBps,
        peakBytesPerSecond: finalSpeed.peakBps,
        elapsedMs: finalSpeed.elapsedMs,
        etaSeconds: 0,
        diagnostics: { ...session.diagnostics },
      });

      setTimeout(() => {
        void this.teardownTransfer(session, false);
        if (this.transfer === session) this.transfer = null;
      }, 450);
    } catch (err) {
      if (!session.cancelled) {
        this.failTransfer(
          session,
          err instanceof Error ? err.message : "Transfer interrupted unexpectedly."
        );
      }
    }
  }

  private waitForBackpressure(session: ActiveTransferSession): Promise<void> {
    if (this.totalBufferedAmount(session) <= session.adaptive.lowThresholdBytes) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (session.drainWakeup === finish) {
          session.drainWakeup = null;
        }
        clearInterval(safetyTimer);
        resolve();
      };
      session.drainWakeup = finish;
      // Crisp 25 ms fallback ONLY while paused in case Safari misses a bufferedamountlow transition
      const safetyTimer = setInterval(() => {
        if (
          session.cancelled ||
          session.controlDc?.readyState !== "open" ||
          this.totalBufferedAmount(session) <= session.adaptive.lowThresholdBytes
        ) {
          finish();
        }
      }, 25);
    });
  }

  private sendSenderTelemetry(session: ActiveTransferSession): void {
    if (!session.controlDc || session.controlDc.readyState !== "open") return;
    this.sendControl(session.controlDc, {
      type: "telemetry",
      chunkBytes: session.adaptive.currentChunkBytes + CHUNK_HEADER_BYTES,
      highWatermarkBytes: session.adaptive.highWatermarkBytes,
      backpressurePauses: session.adaptive.backpressurePauses,
    });
  }

  // =========================================================================
  // RECEIVER RANDOM-ACCESS OPFS ENGINE (UNORDERED DATA + ORDERED CONTROL)
  // =========================================================================

  private handleReceiverControlMessage(
    session: ActiveTransferSession,
    peer: PeerDevice,
    raw: string
  ): void {
    let msg: ControlMessage;
    try {
      msg = JSON.parse(raw) as ControlMessage;
    } catch {
      return;
    }

    if (msg.type === "offer") {
      if (!Array.isArray(msg.files) || msg.files.length === 0) return;
      session.manifest = msg.files;
      session.totalBytes = msg.totalBytes;
      if (msg.transportProfile) {
        session.diagnostics.transportProfile = msg.transportProfile;
      }
      if (msg.profileLabel) {
        session.diagnostics.profileLabel = msg.profileLabel;
      }

      void this.refreshConnectionDiagnostics(session).then(() => {
        if (this.transfer !== session || session.cancelled) return;
        this.callbacks.onIncomingOffer({
          transferId: msg.transferId,
          fromPeerId: peer.id,
          fromPeer: {
            ...peer,
            lanStatus: session.lanVerified ? "verified" : peer.lanStatus,
          },
          files: msg.files,
          totalBytes: msg.totalBytes,
          safetyCode: session.safetyCode,
          lanVerified: session.lanVerified,
          receivedAt: Date.now(),
        });
      });
      return;
    }

    if (msg.type === "telemetry") {
      session.diagnostics.senderChunkBytes = msg.chunkBytes;
      session.diagnostics.senderHighWatermarkBytes = msg.highWatermarkBytes;
      session.diagnostics.senderBackpressurePauses = msg.backpressurePauses;
      return;
    }

    if (msg.type === "cancel") {
      session.cancelled = true;
      if (session.fileBytesCompleteResolver) {
        const resolve = session.fileBytesCompleteResolver;
        session.fileBytesCompleteResolver = null;
        resolve();
      }
      this.callbacks.onIncomingOffer(null);
      if (this.transferState) {
        this.patchTransferState({ status: "cancelled" });
      }
      void this.teardownTransfer(session, false);
      if (this.transfer === session) this.transfer = null;
      return;
    }

    if (msg.type === "file-start") {
      session.fileReady = false;
      session.currentFileIndex = msg.fileIndex;
      session.currentFileId = msg.fileId;
      session.currentFileName = msg.name;
      session.currentFileMime = msg.mimeType;
      session.currentFileSize = msg.size;
      session.currentFileBytes = 0;

      session.controlChain = session.controlChain.then(async () => {
        if (session.cancelled || !session.receiver) return;
        try {
          const mode = await session.receiver.openFile(msg.fileId, msg.size);
          if (session.cancelled) return;
          session.diagnostics.storageEngine = mode;
          session.fileReady = true;

          // Flush any data frames that arrived slightly before openFile() finished
          if (session.earlyFrames.length > 0) {
            const pendingFrames = session.earlyFrames;
            session.earlyFrames = [];
            for (const frame of pendingFrames) {
              this.ingestReceiverFrame(session, frame);
            }
          }

          this.updateFileEntry(msg.fileId, { status: "active" });
          this.patchTransferState({
            storageMode: mode,
            status: "transferring",
            diagnostics: { ...session.diagnostics },
          });
        } catch (err) {
          const reason =
            err instanceof Error
              ? err.message
              : "Insufficient storage to receive this file.";
          if (session.controlDc && session.controlDc.readyState === "open") {
            this.sendControl(session.controlDc, {
              type: "file-ack",
              fileId: msg.fileId,
              verified: false,
              error: reason,
            });
          }
          this.failTransfer(session, reason);
        }
      });
      return;
    }

    if (msg.type === "file-end") {
      session.controlChain = session.controlChain.then(async () => {
        if (session.cancelled || !session.receiver) return;

        // Wait until every byte sent on unordered data channels has arrived!
        if (session.currentFileBytes < session.currentFileSize) {
          await new Promise<void>((resolve) => {
            if (session.cancelled || session.currentFileBytes >= session.currentFileSize) {
              resolve();
              return;
            }
            session.fileBytesCompleteResolver = resolve;
          });
        }
        if (session.cancelled) return;

        this.patchTransferState({ status: "verifying" });

        const fileName = session.currentFileName || "download";
        const mimeType = session.currentFileMime || "application/octet-stream";
        const fileSize = session.currentFileSize;

        session.fileReady = false;
        const result = await session.receiver.finalizeAndDownload(
          msg.sha256,
          fileName,
          mimeType
        );
        if (session.cancelled) return;

        if (!result.verified) {
          if (session.controlDc && session.controlDc.readyState === "open") {
            this.sendControl(session.controlDc, {
              type: "file-ack",
              fileId: msg.fileId,
              verified: false,
              error: `SHA-256 mismatch for ${fileName}`,
            });
          }
          this.failTransfer(
            session,
            `File integrity check failed for ${fileName}. The corrupted file was discarded.`
          );
          return;
        }

        this.updateFileEntry(msg.fileId, {
          status: "done",
          transferredBytes: fileSize,
          sha256: result.sha256,
          verified: true,
        });

        if (session.controlDc && session.controlDc.readyState === "open") {
          this.sendControl(session.controlDc, {
            type: "file-ack",
            fileId: msg.fileId,
            verified: true,
          });
        }
      });
      return;
    }

    if (msg.type === "transfer-complete") {
      session.controlChain = session.controlChain.then(async () => {
        if (session.cancelled) return;
        const finalSpeed = session.speedTracker
          ? session.speedTracker.record(
              session.totalBytes,
              performance.now(),
              session.totalBytes
            )
          : null;

        this.syncDiagnosticsSnapshot(session);
        this.patchTransferState({
          status: "completed",
          transferredBytes: session.totalBytes,
          bytesPerSecond: finalSpeed?.realtimeBps ?? 0,
          averageBytesPerSecond: finalSpeed?.averageBps ?? 0,
          peakBytesPerSecond: finalSpeed?.peakBps ?? 0,
          elapsedMs: finalSpeed?.elapsedMs ?? 0,
          etaSeconds: 0,
          diagnostics: { ...session.diagnostics },
        });
        await this.teardownTransfer(session, false);
        if (this.transfer === session) this.transfer = null;
      });
    }
  }

  private handleReceiverBinaryFrame(
    session: ActiveTransferSession,
    frame: Uint8Array
  ): void {
    if (session.cancelled) return;
    if (!session.fileReady) {
      session.earlyFrames.push(frame);
      return;
    }
    this.ingestReceiverFrame(session, frame);
  }

  private ingestReceiverFrame(
    session: ActiveTransferSession,
    rawFrame: Uint8Array
  ): void {
    if (session.cancelled || !session.receiver) return;
    const decoded = decodeChunkFrame(rawFrame);
    if (!decoded) return;
    if (decoded.fileIndex !== session.currentFileIndex) return;

    if (rawFrame.byteLength >= 16 * 1024) {
      session.diagnostics.activeChunkBytes = rawFrame.byteLength;
    }

    session.receiver.pushChunkAt(decoded.byteOffset, decoded.payload);
    session.currentFileBytes += decoded.payload.byteLength;
    session.bytesTransferred += decoded.payload.byteLength;

    if (
      session.fileBytesCompleteResolver &&
      session.currentFileBytes >= session.currentFileSize
    ) {
      const resolve = session.fileBytesCompleteResolver;
      session.fileBytesCompleteResolver = null;
      resolve();
    }

    this.maybeEmitProgress(
      session,
      session.currentFileId || "",
      session.currentFileBytes,
      false
    );
  }

  // =========================================================================
  // SHARED DIAGNOSTICS, TELEMETRY & CLEANUP
  // =========================================================================

  private describeDirectFailure(
    session: ActiveTransferSession,
    peerName: string,
    timedOut: boolean
  ): string {
    if (session.localHostCandidates === 0 && session.localSrflxCandidates === 0) {
      return `No local or STUN network paths were gathered for ${peerName}. Check browser local network permissions or VPN settings.`;
    }
    if (session.localSrflxCandidates === 0 && session.remoteCandidates === 0) {
      return `Could not reach ${peerName}. Confirm both devices are connected to the same hotspot or Wi-Fi network without client isolation.`;
    }
    if (timedOut) {
      return `Direct connection to ${peerName} timed out. Your hotspot or router may enforce client isolation or symmetric NAT (GhostDrop does not use paid relays).`;
    }
    return `Direct P2P connection to ${peerName} was blocked by hotspot client isolation, symmetric NAT, or a firewall. GhostDrop does not use paid relays.`;
  }

  private attachTransferPcHandlers(session: ActiveTransferSession, peerName: string): void {
    const { pc, peerId, transferId } = session;

    pc.onicecandidate = (event) => {
      if (!event.candidate || !event.candidate.candidate) return;
      const parsed = parseIceCandidateLine(event.candidate.candidate);
      if (parsed?.type === "host") {
        session.localHostCandidates += 1;
      } else if (parsed?.type === "srflx") {
        session.localSrflxCandidates += 1;
      }
      this.callbacks.sendSignal({
        type: "signal",
        to: peerId,
        channel: "transfer",
        sessionId: transferId,
        payload: {
          kind: "ice",
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
        },
      });
    };

    pc.oniceconnectionstatechange = () => {
      if (this.transfer !== session || session.cancelled) return;
      if (pc.iceConnectionState === "failed") {
        this.failTransfer(session, this.describeDirectFailure(session, peerName, false));
      }
    };
  }

  private async flushTransferIce(session: ActiveTransferSession): Promise<void> {
    while (session.pendingIce.length > 0) {
      const next = session.pendingIce.shift();
      if (!next) continue;
      try {
        await session.pc.addIceCandidate(next);
      } catch {
        // Ignore stale ICE
      }
    }
  }

  private async refreshConnectionDiagnostics(session: ActiveTransferSession): Promise<void> {
    const localFp = extractSdpFingerprint(session.pc.localDescription?.sdp);
    const remoteFp = extractSdpFingerprint(session.pc.remoteDescription?.sdp);
    if (localFp && remoteFp) {
      session.safetyCode = deriveSafetyCode(localFp, remoteFp);
    }

    const pair = await inspectCandidatePair(session.pc, false);
    if (pair.isHostLan) {
      session.lanVerified = true;
      this.callbacks.onLanStatusUpdate(session.peerId, "verified", {
        rttMs: pair.rttMs ?? undefined,
        diagnosis: "verified-local",
        icePath: pair.icePath,
      });
    }

    if (pair.hasPair) {
      session.diagnostics.icePath = pair.icePath;
      session.diagnostics.localCandidateType = pair.localType;
      session.diagnostics.remoteCandidateType = pair.remoteType;
      session.diagnostics.protocol = pair.protocol;
      session.diagnostics.rttMs = pair.rttMs;
    }

    this.syncDiagnosticsSnapshot(session);
  }

  private syncDiagnosticsSnapshot(session: ActiveTransferSession): void {
    const sctpMax = session.pc.sctp?.maxMessageSize;
    session.diagnostics.sctpMaxMessageBytes =
      typeof sctpMax === "number" && Number.isFinite(sctpMax) ? sctpMax : null;

    const openDataCount = session.dataDcs.filter((d) => d.readyState === "open").length;
    if (openDataCount > 0) {
      session.diagnostics.dataChannelCount = openDataCount;
    }

    if (session.direction === "sending") {
      session.diagnostics.activeChunkBytes =
        session.adaptive.currentChunkBytes + CHUNK_HEADER_BYTES;
      session.diagnostics.highWatermarkBytes = session.adaptive.highWatermarkBytes;
      session.diagnostics.backpressurePauses = session.adaptive.backpressurePauses;
      session.diagnostics.avgBackpressureWaitMs = session.adaptive.avgBackpressureWaitMs;
    } else if (session.receiver) {
      const stats = session.receiver.getStats();
      session.diagnostics.receiverFlushes = stats.flushCount;
      session.diagnostics.receiverQueueDepth = stats.queueDepth;
      session.diagnostics.receiverPeakQueueDepth = stats.peakQueueDepth;
      session.diagnostics.outOfOrderChunks = stats.outOfOrderChunks;
    }
  }

  private maybeEmitProgress(
    session: ActiveTransferSession,
    fileId: string,
    fileTransferredBytes: number,
    force: boolean
  ): void {
    const now = performance.now();
    if (
      !force &&
      now - session.lastEmitAt < PROGRESS_EMIT_INTERVAL_MS &&
      session.bytesTransferred < session.totalBytes
    ) {
      return;
    }
    session.lastEmitAt = now;

    if (!session.speedTracker) {
      session.speedTracker = new SpeedTracker(now);
    }

    const speed = session.speedTracker.record(
      session.bytesTransferred,
      now,
      session.totalBytes
    );

    if (session.direction === "sending") {
      const prevLow = session.adaptive.lowThresholdBytes;
      session.adaptive.observeMeasuredThroughput(
        session.lastMeasuredReceiverBps,
        speed.realtimeBps,
        session.diagnostics.rttMs,
        now
      );
      if (session.adaptive.lowThresholdBytes !== prevLow) {
        this.applyLowThresholds(session);
      }
    }

    if (now - session.lastDiagnosticsAt >= DIAGNOSTICS_REFRESH_MS) {
      session.lastDiagnosticsAt = now;
      void this.refreshConnectionDiagnostics(session);
      if (session.direction === "sending") {
        this.sendSenderTelemetry(session);
      } else if (session.controlDc && session.controlDc.readyState === "open") {
        this.sendControl(session.controlDc, {
          type: "recv-telemetry",
          receiverWireBps: speed.realtimeBps,
          receiverAvgBps: speed.averageBps,
          bytesReceived: session.bytesTransferred,
        });
      }
    }

    this.syncDiagnosticsSnapshot(session);

    if (this.transferState) {
      const nextFiles = this.transferState.files.map((f) =>
        f.id === fileId
          ? {
              ...f,
              transferredBytes: Math.min(f.size, fileTransferredBytes),
            }
          : f
      );
      this.emitTransferState({
        ...this.transferState,
        files: nextFiles,
        transferredBytes: Math.min(session.totalBytes, session.bytesTransferred),
        bytesPerSecond: speed.realtimeBps,
        averageBytesPerSecond: speed.averageBps,
        peakBytesPerSecond: speed.peakBps,
        elapsedMs: speed.elapsedMs,
        etaSeconds: speed.etaSeconds,
        diagnostics: { ...session.diagnostics },
      });
    }
  }

  private sendControl(dc: RTCDataChannel, payload: ControlMessage): void {
    if (dc.readyState !== "open") return;
    dc.send(JSON.stringify(payload));
  }

  private emitTransferState(state: ActiveTransfer): void {
    this.transferState = state;
    this.callbacks.onTransferUpdate(state);
  }

  private patchTransferState(patch: Partial<ActiveTransfer>): void {
    if (!this.transferState) return;
    this.emitTransferState({ ...this.transferState, ...patch });
  }

  private updateFileEntry(fileId: string, patch: Partial<FileProgressEntry>): void {
    if (!this.transferState) return;
    const nextFiles = this.transferState.files.map((f) =>
      f.id === fileId ? { ...f, ...patch } : f
    );
    this.emitTransferState({ ...this.transferState, files: nextFiles });
  }

  private failTransfer(session: ActiveTransferSession, message: string): void {
    session.cancelled = true;
    this.callbacks.onIncomingOffer(null);
    if (this.transferState) {
      this.patchTransferState({
        status: "error",
        errorMessage: message,
      });
    }
    void this.teardownTransfer(session, true);
    if (this.transfer === session) {
      this.transfer = null;
    }
  }

  private clearConnectTimer(session: ActiveTransferSession): void {
    if (session.connectTimer) {
      clearTimeout(session.connectTimer);
      session.connectTimer = null;
    }
  }

  private async acquireWakeLock(session: ActiveTransferSession): Promise<void> {
    if (typeof navigator === "undefined" || !("wakeLock" in navigator)) return;
    try {
      session.wakeLock = await navigator.wakeLock.request("screen");
    } catch {
      // Optional enhancement; ignore when unsupported or low-power mode
    }
  }

  private async teardownTransfer(
    session: ActiveTransferSession,
    notifyHangup: boolean
  ): Promise<void> {
    this.clearConnectTimer(session);
    session.yielder.close();

    if (session.drainWakeup) {
      const wake = session.drainWakeup;
      session.drainWakeup = null;
      wake();
    }
    if (session.fileBytesCompleteResolver) {
      const resolve = session.fileBytesCompleteResolver;
      session.fileBytesCompleteResolver = null;
      resolve();
    }

    for (const resolve of session.ackResolvers.values()) {
      resolve({ verified: false, error: "Transfer cancelled" });
    }
    session.ackResolvers.clear();

    if (session.senderHasher) {
      session.senderHasher.destroy();
      session.senderHasher = undefined;
    }

    if (session.receiver) {
      if (session.cancelled) {
        await session.receiver.abort();
      }
      session.receiver.destroy();
      session.receiver = undefined;
    }

    if (session.wakeLock) {
      try {
        await session.wakeLock.release();
      } catch {
        // Ignore
      }
      session.wakeLock = null;
    }

    if (notifyHangup) {
      this.callbacks.sendSignal({
        type: "signal",
        to: session.peerId,
        channel: "transfer",
        sessionId: session.transferId,
        payload: { kind: "hangup" },
      });
    }

    try {
      if (session.controlDc) {
        session.controlDc.onopen = null;
        session.controlDc.onmessage = null;
        session.controlDc.onclose = null;
        session.controlDc.close();
      }
      for (const dc of session.dataDcs) {
        dc.onopen = null;
        dc.onmessage = null;
        dc.onbufferedamountlow = null;
        dc.onclose = null;
        dc.close();
      }
      session.pc.onicecandidate = null;
      session.pc.ondatachannel = null;
      session.pc.oniceconnectionstatechange = null;
      session.pc.close();
    } catch {
      // Ignore
    }
  }
}
