# Hangar（机库）

单管理员、面向 Cloudflare Workers 免费版生态（D1 + Cron + Static Assets）的订阅聚合与转换控制塔。

把机场订阅链接和自建节点文本汇入一个控制塔，用源级算子整理节点、用策略模板生成客户端分组，再以 `/sub/:token` 发放带配额和缓存保护的订阅链接。

## 功能

- **订阅源**：支持机场订阅 URL 和自建节点文本（分享链接列表），静态加密存储，按源设置刷新间隔（机场默认 6 小时、自建默认仅手动）。
- **源级算子链**：排除/保留匹配、正则替换、地区标识、模板重命名、排序、去重；全部在刷新时执行，不使用 `eval`。
- **有毒快照门禁**：节点数骤降或 `node_key` 大幅变化时进入 `pending_review`，冻结旧节点快照并保留用量更新，等待管理员确认。
- **策略模板**：`minimal` / `balanced` / `comprehensive` 规则集，支持国家分组、自动选择、自定义 `customRules` 与实时分组预览。
- **订阅出口**：Clash（Mihomo）、Sing-box、Surge、V2Ray（仅节点列表）四种格式；可按全部节点 / 名称筛选 / 手动节点键选择。
- **配额与缓存**：拉取次数配额（月度/总量）或跟随上游流量软限；原子计数防超发，渲染前先写 `rendering` 状态，强杀后可直出上一版缓存；`/sub/:token` Token 只存 SHA-256 哈希，重新生成后旧链接 7 天内返回 `410`。
- **安全边界**：缺 `ADMIN_PASSWORD` / `SESSION_SECRET` / `ENCRYPTION_KEY` 时管理路径 fail-closed；抓取拒绝裸 IP 和内网域名、手动跟跳 ≤3 跳、禁止 HTTPS→HTTP 降级、15 秒超时、响应流式读取并限制大小。

## 快速部署（约 5 分钟）

前置：Node.js ≥ 18、Cloudflare 账号、本地可用的 `wrangler`（`npm install` 会安装）。

```bash
npm install
npx wrangler d1 create hangar
# 把输出的 database_id 填入 wrangler.toml 的 [[d1_databases]]
npx wrangler d1 migrations apply DB --remote

# 生成并设置密钥（不要把真实值写进仓库）
openssl rand -base64 24 | npx wrangler secret put ADMIN_PASSWORD
openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET
openssl rand -hex 32 | npx wrangler secret put ENCRYPTION_KEY

npm run deploy
```

部署成功后打开 `https://hanger.<你的子域>.workers.dev/login`，用 `ADMIN_PASSWORD` 登录。Worker 名为 `hanger`，默认开启 `workers_dev`，并注册一条 `0 * * * *` 的 Cron（每次最多刷新 1 个到期源）。

本地开发：

```bash
npx wrangler d1 migrations apply DB --local
npm run dev
```

最低限要求 `ADMIN_PASSWORD`、`SESSION_SECRET`、`ENCRYPTION_KEY` 三项；`wrangler.toml.example` / `.env.example` 提供配置模板，`.dev.vars` 与 `.env*` 已被 `.gitignore` 排除。

## Cloudflare Workers 免费版注意项

| 限制 | 取值 | 本项目的应对 |
|---|---|---|
| CPU | 10 ms / 请求（本地未实测生产 CPU） | 算子只在刷新时执行；出口预渲染缓存 + `output_cache_prev` 兜底 |
| 内存 | 128 MB / isolate | 不使用 `deepCopy` 层叠副本，流式响应封顶 |
| Subrequests | 50 / 请求 | Cron 每轮最多刷新 1 个源 |
| 并发出站 | 6 | 单源刷新串行 claim，不并发抓多源 |
| Cron Triggers | 5 / 账号 | 只用 1 条每小时触发的 Cron |
| D1 单行 | 2,000,000 bytes | 软上限 1.5 MB，列表查询不取大文本列 |
| 出站到原始 IP | 403（Error 1003）/ 私网域名 530（1016） | 加源即拒绝原始 IP、内网保留域名 |

### 保存期硬上限（`src/config/hangarLimits.ts`）

| 常量 | 值 | 依据 |
|---|---:|---|
| `maxSourceNodes` | 100 | 100 节点最重 Clash 本地 workerd 预览 ~4 ms；300 节点 ~7 ms，按 5 ms 余量门槛向下取 100 |
| `maxOutputNodes` | 100 | 同上 |
| `maxSourceNodesJsonBytes` | 1,500,000 | D1 2 MB 单行上限留 0.5 MB 余量 |
| `maxRenderedCacheBytes` | 1,500,000 | 同上 |
| `maxFetchBytes` | 5,000,000 | 上游响应流式读取上限 |

> 以上为本地 Node/Miniflare（workerd）代理测量，不代表 Cloudflare 线上真实计费 CPU；上线后按真实流量和 `pulls` 记录继续校准。

## 机场抓不到或封 Cloudflare 出口 IP 时

机场订阅 URL 在 Worker 出站被拒时，管理员可在本机拉取订阅文本，在「订阅源」里以**自建节点文本**类型粘贴节点分享链接。Hangar 不提供中转抓取代理，也不会把原始订阅 URL 写进任何渲染产物。

## 密钥轮换与丢失

- 轮换前把新值写入 `ENCRYPTION_KEY`，并把旧值写入 `ENCRYPTION_KEY_PREV`；对全部源刷新一次后，再删除 `ENCRYPTION_KEY_PREV`。密文格式为 `v1:<keyId>:<iv>:<ciphertext>`，`keyId` 由密钥内容派生，用于识别新旧密钥。
- 丢失 `ENCRYPTION_KEY` 且没有 `ENCRYPTION_KEY_PREV` 时，历史 `payload_enc` 无法解密，需要重新添加并抓取订阅源；已缓存的节点快照仍可用于已建立的出口。
- `ADMIN_PASSWORD` / `SESSION_SECRET` 变更后，旧管理会话立即失效。

## 开发

```bash
npm run typecheck       # src/api 严格类型 + tests/scripts
npm test                # Vitest（含 Miniflare/D1 集成）
npm run dev             # wrangler 本地开发
npm run deploy          # wrangler 部署
```

核心代码在 `src/hangar/`：`app.tsx`（Hono 管理台与 API）、`gateway.ts`（`/sub/:token` 配额与缓存状态机）、`refresh.ts`（抓取/算子/有毒门禁/claim）、`safeFetch.ts`、`render.ts`（唯一独立渲染入口）、`store.ts`（D1 访问）、`crypto.ts`、`operators.ts`、`intake.ts`。

## 许可与致谢

MIT License，保留 `LICENSE` 原文（`Copyright (c) 2024 7Sageer`）。架构与部分实现源自 Sublink Worker，详见 [NOTICE](NOTICE) 的来源致谢；项目中未使用 Sub-Store（AGPL）或 edgetunnel（GPL）代码。
