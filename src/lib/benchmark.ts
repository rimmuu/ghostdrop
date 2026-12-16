// Built-in isolated performance benchmark suite for GhostDrop.
// Measures:
//   1. Local SHA-256 (Main thread, Web Worker, Web Crypto Subtle)
//   2. Local OPFS SyncAccessHandle (2 MB sequential, 64 KB sequential, 64 KB alternating random)
//   3. Raw peer-to-peer WebRTC DataChannel throughput (synthetic memory only, zero disk/hash)
//      across channel topologies, chunk sizes, buffer watermarks, and sender pacing yields.
//
// Strictly isolated from the default file transfer engine (uses "bench-" session IDs and
// requires explicit consent from the target peer).

import { StreamingSha256 } from "./sha256";
import { formatBytes, formatSpeed } from "./format";
import type { LocalBenchmarkCaseResult } from "./benchmark.worker";
import type { ClientSignalMessage } from "./protocol";
import type { PeerDevice } from "./types";

export type { LocalBenchmarkCaseResult };

const KB = 1024;
const MB = 1024 * 1024;

const DIRECT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

export const BENCH_CONTROL_LABEL = "ghostdrop-bench-control";
const BENCH_ORD_LABEL = "ghostdrop-bench-ord";
const BENCH_UNORD0_LABEL = "ghostdrop-bench-unord-0";
const BENCH_UNORD1_LABEL = "ghostdrop-bench-unord-1";

export interface WebRtcBenchmarkSpec {
  id: string;
  label: string;
  channels: 1 | 2;
  ordered: boolean;
  chunkBytes: number;
  highWatermarkBytes: number;
  yieldPer256Kb: boolean;
  maxBytes: number;
  maxDurationMs: number;
}

export const WEBRTC_BENCHMARK_MATRIX: WebRtcBenchmarkSpec[] = [
  {
    id: "ord-16k-256k",
    label: "1x Ordered | 16 KB chunk | 256 KB buf",
    channels: 1,
    ordered: true,
    chunkBytes: 16 * KB,
    highWatermarkBytes: 256 * KB,
    yieldPer256Kb: true,
    maxBytes: 16 * MB,
    maxDurationMs: 3500,
  },
  {
    id: "ord-64k-256k",
    label: "1x Ordered | 64 KB chunk | 256 KB buf",
    channels: 1,
    ordered: true,
    chunkBytes: 64 * KB,
    highWatermarkBytes: 256 * KB,
    yieldPer256Kb: true,
    maxBytes: 16 * MB,
    maxDurationMs: 3500,
  },
  {
    id: "ord-64k-1m",
    label: "1x Ordered | 64 KB chunk | 1 MB buf",
    channels: 1,
    ordered: true,
    chunkBytes: 64 * KB,
    highWatermarkBytes: 1 * MB,
    yieldPer256Kb: true,
    maxBytes: 16 * MB,
    maxDurationMs: 3500,
  },
  {
    id: "ord-64k-4m",
    label: "1x Ordered | 64 KB chunk | 4 MB buf",
    channels: 1,
    ordered: true,
    chunkBytes: 64 * KB,
    highWatermarkBytes: 4 * MB,
    yieldPer256Kb: true,
    maxBytes: 16 * MB,
    maxDurationMs: 3500,
  },
  {
    id: "ord-128k-1m",
    label: "1x Ordered | 128 KB chunk | 1 MB buf",
    channels: 1,
    ordered: true,
    chunkBytes: 128 * KB,
    highWatermarkBytes: 1 * MB,
    yieldPer256Kb: true,
    maxBytes: 16 * MB,
    maxDurationMs: 3500,
  },
  {
    id: "ord-256k-4m",
    label: "1x Ordered | 256 KB chunk | 4 MB buf",
    channels: 1,
    ordered: true,
    chunkBytes: 256 * KB,
    highWatermarkBytes: 4 * MB,
    yieldPer256Kb: true,
    maxBytes: 16 * MB,
    maxDurationMs: 3500,
  },
  {
    id: "unord1-64k-1m",
    label: "1x Unordered | 64 KB chunk | 1 MB buf",
    channels: 1,
    ordered: false,
    chunkBytes: 64 * KB,
    highWatermarkBytes: 1 * MB,
    yieldPer256Kb: true,
    maxBytes: 16 * MB,
    maxDurationMs: 3500,
  },
  {
    id: "unord2-64k-1m",
    label: "2x Unordered | 64 KB chunk | 1 MB buf",
    channels: 2,
    ordered: false,
    chunkBytes: 64 * KB,
    highWatermarkBytes: 1 * MB,
    yieldPer256Kb: true,
    maxBytes: 16 * MB,
    maxDurationMs: 3500,
  },
  {
    id: "ord-64k-1m-noyield",
    label: "1x Ordered | 64 KB chunk | 1 MB buf (No Yield)",
    channels: 1,
    ordered: true,
    chunkBytes: 64 * KB,
    highWatermarkBytes: 1 * MB,
    yieldPer256Kb: false,
    maxBytes: 16 * MB,
    maxDurationMs: 3500,
  },
];

export interface WebRtcBenchmarkCaseResult {
  id: string;
  label: string;
  channels: number;
  ordered: boolean;
  requestedChunkBytes: number;
  effectiveChunkBytes: number;
  highWatermarkBytes: number;
  yieldPer256Kb: boolean;
  bytesSent: number;
  bytesReceived: number;
  senderDrainMs: number;
  senderDrainBps: number;
  receiverDurationMs: number;
  receiverWireBps: number;
  backpressureWaits: number;
  totalBackpressureMs: number;
  maxBackpressureWaitMs: number;
  peakBufferedAmount: number;
  rttMinMs: number | null;
  rttAvgMs: number | null;
  rttMaxMs: number | null;
  packetsSentDelta: number | null;
  packetsDiscardedDelta: number | null;
  retransmitsDelta: number | null;
  transportBytesDelta: number | null;
  wireOverheadPct: number | null;
  status: "ok" | "error";
  error?: string;
}

export interface BenchmarkConnectionMeta {
  icePath: string;
  protocol: string;
  sctpMaxMessageBytes: number | null;
  initialRttMs: number | null;
}

export interface IncomingBenchmarkOffer {
  sessionId: string;
  fromPeerId: string;
  fromPeerName: string;
  lanVerified: boolean;
}

