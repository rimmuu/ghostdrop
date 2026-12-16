# GhostDrop — Technical Feasibility & Security Architecture (Phase 1)

## 1. Zero-Cost Architecture Verification (Rp0 Target)

| Layer | Technology | Free Tier Status (Verified 2026) | Limits & Guardrails |
|---|---|---|---|
| **Frontend & PWA** | Next.js + TypeScript + Tailwind CSS + Lucide | **Vercel Hobby — Free (Rp0)** | Non-commercial personal use; 100 GB/mo bandwidth, 1M CDN requests/mo, 1M function invocations/mo. Zero surprise overage billing (pauses instead of charging). |
| **Signaling Backend** | Cloudflare Workers + SQLite Durable Objects + WebSocket Hibernation API | **Cloudflare Workers Free — Free (Rp0)** | SQLite-backed Durable Objects are included on the Workers Free plan: **100,000 requests/day**, **13,000 GB-s/day**, **5 GB SQLite storage**. WebSocket Hibernation bills **0 GB-s** while idle, and outgoing messages + protocol pings are free. Hard daily cap prevents billing. |
| **NAT / ICE Discovery** | WebRTC direct mDNS host candidates + Free public STUN (`stun.cloudflare.com:3478`, `stun.l.google.com:19302`) | **Free (Rp0)** | **No paid TURN servers.** If a strict symmetric NAT / AP-isolated router blocks direct P2P, GhostDrop surfaces a clear, honest network diagnostic instead of silently routing through a paid relay. |
| **File Storage** | None (pure browser-to-browser WebRTC DataChannel) | **Free (Rp0)** | Zero cloud storage; file bytes **never** touch the signaling server or any third-party host. |
| **CI & Source Control** | GitHub Free + GitHub Actions | **Free (Rp0)** | Unlimited Actions minutes on public repos (2,000 min/mo private). |

---

## 2. Browser LAN Discovery Security Analysis (Critical Limitation & Solution)

### Why Pure Public-IP Matching Is Not Enough
Browsers intentionally block direct mDNS/Bonjour service browsing, UDP broadcast sockets, Wi-Fi SSID/BSSID queries, and raw private LAN IP inspection (`192.168.x.x`) to prevent cross-site local network scanning. Meanwhile, relying solely on matching public egress IPv4 addresses is unsafe on **CGNAT** (Carrier-Grade NAT used by many fiber and mobile ISPs) or shared campus/cafe networks, where unrelated strangers share a public IP.

### GhostDrop's Zero-Trust Layered LAN Discovery Architecture

1. **Opaque Privacy-Preserving Network Grouping (Server Side)**:
   - Cloudflare Workers reads `CF-Connecting-IP` (or local socket IP in dev), normalizes IPv4 to `/32` (RFC1918 private subnets grouped into a local LAN key during development) and IPv6 to its `/64` LAN prefix, and derives a non-reversible room ID using **HMAC-SHA256** with a server secret. Raw IP addresses are never logged, stored, or sent to any browser.
2. **Active WebRTC mDNS Host-to-Host LAN Proof (Client Side)**:
   - Before trusting a peer discovered in the same network bucket, GhostDrop performs a silent, zero-media **host-only WebRTC ICE verification handshake** (`iceServers: []`, mDNS `.local` candidates only) and verifies via `RTCPeerConnection.getStats()` that the active nominated candidate pair is **`local: host <-> remote: host`** with low LAN RTT.
   - Because `.local` mDNS hostnames resolve **only** over local multicast on the same L2 Wi-Fi router, strangers sharing a CGNAT public IP cannot complete this probe!
   - Peers passing `host <-> host` proof receive the **`Verified same Wi-Fi`** badge.
3. **Strict LAN Isolation Policy & Edge-Case Behavior**:
   - **Default (`Strict same Wi-Fi`)**: Only peers verified via direct LAN `host <-> host` connectivity can send transfer offers automatically, preventing unsolicited cross-household CGNAT discovery.
   - **Transparent Browser Limitations** (iOS/macOS Local Network Privacy, AP Isolation, Dual-Stack IPv4/IPv6):
     - On iOS Safari / macOS Sequoia, resolving `.local` mDNS may trigger Apple's OS-level *"Local Network Access"* permission dialog (must be allowed once).
     - Enterprise/cafe routers with **AP Isolation** (client isolation) or blocked multicast prevent `.local` resolution even on the same SSID.
     - Dual-stack networks where one device connects over IPv6 and another over IPv4 land in different public-IP buckets unless grouped.
   - **Proposed Recovery Option (Only If Automatic LAN Probe Is Blocked)**: Show a clear diagnostic banner explaining why automatic LAN discovery failed (e.g., AP isolation, VPN enabled, or Local Network permission denied) with a **zero-account, user-controlled Strict/Same-Network toggle** (for trusted home routers with AP isolation) or an optional **temporary 1-tap nearby channel** if needed — never weakening automatic LAN discovery by default without user consent.
4. **Peer Impersonation & Signaling Hardening**:
   - The Durable Object assigns each WebSocket a cryptographically random `peerId` (`crypto.randomUUID()`) bound to its WebSocket attachment (`ws.serializeAttachment`) — clients **cannot** forge `from` peer IDs.
   - Strict schema validation, payload size limits (max 32 KB per signaling message — physically blocking file uploads through signaling), per-peer rate limiting, and explicit `Accept / Decline` consent before any file chunks leave the sender.
   - End-to-end **DTLS encryption** on every WebRTC DataChannel, plus a **4-digit Safety Verification Code** derived from both peers' DTLS certificate fingerprints and **SHA-256 integrity verification** of every transferred file.

---

## 3. Cross-Platform & iOS Safari Engineering Plan

- **Chunking & Backpressure**:
  - 64 KB binary chunks (`MAX_CHUNK_SIZE = 65536`) — safe across Chrome, Firefox, and Safari WebRTC SCTP `maxMessageSize` limits without fragmentation stalls.
  - Strict `dataChannel.bufferedAmountLowThreshold` flow control (`256 KB` low / `1 MB` high watermark) using `onbufferedamountlow` event-driven backpressure to avoid crashing Safari tabs or dropping packets.
- **Safari Memory & Large File Handling**:
  - **Sender**: Stream-reads files slice-by-slice via `file.slice(offset, offset + chunkSize).arrayBuffer()` — constant ~1 MB RAM usage even for multi-GB videos!
  - **Receiver**:
    - Progressive **Origin Private File System (OPFS)** (`navigator.storage.getDirectory()`) streaming writer where supported (modern Chrome, Safari 15.2+/17+ via `createWritable` or Worker sync access handle), streaming received chunks directly to disk instead of holding hundreds of MBs in RAM!
    - Graceful Blob-chunk fallback with explicit Safari memory budget guardrails and honest user warning for very large files if OPFS writable streams are unavailable.
- **Safari Background Execution & HTTPS**:
  - Request `navigator.wakeLock.request('screen')` during active transfers to prevent iPhone auto-lock from severing WebRTC sockets, paired with a gentle `"Keep GhostDrop open while transferring"` hint.
  - Graceful fallback when previewing on local HTTP LAN (`http://<MAC_IP>:3000`) where `crypto.subtle` is restricted by Safari's secure-context rule (pure-TS streaming SHA-256 fallback in dev HTTP, native Web Crypto on HTTPS/localhost).
