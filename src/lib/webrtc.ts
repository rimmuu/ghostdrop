import { deriveSafetyCode, StreamingSha256 } from "./sha256";
import { createFileSink, type FileSink } from "./storage";
import type { ClientSignalMessage } from "./protocol";
import type {
  ActiveTransfer,
  FileManifestItem,
  FileProgressEntry,
  IncomingTransferOffer,
  LanTrustStatus,
  PeerDevice,
} from "./types";

// Zero-cost STUN-only ICE config — NEVER uses paid TURN relays.
const DIRECT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

// Host-only ICE config used strictly for active same-LAN mDNS verification.
const HOST_ONLY_ICE_SERVERS: RTCIceServer[] = [];

const CHUNK_SIZE = 64 * 1024; // 64 KB — universally safe for Safari & Chrome SCTP
const BUFFER_LOW_THRESHOLD = 256 * 1024; // 256 KB
const BUFFER_HIGH_WATERMARK = 1024 * 1024; // 1 MB backpressure cap
const LAN_PROBE_TIMEOUT_MS = 5_500;
const CONNECT_TIMEOUT_MS = 16_000;

type SendSignalFn = (msg: ClientSignalMessage) => boolean;

type ControlMessage =
  | { type: "offer"; transferId: string; files: FileManifestItem[]; totalBytes: number }
  | { type: "accept"; transferId: string }
  | { type: "decline"; transferId: string }
  | { type: "cancel"; transferId: string }
  | { type: "file-start"; fileId: string; name: string; size: number; mimeType: string }
  | { type: "file-end"; fileId: string; sha256: string }
  | { type: "file-ack"; fileId: string; verified: boolean; error?: string }
  | { type: "transfer-complete"; transferId: string };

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

async function inspectHostLanPair(
  pc: RTCPeerConnection,
  allowHostPrflx = false
): Promise<{ isHostLan: boolean; hasPair: boolean; rttMs?: number }> {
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

    if (!selectedPair) return { isHostLan: false, hasPair: false };

    const local = stats.get(selectedPair["localCandidateId"] as string) as
      | Record<string, unknown>
      | undefined;
    const remote = stats.get(selectedPair["remoteCandidateId"] as string) as
      | Record<string, unknown>
      | undefined;

    const localType = local?.["candidateType"];
    const remoteType = remote?.["candidateType"];
    const rttSec =
      typeof selectedPair["currentRoundTripTime"] === "number"
        ? (selectedPair["currentRoundTripTime"] as number)
        : undefined;

    const isHostLan =
      localType === "host" &&
      (remoteType === "host" || (allowHostPrflx && remoteType === "prflx"));
    return {
      isHostLan,
      hasPair: true,
      rttMs: rttSec !== undefined ? Math.round(rttSec * 1000) : undefined,
    };
  } catch {
    return { isHostLan: false, hasPair: false };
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
  filesToSend?: Map<string, File>;
  connectTimer: ReturnType<typeof setTimeout> | null;
  wakeLock: WakeLockSentinel | null;
  // Receiver state
  manifest?: FileManifestItem[];
  currentFileId?: string;
  currentFileName?: string;
  currentFileMime?: string;
  currentFileSize?: number;
  currentSink?: FileSink;
  currentHasher?: StreamingSha256;
  writeChain: Promise<void>;
  // Sender file-ack waiters
  ackResolvers: Map<string, (ack: { verified: boolean; error?: string }) => void>;
  acceptResolver?: (accepted: boolean) => void;
  // Throughput tracking
  bytesTransferred: number;
  lastSampleTime: number;
  lastSampleBytes: number;
  smoothedBps: number;
  totalBytes: number;
  lanVerified: boolean;
  safetyCode: string | null;
}

