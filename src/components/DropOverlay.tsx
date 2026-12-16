"use client";

import { Upload } from "lucide-react";

interface DropOverlayProps {
  visible: boolean;
  peerCount: number;
}

export function DropOverlay({ visible, peerCount }: DropOverlayProps) {
  if (!visible) return null;

  return (
    <div
      className="pointer-events-none fixed inset-0 z-30 flex items-center justify-center bg-black/55 p-6"
      aria-hidden="true"
    >
      <div className="flex flex-col items-center rounded-[28px] border border-dashed border-[#2E95FF] bg-[#0E1117]/95 px-8 py-6 text-center">
        <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#0066E6]/20 text-[#2E95FF]">
          <Upload className="h-6 w-6" />
        </div>
        <p className="mt-3 text-[16px] font-semibold text-[#F5F7FA]">
          {peerCount === 1
            ? "Drop to send to nearby device"
            : peerCount > 1
              ? "Drop onto a device orb to send"
              : "No nearby devices ready yet"}
        </p>
      </div>
    </div>
  );
}
