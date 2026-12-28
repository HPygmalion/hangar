# AGENTS.md

## Collaboration

- Reply in Chinese by default; code comments in English, explaining *why*, not *how*.
- Be concise and direct. Point out flawed requirements instead of flattering them.
- KISS / DRY: reuse or refactor existing code before adding new modules.

## Project overview

Hangar is a single-admin subscription aggregation and conversion control tower for the Cloudflare Workers Free ecosystem (D1 + Cron + Static Assets). It aggregates airport subscriptions and self-hosted node text, runs declarative source operators, renders Clash / Sing-box / Surge / V2Ray outputs from policy templates, and serves `/sub/:token` with quotas and recovery caches.

Stack: TypeScript + Hono (JSX SSR) + D1 + Vitest (`@cloudflare/vitest-pool-workers`) + Wrangler + js-yaml.

## Commands

- `npm run dev` — Wrangler local dev
- `npm run typecheck` — strict src/types + tests/scripts checks
- `npm test` — Vitest + Miniflare/D1 integration tests
- `npx wrangler d1 migrations apply DB --local` — apply migrations locally
- `npm run deploy` — deploy the `hanger` Worker with Wrangler

## Architecture

- Entry: `src/worker.ts`. When `env.DB` exists, all requests go to `createHangarApp()` (`src/hangar/app.tsx`); `scheduled()` runs at most one due source plus 90-day pull cleanup.
- `src/hangar/store.ts` owns D1 queries and state transitions; `refresh.ts` owns fetch → normalize → operators → toxic-snapshot gate (`pending_review`) → fenced claim writes; `gateway.ts` owns `/sub/:token`, token rotation, cache state machine and atomic quota consumption.
- `src/hangar/render.ts` is the only Hangar render path: standard nodes + policy template → client config. It never calls `parseCustomItems()`, clears `proxy-providers` / `outbound_providers`, leaves `providerUrls = []`, and never applies config overrides or pending user groups. Never echo the incoming request URL into Surge config.
- Country is detected before operators and stored on each node; `GroupPlan` takes an optional explicit country map (`countryByName`). Unknown countries go to an `Other` group when explicit mapping is supplied.
- Limits live in `src/config/hangarLimits.ts`; do not hardcode different limits in handlers.

## Security and data contracts

- Required secrets: `ADMIN_PASSWORD`, `SESSION_SECRET`, `ENCRYPTION_KEY` (optional `ENCRYPTION_KEY_PREV`). Missing secrets must fail closed for `/login`, `/admin/*` and `/admin/api/*`.
- `payload_enc` format: `v1:<keyId>:<iv>:<ct>` with AES-256-GCM, random 12-byte IV, and AAD `source:<id>:<kind>`. Key IDs derive from the key material; never log plaintext payloads, subscription URLs, tokens, passwords, or account IDs.
- Output tokens: `hgr_` + 32 random bytes base64url; store SHA-256 only, display once, keep `prev_token_hash` for 7 days to return `410 token_rotated`.
- Pulls: atomic quota increment only after bytes are ready; rejected requests never consume quota. Cache `rendering` must be persisted before render so hard kills fall back to `output_cache_prev`.
- Source refresh claims are fenced by `claim_id` / `claim_until`; pending snapshots require matching `ops_version` and `pending_snapshot_hash` to accept.
- Source operators are declarative only (no `eval`), patterns are length/backreference/nested-quantifier checked, and node names are stripped of control characters before rendering.
- SafeFetcher: http/https only, no URL userinfo, no IP literals/private hostnames, manual redirects ≤3, no HTTPS→HTTP downgrade, 15s timeout, streaming byte cap.

## Deployment safety

- Production target for Hangar is the `hanger` Worker and its own D1 database. Do not touch legacy `SUBLINK_KV`, `/c|/s|/b|/x/:code`, or `cn.qing.pp.ua` during migration.
- `wrangler.toml` keeps a placeholder `database_id`; replace it locally when deploying and never commit real account/resource IDs.
- Legacy Sublink modules remain in the repo for historical tests but are unreachable whenever `DB` is bound to the Worker.

## Local files (gitignored, never commit)

- `AGENTS.local.md` / `CLAUDE.local.md`
- `.claude/settings.local.json`
- `.roadmap/`
- `.dev.vars`, `.env*`, `.wrangler/`
