import type { BridgeKind, ClientIpFamily, DeviceFormFactor } from "./types";

export interface WireDeviceMeta {
  name: string;
  os: string;
  browser: string;
  formFactor: DeviceFormFactor;
  instanceId?: string;
}

export interface WirePeer extends WireDeviceMeta {
  id: string;
}

export type ClientSignalMessage =
  | {
      type: "announce";
      device: WireDeviceMeta;
    }
  | {
      type: "probe-verified";
      peerId: string;
    }
  | {
      type: "signal";
      to: string;
      channel: "lan-probe" | "transfer";
      sessionId: string;
      payload:
        | { kind: "sdp"; sdpType: "offer" | "answer"; sdp: string }
        | {
            kind: "ice";
            candidate: string;
            sdpMid: string | null;
            sdpMLineIndex: number | null;
          }
        | { kind: "hangup"; reason?: string };
    };

export type ServerSignalMessage =
  | {
      type: "welcome";
      selfId: string;
      peers: WirePeer[];
      stealthPeerIds?: string[];
      roomScope: "local-dev" | "network-bucket";
      clientIpFamily?: ClientIpFamily;
      bridgeKind?: BridgeKind;
    }
  | {
      type: "peer-joined";
      peer: WirePeer;
    }
  | {
      type: "peer-updated";
      peer: WirePeer;
    }
  | {
      type: "stealth-peer-joined";
      peerId: string;
    }
  | {
      type: "peer-left";
      peerId: string;
    }
  | {
      type: "signal";
      from: string;
      channel: "lan-probe" | "transfer";
      sessionId: string;
      payload:
        | { kind: "sdp"; sdpType: "offer" | "answer"; sdp: string }
        | {
            kind: "ice";
            candidate: string;
            sdpMid: string | null;
            sdpMLineIndex: number | null;
          }
        | { kind: "hangup"; reason?: string };
    }
  | {
      type: "error";
      code: string;
      message: string;
      peerId?: string;
    };

export const MAX_SIGNAL_BYTES = 32 * 1024;
