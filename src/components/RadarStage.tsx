"use client";

import type { ActiveTransfer, PeerDevice, SignalingState } from "@/lib/types";
import { DeviceOrb } from "./DeviceOrb";

interface RadarStageProps {
  peers: PeerDevice[];
  signalingState: SignalingState;
  activeTransfer: ActiveTransfer | null;
  hiddenUnverifiedCount: number;
  hiddenNatReachableCount: number;
  onSelectPeer: (peer: PeerDevice) => void;
  onDropFilesOnPeer: (peer: PeerDevice, files: File[]) => void;
  onOpenSecurity: () => void;
}

// Radial arc positions (percentages inside radar field) for 1 to 6 nearby devices
const ARC_POSITIONS: Record<number, Array<{ x: number; y: number }>> = {
  1: [{ x: 50, y: 44 }],
  2: [
    { x: 32, y: 46 },
    { x: 68, y: 46 },
  ],
  3: [
    { x: 50, y: 31 },
    { x: 25, y: 54 },
    { x: 75, y: 54 },
  ],
  4: [
    { x: 33, y: 31 },
    { x: 67, y: 31 },
    { x: 23, y: 58 },
    { x: 77, y: 58 },
  ],
  5: [
    { x: 50, y: 26 },
    { x: 24, y: 42 },
    { x: 76, y: 42 },
    { x: 32, y: 65 },
    { x: 68, y: 65 },
  ],
  6: [
    { x: 33, y: 27 },
    { x: 67, y: 27 },
    { x: 19, y: 50 },
    { x: 81, y: 50 },
    { x: 35, y: 69 },
    { x: 65, y: 69 },
  ],
};

