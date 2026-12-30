<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/hangar-icon-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="public/hangar-icon-light.svg">
    <img src="public/hangar-icon.svg" width="128" height="128" alt="Hangar">
  </picture>
</p>

<h1 align="center">Hangar</h1>

<p align="center">运行在 Cloudflare Workers + D1 上的单管理员订阅聚合与转换工具。</p>

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/HPygmalion/hangar">
    <img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare" />
  </a>
</p>

## 功能

- **订阅源**：汇入机场订阅 URL 与自建节点文本，支持按源独立设置自动刷新间隔（或仅手动刷新）。
- **节点处理**：声明式算子链（过滤、正则替换、地区标识、重命名模板、排序、去重、去国旗），不执行 `eval`。
- **快照门禁**：节点数骤降或结构大幅变化时冻结旧快照并等待确认。
- **策略模板**：`minimal` / `balanced` / `comprehensive` 预设与自由勾选内置规则（`Bilibili` 默认直连，固定包含不可关闭的「漏网之鱼」兜底组）；支持自定义分组（表单 / JSON），预览区分 **策略组 / 节点组**。
- **订阅出口**：Clash（Mihomo）、Sing-box 1.14+、Surge、V2Ray 四种格式；自动下发出口名称作为客户端订阅标题（`Content-Disposition`、`profile-title`）；支持按全部、关键词或手动选点，带拉取配额、缓存兜底与链接轮换（7 天 `410` 提示）。
- **诊断与记录**：区分下发预检、干跑渲染、格式兼容与真实拉取记录。

## 部署

### 方式 1：一键部署

点击顶部 **Deploy to Cloudflare** 按钮，登录 Cloudflare 和 GitHub 后：

1. 确认复制出的仓库名和 Worker 名（默认 `hanger`）。
2. 选择已有 D1 数据库，或新建一个（建议命名 `hangar`）。
3. 填写下方三个运行时 Secret（含义见[密钥说明](#密钥说明)）。
4. 点击部署。

**升级**：在复制出的仓库 **Actions** 页启用 `sync-upstream.yml`。有新正式版 Release 时会自动提 PR（保留你的 `wrangler.toml`），合并后自动部署。如需无人值守，可在仓库 **Settings → Secrets and variables → Actions → Variables** 设置 `HANGAR_AUTO_MERGE=true`。默认不会自动修改 `.github/workflows/*`，涉及 workflow 变更时需手动同步。

### 方式 2：交给 AI Agent 部署

复制以下指令发给 Agent：

```text
请帮我部署或升级 Hangar（https://github.com/HPygmalion/hangar）。
先阅读仓库内 skills/hangar-deploy/SKILL.md，按其中的步骤完成 D1 迁移、密钥配置、部署与验收。
```

### 方式 3：Cloudflare 网页手动部署

从 [Releases](https://github.com/HPygmalion/hangar/releases/latest) 下载 `worker.js`（单文件，已内嵌图标与二维码脚本）和 `bootstrap.sql`。

**首次安装**

1. **创建并初始化 D1**：Cloudflare 控制台 → **Workers & Pages → Storage & databases → D1**，新建数据库 `hangar` → 进入 **Console** → 粘贴并执行 `bootstrap.sql`。
2. **创建 Worker**：**Workers & Pages → Create → Create Worker**，命名为 `hanger` → 部署默认模板 → **Edit code** → 替换为 `worker.js` → **Deploy**。
3. **配置 Settings**：
   - Compatibility date 设为 `2024-07-24`（或更新），Compatibility flags 添加 `nodejs_compat`。
   - **Bindings → Add → D1 database**：名称填 `DB`，选择 `hangar`。
   - **Variables and Secrets → Add → Secret**：添加 `ADMIN_PASSWORD`、`SESSION_SECRET`、`ENCRYPTION_KEY`（见[密钥说明](#密钥说明)）。
   - **Trigger Events → Cron Triggers → Add**：`*/5 * * * *`。
4. **访问**：打开 `https://<你的地址>/login`。

**手动升级**

1. 查看目标 Release 的 `migrations.txt`，仅在 D1 Console 中按顺序执行**新增**的 SQL（见 `migrations.tar.gz`）。**不要重复执行 `bootstrap.sql`。**
2. 在 Worker → **Edit code** 用新版 `worker.js` 覆盖并 **Deploy**。

> `bootstrap.sql` 已写入 `d1_migrations` 记录，手动安装后可随时切换到 Agent 或 CLI 方式升级。

## 密钥说明

| 变量 | 用途 | 怎么填 |
|---|---|---|
| `ADMIN_PASSWORD` | 管理台登录密码 | 自己设一个强密码 |
| `SESSION_SECRET` | 登录态签名密钥 | 任意 32 位以上随机字符串（用密码管理器生成即可）；改了会让当前登录失效，无数据损失 |
| `ENCRYPTION_KEY` | 订阅源地址加密密钥 | 任意 32 位以上随机字符串，**务必妥善保存**；丢失后已存订阅源无法解密，需重新录入 |
| `ENCRYPTION_KEY_PREV` | 可选，密钥轮换过渡用 | 轮换前放旧密钥，全部刷新后再移除 |

不要把真实订阅 URL、Token、密码或 Cloudflare 资源 ID 提交到仓库。

## 路由与边界

| 路径 | 用途 |
|---|---|
| `/` | 欢迎页 |
| `/login` | 管理员登录 |
| `/admin` | 管理台 |
| `/sub/:token` | 订阅出口（数据库仅存 Token 哈希） |

- 单源 / 单出口节点上限：`100`
- 单份节点 JSON / 渲染缓存上限：`1,500,000` bytes
- Cron：默认 `*/5 * * * *` 心跳，每轮最多刷新 1 个到期源（可选环境变量 `CRON_BATCH_LIMIT` 调整，上限 `10`）
- 历史拉取记录：保留 `90` 天，每日清理一次

## 本地开发

需要 Node.js 22+。

```bash
cp .env.example .dev.vars
npx wrangler d1 migrations apply DB --local
npm run dev

npm run typecheck      # 类型检查
npm test               # 测试
npm run build          # Wrangler dry-run 打包
npm run build:release  # 构建单文件 worker.js、bootstrap.sql 与 SHA256SUMS
```

## 许可

MIT License，见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
