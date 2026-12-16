<div align="center">

<img src="./public/icons/icon.svg" alt="GhostDrop logo" width="80" height="80" />

# GhostDrop

Peer-to-peer encrypted file transfers across devices on your Wi-Fi.
No accounts, no pairing codes, no cloud uploads.

[![CI](https://github.com/rimmuu/ghostdrop/actions/workflows/ci.yml/badge.svg)](https://github.com/rimmuu/ghostdrop/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-1.3.0-0066E6?style=flat)](https://github.com/rimmuu/ghostdrop/releases)
[![License](https://img.shields.io/badge/license-MIT-1F242D?style=flat)](./LICENSE)

**[Open GhostDrop](https://ghostdrop-fawn.vercel.app)** · [Architecture](./docs/architecture.md) · [Self-Hosting](./docs/self-hosting.md) · [Design System](./docs/design.md)

</div>

---

## Interface

<div align="center">
  <img src="./docs/assets/desktop-radar.png" alt="GhostDrop desktop radar showing a verified nearby device" width="100%" />
</div>

<br />

<table>
  <tr>
    <td width="67%" valign="top">
      <img src="./docs/assets/connection-security.png" alt="GhostDrop Connection and Security modal" width="100%" />
    </td>
    <td width="33%" valign="top">
      <img src="./docs/assets/mobile-radar.png" alt="GhostDrop mobile layout on iPhone viewport" width="100%" />
    </td>
  </tr>
  <tr>
    <td align="center"><sub>Connection &amp; Security controls</sub></td>
    <td align="center"><sub>Mobile layout (390×844)</sub></td>
  </tr>
</table>

## Features

- **Automatic local Wi-Fi discovery** — Devices on the same network find each other automatically and verify direct local reachability before trusting peers.
- **Direct encrypted transfers** — Files travel straight between browsers over DTLS-encrypted WebRTC DataChannels with a 4-digit certificate Safety Code. File contents never touch a server.
- **Explicit receiver consent** — Every incoming transfer prompts for Accept or Decline before any file data is read or sent. Either device can cancel at any time.
- **Integrity verification and streaming storage** — Every file is checked end-to-end with Web Worker SHA-256 hashing and streamed directly to browser disk storage (OPFS) where supported to keep memory usage low.
- **Adaptive and Compatibility modes** — Uses a single ordered DataChannel with live receiver-throughput adaptation by default (`Adaptive`), alongside a legacy `Compatibility` fallback and a built-in peer benchmark suite under **Advanced Diagnostics**.
- **Installable PWA** — Mobile-first OLED interface with editable device names, multi-file transfers, live speed/ETA tracking, and Screen Wake Lock during transfers.

## How to Use

1. Open [ghostdrop-fawn.vercel.app](https://ghostdrop-fawn.vercel.app) on two or more devices connected to the same Wi-Fi network.
2. Tap a nearby device (or drag and drop files onto it) and select one or more files.
3. Confirm **Accept** on the receiving device. Files download automatically once integrity verification passes.

## Platform Compatibility

| Platform | Browser | Notes |
|---|---|---|
| iOS / iPadOS | Safari | Allow the one-time iOS Local Network prompt; keep GhostDrop open in the foreground while transferring. |
| Android | Chrome | Full WebRTC, OPFS streaming, and PWA install support. |
| macOS | Safari, Chrome | Full direct LAN transfer support; Safari supports OPFS streaming on modern versions. |
| Windows / Linux | Chrome, Edge, Firefox | Full direct LAN transfer, drag-and-drop, and multi-file support. |

## Quick Start

Requires Node.js 22+.

```bash
# 1. Start the local WebSocket signaling worker (port 8787)
cd worker
npm install
npm run dev

# 2. In a second terminal, start the Next.js frontend (port 3000)
npm install
npm run dev
```

Open `http://localhost:3000` in two browser tabs to test locally.

For environment variables, Cloudflare Workers Free + Vercel Hobby deployment, and test commands (`16` frontend tests + `7` worker tests), see [docs/self-hosting.md](./docs/self-hosting.md).

## Documentation

- [Architecture & Security Model](./docs/architecture.md) — Signaling design, host-only mDNS LAN verification, v1.3 Adaptive transport engine, benchmark suite, and known browser limitations.
- [Self-Hosting & Local Development](./docs/self-hosting.md) — Environment variables, zero-cost deployment steps, and verification commands.
- [Design System](./docs/design.md) — OLED color tokens, typography, motion rules, and mobile accessibility guidelines.

## Known Limitations

- **Local Network Privacy (iOS / macOS):** Denying Apple's local network permission prompt prevents direct local Wi-Fi verification.
- **AP Isolation and VPNs:** Public Wi-Fi networks with client isolation or active VPN tunnels block direct peer-to-peer WebRTC connections. GhostDrop intentionally does not relay files through paid TURN servers and displays a connection error instead.
- **Background Tabs:** Mobile browsers pause backgrounded tabs; keep GhostDrop visible until a transfer completes.

## License

MIT License — see [LICENSE](./LICENSE).

Designed & engineered by [rimmuu](https://github.com/rimmuu).
