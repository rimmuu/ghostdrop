# Design System

GhostDrop uses a dark, OLED-first interface built around a single spatial proximity radar. Controls remain quiet until needed, with native-style bottom sheets on mobile and centered dialogs on desktop.

## Color Tokens

| Token | Hex | Role |
|---|---|---|
| `--bg-oled` | `#000000` | Primary OLED canvas |
| `--surface-sheet` | `#0B0E14` / `#0E1117` | Modal sheets and transfer trays |
| `--surface-control` | `#161B24` | Pills, inactive device orbs, secondary buttons |
| `--border-hairline` | `#1F242D` | Structural dividers and sheet boundaries |
| `--ink-primary` | `#F5F7FA` | Headings, device names, primary labels |
| `--ink-secondary` | `#8E97A4` | Supporting descriptions and metadata |
| `--accent-electric` | `#2E95FF` | Radar rings, progress arcs, focus rings, links |
| `--accent-fill` | `#0066E6` | Primary solid actions (`Accept`, `Adaptive`) |
| `--status-verified` | `#30D158` | Verified local Wi-Fi badge and completion state |
| `--status-caution` | `#FF9F0A` | Unverified network notice and reconnecting state |
| `--status-danger` | `#FF453A` | Cancel, decline, and connection errors |

Primary text (`#F5F7FA`) and secondary text (`#8E97A4`) exceed WCAG AA contrast ratios on `#000000` and `#0B0E14`. Status indicators always pair color with an icon or text label.

## Typography

- **Font family:** `Plus Jakarta Sans` loaded via `next/font/google`, with Apple system fallback (`-apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif`).
- **Tabular numbers:** `.tabular-nums` (`font-variant-numeric: tabular-nums`) is applied to transfer speeds, percentages, byte counts, ETAs, and benchmark results so numeric updates do not shift layout.
- **Mobile input sizing:** Editable inputs use `16px` font size to prevent automatic zoom in iOS Safari.

## Layout, Motion, and Accessibility

- **Touch targets:** Interactive controls maintain a minimum `44px × 44px` hit area with `touch-action: manipulation` to remove mobile tap delay.
- **Safe areas:** Header, bottom dock, and modal sheets respect `env(safe-area-inset-top)`, `env(safe-area-inset-bottom)`, and horizontal safe-area insets for notched iOS devices and standalone PWA mode.
- **Scrollable sheets:** Modal sheets constrain height to `88dvh` (`82dvh` for the active transfer tray) with internal `overscroll-contain` scrolling so content remains accessible on compact and landscape mobile viewports.
- **Motion:** Radar rings and sheet entrances animate only `transform` and `opacity` (plus SVG `stroke-dashoffset` for transfer progress). All continuous animations disable automatically under `prefers-reduced-motion: reduce`.
- **Keyboard and screen readers:** Interactive elements expose visible `#2E95FF` focus rings, semantic ARIA roles (`dialog`, `radiogroup`, `switch`), and `aria-live="polite"` announcements for discovery and transfer state changes.
