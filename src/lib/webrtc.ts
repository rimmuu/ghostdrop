import {
  AdaptiveTransferController,
  detectDeviceCapabilities,
  SpeedTracker,
  type DeviceCapabilities,
} from "./adaptive";
import { deriveSafetyCode } from "./sha256";
import { BatchedFileReceiver, SenderHashSession } from "./storage";
import type { ClientSignalMessage } from "./protocol";
import type {
  ActiveTransfer,
  FileManifestItem,
  FileProgressEntry,
  IncomingTransferOffer,
  LanTrustStatus,
  PeerDevice,
  TransferDiagnostics,
} from "./types";

// Zero-cost STUN-only ICE config — NEVER uses paid TURN relays.
const DIRECT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

// Host-only ICE config used strictly for active same-LAN mDNS verification.
const HOST_ONLY_ICE_SERVERS: RTCIceServer[] = [];

const LAN_PROBE_TIMEOUT_MS = 5_500;
const CONNECT_TIMEOUT_MS = 16_000;
const PROGRESS_EMIT_INTERVAL_MS = 180;
const DIAGNOSTICS_REFRESH_MS = 1_200;

type SendSignalFn = (msg: ClientSignalMessage) => boolean;

type ControlMessage =
  | {
      type: "offer";
      transferId: string;
      files: FileManifestItem[];
      totalBytes: number;
      maxChunkBytes?: number;
    }
  | { type: "accept"; transferId: string; maxChunkBytes?: number }
  | { type: "decline"; transferId: string }
  | { type: "cancel"; transferId: string }
  | { type: "file-start"; fileId: string; name: string; size: number; mimeType: string }
  | { type: "file-end"; fileId: string; sha256: string }
  | { type: "file-ack"; fileId: string; verified: boolean; error?: string }
  | { type: "transfer-complete"; transferId: string };

interface CandidatePairDiagnostics {
  isHostLan: boolean;
  hasPair: boolean;
  localType: string;
  remoteType: string;
  protocol: string;
  rttMs: number | null;
  icePath: string;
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
    const protocol = String(local?.["protocol"] || remote?.["protocol"] || "udp").toUpperCase();
    const rttSec =
      typeof selectedPair["currentRoundTripTime"] === "number"
        ? (selectedPair["currentRoundTripTime"] as number)
        : null;
    const rttMs = rttSec !== null ? Math.round(rttSec * 1000) : null;

    const isHostLan =
      localType === "host" &&
      (remoteType === "host" || (allowHostPrflx && remoteType === "prflx"));

    const icePath =
      localType === "host" && (remoteType === "host" || remoteType === "prflx")
        ? `Direct LAN (${localType} ↔ ${remoteType})`
        : localType === "srflx" || remoteType === "srflx"
          ? `NAT direct (${localType} ↔ ${remoteType})`
          : `${localType} ↔ ${remoteType}`;

    return {
      isHostLan,
      hasPair: true,
      localType,
      remoteType,
      protocol,
      rttMs,
      icePath,
    };
  } catch {
    return {
      isHostLan: false,
      hasPair: false,
      localType: "unknown",
      remoteType: "unknown",
      protocol: "unknown",
      rttMs: null,
      icePath: "Unavailable",
    };
  }
}

interface LanProbeSession {
  pc: RTCPeerConnection;
  peerId: string;
  sessionId: string;
  timer: ReturnType<typeof setTimeout>;
  pendingIce: RTCIceCandidateInit[];
  remoteSet: boolean;
  resolved: boolean;
}