export function RadarStage({
  peers,
  signalingState,
  activeTransfer,
  hiddenUnverifiedCount,
  hiddenNatReachableCount,
  onSelectPeer,
  onDropFilesOnPeer,
  onOpenSecurity,
}: RadarStageProps) {
  const isScanning = signalingState === "connected" || signalingState === "connecting";
  const useArcLayout = peers.length >= 1 && peers.length <= 6;

  return (
    <main
      id="main-content"
      className="safe-x relative flex flex-1 flex-col items-center justify-center overflow-hidden"
      aria-live="polite"
    >
      {/* Signature Concentric OLED Proximity Radar — radiates seamlessly from the bottom emitter */}
      <div
        className="pointer-events-none fixed inset-0 z-10 overflow-hidden"
        aria-hidden="true"
      >
        {/* Static precision range rings anchored on the local device emitter */}
        <div className="absolute left-1/2 bottom-[168px] h-[260px] w-[260px] -translate-x-1/2 translate-y-1/2 rounded-full border border-[#1B2332]/80 sm:h-[320px] sm:w-[320px]" />
        <div className="absolute left-1/2 bottom-[168px] h-[480px] w-[480px] -translate-x-1/2 translate-y-1/2 rounded-full border border-[#161E2C]/65 sm:h-[600px] sm:w-[600px]" />
        <div className="absolute left-1/2 bottom-[168px] h-[720px] w-[720px] -translate-x-1/2 translate-y-1/2 rounded-full border border-[#121925]/48 sm:h-[900px] sm:w-[900px]" />
        <div className="absolute left-1/2 bottom-[168px] h-[980px] w-[980px] -translate-x-1/2 translate-y-1/2 rounded-full border border-[#0E141E]/35 sm:h-[1220px] sm:w-[1220px]" />

        {/* Subtle emitter horizon glow centered on local beacon */}
        <div
          className="absolute left-1/2 bottom-[168px] h-[300px] w-[300px] -translate-x-1/2 translate-y-1/2 rounded-full"
          style={{
            background:
              "radial-gradient(circle, rgba(46,149,255,0.16) 0%, rgba(46,149,255,0.04) 44%, rgba(0,0,0,0) 72%)",
          }}
        />

        {/* Staggered hardware-accelerated sonar pulse rings */}
        {isScanning && (
          <>
            <div className="animate-radar-ring-1 absolute left-1/2 bottom-[168px] h-[760px] w-[760px] rounded-full border border-[#2E95FF]/45 sm:h-[980px] sm:w-[980px]" />
            <div className="animate-radar-ring-2 absolute left-1/2 bottom-[168px] h-[760px] w-[760px] rounded-full border border-[#2E95FF]/45 sm:h-[980px] sm:w-[980px]" />
            <div className="animate-radar-ring-3 absolute left-1/2 bottom-[168px] h-[760px] w-[760px] rounded-full border border-[#2E95FF]/45 sm:h-[980px] sm:w-[980px]" />
          </>
        )}
      </div>

      {/* Discovered Devices Layer */}
      <div className="relative z-20 flex h-full w-full max-w-[680px] flex-1 items-center justify-center">
        {peers.length === 0 ? (
          <div className="flex max-w-[320px] flex-col items-center text-center">
            <h1 className="text-[20px] font-semibold tracking-[-0.025em] text-[#F5F7FA] sm:text-[22px]">
              {signalingState === "offline"
                ? "You are offline"
                : signalingState === "error"
                  ? "Discovery unavailable"
                  : "Looking for nearby devices"}
            </h1>
            <p className="mt-2 text-[14px] leading-relaxed text-[#8E97A4]">
              {signalingState === "offline"
                ? "Connect to Wi-Fi or a hotspot with internet access to discover nearby devices."
                : signalingState === "error"
                  ? "Unable to reach discovery service. Retrying automatically."
                  : "Open GhostDrop on another phone or computer on this Wi-Fi or hotspot to send files directly."}
            </p>
            {hiddenUnverifiedCount > 0 && (
              <button
                type="button"
                onClick={onOpenSecurity}
                className="mt-4 inline-flex min-h-[44px] cursor-pointer items-center rounded-full border border-[#2C3442] bg-[#0E1117] px-4 text-[13px] font-medium text-[#FF9F0A] transition-colors duration-150 hover:bg-[#161B24]"
              >
                {hiddenNatReachableCount > 0
                  ? `${hiddenUnverifiedCount} nearby ${hiddenUnverifiedCount === 1 ? "device" : "devices"} filtered (mDNS blocked)`
                  : `${hiddenUnverifiedCount} unverified network ${hiddenUnverifiedCount === 1 ? "device" : "devices"} filtered`}
              </button>
            )}
          </div>
        ) : useArcLayout ? (
          <div className="relative h-full min-h-[260px] w-full sm:min-h-[340px]">
            {peers.map((peer, index) => {
              const coords = ARC_POSITIONS[peers.length][index];
              const peerTransfer =
                activeTransfer && activeTransfer.peerId === peer.id
                  ? activeTransfer
                  : null;
              return (
                <div
                  key={peer.id}
                  className="animate-orb-enter absolute"
                  style={{
                    left: `${coords.x}%`,
                    top: `${coords.y}%`,
                    transform: "translate(-50%, -50%)",
                  }}
                >
                  <DeviceOrb
                    peer={peer}
                    transfer={peerTransfer}
                    onSelectPeer={onSelectPeer}
                    onDropFilesOnPeer={onDropFilesOnPeer}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <div className="grid w-full grid-cols-2 gap-x-4 gap-y-6 py-6 sm:grid-cols-3 md:grid-cols-4">
            {peers.map((peer) => {
              const peerTransfer =
                activeTransfer && activeTransfer.peerId === peer.id
                  ? activeTransfer
                  : null;
              return (
                <DeviceOrb
                  key={peer.id}
                  peer={peer}
                  transfer={peerTransfer}
                  onSelectPeer={onSelectPeer}
                  onDropFilesOnPeer={onDropFilesOnPeer}
                />
              );
            })}
          </div>
        )}
      </div>
    </main>
  );
}
