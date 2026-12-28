# AGENTS.md

## Collaboration

- Reply in Chinese by default; code comments in English, explaining *why*, not *how*.
- Be concise and direct. Point out flawed requirements instead of flattering them.
- Functional style preferred; reuse or refactor existing code before adding new modules.
- KISS / DRY: start from first principles, beware of XY problems.

## Project overview

Sublink Worker is a multi-runtime subscription converter: it turns proxy
subscriptions (share links, Base64 lists, full Clash/Sing-box/Surge configs)
into client output (Clash, Sing-box, Surge, Xray, subconverter) with
optional KV-backed short links and a server-rendered web UI.
The same Hono app runs on Cloudflare Workers, Node.js, Vercel, and Docker.

Stack: TypeScript + Hono (JSX SSR) + Vitest (`@cloudflare/vitest-pool-workers`) +
Wrangler + esbuild + ioredis. Application code (`src/`, `api/`) is checked
under strict TypeScript; tests and maintenance scripts are checked by
`tsconfig.tests.json`. No ESLint/Prettier/Biome configured.

## Commands

- `npm run dev` — Wrangler local dev (Cloudflare entry)
- `npm run dev:node` — esbuild bundle + Node server (default port 8787)
- `npm run typecheck` — strict source check plus full test/script check
- `npm test` — full Vitest suite plus Vercel source-loader smoke check; `npx vitest run test/<file>.test.ts` for one file
- `npm run test:vercel` — verify `api/`'s `esbuild-register` fallback without `dist/`
- `npm run build` — Vercel bundle into `dist/vercel/`
- `npm run deploy` — `wrangler deploy`
- `npm run check:clients` — client compatibility smoke check

## Architecture

Platform entries (`src/worker.ts`, `src/platforms/node-server.ts`,
`api/index.ts`) all build one Hono app via `src/app/createApp.tsx`.
`src/runtime/*` adapts each platform; `src/adapters/kv/*` implements the
KV interface (`get` / `put` / `delete`). Shared domain contracts live in
`src/types/`: proxy/IR shapes, config formats, rule definitions, group plans,
and runtime/KV interfaces.

- **Parsing** (`src/parsers/`): `ProxyParser` dispatches per-scheme parsers
  in `src/parsers/protocols/`; subscription-level parsing auto-detects
  Clash YAML / Sing-box JSON / Surge INI / Base64.
- **Building** (`src/builders/`): `SingboxConfigBuilder`,
  `ClashConfigBuilder`, and `SurgeConfigBuilder` extend
  `BaseConfigBuilder`. `build()` is the single public exit: it parses,
  plans, renders once, caches the output, and is idempotent. Adapters only
  implement `getProxies()`, `getProxyName()`, `convertProxy()`,
  `addProxyToConfig()`, `createGroupPlan()`, `renderGroups(plan)`, and
  `renderConfig()`. Shared member composition lives in
  `builders/helpers/groupBuilder.ts`.
- **One-pass group plan** (`builders/helpers/groupPlan.ts`): computes the
  full system group layout (auto select, node select, manual switch,
  country groups, outbound groups, custom groups, fallback) in a single
  pure pass. Adapters render that plan; they must not build a group,
  discover country names later, and rewrite members.
- **Custom rules** (`src/config/customRules.ts`): one owner for parsing,
  validation, deduplication, string-list normalization, rule-set id
  sanitization, and the optional `default` member. Malformed `customRules`
  query JSON is a 400 (`InvalidPayloadError`), not a silent empty list.
- **Config override**: a full input config may override non-proxy fields;
  `proxies`, `rules`, and `rule-providers` are never overridden. Clash
  `proxy-groups` from the input are merged by `mergeUserProxyGroups()`.

## Grouping policies (do not scatter)

- **Provider attachment** is decided in one place:
  `builders/helpers/providerPolicy.ts` (`providerUseForGroup`).
  Auto Select, Manual Switch, and country groups always reference
  providers; selector-style groups (Node Select, outbounds, custom rules,
  Fall Back) attach providers only in flat mode and reach them via
  country groups in country mode.
- **Default members** are decided in one place: `outboundDefaultMember()`
  in `groupBuilder.ts` (Microsoft/Apple/Private/Location:CN → `DIRECT`,
  Ad Block → `REJECT`), applied with `withDefaultMember()`. A custom rule
  may override via its own `default` field in `customRules` — never
  hardcode a custom group's name in a builder.
- Sing-box expresses REJECT as a route action, not a selector member;
  that rendering difference belongs in the Sing-box adapter only.

## KV and deployment safety

- Cloudflare uses the `SUBLINK_KV` binding in `wrangler.toml` plus the
  `ASSETS` directory binding. The namespace ID committed in `wrangler.toml`
  is the maintainer's production namespace. **Forks must replace it with
  their own** (`npx wrangler kv namespace create SUBLINK_KV`) before deploying.
- Never commit account IDs, API tokens, KV values, or full subscription
  URLs. Provider URLs and credentials must not appear in logs, tests, or docs.
- Before production deploys, verify the target Worker's actual
  `SUBLINK_KV` binding (read-only) and stop if it does not match the
  config you intend to deploy. Do not guess IDs or create namespaces blindly.
- Node/Vercel KV priority: Redis (`REDIS_URL`) > Upstash/Vercel KV
  (`KV_REST_API_URL` + `KV_REST_API_TOKEN`) > memory fallback
  (`DISABLE_MEMORY_KV=true` disables the fallback).

## Tests

- Endpoint tests use `MemoryKVAdapter` + `createApp(runtime)`; builder
  tests assert through `build()` output.
- Provider-fetching tests mock `fetchSubscriptionWithFormat` — keep new
  provider tests on the same seam instead of hitting the network.
- New group-policy behavior needs a unit test at the policy seam
  (see `test/provider-policy.test.ts`), not only end-to-end snapshots.
- Vercel fallback loading is exercised by `npm run test:vercel`; keep the
  `.js/.jsx` → `.ts/.tsx` resolution hook in `api/loadCreateApp.ts` covered.

## Local files (gitignored, never commit)

- `AGENTS.local.md` / `CLAUDE.local.md` — personal preferences and context
- `.claude/settings.local.json` — local Claude settings
- `.roadmap/` — local planning notes

## References

- mihomo docs: https://wiki.metacubex.one/
- sing-box docs: https://sing-box.sagernet.org/
- Surge manual: https://blankwonder.gitbooks.io/surge-manual/content/
- xray docs: https://xtls.github.io/config/
