import type { DeviceFormFactor } from "./types";

export interface WireDeviceMeta {
  name: string;
  os: string;
  browser: string;
  formFactor: DeviceFormFactor;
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
      roomScope: "local-dev" | "network-bucket";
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
    };

export const MAX_SIGNAL_BYTES = 32 * 1024;