export interface BenchmarkRunState {
  phase:
    | "idle"
    | "local-running"
    | "connecting"
    | "waiting-accept"
    | "running-webrtc"
    | "running-remote-local"
    | "completed"
    | "declined"
    | "cancelled"
    | "error";
  role: "local-only" | "sender" | "receiver";
  peerName?: string;
  currentStepLabel: string;
  completedSteps: number;
  totalSteps: number;
  connectionMeta: BenchmarkConnectionMeta | null;
  localResults: LocalBenchmarkCaseResult[];
  remoteLocalResults: LocalBenchmarkCaseResult[];
  webrtcResults: WebRtcBenchmarkCaseResult[];
  errorMessage?: string;
  startedAt: number | null;
  finishedAt: number | null;
}

interface RawRtcStatsSnapshot {
  icePath: string;
  protocol: string;
  rttMs: number | null;
  packetsSent: number | null;
  packetsDiscarded: number | null;
  retransmits: number | null;
  transportBytesSent: number | null;
}

type BenchControlMsg =
  | { type: "bench-offer"; sessionId: string; caseCount: number }
  | { type: "bench-accept"; sessionId: string }
  | { type: "bench-decline"; sessionId: string }
  | { type: "bench-cancel"; sessionId: string }
  | {
      type: "case-start";
      caseId: string;
      label: string;
      channelMode: "ord" | "unord1" | "unord2";
      caseIndex: number;
      totalCases: number;
    }
  | { type: "case-ready"; caseId: string }
  | { type: "case-end"; caseId: string; expectedBytes: number }
  | {
      type: "case-report";
      caseId: string;
      bytesReceived: number;
      messagesReceived: number;
      receiverDurationMs: number;
      receiverWireBps: number;
    }
  | { type: "run-remote-local" }
  | { type: "remote-local-report"; results: LocalBenchmarkCaseResult[] }
  | { type: "bench-complete"; sessionId: string };

function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function makeSyntheticBytes(size: number): Uint8Array {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i += 257) {
    buf[i] = (i * 17 + 3) & 0xff;
  }
  return buf;
}

function createYielder(): { yieldNow: () => Promise<void>; close: () => void } {
  if (typeof MessageChannel === "undefined") {
    return {
      yieldNow: () => new Promise((r) => setTimeout(r, 0)),
      close: () => undefined,
    };
  }
  const ch = new MessageChannel();
  let fn: (() => void) | null = null;
  ch.port1.onmessage = () => {
    const r = fn;
    fn = null;
    r?.();
  };
  return {
    yieldNow: () =>
      new Promise<void>((resolve) => {
        fn = resolve;
        ch.port2.postMessage(null);
      }),
    close: () => {
      fn = null;
      ch.port1.onmessage = null;
      try {
        ch.port1.close();
        ch.port2.close();
      } catch {
        // Ignore
      }
    },
  };
}

async function captureRtcStats(pc: RTCPeerConnection): Promise<RawRtcStatsSnapshot> {
  try {
    const stats = await pc.getStats();
    let pair: Record<string, unknown> | null = null;
    let transport: Record<string, unknown> | null = null;
    let retransmits: number | null = null;

    stats.forEach((report) => {
      const r = report as unknown as Record<string, unknown>;
      if (report.type === "transport") {
        transport = r;
        if (typeof r["selectedCandidatePairId"] === "string") {
          const selected = stats.get(r["selectedCandidatePairId"]);
          if (selected) pair = selected as unknown as Record<string, unknown>;
        }
      }
      if (typeof r["retransmittedPacketsSent"] === "number") {
        retransmits = (retransmits ?? 0) + (r["retransmittedPacketsSent"] as number);
      }
    });

    if (!pair) {
      stats.forEach((report) => {
        const r = report as unknown as Record<string, unknown>;
        if (report.type === "candidate-pair" && (r["nominated"] || r["state"] === "succeeded")) {
          pair = r;
        }
      });
    }

    const pairObj = pair as Record<string, unknown> | null;
    const transportObj = transport as Record<string, unknown> | null;

    let icePath = "Unknown";
    let protocol = "UDP";
    let rttMs: number | null = null;
    let packetsSent: number | null = null;
    let packetsDiscarded: number | null = null;
    let transportBytesSent: number | null = null;

    if (pairObj) {
      const local = stats.get(String(pairObj["localCandidateId"] || "")) as
        | Record<string, unknown>
        | undefined;
      const remote = stats.get(String(pairObj["remoteCandidateId"] || "")) as
        | Record<string, unknown>
        | undefined;
      const lt = String(local?.["candidateType"] || "unknown");
      const rt = String(remote?.["candidateType"] || "unknown");
      protocol = String(local?.["protocol"] || remote?.["protocol"] || "udp").toUpperCase();
      icePath =
        lt === "host" && (rt === "host" || rt === "prflx")
          ? `Direct LAN (${lt} ↔ ${rt})`
          : `${lt} ↔ ${rt}`;
      if (typeof pairObj["currentRoundTripTime"] === "number") {
        rttMs = Math.round((pairObj["currentRoundTripTime"] as number) * 1000);
      }
      if (typeof pairObj["packetsSent"] === "number") {
        packetsSent = pairObj["packetsSent"] as number;
      }
      if (typeof pairObj["packetsDiscardedOnSend"] === "number") {
        packetsDiscarded = pairObj["packetsDiscardedOnSend"] as number;
      }
      if (typeof pairObj["bytesSent"] === "number") {
        transportBytesSent = pairObj["bytesSent"] as number;
      }
    }

    if (transportObj) {
      if (packetsSent === null && typeof transportObj["packetsSent"] === "number") {
        packetsSent = transportObj["packetsSent"] as number;
      }
      if (transportBytesSent === null && typeof transportObj["bytesSent"] === "number") {
        transportBytesSent = transportObj["bytesSent"] as number;
      }
    }

    return {
      icePath,
      protocol,
      rttMs,
      packetsSent,
      packetsDiscarded,
      retransmits,
      transportBytesSent,
    };
  } catch {
    return {
      icePath: "Unavailable",
      protocol: "UDP",
      rttMs: null,
      packetsSent: null,
      packetsDiscarded: null,
      retransmits: null,
      transportBytesSent: null,
    };
  }
}

// ============================================================================
// 1. LOCAL ISOLATED MICRO-BENCHMARKS (SHA-256 + OPFS SEQUENTIAL VS RANDOM)
// ============================================================================

