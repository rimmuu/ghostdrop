# Architecture

GhostDrop pairs a lightweight WebSocket signaling relay with direct, browser-to-browser WebRTC DataChannels. File bytes are sent strictly peer-to-peer and never pass through the signaling worker or any cloud storage service.

## System Overview

```text
+---------------------------+                    +---------------------------+
|    Device A (Browser)     |                    |    Device B (Browser)     |
|    Next.js PWA Frontend   |                    |    Next.js PWA Frontend   |
+-------------+-------------+                    +-------------+-------------+
              |                                                |
              |  1. WSS signaling only (<= 32 KB JSON)         |
              v                                                v
+----------------------------------------------------------------------------+
|               Cloudflare Worker + SQLite Durable Object                    |
|  - HMAC-SHA256 network grouping (raw IP addresses are never stored)        |
|  - WebSocket Hibernation API for idle connections                          |
|  - Server-assigned peer IDs and strict JSON schema validation              |
|  - Binary frames rejected (file relaying is disabled by design)            |
+----------------------------------------------------------------------------+
              |                                                |
              |  2. Host-only mDNS LAN verification probe      |
              |  3. Direct DTLS-encrypted WebRTC DataChannels  |
              +=================== Direct P2P Files ===========+
                   Adaptive ordered bulk channel + control channel
                     Web Worker SHA-256 + OPFS disk streaming
```

## Discovery and Security Model

Browsers intentionally block direct mDNS/Bonjour service browsing, UDP broadcast sockets, and Wi-Fi SSID inspection. At the same time, matching public egress IPv4 addresses alone is unsafe on CGNAT or shared campus networks where unrelated users share an external IP.

GhostDrop layers four controls to prevent unauthorized discovery and unsolicited transfers:

1. **Opaque network grouping (server side)**
   The signaling worker derives a non-reversible room ID using HMAC-SHA256 over the normalized client IP (`IPv4 /32`, `IPv6 /64` LAN prefix, or a shared local key during private RFC1918 development). Raw IP addresses are not logged, persisted, or exposed to browsers.
2. **Active host-only mDNS LAN verification (client side)**
   Before trusting a peer in the same network bucket, GhostDrop runs a silent host-only WebRTC ICE probe (`iceServers: []`) and checks `RTCPeerConnection.getStats()` for a direct local candidate pair (`host <-> host` or `host <-> prflx`). Because `.local` mDNS hostnames resolve only over local multicast on the same L2 Wi-Fi network, peers on separate households behind CGNAT cannot pass this check.
   - With **Strict Wi-Fi filter** enabled (default), unverified peers are hidden from discovery and cannot trigger incoming transfer prompts.
3. **Peer impersonation and signaling hardening**
   The Durable Object assigns each WebSocket a random server-generated `peerId` (`crypto.randomUUID()`) stored on its hibernatable attachment. Clients cannot spoof `from` peer IDs. All messages are schema-validated, capped at `32 KB`, rate-limited per peer, and restricted to configured `ALLOWED_ORIGINS`.
4. **End-to-end encryption, explicit consent, and integrity**
   - Every transfer requires explicit **Accept / Decline** confirmation on the receiving device before any file slice is read or transmitted.
   - DataChannels use WebRTC DTLS encryption. Both devices derive a 4-digit **Safety Code** from their DTLS certificate fingerprints for out-of-band verification.
   - Every file is verified end-to-end using streaming SHA-256 (Web Worker `crypto.subtle` on HTTPS, with a streaming pure-TypeScript fallback on non-HTTPS local previews).

## Transfer Engine (v1.3)

GhostDrop v1.3 provides two selectable transport modes in **Connection & Security**:

### Adaptive (default — `v1.3-adaptive`)

Driven by physical-device WebRTC benchmarks across iOS Safari and desktop browsers:

- **Channel layout:** One `ordered: true` bulk data channel (`ghostdrop-data-ord`) alongside a dedicated control channel (`ghostdrop-control`), eliminating out-of-order chunk reassembly and unnecessary disk flushes.
- **Safari ↔ Safari:** Locked to `16 KB` wire chunks (`16,372 B` payload + `12 B` frame header) and a `256 KB` high / `128 KB` low send buffer watermark.
- **Safari ↔ non-Safari:** Starts at `16 KB / 256 KB` and probes `32 KB / 512 KB` only when live receiver-measured throughput reaches `>= 2.5 MB/s` with `RTT <= 20 ms`, reverting and locking unless measured receiver throughput improves by at least `10%`.
- **Non-Safari ↔ non-Safari:** Starts at `64 KB / 512 KB`, stepping down to `16 KB / 256 KB` if measured receiver throughput drops below `2 MB/s`, or probing `128 KB / 1 MB` at `>= 8 MB/s` and `RTT <= 15 ms` with the same `>= 10%` rollback rule.
- **Receiver feedback:** The receiving device reports measured wire and average receive throughput over `ghostdrop-control` (`recv-telemetry` roughly once per second) so adaptation follows real receiver throughput instead of sender buffer assumptions.

### Compatibility (`v1.2-fallback`)

Preserves the earlier dual unordered DataChannel layout (`ghostdrop-data-0`, `ghostdrop-data-1`) with bandwidth-delay product buffering for troubleshooting networks or comparing behavior against Adaptive mode. Receivers remain backward-compatible with both layouts.

### Memory and Disk Pipeline

- **Sender:** Reads files incrementally with `file.slice()` read-ahead blocks so RAM stays bounded even on multi-gigabyte files.
- **Receiver:** Streams chunks into a dedicated Web Worker using the Origin Private File System (`OPFS` `FileSystemSyncAccessHandle` where supported, falling back to `createWritable()` or an in-memory buffer with a `250 MB` Safari safety guard).
- **Screen Wake Lock:** Requests `navigator.wakeLock` during active transfers where supported to reduce accidental sleep interruptions on mobile.

## Built-In Diagnostics and Benchmarks

**Connection & Security → Advanced Diagnostics** includes an isolated benchmark suite that measures:

1. Raw WebRTC throughput using synthetic in-memory payloads (no disk writes, no SHA-256) across ordered, single unordered, and dual unordered channel configurations with varying chunk and buffer sizes.
2. Live RTT, backpressure wait counts/durations, SCTP wire overhead, and retransmission deltas where exposed by browser WebRTC stats.
3. Local and remote SHA-256 worker throughput and OPFS sequential vs. random-access write speeds.

## Known Browser Limitations

- **Apple Local Network Privacy (iOS / macOS):** Resolving `.local` mDNS candidates may trigger a one-time OS prompt asking to allow finding devices on the local network. Denying it blocks local Wi-Fi verification.
- **Router AP Isolation and VPNs:** Public Wi-Fi hotspots with client isolation or active VPN tunnels block direct peer-to-peer WebRTC routes. Because GhostDrop intentionally avoids paid TURN relay servers, it reports a direct connection error instead of relaying files through a third-party server.
- **HTTPS Requirement for PWA and Web Crypto:** Service Worker installation and native `crypto.subtle` require HTTPS (`localhost` is exempt). Local Wi-Fi HTTP previews automatically fall back to pure-TypeScript streaming SHA-256.
- **Background Tab Throttling:** Mobile browsers aggressively suspend backgrounded tabs; both devices should keep GhostDrop open in the foreground during active transfers.