interface ActiveTransferSession {
  transferId: string;
  peerId: string;
  direction: "sending" | "receiving";
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  pendingIce: RTCIceCandidateInit[];
  remoteSet: boolean;
  cancelled: boolean;
  caps: DeviceCapabilities;
  adaptive: AdaptiveTransferController;
  speedTracker: SpeedTracker | null;
  diagnostics: TransferDiagnostics;
  lastEmitAt: number;
  lastDiagnosticsAt: number;
  // Sender resources
  filesToSend?: Map<string, File>;
  senderHasher?: SenderHashSession;
  peerMaxChunkBytes?: number;
  connectTimer: ReturnType<typeof setTimeout> | null;
  wakeLock: WakeLockSentinel | null;
  // Receiver resources
  manifest?: FileManifestItem[];
  receiver?: BatchedFileReceiver;
  fileReady: boolean;
  earlyChunks: Uint8Array[];
  currentFileId?: string;
  currentFileName?: string;
  currentFileMime?: string;
  currentFileSize?: number;
  currentFileBytes: number;
  controlChain: Promise<void>;
  // Sender file-ack waiters
  ackResolvers: Map<string, (ack: { verified: boolean; error?: string }) => void>;
  // Totals
  bytesTransferred: number;
  totalBytes: number;
  lanVerified: boolean;
  safetyCode: string | null;
}

export interface WebRtcManagerCallbacks {
  sendSignal: SendSignalFn;
  getPeer: (peerId: string) => PeerDevice | undefined;
  isSafari: () => boolean;
  isIOS: () => boolean;
  onLanStatusUpdate: (peerId: string, status: LanTrustStatus, rttMs?: number) => void;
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
  // 1. ACTIVE HOST-ONLY mDNS LAN VERIFICATION PROBE
  // =========================================================================

