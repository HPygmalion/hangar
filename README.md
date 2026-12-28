<div align="center">
  <img src="public/favicon.png" alt="Sublink Worker" width="120" height="120"/>

  <h1><b>Sublink Worker</b></h1>
  <h5><i>One Worker, All Subscriptions</i></h5>

  <p><b>A lightweight TypeScript subscription converter and manager for proxy protocols, deployable on Cloudflare Workers, Vercel, Node.js, or Docker.</b></p>

  <p>
    <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/HPygmalion/sublink-worker">
      <img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare Workers" height="32"/>
    </a>
    <a href="https://vercel.com/new/clone?repository-url=https://github.com/HPygmalion/sublink-worker&env=KV_REST_API_URL,KV_REST_API_TOKEN&envDescription=Vercel%20KV%20credentials%20for%20data%20storage&envLink=https://vercel.com/docs/storage/vercel-kv">
      <img src="https://vercel.com/new/clone/button.svg" alt="Deploy to Vercel" height="32"/>
    </a>
  </p>
</div>

> **Fork notice:** This is a maintained fork of [7Sageer/sublink-worker](https://github.com/7Sageer/sublink-worker), used in production since 2026. It keeps the upstream MIT license and adds subscription-compatibility fixes, CI checks, and group-policy work described in [NOTICE](NOTICE). Create your **own** KV namespace before deploying (see Quick Start) — do not reuse the maintainer's namespace ID in `wrangler.toml`.

## 🚀 Quick Start

### Cloudflare Workers

```bash
npm install
npx wrangler kv namespace create SUBLINK_KV   # copy the returned id into wrangler.toml
npm run deploy
```

Local development: `npm run dev`

### Node.js

```bash
npm run dev:node   # http://localhost:8787 (PORT env overrides)
```

### Docker

```bash
docker build -t sublink-worker .
docker run --rm -p 8787:8787 sublink-worker
# or: docker compose up -d   (includes Redis)
```

### Vercel

Set `KV_REST_API_URL` and `KV_REST_API_TOKEN`, then deploy with Vercel (`npm run build` produces `dist/vercel/`).

## ✨ Features

### Supported Protocols

ShadowSocks • VMess • VLESS • Hysteria2 • Trojan • TUIC • AnyTLS

### Client Support

Sing-Box • Clash (Mihomo) • Xray/V2Ray • Surge • subconverter external config

### Input Support

- Base64 subscriptions and share-link lists
- HTTP/HTTPS subscription URLs (multiple sources can be combined)
- Full configs: Clash YAML, Sing-Box JSON, Surge INI

### Core Capabilities

- Web UI for building conversions and short links
- Fixed/random short links backed by KV (`/c/:code`, `/b/:code`, `/s/:code`, `/x/:code`)
- Direct conversion endpoints: `/clash`, `/singbox`, `/surge`, `/xray`, `/subconverter`
- Predefined rule sets (`minimal`, `balanced`, `comprehensive`) via `selectedRules`, plus per-request `customRules`
- Group-by-country output and provider subscriptions for Clash targets
- Multi-language UI (Chinese, English, Persian, Russian)

## 📖 Usage

### Conversion query parameters

| Parameter | Description |
| --- | --- |
| `config` | Subscription URL(s) and/or inline share links, newline-separated |
| `selectedRules` | Preset name (`minimal` / `balanced` / `comprehensive`) or JSON array of rule names |
| `customRules` | JSON array of custom routing rules (see below) |
| `group_by_country` | `true` to group nodes by country |
| `include_auto_select` | `false` to hide the Auto Select group |
| `ua` | Force a client User-Agent for format selection |

Custom rules accept `name`, `domain_suffix`, `domain_keyword`, `ip_cidr`, `src_ip_cidr`, `protocol`, `site`, `ip`, and an optional `default` naming the first-selected member (for example `"DIRECT"` or `"REJECT"`):

```json
[{ "name": "Self-hosted", "domain_suffix": ["example.com"], "default": "DIRECT" }]
```

### How subscription (provider) nodes are grouped

For Clash targets, a subscription URL stays a remote `proxy-provider` instead of being inlined:

- **Auto Select** (url-test pool) and **Manual Switch** include provider nodes exactly like inline proxies, so a flat union is tested and pickable.
- **Node Select** and service groups reach provider nodes through the country groups (for example `🇯🇵 Japan`, narrowed with `use` + `filter`) in country mode, and attach providers directly in flat mode.
- Sing-box, Surge, and Xray targets fetch and convert provider nodes inline at build time, so the same nodes appear as ordinary proxies there.

Built-in groups default sensibly: Microsoft/Apple/Private/Location:CN start on `DIRECT`, Ad Block starts on `REJECT` (still switchable; Sing-box routes it to the reject action directly).

### Runtime state

Cloudflare Workers uses the `SUBLINK_KV` binding from `wrangler.toml`. Node/Vercel use Redis (`REDIS_URL`), then Upstash/Vercel KV (`KV_REST_API_URL` + `KV_REST_API_TOKEN`), then in-memory storage unless `DISABLE_MEMORY_KV=true`. Optional tunables: `CONFIG_TTL_SECONDS`, `SHORT_LINK_TTL_SECONDS`, `PORT` (Node, default `8787`).

## 🛠 Development

```bash
npm run typecheck   # strict src/api types + full test/script check
npm test            # Vitest with the Workers pool (see vitest.config.ts)
npm run build       # Vercel bundle into dist/vercel/
npm run dev         # Wrangler local dev
npm run dev:node    # esbuild bundle + Node server
npm run check:clients
```

See [AGENTS.md](AGENTS.md) for architecture notes for contributors and coding agents.

## 🤝 Contributing

Issues and pull requests are welcome. Please run `npm run typecheck` and
`npm test` before submitting.

## 📄 License

MIT — see [LICENSE](LICENSE). This fork is [NOTICE](NOTICE)-documented against upstream [7Sageer/sublink-worker](https://github.com/7Sageer/sublink-worker).
