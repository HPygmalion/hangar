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
- **策略模板**：`minimal` / `balanced` / `comprehensive` 规则集 + 自由勾选内置规则（`Bilibili` 默认直连，固定附带不可关闭的「漏网之鱼」兜底组）；支持国家分组、自动选择、自定义分组（表单/JSON 双编辑），预览区分 **策略组 / 节点组** 并标出组类型与默认出口。
- **订阅出口**：Clash（Mihomo）、Sing-box 1.14+、Surge、V2Ray 节点链接四种格式；支持自动下发出口名作为客户端订阅标题（`Content-Disposition` + `profile-title`）；可按全部、关键词或手动选择节点。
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

Hangar 只面向 Cloudflare Workers。仓库根目录保持自包含，可直接用于一键部署和 CI 部署；Release 同时提供内嵌静态资源的零 `ASSETS` 单文件 `worker.js` 发行包。

## 部署

> 所有命令行（`wrangler` / `cf`）部署、升级、迁移与排障步骤均已收口到仓库内置的 [`skills/hangar-deploy/SKILL.md`](skills/hangar-deploy/SKILL.md)。

### 方式 A：一键部署（推荐）

点击上方 **Deploy to Cloudflare** 按钮，登录 Cloudflare 和 GitHub 后：

1. 确认 Cloudflare 为你复制出的新仓库名称和 Worker 名称（默认 `hanger`）。
2. 在 **Select D1 数据库** 中选择已有数据库，或选择 **+ 新建** 创建（建议命名 `hangar`）。
3. 按页面提示填写 `ADMIN_PASSWORD`、`SESSION_SECRET` 和 `ENCRYPTION_KEY`。
4. 点击部署。Cloudflare 会把选中的 D1 写入新仓库的 `wrangler.toml`，执行 `migrations/` 迁移并部署 Worker。
5. （可选）绑定自定义域名：Worker → **Settings → Domains & Routes → Add → Custom Domain**。

#### 一键部署后的升级（免 Cloudflare API Token）

仓库内置可选工作流 `.github/workflows/sync-upstream.yml`：

- 在你复制出的部署仓 **Actions** 页启用 workflows 后，会定期（或手动点击 Run workflow）检查 `HPygmalion/hangar` 最新 **正式版 Release**（跳过 Beta 预发布）。
- 默认行为：**自动提 PR**（保留你的 `wrangler.toml`，不覆盖 D1 ID），你在 GitHub 点 **Merge** 后 Cloudflare Workers Builds 自动迁移并部署新版。
- 可选全自动：在部署仓 **Settings → Secrets and variables → Actions → Variables** 新增 `HANGAR_AUTO_MERGE=true`，即可自动推送到 `main`。
- 限制说明：GitHub 默认 `GITHUB_TOKEN` 不能修改 `.github/workflows/*`；若需同步 workflow 文件变更，需自行添加含 `repo` + `workflow` 权限的 PAT Secret `UPSTREAM_SYNC_TOKEN`。

### 方式 B：复制指令给 AI Agent 部署（推荐）

把下面这段话直接复制给你的 AI Agent（Claude Code / Codex / Antigravity 等）：

```text
请帮我在 Cloudflare Workers 免费版部署/升级 Hangar（https://github.com/HPygmalion/hangar）。
请先阅读仓库内的 skills/hangar-deploy/SKILL.md，严格按其中的安全规则、流程、D1 迁移、Secret 设置和冒烟验收步骤执行。
```

### 方式 C：Cloudflare Dashboard 纯网页手动部署（无需 GitHub / CLI）

