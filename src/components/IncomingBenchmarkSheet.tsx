"use client";

import { Gauge, ShieldCheck, AlertTriangle } from "lucide-react";
import type { IncomingBenchmarkOffer } from "@/lib/benchmark";

interface IncomingBenchmarkSheetProps {
  offer: IncomingBenchmarkOffer;
  onAccept: (sessionId: string) => void;
  onDecline: (sessionId: string) => void;
}

export function IncomingBenchmarkSheet({
  offer,
  onAccept,
  onDecline,
}: IncomingBenchmarkSheetProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="incoming-benchmark-title"
    >
      <div className="animate-sheet-enter flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-[26px] border-t border-[#1F242D] bg-[#0B0E14] sm:max-w-[400px] sm:rounded-[24px] sm:border">
        <div
          className="mx-auto mt-2.5 h-1 w-9 shrink-0 rounded-full bg-[#2C3442] sm:hidden"
          aria-hidden="true"
        />
        <div className="safe-sheet-bottom min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-4 sm:p-6">
        <div className="flex items-start gap-3.5">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[#2E95FF]/35 bg-[#0066E6]/15 text-[#2E95FF]">
            <Gauge className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2
              id="incoming-benchmark-title"
              className="text-[17px] font-semibold tracking-[-0.02em] text-[#F5F7FA]"
            >
              Diagnostics benchmark
            </h2>
            <p className="mt-0.5 text-[13px] leading-relaxed text-[#8E97A4]">
              <strong className="text-[#F5F7FA]">{offer.fromPeerName}</strong> wants to run a
              synthetic WebRTC, SHA-256, and OPFS speed benchmark. No user files are read or saved.
            </p>
          </div>
        </div>

        <div className="mt-3">
          {offer.lanVerified ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#30D158]/30 bg-[#30D158]/10 px-3 py-1 text-[12px] font-medium text-[#30D158]">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              Verified same Wi-Fi
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#FF9F0A]/30 bg-[#FF9F0A]/10 px-3 py-1 text-[12px] font-medium text-[#FF9F0A]">
              <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
              Shared network — confirm device
            </span>
          )}
        </div>

        <div className="mt-5 grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => onDecline(offer.sessionId)}
            className="min-h-[48px] cursor-pointer rounded-full border border-[#2C3442] bg-[#161B24] px-4 text-[15px] font-semibold text-[#F5F7FA] transition-colors duration-150 hover:bg-[#1E2532]"
          >
            Decline
          </button>
          <button
            type="button"
            onClick={() => onAccept(offer.sessionId)}
            className="min-h-[48px] cursor-pointer rounded-full bg-[#0066E6] px-4 text-[15px] font-semibold text-white transition-colors duration-150 hover:bg-[#0074FF]"
          >
            Accept
          </button>
        </div>
        </div>
      </div>
    </div>
  );
}
