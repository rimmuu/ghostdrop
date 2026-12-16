# GhostDrop — Design System Specification

Generated collaboratively using **`ui-ux-pro-max`** (design tokens, WCAG contrast, touch targets, usability, responsive baselines, Next.js + Tailwind heuristics) and **`frontend-design`** (distinctive OLED visual identity, deliberate typography, spatial radar layout, restrained motion, copywriting, and anti-cliché critique).

---

## 1. Visual Identity & Aesthetic Direction

- **Signature Element**: A full-viewport pure OLED **Spatial Proximity Radar** (`#000000`) with whisper-thin concentric range rings and a serene, hardware-accelerated radial sonar pulse originating from your own device anchor.
- **Consumer Restraint**: No dashboards, no sidebars, no metric cards, no decorative gradient blobs, no emojis as icons, no tracked ALL-CAPS eyebrows, no excessive glassmorphism.
- **Native iOS Ergonomics**: Bottom-thumb device dock on mobile, fluid bottom sheets for incoming file offers and active transfers, generous 44px–48px touch targets, calm sentence-case microcopy in active voice.

---

## 2. Design Tokens

### Color Tokens (WCAG Verified)

| Token | Hex | Role | Contrast Notes |
|---|---|---|---|
| `--bg-oled` | `#000000` | Pure OLED primary canvas | True pixel-off black on OLED phones |
| `--surface-sheet` | `#0E1117` | Elevated bottom sheets, dialogs, popovers | Clear separation from `#000000` without glare |
| `--surface-control` | `#161B24` | Secondary pills, inactive device orbs, quiet buttons | Tactile dark obsidian surface |
| `--border-hairline` | `#1F242D` | 1px structural dividers & sheet borders | Visible on OLED without glow clutter |
| `--ink-primary` | `#F5F7FA` | Primary headings, device names, file titles | **19.4:1** on `#000000` (WCAG AAA) |
| `--ink-secondary` | `#8E97A4` | Device platform captions, sizes, secondary states | **7.1:1** on `#000000` (WCAG AAA) |
| `--accent-electric` | `#2E95FF` | Radar pulse accents, progress rings, active halos, links | **7.0:1** on `#000000` (WCAG AAA) |
| `--accent-fill` | `#0066E6` | Primary solid CTA buttons (`Accept`, `Send`) with `#FFFFFF` text | **5.19:1** white-on-blue (WCAG AA all sizes) |
| `--status-verified` | `#30D158` | Verified same-LAN badge, completed transfer | **10.6:1** on `#000000` (paired with Lucide `ShieldCheck`/`Check`) |
| `--status-caution` | `#FF9F0A` | Unverified network warning, connecting state | **9.8:1** on `#000000` (paired with Lucide `AlertTriangle`) |
| `--status-danger` | `#FF453A` | Cancel, decline, transfer error | **5.6:1** on `#000000` (paired with Lucide `X`/`AlertCircle`) |

### Typography Tokens

- **Font Family**: `Plus Jakarta Sans` (loaded via `next/font/google`, weights `400`, `500`, `600`, `700`) with Apple system fallback (`-apple-system, BlinkMacSystemFont, sans-serif`).
- **Numeric Precision**: `font-variant-numeric: tabular-nums` on all transfer speeds (`42.8 MB/s`), progress percentages (`78%`), byte counts, and ETAs (`00:04`) — avoiding generic monospace data chrome while preventing jitter.
- **Scale & Hierarchy**:
  - Wordmark / Sheet Title: `18px–20px`, `font-semibold`, tracking `-0.025em`
  - Device Name: `15px–16px`, `font-medium`, tracking `-0.015em`
  - Body / Status Copy: `14px–15px` (`>=16px` inside `<input>` on mobile to prevent iOS Safari auto-zoom!)
  - Metadata / Speed: `13px`, `--ink-secondary`, `tabular-nums`

### Spacing, Radii, Elevation & Z-Index Scale

- **Touch Targets**: Minimum `44px × 44px` on all interactive buttons, device orbs (`68px–76px`), and inline rename triggers.
- **Border Radii**:
  - Full circular orbs & pill buttons: `9999px`
  - Bottom sheets (mobile): `28px 28px 0 0` (desktop centered dialog: `24px`)
  - File rows inside sheets: `14px`
- **Z-Index Scale**:
  - `z-10`: Radar rings & pulse layer
  - `z-20`: Discovered device orbs & top/bottom chrome
  - `z-30`: Drag-and-drop full-screen target overlay
  - `z-40`: Active transfer tray / banner
  - `z-50`: Modal sheets (incoming offer, device rename, security info)

---

## 3. Motion & Reduced-Motion Rules

- **Hardware-Accelerated Only**: Animate exclusively `transform` and `opacity` (and SVG `stroke-dashoffset` for circular progress rings). Never animate layout dimensions (`width`, `height`, `top`, `left`).
- **Radar Pulse**: 3 staggered concentric rings expanding smoothly over `4.2s` with `cubic-bezier(0.22, 1, 0.36, 1)` easing and subtle `#2E95FF` opacity fade (`0.22 -> 0`).
- **Micro-Interactions**: `180ms` ease-out transitions for focus, hover, and button press feedback (`active:scale-[0.97]`).
- **`prefers-reduced-motion: reduce`**: Disables continuous radar expansion and replaces transitions with crisp opacity/static ring indicators.

---

## 4. Accessibility & Responsive Matrix

- **Breakpoints Verified**: `375px` (iPhone SE / standard), `390px` (iPhone 14/15/16), `768px` (iPad), `1024px` (laptop), `1440px` (desktop).
- **Safe Areas**: Respect `env(safe-area-inset-top)` and `env(safe-area-inset-bottom)` for iOS Safari standalone PWA mode.
- **Keyboard & Screen Readers**:
  - Logical tab order from top bar -> discovered devices -> own device dock -> modal sheets.
  - Visible `#2E95FF` 2px focus-visible rings on every interactive control.
  - `aria-live="polite"` announcements for discovered devices, incoming offers, transfer progress milestones, and errors.
  - Icon-only controls carry explicit `aria-label` attributes.
  - Zero horizontal scroll on any viewport.
