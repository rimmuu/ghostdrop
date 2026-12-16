"use client";

import { useState } from "react";
import {
  Activity,
  Check,
  Copy,
  Cpu,
  Gauge,
  HardDrive,
  Play,
  Square,
  X,
} from "lucide-react";
import {
  formatBenchmarkReport,
  type BenchmarkRunState,
  type LocalBenchmarkCaseResult,
} from "@/lib/benchmark";
import { formatBytes, formatSpeed } from "@/lib/format";
import type { PeerDevice } from "@/lib/types";

interface BenchmarkModalProps {
  state: BenchmarkRunState;
  peers: PeerDevice[];
  localDeviceLabel: string;
  onRunLocalOnly: () => void;
  onRunPeerBenchmark: (peer: PeerDevice) => void;
  onCancel: () => void;
  onClose: () => void;
}

function LocalResultsList({
  title,
  results,
}: {
  title: string;
  results: LocalBenchmarkCaseResult[];
}) {
  if (results.length === 0) return null;
  return (
    <div className="space-y-2">
      <h3 className="text-[12px] font-semibold text-[#8E97A4]">{title}</h3>
      <ul className="space-y-1.5">
        {results.map((r) => (
          <li
            key={r.id}
            className="tabular-nums flex items-center justify-between gap-3 rounded-[12px] border border-[#1F242D] bg-[#141922] px-3 py-2 text-[12px]"
          >
            <div className="flex min-w-0 items-center gap-2">
              {r.category === "hash" ? (
                <Cpu className="h-3.5 w-3.5 shrink-0 text-[#2E95FF]" aria-hidden="true" />
              ) : (
                <HardDrive className="h-3.5 w-3.5 shrink-0 text-[#30D158]" aria-hidden="true" />
              )}
              <span className="truncate text-[#F5F7FA]">{r.label}</span>
            </div>
            <div className="shrink-0 text-right">
              {r.status === "ok" ? (
                <>
                  <div className="font-semibold text-[#F5F7FA]">
                    {formatSpeed(r.throughputBps)}
                  </div>
                  <div className="text-[11px] text-[#757F8E]">
                    {Math.round(r.durationMs)} ms ({r.opsCount} ops)
                  </div>
                </>
              ) : (
                <span className="text-[#FF9F0A]">{r.note || r.status}</span>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function BenchmarkModal({
  state,
  peers,
  localDeviceLabel,
  onRunLocalOnly,
  onRunPeerBenchmark,
  onCancel,
  onClose,
}: BenchmarkModalProps) {
  const [selectedPeerId, setSelectedPeerId] = useState<string>(peers[0]?.id ?? "");
  const [copied, setCopied] = useState(false);

  const activePeer =
    peers.find((p) => p.id === selectedPeerId) ?? peers[0] ?? null;

  const isRunning =
    state.phase === "local-running" ||
    state.phase === "connecting" ||
    state.phase === "waiting-accept" ||
    state.phase === "running-webrtc" ||
    state.phase === "running-remote-local";

  const hasResults =
    state.webrtcResults.length > 0 ||
    state.localResults.length > 0 ||
    state.remoteLocalResults.length > 0;

  const progressPct =
    state.totalSteps > 0
      ? Math.min(100, Math.round((state.completedSteps / state.totalSteps) * 100))
      : 0;

  const handleCopy = async () => {
    const text = formatBenchmarkReport(state, localDeviceLabel);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback textarea copy for older iOS Safari contexts
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 sm:items-center sm:px-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="benchmark-modal-title"
      onClick={() => {
        if (!isRunning) onClose();
      }}
    >
      <div
        className="animate-sheet-enter safe-bottom flex max-h-[88dvh] w-full flex-col rounded-t-[28px] border border-[#1F242D] bg-[#0E1117] px-5 pt-5 sm:max-w-[600px] sm:rounded-[24px] sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-full border border-[#2E95FF]/35 bg-[#0066E6]/15 text-[#2E95FF]">
              <Gauge className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h2
                id="benchmark-modal-title"
                className="text-[17px] font-semibold tracking-[-0.02em] text-[#F5F7FA]"
              >
                Advanced diagnostics &amp; benchmark
              </h2>
              <p className="text-[12px] text-[#8E97A4]">
                Isolates raw WebRTC, channel mode, chunk/buffer size, SHA-256, and OPFS
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close benchmark modal"
            className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#8E97A4] transition-colors duration-150 hover:bg-[#161B24] hover:text-[#F5F7FA]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Controls */}
        <div className="mt-4 space-y-2.5">
          {peers.length > 0 && !isRunning && (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <label htmlFor="benchmark-peer-select" className="sr-only">
                Target peer for WebRTC benchmark
              </label>
              <select
                id="benchmark-peer-select"
                value={activePeer?.id ?? ""}
                onChange={(e) => setSelectedPeerId(e.target.value)}
                className="min-h-[44px] flex-1 rounded-full border border-[#2C3442] bg-[#161B24] px-4 text-[14px] font-medium text-[#F5F7FA]"
              >
                {peers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.os} {p.browser})
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!activePeer}
                onClick={() => activePeer && onRunPeerBenchmark(activePeer)}
                className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-full bg-[#0066E6] px-5 text-[14px] font-semibold text-white transition-colors duration-150 hover:bg-[#0074FF] disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Run P2P benchmark</span>
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {!isRunning ? (
              <button
                type="button"
                onClick={onRunLocalOnly}
                className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-full border border-[#2C3442] bg-[#161B24] px-4 text-[13px] font-medium text-[#F5F7FA] transition-colors duration-150 hover:bg-[#1E2532]"
              >
                <Activity className="h-3.5 w-3.5 text-[#2E95FF]" aria-hidden="true" />
                <span>Run local SHA-256 &amp; OPFS only</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onCancel}
                className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-full border border-[#FF453A]/40 bg-[#FF453A]/15 px-4 text-[13px] font-semibold text-[#FF453A] transition-colors duration-150 hover:bg-[#FF453A]/25"
              >
                <Square className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Stop benchmark</span>
              </button>
            )}

            {hasResults && (
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-full border border-[#2C3442] bg-[#161B24] px-4 text-[13px] font-medium text-[#F5F7FA] transition-colors duration-150 hover:bg-[#1E2532]"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[#30D158]" aria-hidden="true" />
                    <span className="text-[#30D158]">Copied report</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5 text-[#8E97A4]" aria-hidden="true" />
                    <span>Copy full report</span>
                  </>
                )}
              </button>
            )}
          </div>

          {peers.length === 0 && !isRunning && (
            <p className="text-[12px] text-[#757F8E]">
              Open GhostDrop on a second device on this Wi-Fi to run the peer-to-peer WebRTC
              matrix.
            </p>
          )}
        </div>

        {/* Progress Bar */}
        {(isRunning || state.phase === "error" || state.phase === "declined") && (
          <div className="mt-3 rounded-[14px] border border-[#1F242D] bg-[#141922] p-3">
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <span className="truncate font-medium text-[#F5F7FA]">
                {state.currentStepLabel}
              </span>
              {isRunning && (
                <span className="tabular-nums shrink-0 text-[#2E95FF]">{progressPct}%</span>
              )}
            </div>
            {isRunning && (
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#1F242D]">
                <div
                  className="h-full rounded-full bg-[#2E95FF] transition-[width] duration-200"
                  style={{ width: `${Math.max(4, progressPct)}%` }}
                />
              </div>
            )}
            {state.errorMessage && (
              <p className="mt-1.5 text-[12px] text-[#FF453A]">{state.errorMessage}</p>
            )}
          </div>
        )}

        {/* Results Scroll Area */}
        <div className="mt-4 flex-1 space-y-4 overflow-y-auto pr-1">
          {state.connectionMeta && (
            <div className="tabular-nums flex flex-wrap gap-x-4 gap-y-1 rounded-[12px] border border-[#1F242D] bg-[#141922] px-3 py-2 text-[11.5px] text-[#8E97A4]">
              <span>
                ICE <strong className="text-[#F5F7FA]">{state.connectionMeta.icePath}</strong>
              </span>
              <span>
                Proto <strong className="text-[#F5F7FA]">{state.connectionMeta.protocol}</strong>
              </span>
              <span>
                SCTP max{" "}
                <strong className="text-[#F5F7FA]">
                  {state.connectionMeta.sctpMaxMessageBytes
                    ? formatBytes(state.connectionMeta.sctpMaxMessageBytes)
                    : "N/A"}
                </strong>
              </span>
              {state.connectionMeta.initialRttMs !== null && (
                <span>
                  Base RTT{" "}
                  <strong className="text-[#F5F7FA]">
                    {state.connectionMeta.initialRttMs} ms
                  </strong>
                </span>
              )}
            </div>
          )}

          {state.webrtcResults.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-[12px] font-semibold text-[#8E97A4]">
                Raw WebRTC matrix (synthetic memory only — zero disk, zero SHA-256)
              </h3>
              <ul className="space-y-1.5">
                {state.webrtcResults.map((r) => (
                  <li
                    key={r.id}
                    className="tabular-nums rounded-[12px] border border-[#1F242D] bg-[#141922] px-3 py-2.5 text-[12px]"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-medium text-[#F5F7FA]">{r.label}</span>
                      {r.status === "ok" ? (
                        <span className="shrink-0 font-semibold text-[#2E95FF]">
                          {formatSpeed(r.receiverWireBps)}
                        </span>
                      ) : (
                        <span className="shrink-0 text-[#FF453A]">Error</span>
                      )}
                    </div>
                    {r.status === "ok" ? (
                      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-[#8E97A4]">
                        <span>Drain {formatSpeed(r.senderDrainBps)}</span>
                        <span>Sent {formatBytes(r.bytesSent)}</span>
                        <span>
                          RTT{" "}
                          {r.rttAvgMs !== null
                            ? `${r.rttMinMs}/${r.rttAvgMs}/${r.rttMaxMs} ms`
                            : "N/A"}
                        </span>
                        <span>
                          BP {r.backpressureWaits} waits ({r.totalBackpressureMs} ms)
                        </span>
                        {r.wireOverheadPct !== null && (
                          <span>Overhead {r.wireOverheadPct}%</span>
                        )}
                        {r.retransmitsDelta !== null && <span>Retx {r.retransmitsDelta}</span>}
                      </div>
                    ) : (
                      <p className="mt-1 text-[11px] text-[#FF453A]">{r.error}</p>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <LocalResultsList
            title={`Local SHA-256 & OPFS (${localDeviceLabel})`}
            results={state.localResults}
          />

          <LocalResultsList
            title={`Receiver SHA-256 & OPFS (${state.peerName || "Peer"})`}
            results={state.remoteLocalResults}
          />
        </div>
      </div>
    </div>
  );
}
