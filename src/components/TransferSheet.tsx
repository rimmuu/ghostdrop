"use client";

import {
  AlertCircle,
  CheckCircle2,
  HardDrive,
  ShieldCheck,
  X,
  ArrowUpRight,
  ArrowDownLeft,
} from "lucide-react";
import type { ActiveTransfer } from "@/lib/types";
import { formatBytes, formatEta, formatSpeed } from "@/lib/format";

interface TransferSheetProps {
  transfer: ActiveTransfer;
  onCancel: () => void;
  onDismiss: () => void;
}

export function TransferSheet({
  transfer,
  onCancel,
  onDismiss,
}: TransferSheetProps) {
  const isFinished =
    transfer.status === "completed" ||
    transfer.status === "declined" ||
    transfer.status === "cancelled" ||
    transfer.status === "error";

  const progress =
    transfer.totalBytes > 0
      ? Math.min(100, Math.round((transfer.transferredBytes / transfer.totalBytes) * 100))
      : transfer.status === "completed"
        ? 100
        : 0;

  const headline = (() => {
    switch (transfer.status) {
      case "connecting":
        return `Connecting to ${transfer.peerName}`;
      case "waiting-accept":
        return `Waiting for ${transfer.peerName}`;
      case "transferring":
        return transfer.direction === "sending"
          ? `Sending to ${transfer.peerName}`
          : `Receiving from ${transfer.peerName}`;
      case "verifying":
        return "Verifying file integrity";
      case "completed":
        return transfer.direction === "sending"
          ? `Sent to ${transfer.peerName}`
          : `Saved from ${transfer.peerName}`;
      case "declined":
        return `${transfer.peerName} declined`;
      case "cancelled":
        return "Transfer cancelled";
      case "error":
        return "Direct connection failed";
    }
  })();

  const DirectionIcon =
    transfer.direction === "sending" ? ArrowUpRight : ArrowDownLeft;

  return (
    <section
      aria-label="Active file transfer"
      aria-live="polite"
      className="animate-sheet-enter fixed inset-x-0 bottom-0 z-40 mx-auto w-full px-3 pb-3 sm:bottom-5 sm:max-w-[460px] sm:px-0"
    >
      <div className="safe-bottom rounded-[24px] border border-[#1F242D] bg-[#0E1117] p-4 shadow-[0_20px_60px_rgba(0,0,0,0.85)] sm:p-5">
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full border ${
                transfer.status === "completed"
                  ? "border-[#30D158]/40 bg-[#30D158]/15 text-[#30D158]"
                  : transfer.status === "error" || transfer.status === "declined"
                    ? "border-[#FF453A]/40 bg-[#FF453A]/15 text-[#FF453A]"
                    : "border-[#2E95FF]/35 bg-[#0066E6]/15 text-[#2E95FF]"
              }`}
            >
              {transfer.status === "completed" ? (
                <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
              ) : transfer.status === "error" || transfer.status === "declined" ? (
                <AlertCircle className="h-5 w-5" aria-hidden="true" />
              ) : (
                <DirectionIcon className="h-5 w-5" aria-hidden="true" />
              )}
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-[15px] font-semibold text-[#F5F7FA]">
                {headline}
              </h2>
              <p className="tabular-nums text-[13px] text-[#8E97A4]">
                {transfer.files.length === 1
                  ? transfer.files[0].name
                  : `${transfer.files.length} files`}{" "}
                ({formatBytes(transfer.totalBytes)})
              </p>
            </div>
          </div>

          {isFinished ? (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Close transfer summary"
              className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#8E97A4] transition-colors duration-150 hover:bg-[#161B24] hover:text-[#F5F7FA]"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              onClick={onCancel}
              className="min-h-[44px] shrink-0 cursor-pointer rounded-full border border-[#2C3442] bg-[#161B24] px-3.5 text-[13px] font-medium text-[#F5F7FA] transition-colors duration-150 hover:border-[#FF453A]/50 hover:text-[#FF453A]"
            >
              Cancel
            </button>
          )}
        </div>

        {/* Progress Bar */}
        {!isFinished && (
          <div className="mt-4">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#161B24]">
              <div
                className="h-full rounded-full bg-[#2E95FF] transition-[width] duration-150 ease-out"
                style={{ width: `${Math.max(progress, transfer.status === "transferring" ? 2 : 0)}%` }}
              />
            </div>

            <div className="tabular-nums mt-2 flex items-center justify-between text-[12px] text-[#8E97A4]">
              <span>
                {transfer.status === "transferring"
                  ? `${progress}% (${formatBytes(transfer.transferredBytes)} of ${formatBytes(transfer.totalBytes)})`
                  : transfer.status === "waiting-accept"
                    ? "Awaiting confirmation on recipient device"
                    : transfer.status === "verifying"
                      ? "Checking SHA-256 checksum"
                      : "Negotiating encrypted direct channel"}
              </span>
              {transfer.status === "transferring" && (
                <span className="font-medium text-[#F5F7FA]">
                  {formatSpeed(transfer.bytesPerSecond)}
                </span>
              )}
            </div>

            {transfer.status === "transferring" && (
              <div className="tabular-nums mt-1 flex items-center justify-between text-[12px] text-[#656E7B]">
                <span>{formatEta(transfer.etaSeconds)}</span>
                <span className="inline-flex items-center gap-1">
                  {transfer.storageMode === "opfs" && (
                    <>
                      <HardDrive className="h-3 w-3" aria-hidden="true" />
                      Streaming to disk
                    </>
                  )}
                  {transfer.safetyCode && `Safety code ${transfer.safetyCode}`}
                </span>
              </div>
            )}
          </div>
        )}

        {/* Per-file SHA-256 Verified Summary */}
        {transfer.status === "completed" && (
          <div className="mt-3 flex items-center justify-between rounded-[14px] border border-[#30D158]/25 bg-[#30D158]/8 px-3.5 py-2.5 text-[13px] text-[#30D158]">
            <span className="inline-flex items-center gap-2 font-medium">
              <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
              SHA-256 integrity verified
            </span>
            <button
              type="button"
              onClick={onDismiss}
              className="cursor-pointer font-semibold text-[#F5F7FA] hover:underline"
            >
              Done
            </button>
          </div>
        )}

        {/* Clear Honest Error Message */}
        {transfer.status === "error" && transfer.errorMessage && (
          <p className="mt-3 rounded-[14px] border border-[#FF453A]/30 bg-[#FF453A]/10 px-3.5 py-2.5 text-[13px] leading-relaxed text-[#F5F7FA]">
            {transfer.errorMessage}
          </p>
        )}
      </div>
    </section>
  );
}
