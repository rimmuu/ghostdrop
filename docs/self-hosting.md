# Self-Hosting & Local Development

GhostDrop is built to run on free tiers with zero paid APIs, no TURN servers, and no external database or object storage:

- **Frontend:** Next.js 15 PWA on Vercel Hobby (or any Node/Next.js host)
- **Signaling:** Cloudflare Workers + SQLite-backed Durable Objects (eligible on Cloudflare Workers Free)
- **NAT Traversal:** Direct mDNS host candidates + public STUN (`stun.cloudflare.com`, `stun.l.google.com`)

## Prerequisites

- Node.js 22+ and `npm`

## Local Development

### 1. Start the Signaling Worker (port `8787`)

```bash
cd worker
npm install
npm run dev
```

The worker listens on `ws://0.0.0.0:8787/ws` with a health check at `http://localhost:8787/health`.

### 2. Start the Frontend (port `3000`)

From the repository root:

```bash
npm install
npm run dev
```

Open `http://localhost:3000` in two browser tabs to test locally. To preview from a phone on the same Wi-Fi, open `http://<your-local-ip>:3000` and optionally set `DEV_ALLOWED_ORIGIN=<your-local-ip>` before starting `npm run dev`.

## Environment Variables

See [`.env.example`](../.env.example) for a template.

| Variable | Location | Description |
|---|---|---|
| `NEXT_PUBLIC_SIGNALING_URL` | Frontend (Vercel / `.env.local`) | Optional locally (defaults to `ws(s)://<current-hostname>:8787/ws`). In production, set to `wss://<your-worker-subdomain>.workers.dev/ws`. |
| `DEV_ALLOWED_ORIGIN` | Frontend (local dev only) | Optional local LAN IP added to Next.js `allowedDevOrigins` when testing on mobile over local Wi-Fi. |
| `ROOM_HMAC_SECRET` | Cloudflare Worker secret | Random secret used to derive opaque HMAC room IDs. Set via `npx wrangler secret put ROOM_HMAC_SECRET`. |
| `ALLOWED_ORIGINS` | `worker/wrangler.toml` `[vars]` | Comma-separated list of allowed production frontend origins (e.g. `https://<your-app>.vercel.app`). |

## Production Deployment

### 1. Deploy the Signaling Worker (Cloudflare Workers Free)

```bash
cd worker
npm install
npx wrangler login
npx wrangler secret put ROOM_HMAC_SECRET
npx wrangler deploy
```

Note the resulting `wss://<your-worker-subdomain>.workers.dev/ws` endpoint.

### 2. Deploy the Frontend (Vercel Hobby)

1. Import the repository into Vercel.
2. Add the environment variable:
   ```text
   NEXT_PUBLIC_SIGNALING_URL=wss://<your-worker-subdomain>.workers.dev/ws
   ```
3. Deploy the project and note your production URL (`https://<your-app>.vercel.app`).

### 3. Lock Down Allowed Origins

Update `ALLOWED_ORIGINS` in `worker/wrangler.toml` to your production frontend origin and redeploy the worker:

```bash
cd worker
npx wrangler deploy
```

## Verification and Tests

```bash
# Frontend: typecheck, 24 unit/engine/hotspot/zip tests, and production build
npm run typecheck
npm test
npm run build

# Signaling Worker: typecheck and 10 protocol/bridge security tests
cd worker
npm run typecheck
npm test
```
