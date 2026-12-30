<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/hangar-icon-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="public/hangar-icon-light.svg">
    <img src="public/hangar-icon.svg" width="128" height="128" alt="Hangar">
  </picture>
</p>

<h1 align="center">Hangar（机库）</h1>

单管理员、运行在 **Cloudflare Workers 免费版**（D1 + Cron + Static Assets）上的订阅聚合与转换控制塔。

把机场订阅链接和自建节点文本汇入一处，用源级算子整理节点、用策略模板生成客户端分组，再通过带配额和缓存保护的 `/sub/:token` 发放订阅。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/HPygmalion/hangar)

## 核心能力

- **订阅源**：支持机场订阅 URL 与自建节点文本；机场默认每 6 小时刷新，自建源默认仅手动刷新。
- **源级算子链**：排除 / 保留匹配、正则替换、地区标识、模板重命名、排序、去重、移除标识；仅用声明式算子，不执行 `eval`。
- **快照门禁**：节点数骤降或 `node_key` 大幅变化时进入 `pending_review`，冻结旧快照并等待管理员确认。
- **策略模板**：`minimal` / `balanced` / `comprehensive` 规则集 + 按模板勾选任意内置规则（识别为预设或自定义），支持国家分组、自动选择、自定义分组（表单/JSON 双编辑）与按目标格式的分组预览。
- **订阅出口**：Clash（Mihomo）、Sing-box 1.14+、Surge、V2Ray 节点链接四种格式；可按全部、关键词或手动选择节点。
- **配额与缓存**：月度 / 总量拉取次数配额或跟随上游流量软限；原子计数、渲染前状态落盘、上一版缓存兜底。链接轮换保留最近多代旧链接的 7 天「已轮换」(410) 提示期。
- **诊断与记录**：出口详情区分下发预检、干跑渲染、格式兼容与最近真实拉取；拉取记录支持状态/出口/时间筛选与详情抽屉。
- **设置**：新建源与出口的默认值（格式、刷新间隔、默认模板）持久化保存。
- **安全边界**：缺少 `ADMIN_PASSWORD` / `SESSION_SECRET` / `ENCRYPTION_KEY` 时管理入口 fail-closed；订阅 payload AES-256-GCM 静态加密；Token 仅保存 SHA-256 哈希；抓取拒绝 IP 字面量与内网域名，限制重定向、协议降级、超时和响应体大小。

## 架构

- Worker：`hanger`（注意带 `e`）
- D1 数据库：`hangar`
- 入口：`src/worker.ts`
- 管理台与 API：`src/hangar/app.tsx`
- 独立渲染入口：`src/hangar/render.ts`
- D1 访问与状态迁移：`src/hangar/store.ts`
- 抓取、算子、快照门禁：`src/hangar/refresh.ts`

Hangar 只面向 Cloudflare Workers。静态资源位于 `public/`，通过 Static Assets 提供；`wrangler.toml.example` 给出完整的 D1、Cron 与资源绑定示例。

## 部署

### 方式 A：一键部署（推荐）

点击上方的 **Deploy to Cloudflare** 按钮，登录 Cloudflare 和 GitHub 后：

1. 确认 Cloudflare 为你复制出的新仓库名称和 Worker 名称。
2. 在 **Select D1 数据库** 中选择已有数据库，或选择 **+ 新建** 创建（建议命名 `hangar`）。
3. 按页面提示填写 `ADMIN_PASSWORD`、`SESSION_SECRET` 和 `ENCRYPTION_KEY`。
4. 点击部署。Cloudflare 会把选中的 D1 写入新仓库的 `wrangler.toml`，执行 `migrations/` 中的迁移并部署 Worker。
5. 部署后如需自定义域名，打开 Worker → **Settings → Domains & Routes → Add → Custom Domain** 添加即可。

该方式不需要在本机安装 Node.js 或 Wrangler。

### 方式 B：手动在 Cloudflare Dashboard 以 Fork 部署

如果希望使用自己的 Fork，或想自己检查每一步配置，可以按以下步骤操作：

1. **Fork 本项目**：在 GitHub Fork 本仓库。
2. **创建 D1 并填写 `database_id`**：在 Cloudflare Dashboard 打开 **Workers & Pages → 存储和数据库（Storage & databases）→ D1 SQL database**，新建数据库 `hangar`（也可以使用其他名称）。复制该数据库的 Database ID，在你 Fork 的 `wrangler.toml` 中把 `[[d1_databases]]` 下的 `database_id` 改为这个 ID；如果数据库名称不是 `hangar`，同时修改 `database_name`。然后提交并推送。
   - 如需修改 Worker 名称，同时修改 `wrangler.toml` 的 `name = "hanger"`。Cloudflare 创建的 Worker 名称必须与它完全一致。
3. **创建 Worker 并连接 Fork**：打开 **Workers & Pages → 创建应用程序（Create application）→ Continue with GitHub**，授权后选择你的 Fork。生产分支选 `main`，根目录保持 `/`，**Build command 留空**，**Deploy command 填 `npm run deploy`**，然后确认部署。`npm run deploy` 会先执行 `migrations/` 中的数据库迁移，再部署 Worker；之后每次向 `main` 推送都会自动构建并部署。
   - `wrangler.toml` 会带上 `DB` 绑定、Static Assets 和每小时 Cron，不需要在控制台重复添加。
   - 如果部署命令保留默认的 `npx wrangler deploy`，首次部署前需要在 D1 的 **Console** 中按文件名顺序执行 `migrations/` 中的 SQL 文件，或在本机运行 `npx wrangler d1 migrations apply DB --remote`。