export async function runLocalBenchmarks(
  totalBytes = 16 * MB
): Promise<LocalBenchmarkCaseResult[]> {
  const results: LocalBenchmarkCaseResult[] = [];
  const blockSize = 2 * MB;
  const iterations = Math.max(1, Math.floor(totalBytes / blockSize));
  const actualBytes = iterations * blockSize;

  // 1. Main-thread StreamingSha256
  {
    const block = makeSyntheticBytes(blockSize);
    const hasher = new StreamingSha256();
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      hasher.update(block);
    }
    const hex = hasher.digestHex();
    const elapsedMs = Math.max(0.1, performance.now() - t0);
    results.push({
      id: "sha256-main",
      label: "SHA-256 (Main Thread StreamingSha256)",
      category: "hash",
      bytes: actualBytes,
      durationMs: elapsedMs,
      throughputBps: (actualBytes * 1000) / elapsedMs,
      opsCount: iterations,
      status: "ok",
      note: `digest ${hex.slice(0, 8)}`,
    });
  }

  // 2. Native Web Crypto subtle.digest("SHA-256") (single-shot native C++/hardware SHA)
  if (typeof crypto !== "undefined" && crypto.subtle) {
    try {
      const fullBuf = makeSyntheticBytes(actualBytes);
      const t0 = performance.now();
      const digest = await crypto.subtle.digest(
        "SHA-256",
        fullBuf as unknown as BufferSource
      );
      const elapsedMs = Math.max(0.1, performance.now() - t0);
      const hex = Array.from(new Uint8Array(digest).slice(0, 4))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      results.push({
        id: "sha256-subtle",
        label: "SHA-256 (Native Web Crypto subtle)",
        category: "hash",
        bytes: actualBytes,
        durationMs: elapsedMs,
        throughputBps: (actualBytes * 1000) / elapsedMs,
        opsCount: 1,
        status: "ok",
        note: `digest ${hex}`,
      });
    } catch (err) {
      results.push({
        id: "sha256-subtle",
        label: "SHA-256 (Native Web Crypto subtle)",
        category: "hash",
        bytes: 0,
        durationMs: 0,
        throughputBps: 0,
        opsCount: 0,
        status: "error",
        note: err instanceof Error ? err.message : "Failed",
      });
    }
  } else {
    results.push({
      id: "sha256-subtle",
      label: "SHA-256 (Native Web Crypto subtle)",
      category: "hash",
      bytes: 0,
      durationMs: 0,
      throughputBps: 0,
      opsCount: 0,
      status: "skipped",
      note: "Requires HTTPS secure context",
    });
  }

  // 3. Dedicated Worker: Web Worker SHA-256 + OPFS Sync Sequential (2 MB / 64 KB) + OPFS Random (64 KB)
  if (typeof Worker !== "undefined") {
    try {
      const workerResults = await new Promise<LocalBenchmarkCaseResult[]>((resolve, reject) => {
        const w = new Worker(new URL("./benchmark.worker.ts", import.meta.url), {
          type: "module",
        });
        const timer = setTimeout(() => {
          w.terminate();
          reject(new Error("Worker micro-benchmark timed out"));
        }, 45_000);
        w.onmessage = (e: MessageEvent) => {
          clearTimeout(timer);
          w.terminate();
          const msg = e.data as
            | { type: "result"; results: LocalBenchmarkCaseResult[] }
            | { type: "error"; message: string };
          if (msg.type === "result") resolve(msg.results);
          else reject(new Error(msg.message));
        };
        w.onerror = () => {
          clearTimeout(timer);
          w.terminate();
          reject(new Error("Benchmark worker failed to start"));
        };
        w.postMessage({ type: "run-worker-benchmarks", reqId: 1, totalBytes: actualBytes });
      });
      results.push(...workerResults);
    } catch (err) {
      results.push({
        id: "worker-suite",
        label: "Worker SHA-256 & OPFS Sync suite",
        category: "storage",
        bytes: 0,
        durationMs: 0,
        throughputBps: 0,
        opsCount: 0,
        status: "error",
        note: err instanceof Error ? err.message : "Worker unavailable",
      });
    }
  }

  return results;
}

// ============================================================================
// 2. PEER-TO-PEER RAW WEBRTC BENCHMARK CONTROLLER
// ============================================================================

export interface PeerBenchmarkCallbacks {
  sendSignal: (msg: ClientSignalMessage) => boolean;
  getPeer: (peerId: string) => PeerDevice | undefined;
  onIncomingOffer: (offer: IncomingBenchmarkOffer | null) => void;
  onStateChange: (state: BenchmarkRunState) => void;
}

interface ActiveBenchSession {
  sessionId: string;
  peerId: string;
  role: "sender" | "receiver";
  pc: RTCPeerConnection;
  controlDc: RTCDataChannel | null;
  ordDc: RTCDataChannel | null;
  unordDcs: RTCDataChannel[];
  offerSent: boolean;
  pendingIce: RTCIceCandidateInit[];
  remoteSet: boolean;
  cancelled: boolean;
  // Waiters on sender
  acceptResolver?: (accepted: boolean) => void;
  readyResolvers: Map<string, () => void>;
  reportResolvers: Map<
    string,
    (r: {
      bytesReceived: number;
      messagesReceived: number;
      receiverDurationMs: number;
      receiverWireBps: number;
    }) => void
  >;
  remoteLocalResolver?: (results: LocalBenchmarkCaseResult[]) => void;
  drainWakeup: (() => void) | null;
  // Receiver active case counters (zero disk, zero hash, zero copy!)
  activeCaseId: string | null;
  recvBytes: number;
  recvMessages: number;
  recvFirstAt: number | null;
  recvLastAt: number | null;
  recvExpectedBytes: number | null;
  recvCompleteResolver: (() => void) | null;
  yielder: { yieldNow: () => Promise<void>; close: () => void };
}

export function createIdleBenchmarkState(): BenchmarkRunState {
  return {
    phase: "idle",
    role: "local-only",
    currentStepLabel: "Ready",
    completedSteps: 0,
    totalSteps: 0,
    connectionMeta: null,
    localResults: [],
    remoteLocalResults: [],
    webrtcResults: [],
    startedAt: null,
    finishedAt: null,
  };
}

export class PeerBenchmarkController {
  private readonly callbacks: PeerBenchmarkCallbacks;
  private session: ActiveBenchSession | null = null;
  private state: BenchmarkRunState = createIdleBenchmarkState();

  constructor(callbacks: PeerBenchmarkCallbacks) {
    this.callbacks = callbacks;
  }

  destroy(): void {
    if (this.session) {
      this.teardown(this.session, false);
      this.session = null;
    }
  }

  async runLocalOnly(): Promise<void> {
    if (this.session) {
      this.cancel();
    }
    this.emit({
      ...createIdleBenchmarkState(),
      phase: "local-running",
      role: "local-only",
      currentStepLabel: "Running local SHA-256 & OPFS benchmarks",
      completedSteps: 0,
      totalSteps: 1,
      startedAt: Date.now(),
    });
    try {
      const localResults = await runLocalBenchmarks(16 * MB);
      this.emit({
        ...this.state,
        phase: "completed",
        currentStepLabel: "Local benchmark complete",
        completedSteps: 1,
        totalSteps: 1,
        localResults,
        finishedAt: Date.now(),
      });
    } catch (err) {
      this.emit({
        ...this.state,
        phase: "error",
        errorMessage: err instanceof Error ? err.message : "Local benchmark failed",
        finishedAt: Date.now(),
      });
    }
  }

