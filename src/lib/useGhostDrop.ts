"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  detectLocalDevice,
  persistDeviceName,
  type LocalDeviceProfile,
} from "./device";
import {
  createIdleBenchmarkState,
  PeerBenchmarkController,
  type BenchmarkRunState,
  type IncomingBenchmarkOffer,
} from "./benchmark";
import { resolveSignalingUrl, SignalingClient } from "./signaling";
import { GhostDropWebRtcManager } from "./webrtc";
import type { ServerSignalMessage, WirePeer } from "./protocol";
import type {
  ActiveTransfer,
  IncomingTransferOffer,
  LanTrustStatus,
  PeerDevice,
  SignalingState,
  TransportProfile,
} from "./types";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

const STRICT_LAN_STORAGE_KEY = "ghostdrop.strictLanOnly.v1";
const TRANSPORT_PROFILE_STORAGE_KEY = "ghostdrop.transportProfile.v1";

export function useGhostDrop() {
  const [profile, setProfile] = useState<LocalDeviceProfile>(() => ({
    name: "This Device",
    os: "Web",
    browser: "Browser",
    formFactor: "desktop",
    isSafari: false,
    isIOS: false,
    isSecureContext: true,
  }));
  const [signalingState, setSignalingState] = useState<SignalingState>("connecting");
  const [allPeers, setAllPeers] = useState<PeerDevice[]>([]);
  const [strictLanOnly, setStrictLanOnly] = useState(true);
  const [transportProfile, setTransportProfileState] =
    useState<TransportProfile>("v1.3-adaptive");
  const [incomingOffer, setIncomingOffer] = useState<IncomingTransferOffer | null>(null);
  const [activeTransfer, setActiveTransfer] = useState<ActiveTransfer | null>(null);
  const [incomingBenchmarkOffer, setIncomingBenchmarkOffer] =
    useState<IncomingBenchmarkOffer | null>(null);
  const [benchmarkState, setBenchmarkState] = useState<BenchmarkRunState>(() =>
    createIdleBenchmarkState()
  );
  const [signalingUrl, setSignalingUrl] = useState("ws://localhost:8787/ws");
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);

  const selfIdRef = useRef<string | null>(null);
  const peersRef = useRef<PeerDevice[]>([]);
  const profileRef = useRef<LocalDeviceProfile>(profile);
  const strictLanRef = useRef<boolean>(strictLanOnly);
  const transportProfileRef = useRef<TransportProfile>(transportProfile);
  const signalingRef = useRef<SignalingClient | null>(null);
  const rtcRef = useRef<GhostDropWebRtcManager | null>(null);
  const benchRef = useRef<PeerBenchmarkController | null>(null);

  peersRef.current = allPeers;
  profileRef.current = profile;
  strictLanRef.current = strictLanOnly;
  transportProfileRef.current = transportProfile;

  // Initialize local device profile, strict-LAN preference, PWA service worker, and install prompt
  useEffect(() => {
    const detected = detectLocalDevice();
    setProfile(detected);
    profileRef.current = detected;

    try {
      const savedStrict = window.localStorage.getItem(STRICT_LAN_STORAGE_KEY);
      if (savedStrict === "false") {
        setStrictLanOnly(false);
        strictLanRef.current = false;
      }
      const savedProfile = window.localStorage.getItem(TRANSPORT_PROFILE_STORAGE_KEY);
      if (savedProfile === "v1.2-fallback" || savedProfile === "v1.3-adaptive") {
        setTransportProfileState(savedProfile);
        transportProfileRef.current = savedProfile;
      }
    } catch {
      // Ignore storage access errors
    }

    if ("serviceWorker" in navigator && window.isSecureContext) {
      navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    }

    const handleBeforeInstall = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", handleBeforeInstall);
    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstall);
    };
  }, []);

  // Connect Signaling + WebRTC Manager
  useEffect(() => {
    const detected = detectLocalDevice();
    const url = resolveSignalingUrl();
    setSignalingUrl(url);

    const rtc = new GhostDropWebRtcManager({
      sendSignal: (msg) => signalingRef.current?.send(msg) ?? false,
      getPeer: (peerId) => peersRef.current.find((p) => p.id === peerId),
      isSafari: () => profileRef.current.isSafari,
      isIOS: () => profileRef.current.isIOS,
      getTransportProfile: () => transportProfileRef.current,
      onLanStatusUpdate: (peerId: string, status: LanTrustStatus, rttMs?: number) => {
        setAllPeers((prev) =>
          prev.map((p) =>
            p.id === peerId
              ? { ...p, lanStatus: status, lanRttMs: rttMs ?? p.lanRttMs }
              : p
          )
        );
      },
      onIncomingOffer: (offer) => {
        // Under strict same-Wi-Fi filter, automatically reject unverified unsolicited offers
        if (offer && strictLanRef.current && !offer.lanVerified) {
          void rtc.declineIncomingOffer(offer.transferId);
          return;
        }
        setIncomingOffer(offer);
      },
      onTransferUpdate: (transfer) => {
        setActiveTransfer(transfer);
      },
    });
    rtcRef.current = rtc;

    const bench = new PeerBenchmarkController({
      sendSignal: (msg) => signalingRef.current?.send(msg) ?? false,
      getPeer: (peerId) => peersRef.current.find((p) => p.id === peerId),
      onIncomingOffer: (offer) => {
        if (offer && strictLanRef.current && !offer.lanVerified) {
          bench.declineIncoming(offer.sessionId);
          return;
        }
        setIncomingBenchmarkOffer(offer);
      },
      onStateChange: (next) => {
        setBenchmarkState(next);
      },
    });
    benchRef.current = bench;

    const toPeerDevice = (wp: WirePeer): PeerDevice => ({
      id: wp.id,
      name: wp.name,
      os: wp.os,
      browser: wp.browser,
      formFactor: wp.formFactor,
      lanStatus: "verifying",
    });

    const handleServerMessage = (msg: ServerSignalMessage) => {
      switch (msg.type) {
        case "welcome": {
          selfIdRef.current = msg.selfId;
          const peers = msg.peers.map(toPeerDevice);
          setAllPeers(peers);
          for (const p of peers) {
            rtc.startLanProbe(msg.selfId, p.id);
          }
          break;
        }
        case "peer-joined": {
          setAllPeers((prev) => {
            if (prev.some((p) => p.id === msg.peer.id)) return prev;
            return [...prev, toPeerDevice(msg.peer)];
          });
          if (selfIdRef.current) {
            rtc.startLanProbe(selfIdRef.current, msg.peer.id);
          }
          break;
        }
        case "peer-updated": {
          setAllPeers((prev) =>
            prev.map((p) =>
              p.id === msg.peer.id
                ? {
                    ...p,
                    name: msg.peer.name,
                    os: msg.peer.os,
                    browser: msg.peer.browser,
                    formFactor: msg.peer.formFactor,
                  }
                : p
            )
          );
          break;
        }
        case "peer-left": {
          rtc.cancelLanProbe(msg.peerId);
          setAllPeers((prev) => prev.filter((p) => p.id !== msg.peerId));
          setIncomingOffer((prev) => (prev?.fromPeerId === msg.peerId ? null : prev));
          setIncomingBenchmarkOffer((prev) =>
            prev?.fromPeerId === msg.peerId ? null : prev
          );
          break;
        }
        case "signal": {
          if (msg.channel === "lan-probe") {
            void rtc.handleLanProbeSignal(msg.from, msg.sessionId, msg.payload);
          } else if (msg.channel === "transfer") {
            if (msg.sessionId.startsWith("bench-")) {
              void bench.handleSignal(msg.from, msg.sessionId, msg.payload);
            } else {
              void rtc.handleTransferSignal(msg.from, msg.sessionId, msg.payload);
            }
          }
          break;
        }
        default:
          break;
      }
    };

    const client = new SignalingClient(
      url,
      {
        name: detected.name,
        os: detected.os,
        browser: detected.browser,
        formFactor: detected.formFactor,
      },
      {
        onStateChange: (state) => {
          setSignalingState(state);
          if (state === "offline" || state === "error") {
            setAllPeers([]);
          }
        },
        onMessage: handleServerMessage,
      }
    );
    signalingRef.current = client;
    client.connect();

    const onOnline = () => client.connect();
    const onOffline = () => {
      setSignalingState("offline");
      setAllPeers([]);
    };

    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);

    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      client.disconnect();
      rtc.destroy();
      bench.destroy();
    };
  }, []);

  const renameDevice = useCallback((nextName: string) => {
    const saved = persistDeviceName(nextName);
    if (!saved) return;
    setProfile((prev) => {
      const updated = { ...prev, name: saved };
      profileRef.current = updated;
      signalingRef.current?.updateDevice({
        name: updated.name,
        os: updated.os,
        browser: updated.browser,
        formFactor: updated.formFactor,
      });
      return updated;
    });
  }, []);

  const toggleStrictLan = useCallback((next: boolean) => {
    setStrictLanOnly(next);
    strictLanRef.current = next;
    try {
      window.localStorage.setItem(STRICT_LAN_STORAGE_KEY, String(next));
    } catch {
      // Ignore
    }
  }, []);

  const setTransportProfile = useCallback((next: TransportProfile) => {
    setTransportProfileState(next);
    transportProfileRef.current = next;
    try {
      window.localStorage.setItem(TRANSPORT_PROFILE_STORAGE_KEY, next);
    } catch {
      // Ignore
    }
  }, []);

  const sendFiles = useCallback(async (peer: PeerDevice, files: File[]) => {
    if (!rtcRef.current) return;
    await rtcRef.current.sendFilesToPeer(peer, files);
  }, []);

  const acceptOffer = useCallback(async (transferId: string) => {
    await rtcRef.current?.acceptIncomingOffer(transferId);
  }, []);

  const declineOffer = useCallback(async (transferId: string) => {
    await rtcRef.current?.declineIncomingOffer(transferId);
  }, []);

  const cancelTransfer = useCallback(async () => {
    await rtcRef.current?.cancelActiveTransfer();
  }, []);

  const dismissTransfer = useCallback(() => {
    rtcRef.current?.dismissTransferSummary();
  }, []);

  const runLocalBenchmark = useCallback(async () => {
    await benchRef.current?.runLocalOnly();
  }, []);

  const runPeerBenchmark = useCallback(async (peer: PeerDevice) => {
    await benchRef.current?.startPeerBenchmark(peer);
  }, []);

  const acceptBenchmarkOffer = useCallback((sessionId: string) => {
    benchRef.current?.acceptIncoming(sessionId);
  }, []);

  const declineBenchmarkOffer = useCallback((sessionId: string) => {
    benchRef.current?.declineIncoming(sessionId);
  }, []);

  const cancelBenchmark = useCallback(() => {
    benchRef.current?.cancel();
  }, []);

  const triggerPwaInstall = useCallback(async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    if (choice.outcome === "accepted") {
      setInstallPrompt(null);
    }
  }, [installPrompt]);

  const visiblePeers = useMemo(() => {
    if (!strictLanOnly) return allPeers;
    return allPeers.filter((p) => p.lanStatus !== "unverified");
  }, [allPeers, strictLanOnly]);

  const hiddenUnverifiedCount = useMemo(() => {
    if (!strictLanOnly) return 0;
    return allPeers.filter((p) => p.lanStatus === "unverified").length;
  }, [allPeers, strictLanOnly]);

  const verifiedCount = useMemo(
    () => allPeers.filter((p) => p.lanStatus === "verified").length,
    [allPeers]
  );

  return {
    profile,
    signalingState,
    signalingUrl,
    peers: visiblePeers,
    verifiedCount,
    hiddenUnverifiedCount,
    strictLanOnly,
    transportProfile,
    incomingOffer,
    activeTransfer,
    incomingBenchmarkOffer,
    benchmarkState,
    canInstallPwa: installPrompt !== null,
    renameDevice,
    toggleStrictLan,
    setTransportProfile,
    sendFiles,
    acceptOffer,
    declineOffer,
    cancelTransfer,
    dismissTransfer,
    runLocalBenchmark,
    runPeerBenchmark,
    acceptBenchmarkOffer,
    declineBenchmarkOffer,
    cancelBenchmark,
    triggerPwaInstall,
  };
}
