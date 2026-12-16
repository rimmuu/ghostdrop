"use client";

import {
  File,
  FileArchive,
  FileText,
  Film,
  Image as ImageIcon,
  Music,
  ShieldCheck,
  AlertTriangle,
  Laptop,
  Monitor,
  Smartphone,
  Tablet,
} from "lucide-react";
import type { IncomingTransferOffer } from "@/lib/types";
import { classifyFileKind, formatBytes } from "@/lib/format";

interface IncomingOfferSheetProps {
  offer: IncomingTransferOffer;
  onAccept: (transferId: string) => void;
  onDecline: (transferId: string) => void;
}

function FileIcon({ mime, name }: { mime: string; name: string }) {
  const kind = classifyFileKind(mime, name);
  const cls = "h-4 w-4 shrink-0 text-[#2E95FF]";
  switch (kind) {
    case "image":
      return <ImageIcon className={cls} aria-hidden="true" />;
    case "video":
      return <Film className={cls} aria-hidden="true" />;
    case "audio":
      return <Music className={cls} aria-hidden="true" />;
    case "archive":
      return <FileArchive className={cls} aria-hidden="true" />;
    case "document":
      return <FileText className={cls} aria-hidden="true" />;
    default:
      return <File className={cls} aria-hidden="true" />;
  }
}

export function IncomingOfferSheet({
  offer,
  onAccept,
  onDecline,
}: IncomingOfferSheetProps) {
  const DeviceIcon =
    offer.fromPeer.formFactor === "phone"
      ? Smartphone
      : offer.fromPeer.formFactor === "tablet"
        ? Tablet
        : offer.fromPeer.formFactor === "laptop"
          ? Laptop
          : Monitor;

  const fileCountLabel =
    offer.files.length === 1
      ? "wants to send 1 file"
      : `wants to send ${offer.files.length} files`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="incoming-offer-title"
    >
      <div className="animate-sheet-enter flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-[26px] border-t border-[#1F242D] bg-[#0B0E14] sm:max-w-[420px] sm:rounded-[24px] sm:border">
        {/* Grab handle on mobile */}
        <div className="mx-auto mt-2.5 h-1 w-9 shrink-0 rounded-full bg-[#2C3442] sm:hidden" aria-hidden="true" />

        <div className="safe-sheet-bottom min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-4 sm:p-6">

        {/* Sender Identity */}
        <div className="flex items-start gap-3.5">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full border border-[#2C3442] bg-[#161B24] text-[#F5F7FA]">
            <DeviceIcon className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2
              id="incoming-offer-title"
              className="truncate text-[18px] font-semibold tracking-[-0.02em] text-[#F5F7FA]"
            >
              {offer.fromPeer.name}
            </h2>
            <p className="text-[14px] text-[#8E97A4]">
              {fileCountLabel} ({formatBytes(offer.totalBytes)})
            </p>
          </div>
        </div>

        {/* LAN Verification & Safety Code */}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {offer.lanVerified ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#30D158]/30 bg-[#30D158]/10 px-3 py-1 text-[12px] font-medium text-[#30D158]">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              Verified same Wi-Fi
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#FF9F0A]/30 bg-[#FF9F0A]/10 px-3 py-1 text-[12px] font-medium text-[#FF9F0A]">
              <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
              Shared network — confirm sender
            </span>
          )}

          {offer.safetyCode && (
            <span className="tabular-nums inline-flex items-center rounded-full border border-[#1F242D] bg-[#161B24] px-3 py-1 text-[12px] font-medium text-[#F5F7FA]">
              Safety code {offer.safetyCode}
            </span>
          )}
        </div>

        {/* File List */}
        <ul className="mt-4 max-h-[210px] divide-y divide-[#1A1F28] overflow-y-auto overscroll-contain rounded-[14px] bg-[#12161E]">
          {offer.files.map((file) => (
            <li
              key={file.id}
              className="flex items-center justify-between gap-3 px-3.5 py-2.5"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <FileIcon mime={file.type} name={file.name} />
                <span className="truncate text-[14px] font-medium text-[#F5F7FA]">
                  {file.name}
                </span>
              </div>
              <span className="tabular-nums shrink-0 text-[12px] text-[#8E97A4]">
                {formatBytes(file.size)}
              </span>
            </li>
          ))}
        </ul>

        {/* Actions */}
        <div className="mt-5 grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => onDecline(offer.transferId)}
            className="min-h-[48px] cursor-pointer rounded-full border border-[#2C3442] bg-[#161B24] px-4 text-[15px] font-semibold text-[#F5F7FA] transition-colors duration-150 hover:bg-[#1E2532] active:scale-[0.98]"
          >
            Decline
          </button>
          <button
            type="button"
            onClick={() => onAccept(offer.transferId)}
            className="min-h-[48px] cursor-pointer rounded-full bg-[#0066E6] px-4 text-[15px] font-semibold text-white transition-colors duration-150 hover:bg-[#0074FF] active:scale-[0.98]"
          >
            Accept
          </button>
        </div>
        </div>
      </div>
    </div>
  );
}
