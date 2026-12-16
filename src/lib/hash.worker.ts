// Dedicated Web Worker for off-main-thread streaming SHA-256 hashing on the sender.
import { StreamingSha256 } from "./sha256";

type HashWorkerRequest =
  | { type: "init" }
  | { type: "update"; buffer: ArrayBuffer }
  | { type: "digest"; reqId: number };

type HashWorkerResponse =
  | { type: "digest-result"; reqId: number; sha256: string }
  | { type: "error"; reqId?: number; message: string };

let hasher: StreamingSha256 | null = null;

self.onmessage = (event: MessageEvent<HashWorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === "init") {
      hasher = new StreamingSha256();
      return;
    }
    if (msg.type === "update") {
      if (!hasher) hasher = new StreamingSha256();
      hasher.update(new Uint8Array(msg.buffer));
      return;
    }
    if (msg.type === "digest") {
      if (!hasher) hasher = new StreamingSha256();
      const sha256 = hasher.digestHex();
      hasher = null;
      const response: HashWorkerResponse = {
        type: "digest-result",
        reqId: msg.reqId,
        sha256,
      };
      self.postMessage(response);
    }
  } catch (err) {
    const response: HashWorkerResponse = {
      type: "error",
      reqId: "reqId" in msg ? msg.reqId : undefined,
      message: err instanceof Error ? err.message : "Hash worker failed",
    };
    self.postMessage(response);
  }
};