  async startPeerBenchmark(peer: PeerDevice): Promise<void> {
    if (this.session) {
      this.cancel();
    }

    const sessionId = `bench-${randomId()}`;
    const totalSteps = WEBRTC_BENCHMARK_MATRIX.length + 2; // local + 9 WebRTC + remote local

    this.emit({
      ...createIdleBenchmarkState(),
      phase: "local-running",
      role: "sender",
      peerName: peer.name,
      currentStepLabel: "Running local SHA-256 & OPFS baseline",
      completedSteps: 0,
      totalSteps,
      startedAt: Date.now(),
    });

    const localResults = await runLocalBenchmarks(16 * MB);
    this.patch({
      phase: "connecting",
      localResults,
      completedSteps: 1,
      currentStepLabel: `Connecting to ${peer.name}`,
    });

    const pc = new RTCPeerConnection({ iceServers: DIRECT_ICE_SERVERS });
    const controlDc = pc.createDataChannel(BENCH_CONTROL_LABEL, { ordered: true });
    const ordDc = pc.createDataChannel(BENCH_ORD_LABEL, { ordered: true });
    const unord0 = pc.createDataChannel(BENCH_UNORD0_LABEL, { ordered: false });
    const unord1 = pc.createDataChannel(BENCH_UNORD1_LABEL, { ordered: false });
    ordDc.binaryType = "arraybuffer";
    unord0.binaryType = "arraybuffer";
    unord1.binaryType = "arraybuffer";

    const session: ActiveBenchSession = {
      sessionId,
      peerId: peer.id,
      role: "sender",
      pc,
      controlDc,
      ordDc,
      unordDcs: [unord0, unord1],
      offerSent: false,
      pendingIce: [],
      remoteSet: false,
      cancelled: false,
      readyResolvers: new Map(),
      reportResolvers: new Map(),
      drainWakeup: null,
      activeCaseId: null,
      recvBytes: 0,
      recvMessages: 0,
      recvFirstAt: null,
      recvLastAt: null,
      recvExpectedBytes: null,
      recvCompleteResolver: null,
      yielder: createYielder(),
    };
    this.session = session;
    this.attachPcHandlers(session);

    const allDataChannels = [ordDc, unord0, unord1];
    for (const dc of allDataChannels) {
      dc.onbufferedamountlow = () => {
        if (session.drainWakeup) {
          const fn = session.drainWakeup;
          session.drainWakeup = null;
          fn();
        }
      };
    }

    const maybeSendOffer = () => {
      if (this.session !== session || session.cancelled || session.offerSent) return;
      if (controlDc.readyState !== "open") return;
      if (ordDc.readyState !== "open" || unord0.readyState !== "open" || unord1.readyState !== "open") {
        return;
      }
      session.offerSent = true;
      void this.captureMeta(session).then((meta) => {
        if (this.session !== session || session.cancelled) return;
        this.patch({
          phase: "waiting-accept",
          connectionMeta: meta,
          currentStepLabel: `Waiting for ${peer.name} to accept benchmark`,
        });
        this.sendControl(controlDc, {
          type: "bench-offer",
          sessionId,
          caseCount: WEBRTC_BENCHMARK_MATRIX.length,
        });
      });
    };

    controlDc.onopen = maybeSendOffer;
    ordDc.onopen = maybeSendOffer;
    unord0.onopen = maybeSendOffer;
    unord1.onopen = maybeSendOffer;

    controlDc.onmessage = (e) => {
      if (typeof e.data === "string") {
        this.handleSenderControl(session, e.data);
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (offer.sdp) {
        this.callbacks.sendSignal({
          type: "signal",
          to: peer.id,
          channel: "transfer",
          sessionId,
          payload: { kind: "sdp", sdpType: "offer", sdp: offer.sdp },
        });
      }
    } catch {
      this.fail(session, "Could not start WebRTC benchmark session.");
    }
  }

  async handleSignal(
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
      if (this.session && this.session.sessionId === sessionId) {
        this.callbacks.onIncomingOffer(null);
        this.patch({ phase: "cancelled", currentStepLabel: "Benchmark cancelled", finishedAt: Date.now() });
        this.teardown(this.session, false);
        this.session = null;
      }
      return;
    }

    if (payload.kind === "sdp" && payload.sdpType === "offer") {
      const peer = this.callbacks.getPeer(fromPeerId);
      if (!peer) return;

      if (this.session) {
        this.teardown(this.session, false);
        this.session = null;
      }

      const pc = new RTCPeerConnection({ iceServers: DIRECT_ICE_SERVERS });
      const session: ActiveBenchSession = {
        sessionId,
        peerId: fromPeerId,
        role: "receiver",
        pc,
        controlDc: null,
        ordDc: null,
        unordDcs: [],
        offerSent: false,
        pendingIce: [],
        remoteSet: false,
        cancelled: false,
        readyResolvers: new Map(),
        reportResolvers: new Map(),
        drainWakeup: null,
        activeCaseId: null,
        recvBytes: 0,
        recvMessages: 0,
        recvFirstAt: null,
        recvLastAt: null,
        recvExpectedBytes: null,
        recvCompleteResolver: null,
        yielder: createYielder(),
      };
      this.session = session;
      this.attachPcHandlers(session);

      pc.ondatachannel = (event) => {
        const dc = event.channel;
        dc.binaryType = "arraybuffer";

        if (dc.label === BENCH_CONTROL_LABEL) {
          session.controlDc = dc;
          dc.onmessage = (e) => {
            if (typeof e.data === "string") {
              this.handleReceiverControl(session, peer, e.data);
            }
          };
          return;
        }

        if (dc.label === BENCH_ORD_LABEL) {
          session.ordDc = dc;
        } else if (dc.label === BENCH_UNORD0_LABEL || dc.label === BENCH_UNORD1_LABEL) {
          session.unordDcs.push(dc);
        }

        // Pure wire sink: count bytes & timestamps only (zero disk, zero SHA-256, zero copies!)
        dc.onmessage = (e) => {
          let len = 0;
          if (e.data instanceof ArrayBuffer) {
            len = e.data.byteLength;
          } else if (e.data instanceof Blob) {
            len = e.data.size;
          }
          if (len <= 0 || !session.activeCaseId) return;
          const now = performance.now();
          if (session.recvFirstAt === null) session.recvFirstAt = now;
          session.recvLastAt = now;
          session.recvBytes += len;
          session.recvMessages += 1;

          if (
            session.recvExpectedBytes !== null &&
            session.recvBytes >= session.recvExpectedBytes &&
            session.recvCompleteResolver
          ) {
            const resolve = session.recvCompleteResolver;
            session.recvCompleteResolver = null;
            resolve();
          }
        };
      };

      try {
        await pc.setRemoteDescription({ type: "offer", sdp: payload.sdp });
        session.remoteSet = true;
        await this.flushIce(session);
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
        this.teardown(session, true);
        if (this.session === session) this.session = null;
      }
      return;
    }

    const session = this.session;
    if (!session || session.sessionId !== sessionId) return;

    if (payload.kind === "sdp" && payload.sdpType === "answer") {
      try {
        await session.pc.setRemoteDescription({ type: "answer", sdp: payload.sdp });
        session.remoteSet = true;
        await this.flushIce(session);
      } catch {
        this.fail(session, "Failed to negotiate WebRTC benchmark connection.");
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

  acceptIncoming(sessionId: string): void {
    const session = this.session;
    this.callbacks.onIncomingOffer(null);
    if (!session || session.sessionId !== sessionId || !session.controlDc) return;
    const peer = this.callbacks.getPeer(session.peerId);
    this.emit({
      ...createIdleBenchmarkState(),
      phase: "running-webrtc",
      role: "receiver",
      peerName: peer?.name || "Nearby device",
      currentStepLabel: "Receiving synthetic benchmark stream",
      completedSteps: 0,
      totalSteps: WEBRTC_BENCHMARK_MATRIX.length + 1,
      startedAt: Date.now(),
    });
    this.sendControl(session.controlDc, { type: "bench-accept", sessionId });
  }

  declineIncoming(sessionId: string): void {
    const session = this.session;
    this.callbacks.onIncomingOffer(null);
    if (!session || session.sessionId !== sessionId) return;
    if (session.controlDc?.readyState === "open") {
      this.sendControl(session.controlDc, { type: "bench-decline", sessionId });
    }
    this.teardown(session, false);
    if (this.session === session) this.session = null;
  }

  cancel(): void {
    const session = this.session;
    this.callbacks.onIncomingOffer(null);
    if (!session) return;
    session.cancelled = true;
    if (session.controlDc?.readyState === "open") {
      this.sendControl(session.controlDc, {
        type: "bench-cancel",
        sessionId: session.sessionId,
      });
    }
    this.patch({
      phase: "cancelled",
      currentStepLabel: "Benchmark cancelled",
      finishedAt: Date.now(),
    });
    this.teardown(session, true);
    if (this.session === session) this.session = null;
  }

  reset(): void {
    if (this.session) {
      this.cancel();
    }
    this.emit(createIdleBenchmarkState());
  }

  // =========================================================================
  // SENDER MATRIX EXECUTION
  // =========================================================================

  private handleSenderControl(session: ActiveBenchSession, raw: string): void {
    let msg: BenchControlMsg;
    try {
      msg = JSON.parse(raw) as BenchControlMsg;
    } catch {
      return;
    }

    if (msg.type === "bench-decline") {
      session.cancelled = true;
      this.patch({
        phase: "declined",
        currentStepLabel: "Peer declined benchmark",
        finishedAt: Date.now(),
      });
      this.teardown(session, false);
      if (this.session === session) this.session = null;
      return;
    }

    if (msg.type === "bench-cancel") {
      session.cancelled = true;
      this.patch({
        phase: "cancelled",
        currentStepLabel: "Peer cancelled benchmark",
        finishedAt: Date.now(),
      });
      this.teardown(session, false);
      if (this.session === session) this.session = null;
      return;
    }

    if (msg.type === "bench-accept") {
      void this.executeMatrix(session);
      return;
    }

    if (msg.type === "case-ready") {
      const r = session.readyResolvers.get(msg.caseId);
      if (r) {
        session.readyResolvers.delete(msg.caseId);
        r();
      }
      return;
    }

    if (msg.type === "case-report") {
      const r = session.reportResolvers.get(msg.caseId);
      if (r) {
        session.reportResolvers.delete(msg.caseId);
        r(msg);
      }
      return;
    }

    if (msg.type === "remote-local-report") {
      const r = session.remoteLocalResolver;
      session.remoteLocalResolver = undefined;
      r?.(msg.results);
    }
  }

  private async executeMatrix(session: ActiveBenchSession): Promise<void> {
    const controlDc = session.controlDc;
    if (!controlDc || controlDc.readyState !== "open") return;

    this.patch({ phase: "running-webrtc" });
    const sctpMax = session.pc.sctp?.maxMessageSize ?? 256 * KB;

    try {
      const results: WebRtcBenchmarkCaseResult[] = [];

      for (let i = 0; i < WEBRTC_BENCHMARK_MATRIX.length; i++) {
        if (session.cancelled || controlDc.readyState !== "open") return;
        const spec = WEBRTC_BENCHMARK_MATRIX[i];
        this.patch({
          currentStepLabel: `[${i + 1}/${WEBRTC_BENCHMARK_MATRIX.length}] ${spec.label}`,
        });

        const caseResult = await this.runSingleWebRtcCase(session, spec, i, sctpMax);
        if (session.cancelled) return;

        results.push(caseResult);
        this.patch({
          webrtcResults: [...results],
          completedSteps: 1 + results.length,
        });

        // Short quiet cooldown so SCTP queue drains completely between isolated experiments
        await new Promise((r) => setTimeout(r, 300));
      }

      // Ask receiver to run its own isolated SHA-256 + OPFS benchmark so report includes BOTH phones!
      this.patch({
        phase: "running-remote-local",
        currentStepLabel: "Measuring receiver SHA-256 & OPFS speed",
      });

      const remoteLocalPromise = new Promise<LocalBenchmarkCaseResult[]>((resolve) => {
        session.remoteLocalResolver = resolve;
        setTimeout(() => {
          if (session.remoteLocalResolver === resolve) {
            session.remoteLocalResolver = undefined;
            resolve([]);
          }
        }, 45_000);
      });
      this.sendControl(controlDc, { type: "run-remote-local" });
      const remoteLocalResults = await remoteLocalPromise;
      if (session.cancelled) return;

      this.sendControl(controlDc, {
        type: "bench-complete",
        sessionId: session.sessionId,
      });

      this.patch({
        phase: "completed",
        remoteLocalResults,
        completedSteps: this.state.totalSteps,
        currentStepLabel: "Benchmark complete",
        finishedAt: Date.now(),
      });

      setTimeout(() => {
        this.teardown(session, false);
        if (this.session === session) this.session = null;
      }, 400);
    } catch (err) {
      if (!session.cancelled) {
        this.fail(
          session,
          err instanceof Error ? err.message : "Peer benchmark failed unexpectedly."
        );
      }
    }
  }

  private async runSingleWebRtcCase(
    session: ActiveBenchSession,
    spec: WebRtcBenchmarkSpec,
    caseIndex: number,
    sctpMax: number
  ): Promise<WebRtcBenchmarkCaseResult> {
    const controlDc = session.controlDc!;
    const effectiveChunkBytes = Math.max(
      16 * KB,
      Math.min(spec.chunkBytes, Number.isFinite(sctpMax) && sctpMax > 0 ? sctpMax : 64 * KB)
    );
    const channels: RTCDataChannel[] =
      spec.ordered
        ? [session.ordDc!]
        : spec.channels === 1
          ? [session.unordDcs[0]]
          : [session.unordDcs[0], session.unordDcs[1]];

    const lowThreshold = Math.max(64 * KB, Math.floor(spec.highWatermarkBytes / 2));
    const perChannelLow = Math.max(64 * KB, Math.floor(lowThreshold / channels.length));
    for (const ch of channels) {
      ch.bufferedAmountLowThreshold = perChannelLow;
    }

    const channelMode: "ord" | "unord1" | "unord2" = spec.ordered
      ? "ord"
      : spec.channels === 1
        ? "unord1"
        : "unord2";

    // Handshake case-start -> case-ready
    const readyPromise = new Promise<void>((resolve) => {
      session.readyResolvers.set(spec.id, resolve);
    });
    this.sendControl(controlDc, {
      type: "case-start",
      caseId: spec.id,
      label: spec.label,
      channelMode,
      caseIndex,
      totalCases: WEBRTC_BENCHMARK_MATRIX.length,
    });
    await readyPromise;

    const payload = makeSyntheticBytes(effectiveChunkBytes);
    const statsBefore = await captureRtcStats(session.pc);

    const rttSamples: number[] = [];
    if (statsBefore.rttMs !== null) rttSamples.push(statsBefore.rttMs);
    const rttTimer = setInterval(() => {
      void captureRtcStats(session.pc).then((snap) => {
        if (snap.rttMs !== null) rttSamples.push(snap.rttMs);
      });
    }, 250);

    const getBuffered = () => channels.reduce((sum, c) => sum + c.bufferedAmount, 0);
    const pickChannel = () =>
      channels.length === 1
        ? channels[0]
        : channels[0].bufferedAmount <= channels[1].bufferedAmount
          ? channels[0]
          : channels[1];

    let bytesSent = 0;
    let backpressureWaits = 0;
    let totalBackpressureMs = 0;
    let maxBackpressureWaitMs = 0;
    let peakBufferedAmount = 0;
    let burstSinceYield = 0;

    const minBytes = 512 * KB;
    const tStart = performance.now();

    try {
      while (bytesSent < spec.maxBytes) {
        if (session.cancelled) break;
        const elapsed = performance.now() - tStart;
        if (elapsed >= spec.maxDurationMs && bytesSent >= minBytes) break;

        const curBuf = getBuffered();
        if (curBuf > peakBufferedAmount) peakBufferedAmount = curBuf;

        if (curBuf > spec.highWatermarkBytes) {
          const wStart = performance.now();
          await this.waitBufferedBelow(session, getBuffered, lowThreshold);
          const wMs = performance.now() - wStart;
          backpressureWaits += 1;
          totalBackpressureMs += wMs;
          if (wMs > maxBackpressureWaitMs) maxBackpressureWaitMs = wMs;
          burstSinceYield = 0;
          if (session.cancelled) break;
        } else if (spec.yieldPer256Kb && burstSinceYield >= 256 * KB) {
          burstSinceYield = 0;
          await session.yielder.yieldNow();
          if (session.cancelled) break;
        }

        const dc = pickChannel();
        if (dc.readyState !== "open") {
          throw new Error(`Channel ${dc.label} closed during benchmark`);
        }

        const toSend =
          bytesSent + effectiveChunkBytes <= spec.maxBytes
            ? payload
            : payload.subarray(0, spec.maxBytes - bytesSent);
        dc.send(toSend as unknown as ArrayBufferView<ArrayBuffer>);

        bytesSent += toSend.byteLength;
        burstSinceYield += toSend.byteLength;
        const afterBuf = getBuffered();
        if (afterBuf > peakBufferedAmount) peakBufferedAmount = afterBuf;
      }

      // Wait for local SCTP send queue to fully drain to 0 so senderDrainBps is honest!
      await this.waitBufferedBelow(session, getBuffered, 0);
      const senderDrainMs = Math.max(1, performance.now() - tStart);

      const reportPromise = new Promise<{
        bytesReceived: number;
        messagesReceived: number;
        receiverDurationMs: number;
        receiverWireBps: number;
      }>((resolve) => {
        session.reportResolvers.set(spec.id, resolve);
      });

      this.sendControl(controlDc, {
        type: "case-end",
        caseId: spec.id,
        expectedBytes: bytesSent,
      });

      const report = await reportPromise;
      const statsAfter = await captureRtcStats(session.pc);
      if (statsAfter.rttMs !== null) rttSamples.push(statsAfter.rttMs);
      clearInterval(rttTimer);

      const packetsSentDelta =
        statsBefore.packetsSent !== null && statsAfter.packetsSent !== null
          ? Math.max(0, statsAfter.packetsSent - statsBefore.packetsSent)
          : null;
      const packetsDiscardedDelta =
        statsBefore.packetsDiscarded !== null && statsAfter.packetsDiscarded !== null
          ? Math.max(0, statsAfter.packetsDiscarded - statsBefore.packetsDiscarded)
          : null;
      const retransmitsDelta =
        statsBefore.retransmits !== null && statsAfter.retransmits !== null
          ? Math.max(0, statsAfter.retransmits - statsBefore.retransmits)
          : null;
      const transportBytesDelta =
        statsBefore.transportBytesSent !== null && statsAfter.transportBytesSent !== null
          ? Math.max(0, statsAfter.transportBytesSent - statsBefore.transportBytesSent)
          : null;
      const wireOverheadPct =
        transportBytesDelta !== null && bytesSent > 0
          ? Number((((transportBytesDelta - bytesSent) / bytesSent) * 100).toFixed(1))
          : null;

      return {
        id: spec.id,
        label: spec.label,
        channels: spec.channels,
        ordered: spec.ordered,
        requestedChunkBytes: spec.chunkBytes,
        effectiveChunkBytes,
        highWatermarkBytes: spec.highWatermarkBytes,
        yieldPer256Kb: spec.yieldPer256Kb,
        bytesSent,
        bytesReceived: report.bytesReceived,
        senderDrainMs,
        senderDrainBps: (bytesSent * 1000) / senderDrainMs,
        receiverDurationMs: report.receiverDurationMs,
        receiverWireBps: report.receiverWireBps,
        backpressureWaits,
        totalBackpressureMs: Math.round(totalBackpressureMs),
        maxBackpressureWaitMs: Math.round(maxBackpressureWaitMs),
        peakBufferedAmount,
        rttMinMs: rttSamples.length > 0 ? Math.min(...rttSamples) : null,
        rttAvgMs:
          rttSamples.length > 0
            ? Math.round(rttSamples.reduce((a, b) => a + b, 0) / rttSamples.length)
            : null,
        rttMaxMs: rttSamples.length > 0 ? Math.max(...rttSamples) : null,
        packetsSentDelta,
        packetsDiscardedDelta,
        retransmitsDelta,
        transportBytesDelta,
        wireOverheadPct,
        status: "ok",
      };
    } catch (err) {
      clearInterval(rttTimer);
      return {
        id: spec.id,
        label: spec.label,
        channels: spec.channels,
        ordered: spec.ordered,
        requestedChunkBytes: spec.chunkBytes,
        effectiveChunkBytes,
        highWatermarkBytes: spec.highWatermarkBytes,
        yieldPer256Kb: spec.yieldPer256Kb,
        bytesSent,
        bytesReceived: 0,
        senderDrainMs: 0,
        senderDrainBps: 0,
        receiverDurationMs: 0,
        receiverWireBps: 0,
        backpressureWaits,
        totalBackpressureMs: Math.round(totalBackpressureMs),
        maxBackpressureWaitMs: Math.round(maxBackpressureWaitMs),
        peakBufferedAmount,
        rttMinMs: null,
        rttAvgMs: null,
        rttMaxMs: null,
        packetsSentDelta: null,
        packetsDiscardedDelta: null,
        retransmitsDelta: null,
        transportBytesDelta: null,
        wireOverheadPct: null,
        status: "error",
        error: err instanceof Error ? err.message : "Case failed",
      };
    }
  }

  private waitBufferedBelow(
    session: ActiveBenchSession,
    getBuffered: () => number,
    threshold: number
  ): Promise<void> {
    if (getBuffered() <= threshold) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (session.drainWakeup === finish) session.drainWakeup = null;
        clearInterval(timer);
        resolve();
      };
      session.drainWakeup = () => {
        if (getBuffered() <= threshold) finish();
      };
      const timer = setInterval(() => {
        if (session.cancelled || getBuffered() <= threshold) {
          finish();
        }
      }, 20);
    });
  }