适合没有 GitHub 账号或不想使用命令行的用户。先从 [Releases](https://github.com/HPygmalion/hangar/releases/latest) 下载：

- `worker.js`（已内嵌图标与二维码脚本的单文件发行版，无需 `ASSETS` 绑定）
- `bootstrap.sql`（**仅限首次新装**，已包含 `d1_migrations` 记录，后续可无缝切回 Agent/Wrangler/Workers Builds）
- `SHA256SUMS`（可选校验）

#### 首次安装步骤
1. **创建 D1 并初始化表结构**：打开 **Workers & Pages → Storage & databases → D1 SQL database**，新建数据库 `hangar` → 进入 **Console** → 粘贴并执行 `bootstrap.sql`。
2. **创建 Worker 并上传 `worker.js`**：打开 **Workers & Pages → Create → Create Worker**，命名 `hanger` → 部署默认模板 → 进入 **Edit code**，清空后粘贴（或上传）`worker.js` → 点击 **Deploy**。
3. **配置运行时环境**：进入 Worker → **Settings**：
   - **Compatibility**：Compatibility date 设为 `2024-07-24`（或更新），Compatibility flags 添加 `nodejs_compat`。
   - **Bindings → Add → D1 database**：Variable name 填 **`DB`**，选择刚才创建的 `hangar`。
   - **Variables and Secrets → Add → Secret**（注意是运行时 Secret，不是 Build 变量）：
     - `ADMIN_PASSWORD`：管理台登录密码
     - `SESSION_SECRET`：32 字节随机值（例如 64 位十六进制字符串）
     - `ENCRYPTION_KEY`：32 字节随机值（请妥善保存，丢失后历史加密订阅源无法解密）
   - **Trigger Events → Cron Triggers → Add**：`*/15 * * * *`（心跳频率，可按需调整；实际刷新周期由后台各订阅源的 `refresh_minutes` 决定）。
4. **验收**：打开 `https://<你的域名或 workers.dev>/login` 登录测试（若返回 404，请检查三个 Secret 是否齐全）。

#### 手动升级步骤
> ⚠️ 升级时**切勿重复执行 `bootstrap.sql`**，也**不要覆盖 `ENCRYPTION_KEY`**。

1. 查看目标 Release 的 `migrations.txt` / 更新说明，仅在 D1 **Console** 中按顺序执行**新增**的增量 SQL（`migrations.tar.gz` 中提供）。
2. 在 Worker → **Edit code** 中用新版 `worker.js` 覆盖并点击 **Deploy**。
3. 验证 `/`、`/login`、已有订阅源和 `/sub/:token` 均正常。

## 发布与维护说明（作者实例）

- 日常开发与验收在私有开发仓进行；验收通过后同步到公开仓 `HPygmalion/hangar` 并发布正式 Release。
- `.github/workflows/release.yml` 在发布 Release 时自动运行类型检查与测试、构建单文件 `worker.js`、`bootstrap.sql`、`migrations.tar.gz`、`SHA256SUMS` 并上传到 Release 附件。
- 当 `HPygmalion/hangar` 配置了 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`HANGAR_D1_DATABASE_ID`（及可选 `HANGAR_WORKER_URL`）且发布的是**正式版**（非 prerelease）时，自动执行 D1 迁移、部署并冒烟检查；其他人 Fork 后未配置 Secret 会自动跳过。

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
| Cron | 默认 `*/15 * * * *` 心跳，每轮最多刷新 1 个到期源（可选环境变量 `CRON_BATCH_LIMIT` 调整，上限 10）；日志清理每天执行一次 |
| 输出格式 | Clash（Mihomo）、Sing-box 1.14+、Surge、V2Ray 链接列表 |

这些限制集中在 `src/config/hangarLimits.ts`。

## 密钥与轮换

- `ADMIN_PASSWORD`：管理员登录密码。
- `SESSION_SECRET`：管理会话签名密钥；修改后旧会话立即失效。
- `ENCRYPTION_KEY`：订阅源 payload 加密密钥；密文格式为 `v1:<keyId>:<iv>:<ciphertext>`。
- `ENCRYPTION_KEY_PREV`：可选。轮换前把旧密钥放到这里，刷新全部源后再移除。
- 丢失 `ENCRYPTION_KEY` 且没有旧密钥时，历史 `payload_enc` 无法解密，需要重新录入订阅源。

不要把真实订阅 URL、Token、密码或 Cloudflare 资源 ID 提交到仓库、Issue 或测试夹具。

## 开发与验证

```bash
cp .env.example .dev.vars        # 填入本地测试用的三项密钥
npx wrangler d1 migrations apply DB --local
npm run dev

npm run typecheck    # src 严格检查 + tests/scripts 检查
npm test             # Vitest + Cloudflare Workers/Miniflare 测试
npm run build        # Wrangler dry-run 打包，不上传
npm run build:release # 构建单文件 worker.js、bootstrap.sql 与 SHA256SUMS
npm run check:clients -- sing-box /path/to/sing-box
npm run check:clients -- mihomo /path/to/mihomo
```

## 参与和反馈

- 贡献说明：[CONTRIBUTING.md](CONTRIBUTING.md)
- 安全问题：[SECURITY.md](SECURITY.md)

## 许可

MIT License，详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
