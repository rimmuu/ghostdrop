"use client";

import { Download, ShieldCheck, Wifi, WifiOff, RefreshCw } from "lucide-react";
import type { SignalingState } from "@/lib/types";

interface TopBarProps {
  signalingState: SignalingState;
  verifiedCount: number;
  strictLanOnly: boolean;
  canInstallPwa: boolean;
  onInstallPwa: () => void;
  onOpenSecurity: () => void;
}

export function TopBar({
  signalingState,
  verifiedCount,
  strictLanOnly,
  canInstallPwa,
  onInstallPwa,
  onOpenSecurity,
}: TopBarProps) {
  const statusMeta = (() => {
    switch (signalingState) {
      case "connected":
        return {
          label: verifiedCount > 0 ? `${verifiedCount} nearby` : "Same Wi-Fi",
          dotClass: "bg-[#30D158]",
          icon: Wifi,
        };
      case "connecting":
      case "reconnecting":
        return {
          label: signalingState === "reconnecting" ? "Reconnecting" : "Connecting",
          dotClass: "bg-[#FF9F0A] animate-pulse",
          icon: RefreshCw,
        };
      case "offline":
      case "error":
      default:
        return {
          label: signalingState === "offline" ? "Offline" : "Disconnected",
          dotClass: "bg-[#FF453A]",
          icon: WifiOff,
        };
    }
  })();

  return (
    <header className="safe-top relative z-20 flex w-full items-center justify-between px-4 pb-2 sm:px-6 lg:px-8">
      <div className="flex items-center gap-2.5">
        <div
          className="flex h-8 w-8 items-center justify-center rounded-full border border-[#1F242D] bg-[#0E1117]"
          aria-hidden="true"
        >
          <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none">
            <circle cx="12" cy="12" r="9" stroke="#2E95FF" strokeOpacity="0.28" strokeWidth="1.6" />
            <circle cx="12" cy="12" r="5.5" stroke="#2E95FF" strokeOpacity="0.62" strokeWidth="1.6" />
            <circle cx="12" cy="12" r="2.2" fill="#2E95FF" />
          </svg>
        </div>
        <span className="text-[17px] font-semibold tracking-[-0.025em] text-[#F5F7FA]">
          GhostDrop
        </span>
      </div>

      <div className="flex items-center gap-2">
        {canInstallPwa && (
          <button
            type="button"
            onClick={onInstallPwa}
            className="inline-flex min-h-[40px] cursor-pointer items-center gap-1.5 rounded-full border border-[#1F242D] bg-[#161B24] px-3.5 text-[13px] font-medium text-[#F5F7FA] transition-colors duration-150 hover:bg-[#1E2532] active:scale-[0.98]"
          >
            <Download className="h-3.5 w-3.5 text-[#2E95FF]" aria-hidden="true" />
            <span>Install</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenSecurity}
          aria-label="Network and security details"
          className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-full border border-[#1F242D] bg-[#0E1117] px-3.5 text-[13px] font-medium text-[#F5F7FA] transition-colors duration-150 hover:border-[#2C3442] hover:bg-[#161B24] active:scale-[0.98]"
        >
          <span className={`h-2 w-2 rounded-full ${statusMeta.dotClass}`} aria-hidden="true" />
          <span>{statusMeta.label}</span>
          <ShieldCheck
            className={`h-4 w-4 ${strictLanOnly ? "text-[#30D158]" : "text-[#FF9F0A]"}`}
            aria-hidden="true"
          />
        </button>
      </div>
    </header>
  );
}
