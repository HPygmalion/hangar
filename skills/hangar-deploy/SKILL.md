---
name: hangar-deploy
description: Deploy, upgrade, migrate, verify, and troubleshoot Hangar on Cloudflare Workers (D1 + Cron + Static Assets) using wrangler or cf CLI.
---

# Hangar Deploy Skill

Use this skill whenever the user asks to deploy, upgrade, migrate, or verify **Hangar** (`https://github.com/HPygmalion/hangar`) on Cloudflare Workers.

## Safety Rules (Always Follow)

- **Never print, log, or commit secret values** (`ADMIN_PASSWORD`, `SESSION_SECRET`, `ENCRYPTION_KEY`, `CLOUDFLARE_API_TOKEN`).
- **Never rotate or overwrite `ENCRYPTION_KEY` on an existing instance** unless the user explicitly accepts losing encrypted source payloads.
- **Never replay `bootstrap.sql` on an already-initialized database.** Use incremental `wrangler d1 migrations apply DB --remote` instead.
- **Keep real `database_id` out of public git commits** when working directly in a public repository. Use a local/temporary config override or the user's private deployment repository.
- **Ask before destructive operations** (deleting an existing Worker or D1 database).
- **Prefer official stable releases** (`latest` tag on GitHub) unless the user explicitly requests a prerelease/beta or commit SHA.

## Prerequisites

1. Verify Node.js >= 20 and authentication:
   - Check which CLI is available: `which wrangler cf`
   - Verify auth: `npx wrangler whoami` (or `cf auth whoami`)
   - Confirm the target Cloudflare **Account ID** with the user if multiple accounts exist.
2. Required bindings & secrets:
   - D1 binding name: `DB` (default database name: `hangar`)
   - Worker name: `hanger` (unless user chooses a custom name — must match `wrangler.toml`)
   - Cron trigger: `*/15 * * * *` (heartbeat; actual per-source schedule comes from `refresh_minutes`; optional `CRON_BATCH_LIMIT` var controls max sources refreshed per tick, default `1`, max `10`)
   - Static Assets binding: `ASSETS` (`./public`, `run_worker_first = ["/login", "/admin", "/admin/*", "/sub/*"]`)
   - Compatibility: `compatibility_date = "2024-07-24"`, `compatibility_flags = ["nodejs_compat"]`
   - Secrets:
     - `ADMIN_PASSWORD` (user-chosen admin login password)
     - `SESSION_SECRET` (`openssl rand -hex 32`)
     - `ENCRYPTION_KEY` (`openssl rand -hex 32`)

## Flow A: Fresh Install (First-Time Deploy)

1. Clone or checkout the latest stable release of `https://github.com/HPygmalion/hangar`:
   ```bash
   git clone https://github.com/HPygmalion/hangar.git
   cd hangar
   LATEST_TAG="$(git ls-remote --tags --refs origin 'v*' | awk -F/ '{print $3}' | grep -vE 'alpha|beta|rc' | sort -V | tail -n1)"
   git checkout "$LATEST_TAG"
   npm ci
   ```
2. Check for an existing D1 database; create one if missing:
   ```bash
   npx wrangler d1 list
   npx wrangler d1 create hangar   # skip if already created
   ```
3. Configure `wrangler.toml` (set `name` if customized, set `database_name`, replace the placeholder `database_id` with the real UUID — do not push real ID back to the public upstream repo).
4. Apply migrations and deploy Worker:
   ```bash
   npm run deploy
   ```
   (`npm run deploy` runs `wrangler d1 migrations apply DB --remote && wrangler deploy`.)
5. Set the three runtime secrets (generate random 32-byte hex values for `SESSION_SECRET` and `ENCRYPTION_KEY`, prompt user for `ADMIN_PASSWORD`):
   ```bash
   npx wrangler secret put ADMIN_PASSWORD
   npx wrangler secret put SESSION_SECRET
   npx wrangler secret put ENCRYPTION_KEY
   ```
   *(Pipe values via stdin so secrets never appear in shell history or logs.)*
6. Run **Verification** below.

## Flow B: Upgrade Existing Instance (Preserving Data & Secrets)

Works for instances originally deployed via **One-Click Button**, **Agent/Wrangler**, **Workers Builds**, or **Dashboard Single-File Manual Upload** (as long as `bootstrap.sql` seeded `d1_migrations`).

1. Inspect current state before making changes:
   - Worker name, account ID, D1 database ID, custom domain/route.
   - Confirm existing secrets (`ADMIN_PASSWORD`, `SESSION_SECRET`, `ENCRYPTION_KEY`) are present using `npx wrangler secret list`. **Do not overwrite `ENCRYPTION_KEY`.**
   - Record a D1 Time Travel bookmark / current timestamp before migrating (Free plan retains 7 days, Paid retains 30 days).
2. Check applied vs pending migrations:
   ```bash
   npx wrangler d1 migrations list DB --remote
   ```
   *(If migrating from an old manual install where `d1_migrations` is missing or empty, stop and check existing tables/columns with `npx wrangler d1 execute DB --remote --command "SELECT name FROM sqlite_master WHERE type='table';"` before applying anything!)*
3. Fetch the target stable release tag, run `npm ci`, keep the user's `wrangler.toml` (`name`, `database_name`, `database_id`, routes), then run:
   ```bash
   npm run deploy
   ```
4. Run **Verification** below.

## Flow C: Verification (Smoke Test)

Check all of the following on the deployed Worker URL (`https://<worker>.<subdomain>.workers.dev` or custom domain):

1. `GET /` returns HTTP `200` (landing page renders).
2. `GET /login` returns HTTP `200` (not `404` — a `404` means missing secrets).
3. `GET /favicon.svg` and `GET /hangar-icon.svg` and `GET /hangar-qrcode.js` return HTTP `200`.
4. `GET /sub/nonexistent-token` returns HTTP `404` (gateway reachable).
5. On upgrades: confirm admin login works, existing sources decrypt cleanly, existing `/sub/:token` links return `200` (or expected headers including `Content-Disposition` and `profile-title`), and cron trigger is still registered (default `*/15 * * * *`).

## Flow D: Troubleshooting & Rollback

- **`/login` returns `404`**: Fail-closed protection triggered — one or more of `ADMIN_PASSWORD`, `SESSION_SECRET`, `ENCRYPTION_KEY` is missing. Verify via `npx wrangler secret list`.
- **D1 migration failed midway**: Do **not** blindly replay `0013` or `0014` (`0013` adds a column, `0014` backfills rows without a unique constraint). Inspect `d1_migrations` and table schema first; if needed, restore via D1 Time Travel (`wrangler d1 time-travel restore DB --timestamp=<ISO>`).
- **Worker deploy failed after migrations succeeded**: Hangar migrations follow Expand-Contract (backward-compatible). Keep the previous Worker version running (or roll back code with `npx wrangler rollback`) while fixing the build/deploy issue.
- **Historical sources fail to decrypt after upgrade**: `ENCRYPTION_KEY` was changed or dropped. Restore the original `ENCRYPTION_KEY` (or temporarily supply the old key in `ENCRYPTION_KEY_PREV` if rotating).
- **Stale Workers Builds trigger**: Check Cloudflare Dashboard → Worker → Settings → Builds (or `cf builds triggers list`) if a previously connected Git repository was deleted or renamed.