  // =========================================================================
  // RECEIVER HANDLER (ZERO DISK, ZERO HASH, PURE WIRE RECEIVER)
  // =========================================================================

  private handleReceiverControl(
    session: ActiveBenchSession,
    peer: PeerDevice,
    raw: string
  ): void {
    let msg: BenchControlMsg;
    try {
      msg = JSON.parse(raw) as BenchControlMsg;
    } catch {
      return;
    }

    if (msg.type === "bench-offer") {
      this.callbacks.onIncomingOffer({
        sessionId: msg.sessionId,
        fromPeerId: peer.id,
        fromPeerName: peer.name,
        lanVerified: peer.lanStatus === "verified",
      });
      return;
    }

    if (msg.type === "bench-cancel") {
      session.cancelled = true;
      this.callbacks.onIncomingOffer(null);
      this.patch({
        phase: "cancelled",
        currentStepLabel: "Sender cancelled benchmark",
        finishedAt: Date.now(),
      });
      this.teardown(session, false);
      if (this.session === session) this.session = null;
      return;
    }

    if (msg.type === "case-start") {
      session.activeCaseId = msg.caseId;
      session.recvBytes = 0;
      session.recvMessages = 0;
      session.recvFirstAt = null;
      session.recvLastAt = null;
      session.recvExpectedBytes = null;
      session.recvCompleteResolver = null;
      this.patch({
        currentStepLabel: `[${msg.caseIndex + 1}/${msg.totalCases}] ${msg.label}`,
        completedSteps: msg.caseIndex,
      });
      if (session.controlDc?.readyState === "open") {
        this.sendControl(session.controlDc, { type: "case-ready", caseId: msg.caseId });
      }
      return;
    }

    if (msg.type === "case-end") {
      void (async () => {
        session.recvExpectedBytes = msg.expectedBytes;
        if (session.recvBytes < msg.expectedBytes) {
          await new Promise<void>((resolve) => {
            const timeout = setTimeout(resolve, 6000);
            session.recvCompleteResolver = () => {
              clearTimeout(timeout);
              resolve();
            };
            if (session.recvBytes >= msg.expectedBytes) {
              clearTimeout(timeout);
              session.recvCompleteResolver = null;
              resolve();
            }
          });
        }
        const durationMs =
          session.recvFirstAt !== null && session.recvLastAt !== null
            ? Math.max(1, session.recvLastAt - session.recvFirstAt)
            : 1;
        const receiverWireBps = (session.recvBytes * 1000) / durationMs;
        session.activeCaseId = null;

        if (session.controlDc?.readyState === "open") {
          this.sendControl(session.controlDc, {
            type: "case-report",
            caseId: msg.caseId,
            bytesReceived: session.recvBytes,
            messagesReceived: session.recvMessages,
            receiverDurationMs: durationMs,
            receiverWireBps,
          });
        }
      })();
      return;
    }

    if (msg.type === "run-remote-local") {
      this.patch({
        phase: "running-remote-local",
        currentStepLabel: "Running local SHA-256 & OPFS benchmark on this device",
      });
      void runLocalBenchmarks(16 * MB).then((results) => {
        this.patch({ localResults: results });
        if (session.controlDc?.readyState === "open") {
          this.sendControl(session.controlDc, {
            type: "remote-local-report",
            results,
          });
        }
      });
      return;
    }

    if (msg.type === "bench-complete") {
      this.patch({
        phase: "completed",
        completedSteps: this.state.totalSteps,
        currentStepLabel: "Benchmark complete — view full report on sender",
        finishedAt: Date.now(),
      });
      this.teardown(session, false);
      if (this.session === session) this.session = null;
    }
  }

