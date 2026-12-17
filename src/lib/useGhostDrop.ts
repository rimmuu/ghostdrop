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
import { resolveSignalingUrl, SignalingHub } from "./signaling";
import { GhostDropWebRtcManager, type LanProbeResultMeta } from "./webrtc";
import type { ServerSignalMessage, WireDeviceMeta, WirePeer } from "./protocol";
import type {
  ActiveTransfer,
  BridgeKind,
  IncomingTransferOffer,
  LanTrustStatus,
  NetworkDiscoveryDiagnostics,
  PeerDevice,
  SignalingState,
  TransportProfile,
} from "./types";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

interface NetworkInformationLike extends EventTarget {
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
}

const STRICT_LAN_STORAGE_KEY = "ghostdrop.strictLanOnly.v1";
const TRANSPORT_PROFILE_STORAGE_KEY = "ghostdrop.transportProfile.v1";

function createTabInstanceId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "").slice(0, 24);
  }
  return `gd${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function deduplicateDiscoveredPeers(
  primaryPeers: PeerDevice[],
  stealthVerifiedPeers: PeerDevice[],
  localInstanceId: string
): PeerDevice[] {
  const byInstance = new Map<string, PeerDevice>();
  const withoutInstance: PeerDevice[] = [];

  const insert = (peer: PeerDevice) => {
    if (peer.instanceId && peer.instanceId === localInstanceId) {
      return; // Ignore our own socket on sibling bridge rooms
    }
    if (!peer.instanceId) {
      withoutInstance.push(peer);
      return;
    }
    const existing = byInstance.get(peer.instanceId);
    if (!existing) {
      byInstance.set(peer.instanceId, peer);
      return;
    }
    // Prefer verified peers over verifying/unverified; prefer primary channel on tie
    const rank = (p: PeerDevice) =>
      (p.lanStatus === "verified" ? 4 : p.lanStatus === "verifying" ? 2 : 0) +
      (p.discoveredVia === "primary" ? 1 : 0);
    if (rank(peer) > rank(existing)) {
      byInstance.set(peer.instanceId, peer);
    }
  };

  for (const p of primaryPeers) insert(p);
  for (const s of stealthVerifiedPeers) insert(s);

  return [...byInstance.values(), ...withoutInstance];
}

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
  const [primaryPeers, setPrimaryPeers] = useState<PeerDevice[]>([]);
  const [stealthVerifiedPeers, setStealthVerifiedPeers] = useState<PeerDevice[]>([]);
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
  const [networkDiagnostics, setNetworkDiagnostics] = useState<NetworkDiscoveryDiagnostics>({
    clientIpFamily: "local",
    roomScope: "local-dev",
    activeBridges: [],
    stunProbeComplete: false,
    localHostCount: 0,
    localMdnsCount: 0,
    localPrivateIpCount: 0,
    hasStunIpv4: false,
    hasGlobalIpv6: false,
  });

  const instanceIdRef = useRef<string>(createTabInstanceId());
  const peersRef = useRef<PeerDevice[]>([]);
  const primaryPeersRef = useRef<PeerDevice[]>([]);
  const stealthPeerChannelsRef = useRef<Map<string, BridgeKind>>(new Map());
  const profileRef = useRef<LocalDeviceProfile>(profile);
  const strictLanRef = useRef<boolean>(strictLanOnly);
  const transportProfileRef = useRef<TransportProfile>(transportProfile);
  const signalingRef = useRef<SignalingHub | null>(null);
  const rtcRef = useRef<GhostDropWebRtcManager | null>(null);
  const benchRef = useRef<PeerBenchmarkController | null>(null);

  const allPeers = useMemo(
    () => deduplicateDiscoveredPeers(primaryPeers, stealthVerifiedPeers, instanceIdRef.current),
    [primaryPeers, stealthVerifiedPeers]
  );

  peersRef.current = allPeers;
  primaryPeersRef.current = primaryPeers;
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

  // Connect SignalingHub + WebRTC Manager
  useEffect(() => {
    const detected = detectLocalDevice();
    const url = resolveSignalingUrl();
    setSignalingUrl(url);

    const buildWireMeta = (): WireDeviceMeta => ({
      name: profileRef.current.name,
      os: profileRef.current.os,
      browser: profileRef.current.browser,
      formFactor: profileRef.current.formFactor,
      instanceId: instanceIdRef.current,
    });

    const handleLanStatusUpdate = (
      peerId: string,
      status: LanTrustStatus,
      meta?: LanProbeResultMeta
    ) => {
      const stealthChannel = stealthPeerChannelsRef.current.get(peerId);
      if (stealthChannel) {
        if (status === "verified" && meta?.revealedDevice) {
          const revealed = meta.revealedDevice;
          if (revealed.instanceId && revealed.instanceId === instanceIdRef.current) {
            return;
          }
          setStealthVerifiedPeers((prev) => {
            const nextPeer: PeerDevice = {
              id: peerId,
              instanceId: revealed.instanceId,
              name: revealed.name,
              os: revealed.os,
              browser: revealed.browser,
              formFactor: revealed.formFactor,
              lanStatus: "verified",
              lanRttMs: meta.rttMs,
              probeDiagnosis: "verified-local",
              probePath: meta.icePath,
              discoveredVia: stealthChannel,
            };
            const idx = prev.findIndex((p) => p.id === peerId);
            if (idx === -1) return [...prev, nextPeer];
            const copy = [...prev];
            copy[idx] = { ...copy[idx], ...nextPeer };
            return copy;
          });
        }
        return;
      }

      setPrimaryPeers((prev) =>
        prev.map((p) =>
          p.id === peerId
            ? {
                ...p,
                lanStatus: status,
                lanRttMs: meta?.rttMs ?? p.lanRttMs,
                probeDiagnosis: meta?.diagnosis ?? p.probeDiagnosis,
                probePath: meta?.icePath ?? p.probePath,
                instanceId: meta?.revealedDevice?.instanceId ?? p.instanceId,
              }
            : p
        )
      );
    };

    const rtc = new GhostDropWebRtcManager({
      sendSignal: (msg) => signalingRef.current?.send(msg) ?? false,
      getPeer: (peerId) => peersRef.current.find((p) => p.id === peerId),
      getLocalDeviceMeta: buildWireMeta,
      isStealthPeer: (peerId) => stealthPeerChannelsRef.current.has(peerId),
      isSafari: () => profileRef.current.isSafari,
      isIOS: () => profileRef.current.isIOS,
      isMobile: () =>
        profileRef.current.isIOS ||
        profileRef.current.formFactor === "phone" ||
        profileRef.current.formFactor === "tablet",
      getTransportProfile: () => transportProfileRef.current,
      onLanStatusUpdate: handleLanStatusUpdate,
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
      instanceId: wp.instanceId,
      name: wp.name,
      os: wp.os,
      browser: wp.browser,
      formFactor: wp.formFactor,
      lanStatus: "verifying",
      probeDiagnosis: "verifying",
      discoveredVia: "primary",
    });

    const clearChannelStealthPeers = (channel: BridgeKind) => {
      const removedIds: string[] = [];
      for (const [peerId, ch] of stealthPeerChannelsRef.current.entries()) {
        if (ch === channel) {
          stealthPeerChannelsRef.current.delete(peerId);
          rtc.cancelLanProbe(peerId);
          removedIds.push(peerId);
        }
      }
      if (removedIds.length > 0) {
        const removedSet = new Set(removedIds);
        setStealthVerifiedPeers((prev) => prev.filter((p) => !removedSet.has(p.id)));
      }
    };

    const handleChannelMessage = (
      channel: BridgeKind,
      channelSelfId: string | null,
      msg: ServerSignalMessage
    ) => {
      switch (msg.type) {
        case "welcome": {
          clearChannelStealthPeers(channel);
          if (channel === "primary") {
            const peers = msg.peers
              .filter((wp) => !wp.instanceId || wp.instanceId !== instanceIdRef.current)
              .map(toPeerDevice);
            setPrimaryPeers(peers);
            for (const p of peers) {
              rtc.startLanProbe(msg.selfId, p.id, { isStealth: false });
            }
          }
          for (const spId of msg.stealthPeerIds ?? []) {
            stealthPeerChannelsRef.current.set(spId, channel);
            rtc.startLanProbe(msg.selfId, spId, { isStealth: true });
          }
          break;
        }
        case "peer-joined": {
          if (channel !== "primary") break;
          if (msg.peer.instanceId && msg.peer.instanceId === instanceIdRef.current) break;
          setPrimaryPeers((prev) => {
            if (prev.some((p) => p.id === msg.peer.id)) return prev;
            return [...prev, toPeerDevice(msg.peer)];
          });
          if (channelSelfId) {
            rtc.startLanProbe(channelSelfId, msg.peer.id, { isStealth: false });
          }
          break;
        }
        case "peer-updated": {
          if (channel !== "primary") break;
          setPrimaryPeers((prev) =>
            prev.map((p) =>
              p.id === msg.peer.id
                ? {
                    ...p,
                    name: msg.peer.name,
                    os: msg.peer.os,
                    browser: msg.peer.browser,
                    formFactor: msg.peer.formFactor,
                    instanceId: msg.peer.instanceId ?? p.instanceId,
                  }
                : p
            )
          );
          break;
        }
        case "stealth-peer-joined": {
          stealthPeerChannelsRef.current.set(msg.peerId, channel);
          if (channelSelfId) {
            rtc.startLanProbe(channelSelfId, msg.peerId, { isStealth: true });
          }
          break;
        }
        case "peer-left": {
          rtc.cancelLanProbe(msg.peerId);
          stealthPeerChannelsRef.current.delete(msg.peerId);
          setPrimaryPeers((prev) => prev.filter((p) => p.id !== msg.peerId));
          setStealthVerifiedPeers((prev) => prev.filter((p) => p.id !== msg.peerId));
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
        case "error": {
          rtc.handleSignalingError(msg.code, msg.peerId);
          break;
        }
        default:
          break;
      }
    };

    const hub = new SignalingHub(
      url,
      {
        name: detected.name,
        os: detected.os,
        browser: detected.browser,
        formFactor: detected.formFactor,
        instanceId: instanceIdRef.current,
      },
      {
        onStateChange: (state) => {
          setSignalingState(state);
          if (state === "offline" || state === "error") {
            setPrimaryPeers([]);
            setStealthVerifiedPeers([]);
            stealthPeerChannelsRef.current.clear();
          }
        },
        onDiagnosticsChange: (diag) => {
          setNetworkDiagnostics(diag);
        },
        onChannelMessage: handleChannelMessage,
        onChannelReset: (channel) => {
          clearChannelStealthPeers(channel);
          if (channel === "primary") {
            setPrimaryPeers([]);
          }
        },
      }
    );
    signalingRef.current = hub;
    hub.connect();

    const reprobePendingPeers = () => {
      const primarySelf = hub.getSelfId("primary");
      if (primarySelf) {
        for (const p of primaryPeersRef.current) {
          if (p.lanStatus === "unverified") {
            rtc.cancelLanProbe(p.id);
            setPrimaryPeers((prev) =>
              prev.map((x) =>
                x.id === p.id
                  ? { ...x, lanStatus: "verifying", probeDiagnosis: "verifying" }
                  : x
              )
            );
            rtc.startLanProbe(primarySelf, p.id, { isStealth: false, forceInitiate: true });
          }
        }
      }
      for (const [peerId, ch] of stealthPeerChannelsRef.current.entries()) {
        const selfForCh = hub.getSelfId(ch);
        const alreadyVerified = peersRef.current.some(
          (p) => p.id === peerId && p.lanStatus === "verified"
        );
        if (selfForCh && !alreadyVerified) {
          rtc.cancelLanProbe(peerId);
          rtc.startLanProbe(selfForCh, peerId, { isStealth: true });
        }
      }
    };

    const onOnline = () => hub.reconnectForNetworkChange();
    const onOffline = () => {
      setSignalingState("offline");
      setPrimaryPeers([]);
      setStealthVerifiedPeers([]);
      stealthPeerChannelsRef.current.clear();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        hub.refreshOnResume();
        // Recover automatically after returning from iOS Local Network prompt or hotspot settings
        reprobePendingPeers();
      }
    };
    const onNetworkChange = () => {
      hub.reconnectForNetworkChange();
    };

    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    document.addEventListener("visibilitychange", onVisibilityChange);

    const netInfo = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
    netInfo?.addEventListener?.("change", onNetworkChange);

    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      netInfo?.removeEventListener?.("change", onNetworkChange);
      hub.disconnect();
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
        instanceId: instanceIdRef.current,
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

  const retryDiscovery = useCallback(() => {
    const hub = signalingRef.current;
    const rtc = rtcRef.current;
    if (!hub || !rtc) return;

    hub.refreshOnResume();

    const primarySelf = hub.getSelfId("primary");
    if (primarySelf) {
      for (const p of primaryPeersRef.current) {
        if (p.lanStatus !== "verified") {
          rtc.cancelLanProbe(p.id);
          setPrimaryPeers((prev) =>
            prev.map((x) =>
              x.id === p.id
                ? { ...x, lanStatus: "verifying", probeDiagnosis: "verifying" }
                : x
            )
          );
          rtc.startLanProbe(primarySelf, p.id, { isStealth: false, forceInitiate: true });
        }
      }
    }

    for (const [peerId, ch] of stealthPeerChannelsRef.current.entries()) {
      const selfForCh = hub.getSelfId(ch);
      const alreadyVerified = peersRef.current.some(
        (p) => p.id === peerId && p.lanStatus === "verified"
      );
      if (selfForCh && !alreadyVerified) {
        rtc.cancelLanProbe(peerId);
        rtc.startLanProbe(selfForCh, peerId, { isStealth: true, forceInitiate: true });
      }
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

  const retryTransfer = useCallback(async () => {
    await rtcRef.current?.retryLastTransfer();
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

  const unverifiedPeers = useMemo(
    () => allPeers.filter((p) => p.lanStatus === "unverified"),
    [allPeers]
  );

  const hiddenUnverifiedCount = strictLanOnly ? unverifiedPeers.length : 0;
  const hiddenNatReachableCount = useMemo(
    () =>
      strictLanOnly
        ? unverifiedPeers.filter((p) => p.probeDiagnosis === "nat-direct").length
        : 0,
    [strictLanOnly, unverifiedPeers]
  );

  const verifiedCount = useMemo(
    () => allPeers.filter((p) => p.lanStatus === "verified").length,
    [allPeers]
  );

  return {
    profile,
    signalingState,
    signalingUrl,
    peers: visiblePeers,
    allPeers,
    verifiedCount,
    hiddenUnverifiedCount,
    hiddenNatReachableCount,
    networkDiagnostics,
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
    retryDiscovery,
    sendFiles,
    acceptOffer,
    declineOffer,
    cancelTransfer,
    dismissTransfer,
    retryTransfer,
    runLocalBenchmark,
    runPeerBenchmark,
    acceptBenchmarkOffer,
    declineBenchmarkOffer,
    cancelBenchmark,
    triggerPwaInstall,
  };
}