export interface WebRtcManagerCallbacks {
  sendSignal: SendSignalFn;
  getPeer: (peerId: string) => PeerDevice | undefined;
  isSafari: () => boolean;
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
    // Deterministic initiator prevents SDP glare: lexicographically smaller ID offers.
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
      // Defense-in-depth: reject any non-host candidate injected into a host-only LAN probe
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
      // Enforce host-only candidate transmission during LAN probe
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

      // Poll getStats briefly because Chrome/Safari may populate selectedCandidatePairId
      // one tick after the host-only DataChannel opens.
      for (let attempt = 0; attempt < 8; attempt++) {
        if (probe.resolved) return;
        const check = await inspectHostLanPair(pc, true);
        if (check.isHostLan) {
          probe.resolved = true;
          this.callbacks.onLanStatusUpdate(peerId, "verified", check.rttMs);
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
  // 2. ENCRYPTED DIRECT P2P FILE TRANSFER ENGINE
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

    const pc = new RTCPeerConnection({ iceServers: DIRECT_ICE_SERVERS });
    const dc = pc.createDataChannel("ghostdrop-transfer", { ordered: true });
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = BUFFER_LOW_THRESHOLD;

    const session: ActiveTransferSession = {
      transferId,
      peerId: peer.id,
      direction: "sending",
      pc,
      dc,
      pendingIce: [],
      remoteSet: false,
      cancelled: false,
      filesToSend: fileMap,
      connectTimer: null,
      wakeLock: null,
      writeChain: Promise.resolve(),
      ackResolvers: new Map(),
      bytesTransferred: 0,
      lastSampleTime: performance.now(),
      lastSampleBytes: 0,
      smoothedBps: 0,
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
      etaSeconds: null,
      safetyCode: null,
      lanVerified: session.lanVerified,
      startedAt: Date.now(),
    });

    await this.acquireWakeLock(session);
    this.attachTransferPcHandlers(session, peer.name);

    session.connectTimer = setTimeout(() => {
      if (
        this.transfer === session &&
        this.transferState?.status === "connecting"
      ) {
        this.failTransfer(
          session,
          "Direct peer-to-peer connection timed out. Make sure both devices are on the same Wi-Fi without VPN or router client isolation."
        );
      }
    }, CONNECT_TIMEOUT_MS);

    dc.onopen = () => {
      if (this.transfer !== session || session.cancelled) return;
      this.clearConnectTimer(session);
      void this.updateSafetyAndLanStats(session).then(() => {
        if (this.transfer !== session || session.cancelled) return;
        this.patchTransferState({
          status: "waiting-accept",
          safetyCode: session.safetyCode,
          lanVerified: session.lanVerified,
        });
        this.sendControl(dc, {
          type: "offer",
          transferId,
          files: manifest,
          totalBytes,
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
          this.failTransfer(session, "Signaling connection is offline. Reconnect to Wi-Fi and try again.");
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

      // Reject concurrent inbound transfer if already busy transferring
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

      const pc = new RTCPeerConnection({ iceServers: DIRECT_ICE_SERVERS });
      const session: ActiveTransferSession = {
        transferId: sessionId,
        peerId: fromPeerId,
        direction: "receiving",
        pc,
        dc: null,
        pendingIce: [],
        remoteSet: false,
        cancelled: false,
        connectTimer: null,
        wakeLock: null,
        writeChain: Promise.resolve(),
        ackResolvers: new Map(),
        bytesTransferred: 0,
        lastSampleTime: performance.now(),
        lastSampleBytes: 0,
        smoothedBps: 0,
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

        dc.onmessage = (msgEvent) => {
          if (typeof msgEvent.data === "string") {
            this.handleReceiverControlMessage(session, peer, msgEvent.data);
          } else if (msgEvent.data instanceof ArrayBuffer) {
            this.handleReceiverBinaryChunk(session, new Uint8Array(msgEvent.data));
          } else if (msgEvent.data instanceof Blob) {
            session.writeChain = session.writeChain.then(async () => {
              const buf = await (msgEvent.data as Blob).arrayBuffer();
              await this.writeReceiverChunk(session, new Uint8Array(buf));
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
          // Ignore stale candidates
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

    session.lastSampleTime = performance.now();
    session.lastSampleBytes = 0;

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
      etaSeconds: null,
      safetyCode: session.safetyCode,
      lanVerified: session.lanVerified,
      startedAt: Date.now(),
    });

    this.sendControl(session.dc, { type: "accept", transferId });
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
  // SENDER STREAMING ENGINE (CHUNKED + BACKPRESSURE + SHA-256)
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
    if (!dc || dc.readyState !== "open" || !session.filesToSend) return;

    session.lastSampleTime = performance.now();
    session.lastSampleBytes = 0;
    this.patchTransferState({ status: "transferring" });

    try {
      for (const item of manifest) {
        if (session.cancelled) return;
        const file = session.filesToSend.get(item.id);
        if (!file) throw new Error(`Missing local file ${item.name}`);

        this.updateFileEntry(item.id, { status: "active" });

        this.sendControl(dc, {
          type: "file-start",
          fileId: item.id,
          name: item.name,
          size: item.size,
          mimeType: item.type,
        });

        const hasher = new StreamingSha256();
        let offset = 0;
        let fileTransferred = 0;

        while (offset < file.size) {
          if (session.cancelled || dc.readyState !== "open") return;
          await this.waitForBackpressure(dc, session);
          if (session.cancelled || dc.readyState !== "open") return;

          const sliceEnd = Math.min(offset + CHUNK_SIZE, file.size);
          const buffer = await file.slice(offset, sliceEnd).arrayBuffer();
          const bytes = new Uint8Array(buffer);
          hasher.update(bytes);

          dc.send(buffer);
          offset = sliceEnd;
          fileTransferred += bytes.byteLength;
          session.bytesTransferred += bytes.byteLength;

          this.maybeEmitProgress(session, item.id, fileTransferred);
        }

        const sha256 = hasher.digestHex();
        this.patchTransferState({ status: "verifying" });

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

        if (manifest[manifest.length - 1].id !== item.id) {
          this.patchTransferState({ status: "transferring" });
        }
      }

      this.sendControl(dc, {
        type: "transfer-complete",
        transferId: session.transferId,
      });

      this.patchTransferState({
        status: "completed",
        transferredBytes: session.totalBytes,
        etaSeconds: 0,
      });

      // Give peer a moment to receive transfer-complete before closing cleanly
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
    if (dc.bufferedAmount <= BUFFER_HIGH_WATERMARK) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        dc.removeEventListener("bufferedamountlow", finish);
        dc.removeEventListener("close", finish);
        clearInterval(poll);
        resolve();
      };
      dc.addEventListener("bufferedamountlow", finish);
      dc.addEventListener("close", finish);
      // Fallback poll for browsers with quirky bufferedamountlow timing (older Safari)
      const poll = setInterval(() => {
        if (
          session.cancelled ||
          dc.readyState !== "open" ||
          dc.bufferedAmount <= BUFFER_LOW_THRESHOLD
        ) {
          finish();
        }
      }, 20);
    });
  }

  // =========================================================================
  // RECEIVER STREAMING ENGINE (OPFS / BLOB + SHA-256 VERIFICATION)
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

      void this.updateSafetyAndLanStats(session).then(() => {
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
      session.writeChain = session.writeChain.then(async () => {
        if (session.cancelled) return;
        try {
          const sink = await createFileSink(
            msg.fileId,
            msg.size,
            this.callbacks.isSafari()
          );
          session.currentFileId = msg.fileId;
          session.currentFileName = msg.name;
          session.currentFileMime = msg.mimeType;
          session.currentFileSize = msg.size;
          session.currentSink = sink;
          session.currentHasher = new StreamingSha256();
          this.updateFileEntry(msg.fileId, { status: "active" });
          this.patchTransferState({ storageMode: sink.mode, status: "transferring" });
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
      session.writeChain = session.writeChain.then(async () => {
        if (session.cancelled) return;
        this.patchTransferState({ status: "verifying" });

        const sink = session.currentSink;
        const hasher = session.currentHasher;
        const fileName = session.currentFileName || "download";
        const mimeType = session.currentFileMime || "application/octet-stream";
        const fileSize = session.currentFileSize ?? 0;

        session.currentSink = undefined;
        session.currentHasher = undefined;

        if (!sink || !hasher) return;

        const actualSha256 = hasher.digestHex();
        const verified = actualSha256 === msg.sha256;

        if (!verified) {
          await sink.abort();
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

        await sink.finalizeAndDownload(fileName, mimeType);
        this.updateFileEntry(msg.fileId, {
          status: "done",
          transferredBytes: fileSize,
          sha256: actualSha256,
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
      session.writeChain = session.writeChain.then(async () => {
        if (session.cancelled) return;
        this.patchTransferState({
          status: "completed",
          transferredBytes: session.totalBytes,
          etaSeconds: 0,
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
    session.writeChain = session.writeChain.then(() =>
      this.writeReceiverChunk(session, bytes)
    );
  }

  private async writeReceiverChunk(
    session: ActiveTransferSession,
    bytes: Uint8Array
  ): Promise<void> {
    if (session.cancelled || !session.currentSink || !session.currentHasher) return;
    session.currentHasher.update(bytes);
    await session.currentSink.write(bytes);
    session.bytesTransferred += bytes.byteLength;
    this.maybeEmitProgress(session, session.currentFileId || "", bytes.byteLength, true);
  }

  // =========================================================================
  // SHARED HELPERS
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

  private async updateSafetyAndLanStats(session: ActiveTransferSession): Promise<void> {
    const localFp = extractSdpFingerprint(session.pc.localDescription?.sdp);
    const remoteFp = extractSdpFingerprint(session.pc.remoteDescription?.sdp);
    if (localFp && remoteFp) {
      session.safetyCode = deriveSafetyCode(localFp, remoteFp);
    }
    const stats = await inspectHostLanPair(session.pc, false);
    if (stats.isHostLan) {
      session.lanVerified = true;
      this.callbacks.onLanStatusUpdate(session.peerId, "verified", stats.rttMs);
    }
  }

  private maybeEmitProgress(
    session: ActiveTransferSession,
    fileId: string,
    fileBytesOrDelta: number,
    isDelta = false
  ): void {
    const now = performance.now();
    const dt = (now - session.lastSampleTime) / 1000;
    if (dt < 0.14 && session.bytesTransferred < session.totalBytes) return;

    if (dt > 0) {
      const instantBps = (session.bytesTransferred - session.lastSampleBytes) / dt;
      session.smoothedBps =
        session.smoothedBps === 0
          ? instantBps
          : session.smoothedBps * 0.65 + instantBps * 0.35;
      session.lastSampleTime = now;
      session.lastSampleBytes = session.bytesTransferred;
    }

    const remainingBytes = Math.max(0, session.totalBytes - session.bytesTransferred);
    const etaSeconds =
      session.smoothedBps > 0 ? remainingBytes / session.smoothedBps : null;

    if (this.transferState) {
      const nextFiles = this.transferState.files.map((f) =>
        f.id === fileId
          ? {
              ...f,
              transferredBytes: isDelta
                ? Math.min(f.size, f.transferredBytes + fileBytesOrDelta)
                : fileBytesOrDelta,
            }
          : f
      );
      this.emitTransferState({
        ...this.transferState,
        files: nextFiles,
        transferredBytes: Math.min(session.totalBytes, session.bytesTransferred),
        bytesPerSecond: session.smoothedBps,
        etaSeconds,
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

    if (session.currentSink) {
      await session.currentSink.abort();
      session.currentSink = undefined;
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