  // =========================================================================
  // SHARED HELPERS
  // =========================================================================

  private attachPcHandlers(session: ActiveBenchSession): void {
    session.pc.onicecandidate = (e) => {
      if (!e.candidate || !e.candidate.candidate) return;
      this.callbacks.sendSignal({
        type: "signal",
        to: session.peerId,
        channel: "transfer",
        sessionId: session.sessionId,
        payload: {
          kind: "ice",
          candidate: e.candidate.candidate,
          sdpMid: e.candidate.sdpMid,
          sdpMLineIndex: e.candidate.sdpMLineIndex,
        },
      });
    };
    session.pc.oniceconnectionstatechange = () => {
      if (this.session === session && session.pc.iceConnectionState === "failed") {
        this.fail(session, "Direct WebRTC benchmark connection failed.");
      }
    };
  }

  private async flushIce(session: ActiveBenchSession): Promise<void> {
    while (session.pendingIce.length > 0) {
      const next = session.pendingIce.shift();
      if (!next) continue;
      try {
        await session.pc.addIceCandidate(next);
      } catch {
        // Ignore
      }
    }
  }

  private async captureMeta(session: ActiveBenchSession): Promise<BenchmarkConnectionMeta> {
    const snap = await captureRtcStats(session.pc);
    const sctpMax = session.pc.sctp?.maxMessageSize;
    return {
      icePath: snap.icePath,
      protocol: snap.protocol,
      sctpMaxMessageBytes:
        typeof sctpMax === "number" && Number.isFinite(sctpMax) ? sctpMax : null,
      initialRttMs: snap.rttMs,
    };
  }

