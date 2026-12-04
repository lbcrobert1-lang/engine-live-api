# Transit Telemetry Cloud Relay v4

Ingestion → normalization → signed relay, built to survive Cloudflare on datacenter egress.

## Path ladder (each tier auto-triggers on failure)
1. **Worker relay** — a Cloudflare Worker fetches from a Cloudflare colo. CF→CF rarely challenges.
2. **Chrome-TLS HTTP** — cipher/sigalg/curve parity with Chrome 130, full Sec-Fetch set, persistent `cf_clearance` replay.
3. **Stealth Chromium** — persistent profile, JS-surface patches, Turnstile widget click, solver-token injection.
4. **Egress rotation** — an IP that draws `IP_FAIL_THRESHOLD` challenges is cooled and the next proxy takes over.

`cf_clearance` is bound to IP + UA, so the UA is constant and egress is sticky. That is why rotating
proxies without sticky sessions fails.

## Deploy the Worker (do this first)
    cd cloudflare-worker
    npx wrangler deploy
    npx wrangler secret put RELAY_SECRET

Then set `RELAY_URL` and the same `RELAY_SECRET` on Render.

## Render notes
- Use the **Docker** runtime, not Node — the native runtime has no Chromium.
- Free tier is 512 MB; Chromium needs ~320 MB. Use Starter, or set `POLL_INTERVAL_MS=20000` and `BROWSER_IDLE_MS=300000`.
- Free services sleep after 15 min idle. Point an external pinger at `/live` every 5 min, or set `SELF_PING_URL`.
- Mount a **Disk** at `/app/.state` with `STATE_DIR=/app/.state`, otherwise cookies and the spool die on every deploy.
- Region `singapore` is lowest-latency to the upstream.

## Egress
If tiers 1–3 still trip Cloudflare, add residential sticky proxies to `PROXY_URL` (comma-separated).
That is the definitive fix for a flagged ASN.

## Endpoints
`/live` `/health` `/ready` `/status` `/metrics` `/egress` `POST /challenge`

`HEALTH_TOKEN` gates all but `/live`.

## Push contract
`POST` with `X-Sync-Token`, `X-Sync-Timestamp`, `X-Sync-Signature: sha256=HMAC(ts + "." + body)`.
Accept 2xx/3xx. Failures spool to disk and replay every 20 s.