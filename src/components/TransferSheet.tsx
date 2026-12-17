"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  File,
  FileArchive,
  FileText,
  Film,
  FolderDown,
  HardDrive,
  Image as ImageIcon,
  Images,
  Music,
  Play,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import type {
  ActiveTransfer,
  ConnectionStrategy,
  ReceivedFileRecord,
  TransferDiagnostics,
} from "@/lib/types";
import { formatBytes, formatDuration, formatEta, formatSpeed } from "@/lib/format";
import {
  detectBatchSaveCapabilities,
  downloadBatchAsZip,
  saveBatchToFiles,
  saveBatchToPhotosViaShare,
  type BatchSaveOutcome,
  type BatchSaveProgress,
} from "@/lib/batchSave";
import { triggerBrowserDownload } from "@/lib/storage";

interface TransferSheetProps {
  transfer: ActiveTransfer;
  isIOS: boolean;
  isSafari: boolean;
  onCancel: () => void;
  onDismiss: () => void;
  onRetry: () => void;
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

function formatConnectionStrategy(strategy?: ConnectionStrategy): string {
  switch (strategy) {
    case "reused-local":
      return "Reused verified local link";
    case "fresh-host-only":
      return "Fresh host-only LAN";
    case "fresh-stun-direct":
      return "STUN direct";
    default:
      return "Direct P2P";
  }
}

function MediaThumbnail({ record }: { record: ReceivedFileRecord }) {
  if (record.thumbnailUrl) {
    return (
      <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-[10px] bg-[#161B24]">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={record.thumbnailUrl}
          alt=""
          className="h-full w-full object-cover"
          loading="lazy"
        />
        {record.mediaKind === "video" && (
          <span className="absolute right-0.5 bottom-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/75 text-white">
            <Play className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
          </span>
        )}
      </div>
    );
  }

  const iconCls = "h-4 w-4 text-[#2E95FF]";
  const IconEl =
    record.mediaKind === "image" ? (
      <ImageIcon className={iconCls} aria-hidden="true" />
    ) : record.mediaKind === "video" ? (
      <Film className={iconCls} aria-hidden="true" />
    ) : record.mediaKind === "audio" ? (
      <Music className={iconCls} aria-hidden="true" />
    ) : record.mediaKind === "archive" ? (
      <FileArchive className={iconCls} aria-hidden="true" />
    ) : record.mediaKind === "document" ? (
      <FileText className={iconCls} aria-hidden="true" />
    ) : (
      <File className={iconCls} aria-hidden="true" />
    );

  return (
    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-[#161B24]">
      {IconEl}
    </div>
  );
}

export function TransferSheet({
  transfer,
  isIOS,
  isSafari,
  onCancel,
  onDismiss,
  onRetry,
}: TransferSheetProps) {
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [saveProgress, setSaveProgress] = useState<BatchSaveProgress | null>(null);
  const [saveOutcome, setSaveOutcome] = useState<BatchSaveOutcome | null>(null);
  const [knownFileIds, setKnownFileIds] = useState<Set<string>>(new Set());

  const receivedFiles = useMemo(
    () => transfer.receivedFiles ?? [],
    [transfer.receivedFiles]
  );

  // Reset batch selection cleanly when a new transfer starts
  useEffect(() => {
    setSelectedIds(new Set());
    setKnownFileIds(new Set());
    setSaveProgress(null);
    setSaveOutcome(null);
  }, [transfer.transferId]);

  // Auto-select newly verified received files by default
  useEffect(() => {
    if (receivedFiles.length === 0) return;
    let changed = false;
    const nextKnown = new Set(knownFileIds);
    const nextSelected = new Set(selectedIds);
    for (const r of receivedFiles) {
      if (!nextKnown.has(r.id)) {
        nextKnown.add(r.id);
        nextSelected.add(r.id);
        changed = true;
      }
    }
    if (changed) {
      setKnownFileIds(nextKnown);
      setSelectedIds(nextSelected);
    }
  }, [receivedFiles, knownFileIds, selectedIds]);

  const selectedRecords = useMemo(
    () => receivedFiles.filter((r) => selectedIds.has(r.id)),
    [receivedFiles, selectedIds]
  );

  const capabilities = useMemo(
    () => detectBatchSaveCapabilities(selectedRecords, isIOS),
    [selectedRecords, isIOS]
  );

  const isFinished =
    transfer.status === "completed" ||
    transfer.status === "declined" ||
    transfer.status === "cancelled" ||
    transfer.status === "error";

  const showBatchSave =
    transfer.direction === "receiving" &&
    transfer.status === "completed" &&
    receivedFiles.length > 0;

  const isBusySaving = saveProgress !== null;
  const allSelected =
    receivedFiles.length > 0 && selectedRecords.length === receivedFiles.length;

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
          : `Received from ${transfer.peerName}`;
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

  const toggleSelectFile = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(receivedFiles.map((r) => r.id)));
    }
  };

