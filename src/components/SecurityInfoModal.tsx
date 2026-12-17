"use client";

import {
  ShieldCheck,
  Lock,
  Wifi,
  X,
  AlertTriangle,
  SlidersHorizontal,
  Gauge,
  ChevronRight,
  RefreshCw,
} from "lucide-react";
import type { TransportProfile } from "@/lib/types";

interface SecurityInfoModalProps {
  strictLanOnly: boolean;
  onToggleStrictLan: (next: boolean) => void;
  transportProfile: TransportProfile;
  onSelectTransportProfile: (next: TransportProfile) => void;
  isSecureContext: boolean;
  hiddenUnverifiedCount: number;
  hiddenNatReachableCount: number;
  onRetryDiscovery: () => void;
  onOpenBenchmark: () => void;
  onClose: () => void;
}

export function SecurityInfoModal({
  strictLanOnly,
  onToggleStrictLan,
  transportProfile,
  onSelectTransportProfile,
  isSecureContext,
  hiddenUnverifiedCount,
  hiddenNatReachableCount,
  onRetryDiscovery,
  onOpenBenchmark,
  onClose,
}: SecurityInfoModalProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="security-modal-title"
      onClick={onClose}
    >
      <div
        className="animate-sheet-enter flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-[26px] border-t border-[#1F242D] bg-[#0B0E14] sm:max-w-[420px] sm:rounded-[24px] sm:border"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile grab handle */}
        <div
          className="mx-auto mt-2.5 h-1 w-9 shrink-0 rounded-full bg-[#2C3442] sm:hidden"
          aria-hidden="true"
        />

        {/* Header */}
        <div className="flex shrink-0 items-center justify-between px-5 pt-3 pb-2.5 sm:px-6 sm:pt-5">
          <h2
            id="security-modal-title"
            className="text-[18px] font-semibold tracking-[-0.02em] text-[#F5F7FA]"
          >
            Connection &amp; Security
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close connection and security"
            className="-mr-2 flex h-11 w-11 cursor-pointer items-center justify-center rounded-full text-[#8E97A4] transition-colors duration-150 hover:bg-[#161B24] hover:text-[#F5F7FA]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="safe-sheet-bottom min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 sm:px-6 sm:pb-6">
          <div className="divide-y divide-[#1A1F28] text-[13px] leading-relaxed text-[#8E97A4]">
            {/* Local verification */}
            <div className="flex items-start gap-3 py-3.5">
              <ShieldCheck
                className="mt-0.5 h-4 w-4 shrink-0 text-[#30D158]"
                aria-hidden="true"
              />
              <div>
                <p className="font-medium text-[#F5F7FA]">Local Wi-Fi verification</p>
                <p className="mt-0.5">
                  Nearby devices are verified directly on your local Wi-Fi before they can connect.
                </p>
              </div>
            </div>

            {/* Direct encryption */}
            <div className="flex items-start gap-3 py-3.5">
              <Lock
                className="mt-0.5 h-4 w-4 shrink-0 text-[#2E95FF]"
                aria-hidden="true"
              />
              <div>
                <p className="font-medium text-[#F5F7FA]">Direct encrypted transfer</p>
                <p className="mt-0.5">
                  Files move straight between browsers with end-to-end encryption and integrity
                  checks. Nothing is uploaded.
                </p>
              </div>
            </div>

            {/* Transfer mode */}
            <div className="py-3.5">
              <div className="flex items-start gap-3">
                <SlidersHorizontal
                  className="mt-0.5 h-4 w-4 shrink-0 text-[#2E95FF]"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-[#F5F7FA]">Transfer mode</p>
                  <p className="mt-0.5 text-[12.5px]">
                    {transportProfile === "v1.3-adaptive"
                      ? "Automatically adjusts to your device and Wi-Fi connection."
                      : "Uses the legacy transfer mode for older or restrictive networks."}
                  </p>
                </div>
              </div>

              <div
                className="mt-3 grid grid-cols-2 gap-1 rounded-full bg-[#141922] p-1"
                role="radiogroup"
                aria-label="Transfer mode"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={transportProfile === "v1.3-adaptive"}
                  onClick={() => onSelectTransportProfile("v1.3-adaptive")}
                  className={`min-h-[40px] cursor-pointer rounded-full px-3 text-[13px] font-semibold transition-colors duration-150 ${
                    transportProfile === "v1.3-adaptive"
                      ? "bg-[#0066E6] text-white"
                      : "text-[#8E97A4] hover:text-[#F5F7FA]"
                  }`}
                >
                  Adaptive
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={transportProfile === "v1.2-fallback"}
                  onClick={() => onSelectTransportProfile("v1.2-fallback")}
                  className={`min-h-[40px] cursor-pointer rounded-full px-3 text-[13px] font-semibold transition-colors duration-150 ${
                    transportProfile === "v1.2-fallback"
                      ? "bg-[#232B38] text-[#F5F7FA]"
                      : "text-[#8E97A4] hover:text-[#F5F7FA]"
                  }`}
                >
                  Compatibility
                </button>
              </div>
            </div>

            {!isSecureContext && (
              <div className="flex items-start gap-3 py-3.5">
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0 text-[#FF9F0A]"
                  aria-hidden="true"
                />
                <div>
                  <p className="font-medium text-[#F5F7FA]">Local preview mode</p>
                  <p className="mt-0.5 text-[#C7D0DC]">
                    HTTPS is required for app install and native browser crypto. Built-in file
                    verification remains active.
                  </p>
                </div>
              </div>
            )}

            {/* Strict Wi-Fi Filter */}
            <div className="py-3.5">
              <div className="flex items-center justify-between gap-4">
                <div className="flex items-start gap-3">
                  <Wifi
                    className="mt-0.5 h-4 w-4 shrink-0 text-[#2E95FF]"
                    aria-hidden="true"
                  />
                  <div>
                    <p className="font-medium text-[#F5F7FA]">Strict Wi-Fi filter</p>
                    <p className="mt-0.5 text-[12.5px]">
                      Hide devices that cannot verify a direct local Wi-Fi connection.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={strictLanOnly}
                  aria-label="Toggle strict Wi-Fi filter"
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

              {strictLanOnly && hiddenUnverifiedCount > 0 && (
                <div className="mt-2.5 pl-7 text-[12px] text-[#C7D0DC]">
                  <p>
                    {hiddenNatReachableCount > 0
                      ? "Your hotspot or router blocked local mDNS, though a direct peer path was found. Turn this off only on a trusted hotspot and confirm the Safety Code."
                      : `${hiddenUnverifiedCount} nearby ${hiddenUnverifiedCount === 1 ? "device" : "devices"} could not complete local verification. Check local network permissions or retry.`}
                  </p>
                  <button
                    type="button"
                    onClick={onRetryDiscovery}
                    className="mt-1.5 inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 font-medium text-[#2E95FF] transition-colors hover:text-[#66B2FF]"
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Retry local verification</span>
                  </button>
                </div>
              )}
            </div>

            {/* Advanced Diagnostics */}
            <div className="pt-2">
              <button
                type="button"
                onClick={onOpenBenchmark}
                className="-mx-2 flex min-h-[52px] w-[calc(100%+1rem)] cursor-pointer items-center justify-between gap-3 rounded-[14px] px-2 py-2.5 text-left transition-colors duration-150 hover:bg-[#141922]"
              >
                <div className="flex items-start gap-3">
                  <Gauge
                    className="mt-0.5 h-4 w-4 shrink-0 text-[#2E95FF]"
                    aria-hidden="true"
                  />
                  <div>
                    <p className="font-medium text-[#F5F7FA]">Advanced Diagnostics</p>
                    <p className="mt-0.5 text-[12.5px] text-[#8E97A4]">
                      Technical details and peer-to-peer benchmarks
                    </p>
                  </div>
                </div>
                <ChevronRight
                  className="h-4 w-4 shrink-0 text-[#8E97A4]"
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
