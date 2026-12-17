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

Browsers intentionally block direct mDNS/Bonjour service browsing, UDP broadcast sockets, and Wi-Fi SSID inspection. At the same time, matching public egress IPv4 addresses alone is unsafe on CGNAT or shared campus networks where unrelated users share an external IP, and single-family IP bucketing splits devices on dual-stack routers and mobile hotspots.

GhostDrop layers five controls to enable automatic Wi-Fi and hotspot discovery without exposing unrelated devices:

1. **Opaque primary network grouping (server side)**
   The signaling worker derives a non-reversible room ID using HMAC-SHA256 over the normalized client IP (`IPv4 /32`, `IPv6 /64` LAN prefix, or a shared local key during private RFC1918 development). Raw IP addresses are not logged, persisted, or exposed to browsers.
2. **ASN-scoped stealth hotspot and dual-stack bridges (v1.4)**
   Mobile and desktop hotspots frequently split hosts and tethered clients across IP families or IPv6 subnets (for example, the hotspot host reaches Cloudflare over IPv6 while tethered clients egress over IPv4 NAT, or an LTE/5G carrier delegates a sibling `/64` prefix inside the same `/56` to tethered clients).
   - **IPv6 `/56` sibling bridge (`bridge=v6-56`):** Derived strictly server-side from `CF-Connecting-IP` for IPv6 clients.
   - **Dual-stack STUN bridges (`bridge=v4` / `bridge=v6`):** Clients run a lightweight browser STUN check (`stun.cloudflare.com`, `stun.l.google.com`) to detect an alternate public IPv4 or global IPv6 `/64` prefix and join the matching bucket as a **stealth** socket.
   - **Zero-metadata-leak security gate:** Stealth sockets are restricted to peers sharing the exact same server-verified Cloudflare `cf.asn`. They never receive or broadcast device names through the signaling server; they only exchange anonymous peer IDs to run a strict host-only (`iceServers: []`) local WebRTC probe. Device identity (`lan-hello`) is exchanged solely over the encrypted local WebRTC DataChannel after local reachability is proven, and the Durable Object blocks `transfer` signaling until **both** sides independently confirm `probe-verified`.
3. **Symmetric local WebRTC verification and Stage B diagnostics (client side)**
   - **Stage A (host-only `iceServers: []`, `7.5 s`):** Verifies direct local reachability symmetrically (`host <-> host`, `host <-> prflx`, `prflx <-> host`, or `prflx <-> prflx` with zero external STUN servers). Because no STUN or TURN server is configured, a connected pair proves direct local reachability even when hotspot bridges produce asymmetric `prflx <-> host` roles between host and client.
   - **Stage B (primary-room STUN reachability diagnostic):** If Stage A fails for a primary-room peer (common when a hotspot filters mDNS UDP `5353`), GhostDrop runs a secondary STUN diagnostic probe. It promotes a peer to **Verified** only if `getStats()` confirms private/local candidate addresses. If only a public NAT/hairpin path (`srflx`) succeeds, the peer stays filtered under **Strict Wi-Fi filter** and surfaces an explicit `NAT direct (mDNS blocked)` diagnostic instead of silently lowering security.
   - **Verified local link reuse and 3-tier transfer escalation (v1.4.1):** Once a host-only probe verifies direct local reachability, GhostDrop keeps that verified `RTCPeerConnection` alive in a bounded link pool (up to 6 peers). Outgoing transfers check liveness (`link-ping` / `link-pong`) and open fresh `negotiated: true` control and data channels directly over the existing local SCTP transport without external STUN interference or SDP renegotiation. If the reused link is closed or suspended, transfers automatically escalate to a fresh host-only (`iceServers: []`) connection on both ends, and finally to STUN-direct ICE with per-stage diagnostics and 1-tap retry.
   - **Recovery on resume and network switch:** Returning to the tab re-checks socket liveness and re-probes pending peers (recovering after iOS/macOS Local Network prompts), and `navigator.connection` change events trigger immediate reconnection when switching between Wi-Fi and a hotspot.
4. **Peer impersonation and signaling hardening**
   The Durable Object assigns each WebSocket a random server-generated `peerId` (`crypto.randomUUID()`) stored on its hibernatable attachment. Clients cannot spoof `from` peer IDs. All messages are schema-validated, capped at `32 KB`, rate-limited per peer, and restricted to configured `ALLOWED_ORIGINS`.