  // CRITICAL for iOS Safari: invoke navigator.share() synchronously inside click handler
  const handleSavePhotos = () => {
    if (isBusySaving || selectedRecords.length === 0) return;
    setSaveOutcome(null);
    const promise = saveBatchToPhotosViaShare(selectedRecords);
    void promise.then((outcome) => {
      setSaveOutcome(outcome);
    });
  };

  const handleSaveFiles = () => {
    if (isBusySaving || selectedRecords.length === 0) return;
    setSaveOutcome(null);
    const promise = saveBatchToFiles(selectedRecords, {
      isIOS,
      isSafari,
      onProgress: (p) => setSaveProgress(p),
    });
    void promise.then((outcome) => {
      setSaveProgress(null);
      setSaveOutcome(outcome);
    });
  };

  const handleDownloadZip = async () => {
    if (isBusySaving || selectedRecords.length === 0) return;
    setSaveOutcome(null);
    setSaveProgress({ action: "zip", label: "Preparing ZIP archive", percent: 2 });
    const outcome = await downloadBatchAsZip(selectedRecords, (p) => setSaveProgress(p));
    setSaveProgress(null);
    setSaveOutcome(outcome);
  };

  const handleSingleDownload = (record: ReceivedFileRecord) => {
    triggerBrowserDownload(record.file, record.name);
    setSaveOutcome({
      status: "saved",
      message: `Downloading ${record.name}`,
    });
  };

  const photosLabel =
    allSelected && capabilities.eligibleMediaCount === receivedFiles.length
      ? "Save All to Photos"
      : `Save ${capabilities.eligibleMediaCount} to Photos`;

  const filesLabel = allSelected
    ? "Save All to Files"
    : `Save ${selectedRecords.length} to Files`;

  const zipLabel = allSelected
    ? "Download All as ZIP"
    : `Download ${selectedRecords.length} as ZIP`;

  return (
    <section
      aria-label="Active file transfer"
      aria-live="polite"
      className="animate-sheet-enter fixed inset-x-0 bottom-0 z-40 mx-auto w-full px-3 pb-3 sm:bottom-5 sm:max-w-[488px] sm:px-0"
    >
      <div className="safe-sheet-bottom max-h-[84dvh] overflow-y-auto overscroll-contain rounded-[24px] border border-[#1F242D] bg-[#0B0E14] p-4 shadow-[0_20px_60px_rgba(0,0,0,0.85)] sm:p-5">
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
              className="-mr-1.5 flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#8E97A4] transition-colors duration-150 hover:bg-[#161B24] hover:text-[#F5F7FA]"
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
                      : diag?.connectionStrategy === "reused-local"
                        ? "Opening verified local link"
                        : diag?.connectionStrategy === "fresh-host-only"
                          ? "Connecting over local Wi-Fi"
                          : "Negotiating direct peer channel"}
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

