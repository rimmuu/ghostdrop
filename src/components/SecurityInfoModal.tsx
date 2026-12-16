"use client";

import { ShieldCheck, Lock, Wifi, X, AlertTriangle, Cpu, Gauge, ChevronRight } from "lucide-react";
import { detectDeviceCapabilities } from "@/lib/adaptive";
import { formatBytes } from "@/lib/format";

interface SecurityInfoModalProps {
  strictLanOnly: boolean;
  onToggleStrictLan: (next: boolean) => void;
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
  isSecureContext,
  isIOS,
  isSafari,
  signalingEndpoint,
  onOpenBenchmark,
  onClose,
}: SecurityInfoModalProps) {
  const caps = detectDeviceCapabilities(isIOS, isSafari);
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

          <div className="flex items-start gap-3 rounded-[16px] border border-[#1F242D] bg-[#141922] p-3.5">
            <Cpu className="mt-0.5 h-4 w-4 shrink-0 text-[#2E95FF]" aria-hidden="true" />
            <div>
              <p className="font-medium text-[#F5F7FA]">Adaptive transfer engine</p>
              <p className="tabular-nums mt-0.5">
                {caps.dataChannelCount} unordered data channels,{" "}
                {caps.supportsWebWorker ? "Web Worker SHA-256" : "Main-thread SHA-256"},{" "}
                {caps.supportsOpfs ? "random-access OPFS" : "Memory fallback"},{" "}
                BDP buffer {formatBytes(caps.initialHighWatermarkBytes)}–
                {formatBytes(caps.maxHighWatermarkBytes)}.
              </p>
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