4. **填写密钥**：部署完成后，打开这个 Worker → **Settings → Variables and Secrets → Add → Secret**，添加以下三项并保存部署：
   - `ADMIN_PASSWORD`：管理员登录密码。
   - `SESSION_SECRET`：会话签名密钥，可用 `openssl rand -hex 32` 或密码管理器生成 32 字节随机值。
   - `ENCRYPTION_KEY`：订阅源加密密钥，用同样的方式生成 32 字节随机值。
   - 这些是 **Worker 运行时密钥**，请填写在 **Variables and Secrets**，不要填到 Build variables and secrets。轮换所需的可选 `ENCRYPTION_KEY_PREV` 也在同一位置添加。
5. **配置自定义域名（可选）**：打开 Worker → **Settings → Domains & Routes → Add → Custom Domain**，输入已托管在同一个 Cloudflare 账号下的域名（例如 `hangar.example.com`），确认添加。Cloudflare 会自动创建 DNS 记录并签发证书。暂时不绑定域名时可直接使用 `https://<Worker 名称>.<你的子域>.workers.dev`；若只想使用自定义域名，可在 `wrangler.toml` 中把 `workers_dev` 改为 `false` 后重新部署。
6. **登录**：打开 `https://<你的域名或 workers.dev 地址>/login`，使用 `ADMIN_PASSWORD` 登录。

> 仓库根目录的 `wrangler.toml` 默认使用全零占位 `database_id`，部署前必须替换为自己的 D1 ID。
>
> Worker 名称注意：仓库名是 `hangar`，但配置中的 Worker 名是 `hanger`。在 Dashboard 创建 Worker 时请把名称设为 `hanger`；如果 Dashboard 已创建为 `hangar` 或其他名字，就把 `wrangler.toml` 的 `name` 改成相同值后再部署。

### 方式 C：Wrangler CLI（可选）

前置条件：Node.js 20+、Cloudflare 账号。

```bash
npm ci

# 如果尚未创建 D1，先运行下面的命令并把返回的 database_id 填入 wrangler.toml
# npx wrangler d1 create hangar

# 生成并设置三项必需密钥（不要把真实值写入仓库）
openssl rand -base64 24 | npx wrangler secret put ADMIN_PASSWORD
openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET
openssl rand -hex 32 | npx wrangler secret put ENCRYPTION_KEY

npm run deploy
```

`npm run deploy` 会先执行 `migrations/` 中的数据库迁移，再部署 Worker。部署后访问 `https://<你的 Worker 域名>/login`，使用 `ADMIN_PASSWORD` 登录。也可以在部署后通过控制台配置自定义域名，步骤同方式 A。

### 本地开发

```bash
cp .env.example .dev.vars        # 填入本地测试用的三项密钥
npx wrangler d1 migrations apply DB --local
npm run dev
```

## 路由

| 路径 | 用途 |
|---|---|
| `/` | 欢迎页 |
| `/login` | 管理员登录 |
| `/admin` | 管理台 |
| `/sub/:token` | 订阅出口；Token 仅首次展示，数据库仅存哈希 |

## 运行边界

| 项目 | 当前策略 |
|---|---|
| Source / Output 节点数 | 最多 100 |
| `nodes_json` / 单条渲染缓存 | 1,500,000 UTF-8 bytes |
| D1 单行保护线 | 1,500,000 bytes，低于 2,000,000-byte 平台上限 |
| 上游响应体 | 最多 5,000,000 bytes |
| Cron | 每小时一次，每轮最多刷新 1 个源 |
| 输出格式 | Clash（Mihomo）、Sing-box 1.14+、Surge、V2Ray 链接列表 |

这些限制集中在 `src/config/hangarLimits.ts`。实际线上计费 CPU 与 D1 行开销仍应结合真实流量观察。

## 密钥与轮换

- `ADMIN_PASSWORD`：管理员登录密码。
- `SESSION_SECRET`：管理会话签名密钥；修改后旧会话立即失效。
- `ENCRYPTION_KEY`：订阅源 payload 加密密钥；密文格式为 `v1:<keyId>:<iv>:<ciphertext>`。
- `ENCRYPTION_KEY_PREV`：可选。轮换前把旧密钥放到这里，刷新全部源后再移除。
- 丢失 `ENCRYPTION_KEY` 且没有旧密钥时，历史 `payload_enc` 无法解密，需要重新录入订阅源。

不要把真实订阅 URL、Token、密码或 Cloudflare 资源 ID 提交到仓库、Issue 或测试夹具。

## 开发与验证

```bash
npm run typecheck    # src 严格检查 + tests/scripts 检查
npm test             # Vitest + Cloudflare Workers/Miniflare 测试
npm run build        # Wrangler dry-run 打包，不上传
npm run check:clients -- sing-box /path/to/sing-box
npm run check:clients -- mihomo /path/to/mihomo
npm run bench:phase0 # 可选：生成 /tmp/hangar-phase0-bench.json
```

CI 会运行类型检查、测试、Wrangler dry-run，以及真实 Sing-box / Mihomo 客户端兼容检查。

## 参与和反馈

- 贡献说明：[CONTRIBUTING.md](CONTRIBUTING.md)
- 安全问题：[SECURITY.md](SECURITY.md)

## 许可

MIT License，详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