        {/* Completed Summary */}
        {transfer.status === "completed" && (
          <div className="mt-3 space-y-3">
            <div className="flex items-center justify-between rounded-[14px] border border-[#30D158]/25 bg-[#30D158]/8 px-3.5 py-2.5 text-[13px] text-[#30D158]">
              <span className="inline-flex items-center gap-2 font-medium">
                <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                SHA-256 integrity verified
              </span>
              {!showBatchSave && (
                <button
                  type="button"
                  onClick={onDismiss}
                  className="cursor-pointer font-semibold text-[#F5F7FA] hover:underline"
                >
                  Done
                </button>
              )}
            </div>

            {transfer.averageBytesPerSecond > 0 && (
              <div className="tabular-nums flex flex-wrap items-center justify-between gap-2 px-1 text-[12px] text-[#8E97A4]">
                <span>Average {formatSpeed(transfer.averageBytesPerSecond)}</span>
                <span>Peak {formatSpeed(transfer.peakBytesPerSecond)}</span>
                <span>{formatDuration(transfer.elapsedMs)}</span>
              </div>
            )}

            {/* Universal Batch Save Tray (Receiver) */}
            {showBatchSave && (
              <div className="space-y-2.5 pt-0.5">
                {/* Selection Header */}
                <div className="flex items-center justify-between gap-2 px-0.5 text-[12.5px]">
                  <span className="tabular-nums text-[#8E97A4]">
                    {selectedRecords.length} of {receivedFiles.length} selected (
                    {formatBytes(capabilities.totalSelectedBytes)})
                  </span>
                  {receivedFiles.length > 1 && (
                    <button
                      type="button"
                      onClick={toggleSelectAll}
                      className="min-h-[34px] cursor-pointer px-1.5 font-medium text-[#2E95FF] transition-colors hover:text-[#66B2FF]"
                    >
                      {allSelected ? "Deselect all" : "Select all"}
                    </button>
                  )}
                </div>

                {/* Received File List with Thumbnails & Checkboxes */}
                <ul className="max-h-[212px] divide-y divide-[#1A1F28] overflow-y-auto overscroll-contain rounded-[14px] bg-[#12161E]">
                  {receivedFiles.map((record) => {
                    const checked = selectedIds.has(record.id);
                    return (
                      <li
                        key={record.id}
                        className="flex min-h-[54px] items-center gap-2.5 px-3 py-2"
                      >
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          aria-label={`Select ${record.name}`}
                          onClick={() => toggleSelectFile(record.id)}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
                        >
                          <span
                            className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition-colors duration-150 ${
                              checked
                                ? "border-[#0066E6] bg-[#0066E6] text-white"
                                : "border-[#343E4F] bg-transparent text-transparent"
                            }`}
                          >
                            <Check className="h-3 w-3" strokeWidth={3} aria-hidden="true" />
                          </span>
                          <MediaThumbnail record={record} />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[13.5px] font-medium text-[#F5F7FA]">
                              {record.name}
                            </p>
                            <p className="tabular-nums text-[11.5px] text-[#8E97A4]">
                              {formatBytes(record.size)}
                              {record.autoDownloaded ? " · Downloaded" : ""}
                            </p>
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() => handleSingleDownload(record)}
                          aria-label={`Download ${record.name}`}
                          className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#8E97A4] transition-colors hover:bg-[#1A2130] hover:text-[#F5F7FA]"
                        >
                          <Download className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </li>
                    );
                  })}
                </ul>

                {/* Live Save / ZIP Progress */}
                {saveProgress && (
                  <div className="rounded-[12px] bg-[#12161E] px-3 py-2.5">
                    <div className="tabular-nums flex items-center justify-between gap-2 text-[12px]">
                      <span className="truncate text-[#F5F7FA]">{saveProgress.label}</span>
                      <span className="shrink-0 font-semibold text-[#2E95FF]">
                        {saveProgress.percent}%
                      </span>
                    </div>
                    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[#1F242D]">
                      <div
                        className="h-full rounded-full bg-[#2E95FF] transition-[width] duration-150"
                        style={{ width: `${Math.max(4, saveProgress.percent)}%` }}
                      />
                    </div>
                  </div>
                )}

                {/* Honest Save Status / Error Feedback */}
                {saveOutcome && (
                  <p
                    className={`rounded-[12px] px-3 py-2 text-[12px] leading-relaxed ${
                      saveOutcome.status === "error"
                        ? "bg-[#FF453A]/12 text-[#FF9B95]"
                        : saveOutcome.status === "unsupported"
                          ? "bg-[#FF9F0A]/12 text-[#FFD080]"
                          : "bg-[#12161E] text-[#C7D0DC]"
                    }`}
                  >
                    {saveOutcome.message}
                  </p>
                )}

                {capabilities.largeMobileShareWarning && capabilities.canShareMediaToPhotos && (
                  <p className="px-1 text-[11.5px] text-[#8E97A4]">
                    Large batch on iOS: if the share sheet fails, use Download as ZIP or save in
                    smaller selections.
                  </p>
                )}

                {/* Batch Action Buttons */}
                <div className="space-y-2 pt-0.5">
                  {capabilities.canShareMediaToPhotos && capabilities.eligibleMediaCount > 0 ? (
                    <>
                      <button
                        type="button"
                        disabled={isBusySaving || selectedRecords.length === 0}
                        onClick={handleSavePhotos}
                        className="inline-flex min-h-[44px] w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-[#0066E6] px-4 text-[14px] font-semibold text-white transition-colors duration-150 hover:bg-[#0074FF] active:scale-[0.98] disabled:opacity-45"
                      >
                        <Images className="h-4 w-4" aria-hidden="true" />
                        <span>{photosLabel}</span>
                      </button>
                      <p className="px-1 text-center text-[11.5px] text-[#757F8E]">
                        Opens your system share sheet — tap Save Images or Save Video
                      </p>
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          disabled={isBusySaving || selectedRecords.length === 0}
                          onClick={handleSaveFiles}
                          className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-full bg-[#161B24] px-3 text-[13px] font-medium text-[#F5F7FA] transition-colors duration-150 hover:bg-[#1E2532] disabled:opacity-45"
                        >
                          <FolderDown className="h-3.5 w-3.5 text-[#2E95FF]" aria-hidden="true" />
                          <span className="truncate">{filesLabel}</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusySaving || selectedRecords.length === 0}
                          onClick={() => void handleDownloadZip()}
                          className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-full bg-[#161B24] px-3 text-[13px] font-medium text-[#F5F7FA] transition-colors duration-150 hover:bg-[#1E2532] disabled:opacity-45"
                        >
                          <FileArchive className="h-3.5 w-3.5 text-[#2E95FF]" aria-hidden="true" />
                          <span className="truncate">{zipLabel}</span>
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <button
                          type="button"
                          disabled={isBusySaving || selectedRecords.length === 0}
                          onClick={handleSaveFiles}
                          className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-full bg-[#0066E6] px-4 text-[13.5px] font-semibold text-white transition-colors duration-150 hover:bg-[#0074FF] active:scale-[0.98] disabled:opacity-45"
                        >
                          <FolderDown className="h-4 w-4" aria-hidden="true" />
                          <span className="truncate">{filesLabel}</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusySaving || selectedRecords.length === 0}
                          onClick={() => void handleDownloadZip()}
                          className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-full bg-[#161B24] px-4 text-[13.5px] font-medium text-[#F5F7FA] transition-colors duration-150 hover:bg-[#1E2532] disabled:opacity-45"
                        >
                          <FileArchive className="h-4 w-4 text-[#2E95FF]" aria-hidden="true" />
                          <span className="truncate">{zipLabel}</span>
                        </button>
                      </div>
                      {capabilities.eligibleMediaCount > 0 && (
                        <p className="px-1 text-center text-[11.5px] text-[#757F8E]">
                          Direct Photos save requires mobile share sheet support — save to Files or
                          download as ZIP.
                        </p>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Clear Honest Error Message + 1-Tap Retry */}
        {transfer.status === "error" && transfer.errorMessage && (
          <div className="mt-3 space-y-2.5">
            <p className="rounded-[14px] border border-[#FF453A]/30 bg-[#FF453A]/10 px-3.5 py-2.5 text-[13px] leading-relaxed text-[#F5F7FA]">
              {transfer.errorMessage}
            </p>
            {transfer.canRetry && (
              <button
                type="button"
                onClick={onRetry}
                className="inline-flex min-h-[44px] w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-[#0066E6] px-4 text-[14px] font-semibold text-white transition-colors duration-150 hover:bg-[#0074FF] active:scale-[0.98]"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                <span>Retry transfer</span>
              </button>
            )}
          </div>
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
                <div className="col-span-2">
                  <dt className="text-[#757F8E]">Connection path</dt>
                  <dd className="mt-0.5 font-medium text-[#F5F7FA]">
                    {formatConnectionStrategy(diag.connectionStrategy)}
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
