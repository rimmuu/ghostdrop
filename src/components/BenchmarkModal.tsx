"use client";

import { useState } from "react";
import {
  Activity,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Cpu,
  Gauge,
  HardDrive,
  Play,
  RefreshCw,
  Square,
  X,
} from "lucide-react";
import {
  formatBenchmarkReport,
  type BenchmarkRunState,
  type LocalBenchmarkCaseResult,
} from "@/lib/benchmark";
import { formatBytes, formatSpeed } from "@/lib/format";
import type {
  BridgeKind,
  NetworkDiscoveryDiagnostics,
  PeerDevice,
  ProbeDiagnosis,
  TransportProfile,
} from "@/lib/types";

interface BenchmarkModalProps {
  state: BenchmarkRunState;
  peers: PeerDevice[];
  allPeers: PeerDevice[];
  localDeviceLabel: string;
  transportProfile: TransportProfile;
  strictLanOnly: boolean;
  networkDiagnostics: NetworkDiscoveryDiagnostics;
  isIOS: boolean;
  isSafari: boolean;
  onRetryDiscovery: () => void;
  onRunLocalOnly: () => void;
  onRunPeerBenchmark: (peer: PeerDevice) => void;
  onCancel: () => void;
  onClose: () => void;
}

function formatBridgeLabel(kind: BridgeKind): string {
  switch (kind) {
    case "v6-56":
      return "IPv6 /56 hotspot";
    case "v4-dualstack":
      return "IPv4 dual-stack";
    case "v6-dualstack":
      return "IPv6 /64 dual-stack";
    default:
      return "Primary";
  }
}