  private sendControl(dc: RTCDataChannel, msg: BenchControlMsg): void {
    if (dc.readyState !== "open") return;
    dc.send(JSON.stringify(msg));
  }

  private emit(next: BenchmarkRunState): void {
    this.state = next;
    this.callbacks.onStateChange(next);
  }

  private patch(p: Partial<BenchmarkRunState>): void {
    this.emit({ ...this.state, ...p });
  }

  private fail(session: ActiveBenchSession, message: string): void {
    session.cancelled = true;
    this.callbacks.onIncomingOffer(null);
    this.patch({
      phase: "error",
      errorMessage: message,
      finishedAt: Date.now(),
    });
    this.teardown(session, true);
    if (this.session === session) this.session = null;
  }

  private teardown(session: ActiveBenchSession, notifyHangup: boolean): void {
    session.yielder.close();
    if (session.drainWakeup) {
      const fn = session.drainWakeup;
      session.drainWakeup = null;
      fn();
    }
    if (session.recvCompleteResolver) {
      const fn = session.recvCompleteResolver;
      session.recvCompleteResolver = null;
      fn();
    }
    if (notifyHangup) {
      this.callbacks.sendSignal({
        type: "signal",
        to: session.peerId,
        channel: "transfer",
        sessionId: session.sessionId,
        payload: { kind: "hangup" },
      });
    }
    try {
      session.controlDc?.close();
      session.ordDc?.close();
      for (const d of session.unordDcs) d.close();
      session.pc.close();
    } catch {
      // Ignore
    }
  }
}