  startLanProbe(selfId: string, peerId: string): void {
    if (typeof RTCPeerConnection === "undefined") {
      this.callbacks.onLanStatusUpdate(peerId, "unverified");
      return;
    }
    if (selfId >= peerId) return;
    if (this.probes.has(peerId)) return;

    const sessionId = `lan-${randomId()}`;
    const pc = new RTCPeerConnection({ iceServers: HOST_ONLY_ICE_SERVERS });

    const probe: LanProbeSession = {
      pc,
      peerId,
      sessionId,
      pendingIce: [],
      remoteSet: false,
      resolved: false,
      timer: setTimeout(() => {
        if (!probe.resolved) {
          probe.resolved = true;
          this.callbacks.onLanStatusUpdate(peerId, "unverified");
          this.cleanupProbe(probe);
          this.probes.delete(peerId);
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
        this.failProbe(probe);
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
      if (probe) {
        this.cleanupProbe(probe);
        this.probes.delete(fromPeerId);
      }
      const pc = new RTCPeerConnection({ iceServers: HOST_ONLY_ICE_SERVERS });
      probe = {
        pc,
        peerId: fromPeerId,
        sessionId,
        pendingIce: [],
        remoteSet: false,
        resolved: false,
        timer: setTimeout(() => {
          if (probe && !probe.resolved) {
            probe.resolved = true;
            this.callbacks.onLanStatusUpdate(fromPeerId, "unverified");
            this.cleanupProbe(probe);
            this.probes.delete(fromPeerId);
          }
        }, LAN_PROBE_TIMEOUT_MS),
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
        this.failProbe(probe);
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
        this.failProbe(probe);
      }
      return;
    }

    if (payload.kind === "ice") {
      if (!payload.candidate.includes(" typ host")) return;
      const candidateInit: RTCIceCandidateInit = {
        candidate: payload.candidate,
        sdpMid: payload.sdpMid,
        sdpMLineIndex: payload.sdpMLineIndex,
      };
      if (probe.remoteSet) {
        try {
          await probe.pc.addIceCandidate(candidateInit);
        } catch {
          // Ignore stale/invalid host candidates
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
      if (!event.candidate.candidate.includes(" typ host")) return;
      this.callbacks.sendSignal({
        type: "signal",
        to: peerId,
        channel: "lan-probe",
        sessionId,
        payload: {
          kind: "ice",
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
        },
      });
    };

    let verifying = false;
    const verifyAndFinish = async () => {
      if (probe.resolved || verifying) return;
      verifying = true;

      for (let attempt = 0; attempt < 8; attempt++) {
        if (probe.resolved) return;
        const check = await inspectCandidatePair(pc, true);
        if (check.isHostLan) {
          probe.resolved = true;
          this.callbacks.onLanStatusUpdate(peerId, "verified", check.rttMs ?? undefined);
          setTimeout(() => {
            this.cleanupProbe(probe);
            if (this.probes.get(peerId) === probe) {
              this.probes.delete(peerId);
            }
          }, 250);
          return;
        }
        if (check.hasPair) {
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }

      if (!probe.resolved) {
        probe.resolved = true;
        this.callbacks.onLanStatusUpdate(peerId, "unverified");
        this.cleanupProbe(probe);
        if (this.probes.get(peerId) === probe) {
          this.probes.delete(peerId);
        }
      }
    };

    const bindChannel = (dc: RTCDataChannel) => {
      dc.onopen = () => {
        try {
          dc.send("lan-ok");
        } catch {
          // Ignore send errors on closing channel
        }
        void verifyAndFinish();
      };
      dc.onmessage = () => {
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
        this.failProbe(probe);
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

  private failProbe(probe: LanProbeSession): void {
    if (probe.resolved) return;
    probe.resolved = true;
    this.callbacks.onLanStatusUpdate(probe.peerId, "unverified");
    this.cleanupProbe(probe);
    if (this.probes.get(probe.peerId) === probe) {
      this.probes.delete(probe.peerId);
    }
  }

  private cleanupProbe(probe: LanProbeSession): void {
    clearTimeout(probe.timer);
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
  // 2. HIGH-THROUGHPUT ENCRYPTED DIRECT P2P FILE TRANSFER ENGINE (v1.1)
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
    const adaptive = new AdaptiveTransferController(caps);
    const senderHasher = new SenderHashSession();

    const pc = new RTCPeerConnection({ iceServers: DIRECT_ICE_SERVERS });
    const dc = pc.createDataChannel("ghostdrop-transfer", { ordered: true });
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = adaptive.lowThresholdBytes;

    const initialDiagnostics: TransferDiagnostics = {
      icePath: "Negotiating",
      localCandidateType: "unknown",
      remoteCandidateType: "unknown",
      protocol: "UDP",
      rttMs: peer.lanRttMs ?? null,
      sctpMaxMessageBytes: null,
      activeChunkBytes: adaptive.currentChunkBytes,
      highWatermarkBytes: adaptive.highWatermarkBytes,
      backpressurePauses: 0,
      hashEngine: senderHasher.engine,
      storageEngine: "stream-slice",
    };

    const session: ActiveTransferSession = {
      transferId,
      peerId: peer.id,
      direction: "sending",
      pc,
      dc,
      pendingIce: [],
      remoteSet: false,
      cancelled: false,
      caps,
      adaptive,
      speedTracker: null,
      diagnostics: initialDiagnostics,
      lastEmitAt: 0,
      lastDiagnosticsAt: 0,
      filesToSend: fileMap,
      senderHasher,
      connectTimer: null,
      wakeLock: null,
      fileReady: false,
      earlyChunks: [],
      currentFileBytes: 0,
      controlChain: Promise.resolve(),
      ackResolvers: new Map(),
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
          "Direct peer-to-peer connection timed out. Make sure both devices are on the same Wi-Fi without VPN or router client isolation."
        );
      }
    }, CONNECT_TIMEOUT_MS);

    dc.onopen = () => {
      if (this.transfer !== session || session.cancelled) return;
      this.clearConnectTimer(session);
      // Re-initialize adaptive limits with negotiated pc.sctp.maxMessageSize
      const negotiatedMax = pc.sctp?.maxMessageSize;
      session.adaptive = new AdaptiveTransferController(caps, negotiatedMax);
      dc.bufferedAmountLowThreshold = session.adaptive.lowThresholdBytes;

      void this.refreshConnectionDiagnostics(session).then(() => {
        if (this.transfer !== session || session.cancelled) return;
        this.patchTransferState({
          status: "waiting-accept",
          safetyCode: session.safetyCode,
          lanVerified: session.lanVerified,
          diagnostics: { ...session.diagnostics },
        });
        this.sendControl(dc, {
          type: "offer",
          transferId,
          files: manifest,
          totalBytes,
          maxChunkBytes: session.adaptive.maxChunkBytes,
        });
      });
    };

    dc.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      this.handleSenderControlMessage(session, event.data, manifest);
    };

    dc.onclose = () => {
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
      const adaptive = new AdaptiveTransferController(caps);
      const receiver = new BatchedFileReceiver(
        adaptive.writeBatchBytes,
        this.callbacks.isSafari()
      );
      const pc = new RTCPeerConnection({ iceServers: DIRECT_ICE_SERVERS });

      const initialDiagnostics: TransferDiagnostics = {
        icePath: "Negotiating",
        localCandidateType: "unknown",
        remoteCandidateType: "unknown",
        protocol: "UDP",
        rttMs: peer.lanRttMs ?? null,
        sctpMaxMessageBytes: null,
        activeChunkBytes: adaptive.currentChunkBytes,
        highWatermarkBytes: adaptive.highWatermarkBytes,
        backpressurePauses: 0,
        hashEngine: receiver.hashEngine,
        storageEngine: receiver.activeMode,
      };

      const session: ActiveTransferSession = {
        transferId: sessionId,
        peerId: fromPeerId,
        direction: "receiving",
        pc,
        dc: null,
        pendingIce: [],
        remoteSet: false,
        cancelled: false,
        caps,
        adaptive,
        speedTracker: null,
        diagnostics: initialDiagnostics,
        lastEmitAt: 0,
        lastDiagnosticsAt: 0,
        receiver,
        connectTimer: null,
        wakeLock: null,
        fileReady: false,
        earlyChunks: [],
        currentFileBytes: 0,
        controlChain: Promise.resolve(),
        ackResolvers: new Map(),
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
        session.dc = dc;

        const negotiatedMax = pc.sctp?.maxMessageSize;
        session.adaptive = new AdaptiveTransferController(caps, negotiatedMax);

        dc.onmessage = (msgEvent) => {
          if (typeof msgEvent.data === "string") {
            this.handleReceiverControlMessage(session, peer, msgEvent.data);
          } else if (msgEvent.data instanceof ArrayBuffer) {
            this.handleReceiverBinaryChunk(session, new Uint8Array(msgEvent.data));
          } else if (msgEvent.data instanceof Blob) {
            void (msgEvent.data as Blob).arrayBuffer().then((buf) => {
              this.handleReceiverBinaryChunk(session, new Uint8Array(buf));
            });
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
    if (!session || session.transferId !== transferId || !session.dc || !session.manifest) {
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

    this.sendControl(session.dc, {
      type: "accept",
      transferId,
      maxChunkBytes: session.adaptive.maxChunkBytes,
    });
  }

  async declineIncomingOffer(transferId: string): Promise<void> {
    const session = this.transfer;
    this.callbacks.onIncomingOffer(null);
    if (!session || session.transferId !== transferId) return;
    if (session.dc && session.dc.readyState === "open") {
      this.sendControl(session.dc, { type: "decline", transferId });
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
    if (session.dc && session.dc.readyState === "open") {
      this.sendControl(session.dc, { type: "cancel", transferId: session.transferId });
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
  // SENDER PIPELINED ENGINE (BLOCK READ-AHEAD + WORKER SHA-256 + ADAPTIVE CHUNKS)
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
      this.patchTransferState({ status: "cancelled" });
      void this.teardownTransfer(session, false);
      if (this.transfer === session) this.transfer = null;
      return;
    }

    if (msg.type === "accept" && msg.transferId === session.transferId) {
      // Honor receiver's safe max chunk ceiling (e.g., Desktop -> iPhone clamps to iPhone's safe cap)
      if (msg.maxChunkBytes && Number.isFinite(msg.maxChunkBytes)) {
        const clampedMax = Math.min(session.adaptive.maxChunkBytes, msg.maxChunkBytes);
        session.adaptive = new AdaptiveTransferController(
          { ...session.caps, maxSafeChunkBytes: clampedMax },
          session.pc.sctp?.maxMessageSize
        );
        if (session.dc) {
          session.dc.bufferedAmountLowThreshold = session.adaptive.lowThresholdBytes;
        }
      }
      void this.streamAllFiles(session, manifest);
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

  private async streamAllFiles(
    session: ActiveTransferSession,
    manifest: FileManifestItem[]
  ): Promise<void> {
    const dc = session.dc;
    if (!dc || dc.readyState !== "open" || !session.filesToSend || !session.senderHasher) {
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

        this.sendControl(dc, {
          type: "file-start",
          fileId: item.id,
          name: item.name,
          size: item.size,
          mimeType: item.type,
        });

        // Read-ahead pipelining: read 2-4 MB blocks at once and prefetch next block concurrently
        let blockOffset = 0;
        let fileTransferred = 0;
        let nextBlockPromise: Promise<ArrayBuffer> | null =
          file.size > 0
            ? file.slice(0, Math.min(readBlockBytes, file.size)).arrayBuffer()
            : null;

        while (nextBlockPromise) {
          if (session.cancelled || dc.readyState !== "open") return;

          const currentBlock = await nextBlockPromise;
          if (session.cancelled || dc.readyState !== "open") return;

          blockOffset += currentBlock.byteLength;
          nextBlockPromise =
            blockOffset < file.size
              ? file
                  .slice(blockOffset, Math.min(blockOffset + readBlockBytes, file.size))
                  .arrayBuffer()
              : null;

          // Dispatch entire 2-4 MB block to Hash Web Worker asynchronously (runs on separate core!)
          session.senderHasher.updateBlock(currentBlock);

          // Pump chunks tightly from in-memory block without disk IPC stalls
          const blockBytes = new Uint8Array(currentBlock);
          let pos = 0;
          while (pos < blockBytes.byteLength) {
            if (session.cancelled || dc.readyState !== "open") return;

            if (dc.bufferedAmount > session.adaptive.highWatermarkBytes) {
              const pauseStart = performance.now();
              await this.waitForBackpressure(dc, session);
              if (session.cancelled || dc.readyState !== "open") return;
              session.adaptive.recordBackpressureWait(
                performance.now() - pauseStart,
                performance.now()
              );
            }

            const chunkLen = Math.min(
              session.adaptive.currentChunkBytes,
              blockBytes.byteLength - pos
            );
            const slice = blockBytes.subarray(pos, pos + chunkLen);
            dc.send(slice);

            pos += chunkLen;
            fileTransferred += chunkLen;
            session.bytesTransferred += chunkLen;

            this.maybeEmitProgress(session, item.id, fileTransferred, false);
          }
        }

        // Wait for Hash Web Worker to return final SHA-256 (already almost done in parallel!)
        this.patchTransferState({ status: "verifying" });
        const sha256 = await session.senderHasher.digestHex();
        if (session.cancelled || dc.readyState !== "open") return;

        const ackPromise = new Promise<{ verified: boolean; error?: string }>((resolve) => {
          session.ackResolvers.set(item.id, resolve);
        });

        this.sendControl(dc, {
          type: "file-end",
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

      this.sendControl(dc, {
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
      }, 400);
    } catch (err) {
      if (!session.cancelled) {
        this.failTransfer(
          session,
          err instanceof Error ? err.message : "Transfer interrupted unexpectedly."
        );
      }
    }
  }

  private waitForBackpressure(
    dc: RTCDataChannel,
    session: ActiveTransferSession
  ): Promise<void> {
    if (dc.bufferedAmount <= session.adaptive.highWatermarkBytes) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        dc.removeEventListener("bufferedamountlow", finish);
        dc.removeEventListener("close", finish);
        clearInterval(safetyTimer);
        resolve();
      };
      dc.addEventListener("bufferedamountlow", finish);
      dc.addEventListener("close", finish);
      // Lightweight safety fallback only while paused (avoids tight 20ms main-thread wakeups)
      const safetyTimer = setInterval(() => {
        if (
          session.cancelled ||
          dc.readyState !== "open" ||
          dc.bufferedAmount <= session.adaptive.lowThresholdBytes
        ) {
          finish();
        }
      }, 60);
    });
  }

  // =========================================================================
  // RECEIVER BATCHED WORKER ENGINE (OPFS SYNC HANDLE + WORKER SHA-256)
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

    if (msg.type === "cancel") {
      session.cancelled = true;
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
      session.earlyChunks = [];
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

          // Flush any binary chunks that arrived while openFile() was resolving
          if (session.earlyChunks.length > 0) {
            for (const buffered of session.earlyChunks) {
              this.ingestReceiverChunk(session, buffered);
            }
            session.earlyChunks = [];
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
          if (session.dc && session.dc.readyState === "open") {
            this.sendControl(session.dc, {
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
        this.patchTransferState({ status: "verifying" });

        const fileName = session.currentFileName || "download";
        const mimeType = session.currentFileMime || "application/octet-stream";
        const fileSize = session.currentFileSize ?? 0;

        session.fileReady = false;
        const result = await session.receiver.finalizeAndDownload(
          msg.sha256,
          fileName,
          mimeType
        );
        if (session.cancelled) return;

        if (!result.verified) {
          if (session.dc && session.dc.readyState === "open") {
            this.sendControl(session.dc, {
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

        if (session.dc && session.dc.readyState === "open") {
          this.sendControl(session.dc, {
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

  private handleReceiverBinaryChunk(
    session: ActiveTransferSession,
    bytes: Uint8Array
  ): void {
    if (session.cancelled) return;
    if (!session.fileReady) {
      session.earlyChunks.push(bytes);
      return;
    }
    this.ingestReceiverChunk(session, bytes);
  }

  private ingestReceiverChunk(
    session: ActiveTransferSession,
    bytes: Uint8Array
  ): void {
    if (session.cancelled || !session.receiver) return;
    // Track actual received chunk size for diagnostics
    if (bytes.byteLength >= 16 * 1024) {
      session.diagnostics.activeChunkBytes = bytes.byteLength;
    }
    // Synchronous append into 2-4 MB staging buffer (zero per-chunk Promise/IPC!)
    session.receiver.pushChunk(bytes);
    session.currentFileBytes += bytes.byteLength;
    session.bytesTransferred += bytes.byteLength;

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

  private attachTransferPcHandlers(session: ActiveTransferSession, peerName: string): void {
    const { pc, peerId, transferId } = session;

    pc.onicecandidate = (event) => {
      if (!event.candidate || !event.candidate.candidate) return;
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
        this.failTransfer(
          session,
          `Could not connect directly to ${peerName}. GhostDrop never uses paid relays — verify both devices are on the same Wi-Fi without VPN or AP isolation.`
        );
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
      this.callbacks.onLanStatusUpdate(session.peerId, "verified", pair.rttMs ?? undefined);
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
    if (session.direction === "sending") {
      session.diagnostics.activeChunkBytes = session.adaptive.currentChunkBytes;
    }
    session.diagnostics.highWatermarkBytes = session.adaptive.highWatermarkBytes;
    session.diagnostics.backpressurePauses = session.adaptive.backpressurePauses;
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
      session.adaptive.observeThroughput(speed.realtimeBps, now);
    }

    if (now - session.lastDiagnosticsAt >= DIAGNOSTICS_REFRESH_MS) {
      session.lastDiagnosticsAt = now;
      void this.refreshConnectionDiagnostics(session);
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
      if (session.dc) {
        session.dc.onopen = null;
        session.dc.onmessage = null;
        session.dc.onclose = null;
        session.dc.close();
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
