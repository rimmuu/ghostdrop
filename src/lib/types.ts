export type DeviceFormFactor = "phone" | "tablet" | "laptop" | "desktop";

export type LanTrustStatus = "verifying" | "verified" | "unverified";

export type TransportProfile = "v1.3-adaptive" | "v1.2-fallback";

export interface PeerDevice {
  id: string;
  name: string;
  os: string;
  browser: string;
  formFactor: DeviceFormFactor;
  lanStatus: LanTrustStatus;
  lanRttMs?: number;
  safetyCode?: string;
}

export interface FileManifestItem {
  id: string;
  name: string;
  size: number;
  type: string;
}

export interface IncomingTransferOffer {
  transferId: string;
  fromPeerId: string;
  fromPeer: PeerDevice;
  files: FileManifestItem[];
  totalBytes: number;
  safetyCode: string | null;
  lanVerified: boolean;
  receivedAt: number;
}

export type TransferDirection = "sending" | "receiving";

export type TransferStatus =
  | "connecting"
  | "waiting-accept"
  | "transferring"
  | "verifying"
  | "completed"
  | "declined"
  | "cancelled"
  | "error";

export type StorageEngineMode = "opfs-sync" | "opfs-writable" | "memory";

export interface TransferDiagnostics {
  transportProfile: TransportProfile;
  profileLabel: string;
  icePath: string;
  localCandidateType: string;
  remoteCandidateType: string;
  protocol: string;
  rttMs: number | null;
  sctpMaxMessageBytes: number | null;
  dataChannelCount: number;
  unorderedData: boolean;
  activeChunkBytes: number;
  highWatermarkBytes: number;
  backpressurePauses: number;
  avgBackpressureWaitMs: number;
  // Receiver-side truthful pipeline metrics
  receiverFlushes: number;
  receiverQueueDepth: number;
  receiverPeakQueueDepth: number;
  outOfOrderChunks: number;
  // Live receiver wire throughput reported back to sender for adaptation
  receiverMeasuredBps?: number;
  // Optional live sender metrics mirrored to receiver over control channel
  senderChunkBytes?: number;
  senderHighWatermarkBytes?: number;
  senderBackpressurePauses?: number;
  hashEngine: "web-worker" | "main-thread";
  storageEngine: StorageEngineMode | "stream-slice";
}

export interface FileProgressEntry {
  id: string;
  name: string;
  size: number;
  type: string;
  transferredBytes: number;
  sha256?: string;
  verified?: boolean;
  status: "pending" | "active" | "done" | "error";
}

export interface ActiveTransfer {
  transferId: string;
  peerId: string;
  peerName: string;
  direction: TransferDirection;
  status: TransferStatus;
  files: FileProgressEntry[];
  totalBytes: number;
  transferredBytes: number;
  bytesPerSecond: number;
  averageBytesPerSecond: number;
  peakBytesPerSecond: number;
  elapsedMs: number;
  etaSeconds: number | null;
  safetyCode: string | null;
  lanVerified: boolean;
  storageMode?: StorageEngineMode;
  diagnostics?: TransferDiagnostics;
  errorMessage?: string;
  startedAt: number;
}

export type SignalingState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline"
  | "error";
