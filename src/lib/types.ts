export type DeviceFormFactor = "phone" | "tablet" | "laptop" | "desktop";

export type LanTrustStatus = "verifying" | "verified" | "unverified";

export type TransportProfile = "v1.3-adaptive" | "v1.2-fallback";

export type BridgeKind = "primary" | "v6-56" | "v4-dualstack" | "v6-dualstack";
export type ClientIpFamily = "v4" | "v6" | "local";

export type ProbeDiagnosis =
  | "verifying"
  | "verified-local"
  | "nat-direct"
  | "no-local-candidates"
  | "isolated"
  | "timeout";

export interface NetworkDiscoveryDiagnostics {
  clientIpFamily: ClientIpFamily;
  roomScope: "local-dev" | "network-bucket";
  activeBridges: BridgeKind[];
  stunProbeComplete: boolean;
  localHostCount: number;
  localMdnsCount: number;
  localPrivateIpCount: number;
  hasStunIpv4: boolean;
  hasGlobalIpv6: boolean;
}

export interface PeerDevice {
  id: string;
  instanceId?: string;
  name: string;
  os: string;
  browser: string;
  formFactor: DeviceFormFactor;
  lanStatus: LanTrustStatus;
  lanRttMs?: number;
  probeDiagnosis?: ProbeDiagnosis;
  probePath?: string;
  discoveredVia?: BridgeKind;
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

export type ConnectionStrategy = "reused-local" | "fresh-host-only" | "fresh-stun-direct";

export type MediaKind = "image" | "video" | "audio" | "document" | "archive" | "other";

export interface ReceivedFileRecord {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  mediaKind: MediaKind;
  sha256: string;
  verified: boolean;
  file: File;
  opfsFileName?: string;
  thumbnailUrl?: string;
  autoDownloaded?: boolean;
}

export interface TransferDiagnostics {
  transportProfile: TransportProfile;
  profileLabel: string;
  connectionStrategy?: ConnectionStrategy;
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
  receivedFiles?: ReceivedFileRecord[];
  canRetry?: boolean;
  errorMessage?: string;
  startedAt: number;
}

export type SignalingState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline"
  | "error";
