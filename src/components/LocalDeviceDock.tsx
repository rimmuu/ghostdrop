"use client";

import { useState, useRef, useEffect } from "react";
import { Check, Pencil, X } from "lucide-react";
import type { LocalDeviceProfile } from "@/lib/device";

interface LocalDeviceDockProps {
  profile: LocalDeviceProfile;
  peerCount: number;
  hidden?: boolean;
  onRename: (nextName: string) => void;
}

export function LocalDeviceDock({
  profile,
  peerCount,
  hidden = false,
  onRename,
}: LocalDeviceDockProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(profile.name);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) {
      setDraft(profile.name);
    }
  }, [profile.name, editing]);

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editing]);

  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== profile.name) {
      onRename(trimmed);
    } else {
      setDraft(profile.name);
    }
    setEditing(false);
  };

  return (
    <footer
      aria-hidden={hidden}
      className={`safe-bottom safe-x relative z-20 flex w-full flex-col items-center pt-2 text-center transition-opacity duration-200 ${
        hidden ? "pointer-events-none opacity-0" : "opacity-100"
      }`}
    >
      {/* Emitter Dot Anchor */}
      <div className="mb-2.5 flex h-11 w-11 items-center justify-center rounded-full border border-[#2E95FF]/35 bg-[#0066E6]/15 sm:mb-3">
        <span className="h-3.5 w-3.5 rounded-full bg-[#2E95FF] shadow-[0_0_16px_rgba(46,149,255,0.75)]" />
      </div>

      {/* Editable Device Name */}
      {editing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            commit();
          }}
          className="flex items-center gap-1.5"
        >
          <label htmlFor="device-name-input" className="sr-only">
            Your device name
          </label>
          <input
            id="device-name-input"
            ref={inputRef}
            type="text"
            value={draft}
            maxLength={36}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setDraft(profile.name);
                setEditing(false);
              }
            }}
            className="h-11 w-[200px] rounded-full border border-[#2E95FF] bg-[#0E1117] px-4 text-center text-[16px] font-medium text-[#F5F7FA] focus:outline-none sm:w-[230px]"
            placeholder="Device name"
          />
          <button
            type="submit"
            aria-label="Save device name"
            className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-full bg-[#0066E6] text-white transition-colors duration-150 hover:bg-[#0074FF]"
          >
            <Check className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Cancel renaming"
            onClick={() => {
              setDraft(profile.name);
              setEditing(false);
            }}
            className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-full border border-[#1F242D] bg-[#161B24] text-[#8E97A4] transition-colors duration-150 hover:text-[#F5F7FA]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setEditing(true)}
          aria-label={`Rename your device, currently ${profile.name}`}
          className="group inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-full px-3.5 transition-colors duration-150 hover:bg-[#0E1117]"
        >
          <span className="text-[16px] font-semibold tracking-[-0.015em] text-[#F5F7FA]">
            {profile.name}
          </span>
          <Pencil
            className="h-3.5 w-3.5 text-[#8E97A4] transition-colors duration-150 group-hover:text-[#2E95FF]"
            aria-hidden="true"
          />
        </button>
      )}

      <p className="mt-0.5 text-[13px] text-[#8E97A4]">
        You on {profile.os} {profile.browser}
      </p>
      <p className="mt-1 text-[12px] text-[#656E7B] sm:mt-1.5">
        {peerCount > 0
          ? "Tap a device or drop files anywhere to send"
          : "Direct encrypted transfers, zero cloud storage"}
      </p>

      <p className="mt-2.5 text-[11.5px] tracking-[-0.005em] text-[#757F8E] sm:mt-3">
        Designed &amp; engineered by{" "}
        <a
          href="https://github.com/rimmuu"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-block rounded-sm px-0.5 py-1 font-medium text-[#9BA4B2] transition-colors duration-150 hover:text-[#2E95FF] hover:underline hover:underline-offset-4"
        >
          rimmuu
        </a>
      </p>
    </footer>
  );
}