function formatProbeDiagnosis(diagnosis?: ProbeDiagnosis): string {
  switch (diagnosis) {
    case "verified-local":
      return "Verified local";
    case "nat-direct":
      return "NAT direct (mDNS blocked)";
    case "no-local-candidates":
      return "No local candidates (check Local Network permission)";
    case "isolated":
      return "Blocked (hotspot isolation or firewall)";
    case "timeout":
      return "Local probe timed out";
    case "verifying":
    default:
      return "Checking local path";
  }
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
      <ul className="divide-y divide-[#1A1F28] overflow-hidden rounded-[14px] bg-[#12161E]">
        {results.map((r) => (
          <li
            key={r.id}
            className="tabular-nums flex items-center justify-between gap-3 px-3.5 py-2.5 text-[12.5px]"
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
  allPeers,
  localDeviceLabel,
  transportProfile,
  strictLanOnly,
  networkDiagnostics,
  isIOS,
  isSafari,
  onRetryDiscovery,
  onRunLocalOnly,
  onRunPeerBenchmark,
  onCancel,
  onClose,
}: BenchmarkModalProps) {
  const [selectedPeerId, setSelectedPeerId] = useState<string>(peers[0]?.id ?? "");
  const [copied, setCopied] = useState(false);
  const [showTechDetails, setShowTechDetails] = useState(true);

  const isWebKit = isIOS || isSafari;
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
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="benchmark-modal-title"
      onClick={() => {
        if (!isRunning) onClose();
      }}
    >
      <div
        className="animate-sheet-enter flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-[26px] border-t border-[#1F242D] bg-[#0B0E14] sm:max-w-[580px] sm:rounded-[24px] sm:border"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile grab handle */}
        <div
          className="mx-auto mt-2.5 h-1 w-9 shrink-0 rounded-full bg-[#2C3442] sm:hidden"
          aria-hidden="true"
        />

        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 px-5 pt-3 pb-3 sm:px-6 sm:pt-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#0066E6]/15 text-[#2E95FF]">
              <Gauge className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2
                id="benchmark-modal-title"
                className="truncate text-[17px] font-semibold tracking-[-0.02em] text-[#F5F7FA]"
              >
                Advanced Diagnostics
              </h2>
              <p className="truncate text-[12px] text-[#8E97A4]">
                Transport internals and peer-to-peer benchmarks
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close advanced diagnostics"
            className="-mr-2 flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#8E97A4] transition-colors duration-150 hover:bg-[#161B24] hover:text-[#F5F7FA]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="safe-sheet-bottom min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 sm:px-6 sm:pb-6">
          {/* Technical Details (moved from Connection & Security) */}
          <div className="overflow-hidden rounded-[14px] bg-[#12161E]">
            <button
              type="button"
              onClick={() => setShowTechDetails((v) => !v)}
              aria-expanded={showTechDetails}
              className="flex min-h-[44px] w-full cursor-pointer items-center justify-between px-3.5 py-2.5 text-left text-[13px] font-medium text-[#F5F7FA] transition-colors hover:bg-[#161B24]"
            >
              <span>Technical overview</span>
              {showTechDetails ? (
                <ChevronUp className="h-4 w-4 text-[#8E97A4]" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-4 w-4 text-[#8E97A4]" aria-hidden="true" />
              )}
            </button>

            {showTechDetails && (
              <dl className="divide-y divide-[#1A1F28] border-t border-[#1A1F28] px-3.5 text-[12px] leading-relaxed">
                <div className="py-2.5">
                  <dt className="font-medium text-[#F5F7FA]">Active transfer mode</dt>
                  <dd className="mt-0.5 text-[#8E97A4]">
                    {transportProfile === "v1.3-adaptive"
                      ? isWebKit
                        ? "Adaptive — single ordered WebRTC DataChannel, 16 KB chunks, 256 KB buffer, and sequential OPFS disk writes tuned for Safari."
                        : "Adaptive — single ordered WebRTC DataChannel adjusting chunk and buffer size from measured receiver throughput, with sequential OPFS writes."
                      : "Compatibility — legacy dual unordered WebRTC DataChannels with bandwidth-delay product buffering."}
                  </dd>
                </div>
                <div className="py-2.5">
                  <dt className="font-medium text-[#F5F7FA]">Local discovery &amp; verification</dt>
                  <dd className="mt-0.5 text-[#8E97A4]">
                    Opaque HMAC network buckets paired with ASN-scoped stealth dual-stack and IPv6
                    /56 bridges. Peers are verified via host-only WebRTC probes (iceServers: [])
                    before trusting local reachability. Strict Wi-Fi filter is{" "}
                    {strictLanOnly ? "enabled" : "disabled"}.
                  </dd>
                </div>
                <div className="py-2.5">
                  <dt className="font-medium text-[#F5F7FA]">Hotspot &amp; network readiness</dt>
                  <dd className="tabular-nums mt-1 space-y-1 text-[#8E97A4]">
                    <div>
                      Signaling family:{" "}
                      <span className="text-[#F5F7FA]">
                        {networkDiagnostics.clientIpFamily === "v6"
                          ? "IPv6"
                          : networkDiagnostics.clientIpFamily === "v4"
                            ? "IPv4"
                            : "Local dev"}
                      </span>
                      {" · "}Bridges:{" "}
                      <span className="text-[#F5F7FA]">
                        {networkDiagnostics.activeBridges.length > 0
                          ? networkDiagnostics.activeBridges.map(formatBridgeLabel).join(", ")
                          : "Primary only"}
                      </span>
                    </div>
                    <div>
                      Local ICE:{" "}
                      <span
                        className={
                          networkDiagnostics.stunProbeComplete &&
                          networkDiagnostics.localHostCount === 0
                            ? "text-[#FF9F0A]"
                            : "text-[#F5F7FA]"
                        }
                      >
                        {networkDiagnostics.stunProbeComplete
                          ? networkDiagnostics.localHostCount === 0
                            ? "0 host candidates (check browser Local Network permission)"
                            : `${networkDiagnostics.localHostCount} host (${networkDiagnostics.localMdnsCount} mDNS, ${networkDiagnostics.localPrivateIpCount} private IP)`
                          : "Checking"}
                      </span>
                    </div>
                    <div>
                      STUN reachability:{" "}
                      <span className="text-[#F5F7FA]">
                        {networkDiagnostics.stunProbeComplete
                          ? networkDiagnostics.hasStunIpv4 && networkDiagnostics.hasGlobalIpv6
                            ? "IPv4 + IPv6"
                            : networkDiagnostics.hasStunIpv4
                              ? "IPv4"
                              : networkDiagnostics.hasGlobalIpv6
                                ? "IPv6"
                                : "None (offline or UDP blocked)"
                          : "Checking"}
                      </span>
                    </div>
                    {allPeers.length > 0 && (
                      <div className="pt-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-[#F5F7FA]">Discovered peer probes</span>
                          <button
                            type="button"
                            onClick={onRetryDiscovery}
                            className="inline-flex min-h-[28px] cursor-pointer items-center gap-1 text-[11.5px] font-medium text-[#2E95FF] hover:text-[#66B2FF]"
                          >
                            <RefreshCw className="h-3 w-3" aria-hidden="true" />
                            <span>Re-verify</span>
                          </button>
                        </div>
                        <ul className="mt-1 space-y-0.5">
                          {allPeers.map((p) => (
                            <li key={p.id} className="flex items-center justify-between gap-2">
                              <span className="truncate text-[#C7D0DC]">{p.name}</span>
                              <span
                                className={`shrink-0 ${
                                  p.lanStatus === "verified"
                                    ? "text-[#30D158]"
                                    : p.probeDiagnosis === "nat-direct"
                                      ? "text-[#FF9F0A]"
                                      : "text-[#8E97A4]"
                                }`}
                              >
                                {formatProbeDiagnosis(p.probeDiagnosis)}
                                {p.lanRttMs !== undefined ? ` (${p.lanRttMs} ms)` : ""}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </dd>
                </div>
                <div className="py-2.5">
                  <dt className="font-medium text-[#F5F7FA]">Encryption, hashing &amp; storage</dt>
                  <dd className="mt-0.5 text-[#8E97A4]">
                    Direct DTLS-encrypted DataChannels with 4-digit certificate Safety Codes,
                    Web Worker SHA-256 verification, and OPFS streaming. Zero cloud storage and no
                    TURN relays.
                  </dd>
                </div>
              </dl>
            )}
          </div>

          {/* Benchmark Controls */}
          <div className="space-y-2.5">
            {peers.length > 0 && !isRunning && (
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <label htmlFor="benchmark-peer-select" className="sr-only">
                  Target peer for WebRTC benchmark
                </label>
                <select
                  id="benchmark-peer-select"
                  value={activePeer?.id ?? ""}
                  onChange={(e) => setSelectedPeerId(e.target.value)}
                  className="min-h-[44px] flex-1 rounded-full bg-[#161B24] px-4 text-[14px] font-medium text-[#F5F7FA] outline-none ring-1 ring-[#232B38] focus:ring-[#2E95FF]"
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
                  className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-full bg-[#161B24] px-4 text-[13px] font-medium text-[#F5F7FA] transition-colors duration-150 hover:bg-[#1E2532]"
                >
                  <Activity className="h-3.5 w-3.5 text-[#2E95FF]" aria-hidden="true" />
                  <span>Run local SHA-256 &amp; OPFS only</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onCancel}
                  className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-full bg-[#FF453A]/15 px-4 text-[13px] font-semibold text-[#FF453A] transition-colors duration-150 hover:bg-[#FF453A]/25"
                >
                  <Square className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Stop benchmark</span>
                </button>
              )}

              {hasResults && (
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-full bg-[#161B24] px-4 text-[13px] font-medium text-[#F5F7FA] transition-colors duration-150 hover:bg-[#1E2532]"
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
            <div className="rounded-[14px] bg-[#12161E] p-3.5">
              <div className="flex items-center justify-between gap-2 text-[12.5px]">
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

          {/* Connection Metadata */}
          {state.connectionMeta && (
            <div className="tabular-nums flex flex-wrap gap-x-4 gap-y-1 rounded-[14px] bg-[#12161E] px-3.5 py-2.5 text-[12px] text-[#8E97A4]">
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

          {/* Raw WebRTC Matrix Results */}
          {state.webrtcResults.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-[12px] font-semibold text-[#8E97A4]">
                Raw WebRTC matrix (synthetic memory only)
              </h3>
              <ul className="divide-y divide-[#1A1F28] overflow-hidden rounded-[14px] bg-[#12161E]">
                {state.webrtcResults.map((r) => (
                  <li key={r.id} className="tabular-nums px-3.5 py-2.5 text-[12.5px]">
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