5. **End-to-end encryption, explicit consent, and integrity**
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
- **Receiver:** Streams chunks into a dedicated Web Worker using the Origin Private File System (`OPFS` `FileSystemSyncAccessHandle` where supported, falling back to `createWritable()` or an in-memory buffer with a `250 MB` Safari safety guard). Verified files remain retained as lazy disk-backed `File` references with lightweight thumbnails until the completion sheet is dismissed, enabling synchronous multi-file `navigator.share({ files })` (for native **Save to Photos** / **Save to Files** on supported mobile browsers), native folder writing via `showDirectoryPicker` on desktop Chromium, and lossless streaming PKZIP/ZIP64 Store (`Method 0`) archive downloads without copying full file batches into RAM.
- **Screen Wake Lock:** Requests `navigator.wakeLock` during active transfers where supported to reduce accidental sleep interruptions on mobile.

## Built-In Diagnostics and Benchmarks

**Connection & Security → Advanced Diagnostics** includes an isolated benchmark suite that measures:

1. Raw WebRTC throughput using synthetic in-memory payloads (no disk writes, no SHA-256) across ordered, single unordered, and dual unordered channel configurations with varying chunk and buffer sizes.
2. Live RTT, backpressure wait counts/durations, SCTP wire overhead, and retransmission deltas where exposed by browser WebRTC stats.
3. Local and remote SHA-256 worker throughput and OPFS sequential vs. random-access write speeds.

## Hotspot Compatibility & Known Browser Limitations

Automatic browser-only discovery across hotspots depends on how the host OS and cellular carrier route local multicast, IPv4/IPv6 egress, and NAT traffic:

| Environment | Automatic Bridge Strategy (v1.4) | Known Platform Constraints |
|---|---|---|
| **Standard Wi-Fi Router** | Primary `v4`/`v6` room + stealth dual-stack bridge (`IPv4 ↔ IPv6`) | Router AP isolation or active VPNs block direct local WebRTC. |
| **Windows Mobile Hotspot** (`192.168.137.0/24`) | Stealth dual-stack bridge matches IPv6 host with IPv4-NATed clients; symmetric `prflx ↔ host` verification | Windows Firewall on a "Public" network profile or virtual adapter policies may drop mDNS (`224.0.0.251:5353`), triggering a `NAT direct (mDNS blocked)` or `Blocked` diagnostic. |
| **macOS Internet Sharing** (`bridge100`, `192.168.2.0/24`) | Stealth dual-stack bridge matches IPv6 host with IPv4-NATed clients; symmetric `prflx ↔ host` verification | macOS Local Network privacy permission must be granted to the browser. |
| **iOS Personal Hotspot** (`bridge100`, `172.20.10.0/28`) | Stealth dual-stack bridge + server-derived IPv6 `/56` bridge + tab-resume re-probe | iOS Local Network permission must be allowed. Some carriers route tethered traffic through a separate `dun` APN with an unrelated IPv4 and no shared `/56`, which prevents automatic server-side grouping between host and client (two clients on the same hotspot still share the tethering APN). |
| **Android Mobile Hotspot** (`ap0`/`wlan1`, `192.168.x.0/24`) | Stealth dual-stack bridge + server-derived IPv6 `/56` bridge + `navigator.connection` reconnect | Some OEM hotspot stacks drop mDNS multicast between the phone host and clients or isolate clients, and some carriers separate default vs. tethering APNs. |

Additional browser constraints:

- **Apple Local Network Privacy (iOS / macOS):** Resolving `.local` mDNS candidates may trigger a one-time OS prompt asking to allow finding devices on the local network. Denying it blocks local verification; after allowing it, tap **Retry local verification** or return to the GhostDrop tab.
- **No Paid Relays / Offline Hotspots:** GhostDrop intentionally avoids paid TURN servers and requires brief internet connectivity to reach the signaling worker during discovery. If client isolation or symmetric NAT blocks direct P2P paths, GhostDrop displays a specific diagnostic rather than relaying files through a server.
- **HTTPS Requirement for PWA and Web Crypto:** Service Worker installation and native `crypto.subtle` require HTTPS (`localhost` is exempt). Local Wi-Fi HTTP previews automatically fall back to pure-TypeScript streaming SHA-256.
- **Background Tab Throttling:** Mobile browsers aggressively suspend backgrounded tabs; both devices should keep GhostDrop open in the foreground during active transfers.
