"use client";

import { ShieldCheck, Lock, Wifi, X, AlertTriangle, Cpu, Gauge, ChevronRight } from "lucide-react";
import type { TransportProfile } from "@/lib/types";

interface SecurityInfoModalProps {
  strictLanOnly: boolean;
  onToggleStrictLan: (next: boolean) => void;
  transportProfile: TransportProfile;
  onSelectTransportProfile: (next: TransportProfile) => void;
  isSecureContext: boolean;
  isIOS: boolean;
  isSafari: boolean;
  signalingEndpoint: string;
  onOpenBenchmark: () => void;
  onClose: () => void;
}

export function SecurityInfoModal({
  strictLanOnly,
  onToggleStrictLan,
  transportProfile,
  onSelectTransportProfile,
  isSecureContext,
  isIOS,
  isSafari,
  signalingEndpoint,
  onOpenBenchmark,
  onClose,
}: SecurityInfoModalProps) {
  const isWebKit = isIOS || isSafari;
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 sm:items-center sm:px-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="security-modal-title"
      onClick={onClose}
    >
      <div
        className="animate-sheet-enter safe-bottom w-full rounded-t-[28px] border border-[#1F242D] bg-[#0E1117] px-5 pt-5 sm:max-w-[440px] sm:rounded-[24px] sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2
            id="security-modal-title"
            className="text-[18px] font-semibold tracking-[-0.02em] text-[#F5F7FA]"
          >
            Direct Wi-Fi security
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close security details"
            className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-full text-[#8E97A4] transition-colors duration-150 hover:bg-[#161B24] hover:text-[#F5F7FA]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="mt-4 space-y-3 text-[13px] leading-relaxed text-[#8E97A4]">
          <div className="flex items-start gap-3 rounded-[16px] border border-[#1F242D] bg-[#141922] p-3.5">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#30D158]" aria-hidden="true" />
            <div>
              <p className="font-medium text-[#F5F7FA]">Active local Wi-Fi verification</p>
              <p className="mt-0.5">
                GhostDrop verifies peers with a direct mDNS host-to-host WebRTC probe so strangers
                sharing your ISP public IP (CGNAT) are not trusted automatically.
              </p>
            </div>
          </div>

          <div className="flex items-start gap-3 rounded-[16px] border border-[#1F242D] bg-[#141922] p-3.5">
            <Lock className="mt-0.5 h-4 w-4 shrink-0 text-[#2E95FF]" aria-hidden="true" />
            <div>
              <p className="font-medium text-[#F5F7FA]">End-to-end encrypted peer transfer</p>
              <p className="mt-0.5">
                Files travel directly between browsers over DTLS-encrypted WebRTC DataChannels with
                SHA-256 verification. File contents never touch any server.
              </p>
            </div>
          </div>

          <div className="rounded-[16px] border border-[#1F242D] bg-[#141922] p-3.5">
            <div className="flex items-start gap-3">
              <Cpu className="mt-0.5 h-4 w-4 shrink-0 text-[#2E95FF]" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="font-medium text-[#F5F7FA]">Transport profile</p>
                <p className="mt-0.5 text-[12px]">
                  {transportProfile === "v1.3-adaptive"
                    ? isWebKit
                      ? "Single ordered channel, 16 KB chunks, 256 KB buffer, and sequential OPFS writes (benchmark-tuned for Safari)."
                      : "Single ordered channel adapting from measured receiver throughput (zero out-of-order OPFS flushes)."
                    : "Legacy v1.2 dual unordered channels with BDP buffering (fallback mode)."}
                </p>
              </div>
            </div>
            <div
              className="mt-3 grid grid-cols-2 gap-1.5 rounded-full border border-[#1F242D] bg-[#0E1117] p-1"
              role="radiogroup"
              aria-label="Transport profile"
            >
              <button
                type="button"
                role="radio"
                aria-checked={transportProfile === "v1.3-adaptive"}
                onClick={() => onSelectTransportProfile("v1.3-adaptive")}
                className={`min-h-[38px] cursor-pointer rounded-full px-3 text-[12px] font-semibold transition-colors duration-150 ${
                  transportProfile === "v1.3-adaptive"
                    ? "bg-[#0066E6] text-white"
                    : "text-[#8E97A4] hover:text-[#F5F7FA]"
                }`}
              >
                v1.3 Adaptive
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={transportProfile === "v1.2-fallback"}
                onClick={() => onSelectTransportProfile("v1.2-fallback")}
                className={`min-h-[38px] cursor-pointer rounded-full px-3 text-[12px] font-semibold transition-colors duration-150 ${
                  transportProfile === "v1.2-fallback"
                    ? "bg-[#1E2532] text-[#F5F7FA]"
                    : "text-[#8E97A4] hover:text-[#F5F7FA]"
                }`}
              >
                v1.2 Fallback
              </button>
            </div>
          </div>

          {!isSecureContext && (
            <div className="flex items-start gap-3 rounded-[16px] border border-[#FF9F0A]/30 bg-[#FF9F0A]/10 p-3.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#FF9F0A]" aria-hidden="true" />
              <div>
                <p className="font-medium text-[#F5F7FA]">Local HTTP preview mode</p>
                <p className="mt-0.5 text-[#D8DEE9]">
                  PWA install and browser-native Web Crypto require HTTPS (enabled automatically in
                  production). Streaming pure-JS SHA-256 verification remains active.
                </p>
              </div>
            </div>
          )}

          {/* Strict LAN Toggle */}
          <div className="flex items-center justify-between gap-4 rounded-[16px] border border-[#1F242D] bg-[#141922] p-3.5">
            <div className="flex items-start gap-3">
              <Wifi className="mt-0.5 h-4 w-4 shrink-0 text-[#2E95FF]" aria-hidden="true" />
              <div>
                <p className="font-medium text-[#F5F7FA]">Strict same-Wi-Fi filter</p>
                <p className="mt-0.5 text-[12px]">
                  Hide devices that cannot pass direct local LAN verification. Turn off only on
                  trusted routers with client isolation.
                </p>
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={strictLanOnly}
              aria-label="Toggle strict same-Wi-Fi filter"
              onClick={() => onToggleStrictLan(!strictLanOnly)}
              className={`relative inline-flex h-7 w-12 shrink-0 cursor-pointer items-center rounded-full transition-colors duration-150 ${
                strictLanOnly ? "bg-[#0066E6]" : "bg-[#2C3442]"
              }`}
            >
              <span
                className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform duration-150 ${
                  strictLanOnly ? "translate-x-6" : "translate-x-1"
                }`}
              />
            </button>
          </div>
          {/* Advanced Diagnostics & Peer Benchmark Entry */}
          <button
            type="button"
            onClick={onOpenBenchmark}
            className="flex min-h-[52px] w-full cursor-pointer items-center justify-between gap-3 rounded-[16px] border border-[#1F242D] bg-[#141922] p-3.5 text-left transition-colors duration-150 hover:border-[#2E95FF]/50 hover:bg-[#19202C]"
          >
            <div className="flex items-start gap-3">
              <Gauge className="mt-0.5 h-4 w-4 shrink-0 text-[#2E95FF]" aria-hidden="true" />
              <div>
                <p className="font-medium text-[#F5F7FA]">
                  Advanced diagnostics &amp; benchmark
                </p>
                <p className="mt-0.5 text-[12px] text-[#8E97A4]">
                  Isolate raw WebRTC, channel mode, SHA-256, and OPFS speeds
                </p>
              </div>
            </div>
            <ChevronRight className="h-4 w-4 shrink-0 text-[#8E97A4]" aria-hidden="true" />
          </button>
        </div>

        <p className="mt-4 truncate text-[11px] text-[#656E7B]">
          Signaling: {signalingEndpoint}
        </p>
      </div>
    </div>
  );
}
