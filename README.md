# GhostDrop — AirDrop for Everyone

Cross-platform, zero-cost, peer-to-peer encrypted file transfer Progressive Web App (PWA) inspired by Apple AirDrop. Open GhostDrop on two devices connected to the same Wi-Fi — no accounts, no QR codes, no cloud uploads.

---

## Key Features

- **Automatic Same-Wi-Fi Discovery** — Privacy-preserving HMAC network buckets paired with active **host-only WebRTC mDNS LAN verification** (`iceServers: []`, verifying direct local host-to-host connectivity so CGNAT strangers cannot impersonate local devices).
- **Direct Encrypted WebRTC DataChannels** — End-to-end DTLS-encrypted transfers with a 4-digit **DTLS Safety Code** derived from both peers' certificate fingerprints.
- **Explicit Consent & Control** — Every transfer requires receiver **Accept / Decline** before a single file byte is read or transmitted. Cancel mid-transfer from either device.
- **Memory-Efficient Streaming & Integrity** — 64 KB chunks with `bufferedAmountLowThreshold` backpressure, **Origin Private File System (OPFS)** disk streaming for large files (with conservative Safari fallback), and incremental **SHA-256 verification** on every transferred file.
- **Zero-Cost (Rp0) Architecture** — Hosted on Vercel Hobby + Cloudflare Workers Free (SQLite Durable Objects + WebSocket Hibernation API) + free public STUN only. Zero paid TURN relays and zero cloud file storage.
- **Cross-Platform PWA** — Mobile-first OLED interface supporting iPhone Safari, Android Chrome, macOS Safari/Chrome, and Windows browsers, with Screen Wake Lock during active transfers and editable device names.

---

## Architecture Overview

```text
┌────────────────────────┐              ┌────────────────────────┐
│   Device A (Browser)   │              │   Device B (Browser)   │
│  Next.js PWA (Vercel)  │              │  Next.js PWA (Vercel)  │
└───────────┬────────────┘              └────────────┬───────────┘
            │ 1. WSS signaling only (<=32 KB JSON)   │
            ▼                                        ▼
      ┌────────────────────────────────────────────────────┐
      │   Cloudflare Worker + SQLite Durable Object        │
      │   • HMAC-SHA256 network bucket (no raw IPs stored) │
      │   • WebSocket Hibernation API (0 GB-s idle cost)   │
      │   • Binary frames rejected (no file relay)         │
      │   • Server-assigned peerId (no impersonation)      │
      └────────────────────────────────────────────────────┘
            │                                        │
            │ 2. Host-only mDNS LAN probe (Verified) │
            │ 3. Direct DTLS WebRTC DataChannel      │
            └═══════════ Direct P2P Files ═══════════┘
                   (64 KB chunks · SHA-256 verified)
```

For full technical analysis and design tokens, see:
- [docs/FEASIBILITY.md](./docs/FEASIBILITY.md) — Free-tier limits, browser LAN discovery constraints, Safari memory/HTTPS mitigations, and security architecture.
- [docs/DESIGN_SYSTEM.md](./docs/DESIGN_SYSTEM.md) — Color tokens, WCAG contrast ratios, typography, spatial radar layout, and accessibility checklist.

---

## Local Development

### Prerequisites
- Node.js 22+ (`npm`)

### 1. Start the Cloudflare Worker Signaling Server (Port 8787)
```bash
cd worker
npm install
npm run dev
```
The signaling server listens on `ws://0.0.0.0:8787/ws` (health check at `http://localhost:8787/health`).

### 2. Start the Next.js Frontend with HMR (Port 3000)
```bash
npm install
npm run dev
```
Open `http://localhost:3000` on your computer or `http://<YOUR_LOCAL_WIFI_IP>:3000` from your phone on the same Wi-Fi.

### Environment Variables
- `NEXT_PUBLIC_SIGNALING_URL` (Frontend — optional locally; defaults to `ws(s)://<current-hostname>:8787/ws`. Set to `wss://<your-worker>.workers.dev/ws` in production on Vercel.)
- `ROOM_HMAC_SECRET` (Cloudflare Worker secret — set via `npx wrangler secret put ROOM_HMAC_SECRET` before production deploy.)
- `ALLOWED_ORIGINS` (Cloudflare Worker `wrangler.toml` `[vars]` — comma-separated list of production frontend origins.)

---

## Testing & Verification

```bash
# Frontend typecheck, unit/security tests, and production build
npm run typecheck
npm test
npm run build

# Signaling Worker typecheck and protocol security tests
cd worker
npm run typecheck
npm test
```

---

## Known Browser Limitations

1. **Apple Local Network Privacy (iOS Safari / macOS Sequoia)**: Resolving `.local` WebRTC mDNS candidates on iOS/macOS may trigger a one-time OS prompt (*"Allow finding devices on your local network"*). Denying it prevents direct LAN verification.
2. **Router AP Isolation / VPNs**: Public Wi-Fi networks with client isolation or active VPN tunnels block direct peer-to-peer WebRTC routes. Because GhostDrop intentionally avoids paid TURN relays, it displays an explicit error rather than silently relaying files through a third-party server.
3. **Local HTTP Preview vs. Production HTTPS**: Service Worker PWA install and browser-native `crypto.subtle` require HTTPS (`localhost` is exempt). Production deployments on Vercel automatically serve HTTPS; during local Wi-Fi HTTP previews, GhostDrop uses its built-in streaming pure-TypeScript SHA-256 implementation so file integrity verification still works identically.
4. **Safari Large-File Memory Fallback**: On older browsers lacking OPFS `createWritable()`, GhostDrop enforces a conservative 250 MB in-memory safety threshold on Safari to prevent tab crashes.

---

## Deployment (Zero-Cost Production)

1. **Cloudflare Workers Signaling Backend (`worker/`)**:
   - Uses SQLite-backed Durable Objects (`new_sqlite_classes = ["DiscoveryRoom"]`), eligible for the **Cloudflare Workers Free Plan**.
   - Set secret: `npx wrangler secret put ROOM_HMAC_SECRET`
   - Deploy: `npx wrangler deploy`
2. **Vercel Frontend (root)**:
   - Import the GitHub repository into Vercel Hobby (Free).
   - Set environment variable `NEXT_PUBLIC_SIGNALING_URL=wss://<your-worker-subdomain>.workers.dev/ws`.
   - Update `ALLOWED_ORIGINS` in `worker/wrangler.toml` with your production Vercel URL and redeploy the Worker.
