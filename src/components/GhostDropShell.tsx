"use client";

import { useRef, useState } from "react";
import { useGhostDrop } from "@/lib/useGhostDrop";
import type { PeerDevice } from "@/lib/types";
import { TopBar } from "./TopBar";
import { RadarStage } from "./RadarStage";
import { LocalDeviceDock } from "./LocalDeviceDock";
import { IncomingOfferSheet } from "./IncomingOfferSheet";
import { TransferSheet } from "./TransferSheet";
import { SecurityInfoModal } from "./SecurityInfoModal";
import { BenchmarkModal } from "./BenchmarkModal";
import { IncomingBenchmarkSheet } from "./IncomingBenchmarkSheet";
import { DropOverlay } from "./DropOverlay";

export function GhostDropShell() {
  const {
    profile,
    signalingState,
    peers,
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
    canInstallPwa,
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
  } = useGhostDrop();

  const [securityOpen, setSecurityOpen] = useState(false);
  const [benchmarkOpen, setBenchmarkOpen] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepthRef = useRef(0);
  const targetPeerRef = useRef<PeerDevice | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleSelectPeer = (peer: PeerDevice) => {
    targetPeerRef.current = peer;
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
      fileInputRef.current.click();
    }
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files || []);
    const peer = targetPeerRef.current;
    if (peer && selected.length > 0) {
      void sendFiles(peer, selected);
    }
    e.target.value = "";
  };

  return (
    <div
      className="relative flex min-h-dvh w-full flex-col overflow-x-hidden bg-black text-[#F5F7FA]"
      onDragEnter={(e) => {
        if (!e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setDraggingFiles(true);
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) {
          setDraggingFiles(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        dragDepthRef.current = 0;
        setDraggingFiles(false);
        const files = Array.from(e.dataTransfer.files || []);
        if (files.length > 0 && peers.length === 1) {
          void sendFiles(peers[0], files);
        }
      }}
    >
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-full focus:bg-[#0066E6] focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-white"
      >
        Skip to nearby devices
      </a>

      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={handleFileInputChange}
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
      />

      <TopBar
        signalingState={signalingState}
        verifiedCount={verifiedCount}
        strictLanOnly={strictLanOnly}
        canInstallPwa={canInstallPwa}
        onInstallPwa={() => void triggerPwaInstall()}
        onOpenSecurity={() => setSecurityOpen(true)}
      />

      <RadarStage
        peers={peers}
        signalingState={signalingState}
        activeTransfer={activeTransfer}
        hiddenUnverifiedCount={hiddenUnverifiedCount}
        hiddenNatReachableCount={hiddenNatReachableCount}
        onSelectPeer={handleSelectPeer}
        onDropFilesOnPeer={(peer, files) => void sendFiles(peer, files)}
        onOpenSecurity={() => setSecurityOpen(true)}
      />

      <LocalDeviceDock
        profile={profile}
        peerCount={peers.length}
        hidden={activeTransfer !== null}
        onRename={renameDevice}
      />

      <DropOverlay visible={draggingFiles} peerCount={peers.length} />

      {incomingOffer && (
        <IncomingOfferSheet
          offer={incomingOffer}
          onAccept={(id) => void acceptOffer(id)}
          onDecline={(id) => void declineOffer(id)}
        />
      )}

      {activeTransfer && (
        <TransferSheet
          transfer={activeTransfer}
          isIOS={profile.isIOS}
          isSafari={profile.isSafari}
          onCancel={() => void cancelTransfer()}
          onDismiss={dismissTransfer}
          onRetry={() => void retryTransfer()}
        />
      )}

      {securityOpen && (
        <SecurityInfoModal
          strictLanOnly={strictLanOnly}
          onToggleStrictLan={toggleStrictLan}
          transportProfile={transportProfile}
          onSelectTransportProfile={setTransportProfile}
          isSecureContext={profile.isSecureContext}
          hiddenUnverifiedCount={hiddenUnverifiedCount}
          hiddenNatReachableCount={hiddenNatReachableCount}
          onRetryDiscovery={retryDiscovery}
          onOpenBenchmark={() => {
            setSecurityOpen(false);
            setBenchmarkOpen(true);
          }}
          onClose={() => setSecurityOpen(false)}
        />
      )}

      {incomingBenchmarkOffer && (
        <IncomingBenchmarkSheet
          offer={incomingBenchmarkOffer}
          onAccept={(id) => {
            acceptBenchmarkOffer(id);
            setBenchmarkOpen(true);
          }}
          onDecline={declineBenchmarkOffer}
        />
      )}

      {benchmarkOpen && (
        <BenchmarkModal
          state={benchmarkState}
          peers={peers}
          allPeers={allPeers}
          localDeviceLabel={`${profile.name} (${profile.os} ${profile.browser})`}
          transportProfile={transportProfile}
          strictLanOnly={strictLanOnly}
          networkDiagnostics={networkDiagnostics}
          isIOS={profile.isIOS}
          isSafari={profile.isSafari}
          onRetryDiscovery={retryDiscovery}
          onRunLocalOnly={() => void runLocalBenchmark()}
          onRunPeerBenchmark={(peer) => void runPeerBenchmark(peer)}
          onCancel={cancelBenchmark}
          onClose={() => setBenchmarkOpen(false)}
        />
      )}
    </div>
  );
}