// ============================================================================
// 3. COPYABLE HUMAN-READABLE + DIAGNOSTIC REPORT FORMATTER
// ============================================================================

export function formatBenchmarkReport(
  state: BenchmarkRunState,
  localDeviceLabel: string
): string {
  const lines: string[] = [];
  lines.push("GhostDrop Diagnostic Benchmark Report");
  lines.push(`Timestamp: ${new Date().toISOString()}`);
  lines.push(`Local device: ${localDeviceLabel}`);
  if (state.peerName) {
    lines.push(`Target peer: ${state.peerName}`);
  }
  if (state.connectionMeta) {
    lines.push(
      `ICE: ${state.connectionMeta.icePath} | Protocol: ${state.connectionMeta.protocol} | SCTP max: ${
        state.connectionMeta.sctpMaxMessageBytes
          ? formatBytes(state.connectionMeta.sctpMaxMessageBytes)
          : "N/A"
      } | Initial RTT: ${
        state.connectionMeta.initialRttMs !== null
          ? `${state.connectionMeta.initialRttMs} ms`
          : "N/A"
      }`
    );
  }
  lines.push("");

  if (state.webrtcResults.length > 0) {
    lines.push("=== 1. Raw WebRTC Matrix (Synthetic RAM only — zero disk, zero SHA-256) ===");
    for (const r of state.webrtcResults) {
      if (r.status !== "ok") {
        lines.push(`- ${r.label}: ERROR (${r.error || "failed"})`);
        continue;
      }
      const rttStr =
        r.rttAvgMs !== null ? `${r.rttMinMs}/${r.rttAvgMs}/${r.rttMaxMs} ms` : "N/A";
      const overheadStr =
        r.wireOverheadPct !== null ? `${r.wireOverheadPct}%` : "N/A";
      const retxStr = r.retransmitsDelta !== null ? String(r.retransmitsDelta) : "N/A";
      const discStr = r.packetsDiscardedDelta !== null ? String(r.packetsDiscardedDelta) : "N/A";
      lines.push(
        `- ${r.label} [eff ${formatBytes(r.effectiveChunkBytes)}]: ` +
          `Recv ${formatSpeed(r.receiverWireBps)} | Drain ${formatSpeed(r.senderDrainBps)} | ` +
          `Sent ${formatBytes(r.bytesSent)} | RTT min/avg/max ${rttStr} | ` +
          `BP waits ${r.backpressureWaits} (${r.totalBackpressureMs} ms total, max ${r.maxBackpressureWaitMs} ms, peakBuf ${formatBytes(r.peakBufferedAmount)}) | ` +
          `Overhead ${overheadStr} | Retx ${retxStr} | Discarded ${discStr}`
      );
    }
    lines.push("");
  }

  if (state.localResults.length > 0) {
    lines.push(`=== 2. Sender Local SHA-256 & OPFS (${localDeviceLabel}) ===`);
    for (const r of state.localResults) {
      lines.push(
        r.status === "ok"
          ? `- ${r.label}: ${formatSpeed(r.throughputBps)} (${formatBytes(r.bytes)} in ${Math.round(r.durationMs)} ms, ${r.opsCount} ops)`
          : `- ${r.label}: ${r.status.toUpperCase()} (${r.note || ""})`
      );
    }
    lines.push("");
  }

  if (state.remoteLocalResults.length > 0) {
    lines.push(`=== 3. Receiver Local SHA-256 & OPFS (${state.peerName || "Peer"}) ===`);
    for (const r of state.remoteLocalResults) {
      lines.push(
        r.status === "ok"
          ? `- ${r.label}: ${formatSpeed(r.throughputBps)} (${formatBytes(r.bytes)} in ${Math.round(r.durationMs)} ms, ${r.opsCount} ops)`
          : `- ${r.label}: ${r.status.toUpperCase()} (${r.note || ""})`
      );
    }
    lines.push("");
  }

  return lines.join("\n").trim();
}
