"use client";

import { useState } from "react";
import {
  Laptop,
  Monitor,
  Smartphone,
  Tablet,
  ShieldCheck,
  AlertTriangle,
  Loader2,
  Check,
} from "lucide-react";
import type { ActiveTransfer, PeerDevice } from "@/lib/types";

interface DeviceOrbProps {
  peer: PeerDevice;
  transfer: ActiveTransfer | null;
  onSelectPeer: (peer: PeerDevice) => void;
  onDropFilesOnPeer: (peer: PeerDevice, files: File[]) => void;
}

export function DeviceOrb({
  peer,
  transfer,
  onSelectPeer,
  onDropFilesOnPeer,
}: DeviceOrbProps) {
  const [isDragOver, setIsDragOver] = useState(false);

  const Icon =
    peer.formFactor === "phone"
      ? Smartphone
      : peer.formFactor === "tablet"
        ? Tablet
        : peer.formFactor === "laptop"
          ? Laptop
          : Monitor;

  const isTransferring =
    transfer &&
    (transfer.status === "connecting" ||
      transfer.status === "waiting-accept" ||
      transfer.status === "transferring" ||
      transfer.status === "verifying");

  const isCompleted = transfer?.status === "completed";
  const progressRatio =
    transfer && transfer.totalBytes > 0
      ? Math.min(1, transfer.transferredBytes / transfer.totalBytes)
      : 0;
  const percent = Math.round(progressRatio * 100);

  // SVG progress ring geometry
  const ringSize = 84;
  const strokeWidth = 3;
  const radius = (ringSize - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - progressRatio);

  const subtitle = (() => {
    if (transfer?.status === "waiting-accept") return "Waiting";
    if (transfer?.status === "connecting") return "Connecting";
    if (transfer?.status === "transferring") return `${percent}%`;
    if (transfer?.status === "verifying") return "Verifying";
    if (transfer?.status === "completed") {
      return transfer.direction === "receiving" ? "Saved" : "Sent";
    }
    if (peer.lanStatus === "verifying") return "Checking Wi-Fi";
    return `${peer.os} ${peer.browser}`;
  })();

  return (
    <div
      className="group flex flex-col items-center gap-2 select-none"
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(false);
        const dropped = Array.from(e.dataTransfer.files || []);
        if (dropped.length > 0) {
          onDropFilesOnPeer(peer, dropped);
        }
      }}
    >
      <button
        type="button"
        onClick={() => onSelectPeer(peer)}
        aria-label={`Send files to ${peer.name} (${peer.os} ${peer.browser})`}
        className={`relative flex h-[84px] w-[84px] cursor-pointer items-center justify-center rounded-full transition-transform duration-150 focus-visible:outline-2 focus-visible:outline-[#2E95FF] active:scale-[0.96] ${
          isDragOver ? "scale-[1.06]" : "hover:scale-[1.03]"
        }`}
      >
        {/* Outer SVG Ring */}
        <svg
          width={ringSize}
          height={ringSize}
          viewBox={`0 0 ${ringSize} ${ringSize}`}
          className="pointer-events-none absolute inset-0 -rotate-90"
          aria-hidden="true"
        >
          <circle
            cx={ringSize / 2}
            cy={ringSize / 2}
            r={radius}
            fill="none"
            stroke={isDragOver ? "#2E95FF" : "#1F242D"}
            strokeOpacity={isDragOver ? 0.65 : 0.9}
            strokeWidth={strokeWidth}
          />
          {(isTransferring || isCompleted) && (
            <circle
              cx={ringSize / 2}
              cy={ringSize / 2}
              r={radius}
              fill="none"
              stroke={isCompleted ? "#30D158" : "#2E95FF"}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={isCompleted ? 0 : dashOffset}
              className="transition-[stroke-dashoffset] duration-150 ease-out"
            />
          )}
        </svg>

        {/* Core Tactile Device Orb */}
        <div
          className={`flex h-[68px] w-[68px] items-center justify-center rounded-full border transition-colors duration-150 ${
            isDragOver
              ? "border-[#2E95FF] bg-[#0066E6]/25 text-white"
              : isCompleted
                ? "border-[#30D158]/50 bg-[#0E1117] text-[#30D158]"
                : isTransferring
                  ? "border-[#2E95FF]/50 bg-[#0E1117] text-[#2E95FF]"
                  : "border-[#2C3442] bg-[#161B24] text-[#F5F7FA] group-hover:border-[#2E95FF]/60 group-hover:bg-[#1B2230]"
          }`}
        >
          {isCompleted ? (
            <Check className="h-7 w-7" strokeWidth={2.2} aria-hidden="true" />
          ) : (
            <Icon className="h-7 w-7" strokeWidth={1.75} aria-hidden="true" />
          )}
        </div>

        {/* LAN Verification Status Badge */}
        <span
          className={`pointer-events-none absolute right-1 bottom-1 flex h-6 w-6 items-center justify-center rounded-full border-2 border-black ${
            peer.lanStatus === "verified"
              ? "bg-[#30D158] text-black"
              : peer.lanStatus === "verifying"
                ? "bg-[#161B24] text-[#8E97A4]"
                : "bg-[#FF9F0A] text-black"
          }`}
          title={
            peer.lanStatus === "verified"
              ? "Verified on the same Wi-Fi"
              : peer.lanStatus === "verifying"
                ? "Verifying local Wi-Fi connection"
                : "Shared network — confirm before accepting"
          }
        >
          {peer.lanStatus === "verified" ? (
            <ShieldCheck className="h-3.5 w-3.5" strokeWidth={2.5} aria-hidden="true" />
          ) : peer.lanStatus === "verifying" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.2} aria-hidden="true" />
          ) : (
            <AlertTriangle className="h-3 w-3" strokeWidth={2.4} aria-hidden="true" />
          )}
        </span>
      </button>

      <div className="flex max-w-[132px] flex-col items-center text-center">
        <span className="w-full truncate text-[14px] font-medium tracking-[-0.01em] text-[#F5F7FA]">
          {peer.name}
        </span>
        <span
          className={`tabular-nums text-[12px] ${
            isTransferring
              ? "font-medium text-[#2E95FF]"
              : isCompleted
                ? "font-medium text-[#30D158]"
                : "text-[#8E97A4]"
          }`}
        >
          {subtitle}
        </span>
      </div>
    </div>
  );
}
