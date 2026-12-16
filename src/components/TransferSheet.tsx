"use client";

import { useState } from "react";
import {
  Activity,
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  HardDrive,
  ShieldCheck,
  X,
} from "lucide-react";
import type { ActiveTransfer, TransferDiagnostics } from "@/lib/types";
import { formatBytes, formatDuration, formatEta, formatSpeed } from "@/lib/format";

interface TransferSheetProps {
  transfer: ActiveTransfer;
  onCancel: () => void;
  onDismiss: () => void;
}

function formatStorageEngine(engine: TransferDiagnostics["storageEngine"]): string {
  switch (engine) {
    case "opfs-sync":
      return "OPFS Sync Worker";
    case "opfs-writable":
      return "OPFS Stream";
    case "stream-slice":
      return "Read-ahead blocks";
    case "memory":
      return "Memory buffer";
  }
}

export function TransferSheet({
  transfer,
  onCancel,
  onDismiss,
}: TransferSheetProps) {
  const [showDiagnostics, setShowDiagnostics] = useState(false);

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

  const diag = transfer.diagnostics;

  return (
    <section
      aria-label="Active file transfer"
      aria-live="polite"
      className="animate-sheet-enter fixed inset-x-0 bottom-0 z-40 mx-auto w-full px-3 pb-3 sm:bottom-5 sm:max-w-[468px] sm:px-0"
    >
      <div className="safe-sheet-bottom max-h-[82dvh] overflow-y-auto overscroll-contain rounded-[24px] border border-[#1F242D] bg-[#0B0E14] p-4 shadow-[0_20px_60px_rgba(0,0,0,0.85)] sm:p-5">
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

        {/* Active Progress & Speed Metrics */}
        {!isFinished && (
          <div className="mt-4">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#161B24]">
              <div
                className="h-full rounded-full bg-[#2E95FF] transition-[width] duration-150 ease-out"
                style={{
                  width: `${Math.max(progress, transfer.status === "transferring" ? 2 : 0)}%`,
                }}
              />
            </div>

            <div className="tabular-nums mt-2 flex items-center justify-between gap-2 text-[12px] text-[#8E97A4]">
              <span className="truncate">
                {transfer.status === "transferring"
                  ? `${progress}% (${formatBytes(transfer.transferredBytes)} of ${formatBytes(transfer.totalBytes)})`
                  : transfer.status === "waiting-accept"
                    ? "Awaiting confirmation on recipient device"
                    : transfer.status === "verifying"
                      ? "Checking SHA-256 checksum"
                      : "Negotiating encrypted direct channel"}
              </span>
              {transfer.status === "transferring" && (
                <span className="shrink-0 font-semibold text-[#F5F7FA]">
                  {formatSpeed(transfer.bytesPerSecond)}
                </span>
              )}
            </div>

            {transfer.status === "transferring" && (
              <div className="tabular-nums mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[12px] text-[#757F8E]">
                <span>{formatEta(transfer.etaSeconds)}</span>
                <div className="flex items-center gap-3">
                  <span>Avg {formatSpeed(transfer.averageBytesPerSecond)}</span>
                  <span>Peak {formatSpeed(transfer.peakBytesPerSecond)}</span>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Per-file SHA-256 Verified Summary + Average/Peak Speed */}
        {transfer.status === "completed" && (
          <div className="mt-3 space-y-2">
            <div className="flex items-center justify-between rounded-[14px] border border-[#30D158]/25 bg-[#30D158]/8 px-3.5 py-2.5 text-[13px] text-[#30D158]">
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

            {transfer.averageBytesPerSecond > 0 && (
              <div className="tabular-nums flex flex-wrap items-center justify-between gap-2 px-1 text-[12px] text-[#8E97A4]">
                <span>Average {formatSpeed(transfer.averageBytesPerSecond)}</span>
                <span>Peak {formatSpeed(transfer.peakBytesPerSecond)}</span>
                <span>{formatDuration(transfer.elapsedMs)}</span>
              </div>
            )}
          </div>
        )}

        {/* Clear Honest Error Message */}
        {transfer.status === "error" && transfer.errorMessage && (
          <p className="mt-3 rounded-[14px] border border-[#FF453A]/30 bg-[#FF453A]/10 px-3.5 py-2.5 text-[13px] leading-relaxed text-[#F5F7FA]">
            {transfer.errorMessage}
          </p>
        )}

        {/* Collapsible Connection & Performance Diagnostics */}
        {diag && (
          <div className="mt-2.5 border-t border-[#1F242D]/80 pt-2">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setShowDiagnostics((v) => !v)}
                aria-expanded={showDiagnostics}
                className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 text-[12px] font-medium text-[#8E97A4] transition-colors duration-150 hover:text-[#F5F7FA]"
              >
                <Activity className="h-3.5 w-3.5 text-[#2E95FF]" aria-hidden="true" />
                <span>Diagnostics</span>
                {showDiagnostics ? (
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>

              <div className="tabular-nums flex items-center gap-2.5 text-[11.5px] text-[#757F8E]">
                {(transfer.storageMode === "opfs-sync" ||
                  transfer.storageMode === "opfs-writable") && (
                  <span className="inline-flex items-center gap-1">
                    <HardDrive className="h-3 w-3" aria-hidden="true" />
                    Disk stream
                  </span>
                )}
                {transfer.safetyCode && <span>Code {transfer.safetyCode}</span>}
              </div>
            </div>

            {showDiagnostics && (
              <dl className="tabular-nums mt-2 grid grid-cols-2 gap-x-4 gap-y-2 rounded-[14px] bg-[#12161E] p-3 text-[11.5px]">
                <div className="col-span-2">
                  <dt className="text-[#757F8E]">Transport profile</dt>
                  <dd className="mt-0.5 font-medium text-[#F5F7FA]">
                    {diag.profileLabel}
                    {transfer.direction === "sending" && diag.receiverMeasuredBps
                      ? ` (peer recv ${formatSpeed(diag.receiverMeasuredBps)})`
                      : ""}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#757F8E]">ICE path</dt>
                  <dd className="mt-0.5 font-medium text-[#F5F7FA]">{diag.icePath}</dd>
                </div>
                <div>
                  <dt className="text-[#757F8E]">Transport &amp; RTT</dt>
                  <dd className="mt-0.5 font-medium text-[#F5F7FA]">
                    {diag.protocol}
                    {diag.rttMs !== null ? ` (${diag.rttMs} ms)` : ""}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#757F8E]">Data channels</dt>
                  <dd className="mt-0.5 font-medium text-[#F5F7FA]">
                    {diag.dataChannelCount} {diag.unorderedData ? "unordered" : "ordered"} + ctrl
                  </dd>
                </div>
                <div>
                  <dt className="text-[#757F8E]">
                    {transfer.direction === "sending" ? "Send chunk" : "Recv chunk"}
                  </dt>
                  <dd className="mt-0.5 font-medium text-[#F5F7FA]">
                    {formatBytes(diag.activeChunkBytes)}
                    {diag.sctpMaxMessageBytes
                      ? ` / ${formatBytes(diag.sctpMaxMessageBytes)} max`
                      : ""}
                  </dd>
                </div>
                {transfer.direction === "sending" ? (
                  <div>
                    <dt className="text-[#757F8E]">Send buffer</dt>
                    <dd className="mt-0.5 font-medium text-[#F5F7FA]">
                      {formatBytes(diag.highWatermarkBytes)} ({diag.backpressurePauses} waits
                      {diag.avgBackpressureWaitMs > 0
                        ? `, ${diag.avgBackpressureWaitMs} ms avg`
                        : ""}
                      )
                    </dd>
                  </div>
                ) : (
                  <div>
                    <dt className="text-[#757F8E]">Sender buffer</dt>
                    <dd className="mt-0.5 font-medium text-[#F5F7FA]">
                      {diag.senderHighWatermarkBytes !== undefined
                        ? `${formatBytes(diag.senderHighWatermarkBytes)} (${diag.senderBackpressurePauses ?? 0} waits)`
                        : "Syncing with sender"}
                    </dd>
                  </div>
                )}
                <div>
                  <dt className="text-[#757F8E]">SHA-256 engine</dt>
                  <dd className="mt-0.5 font-medium text-[#F5F7FA]">
                    {diag.hashEngine === "web-worker" ? "Web Worker" : "Main thread"}
                  </dd>
                </div>
                <div className="col-span-2">
                  <dt className="text-[#757F8E]">I/O pipeline</dt>
                  <dd className="mt-0.5 font-medium text-[#F5F7FA]">
                    {formatStorageEngine(diag.storageEngine)}
                    {transfer.direction === "receiving" &&
                      ` (${diag.receiverFlushes} flushes, peak queue ${diag.receiverPeakQueueDepth}${
                        diag.outOfOrderChunks > 0
                          ? `, ${diag.outOfOrderChunks} reordered`
                          : ""
                      })`}
                  </dd>
                </div>
              </dl>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
