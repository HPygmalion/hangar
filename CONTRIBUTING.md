# Contributing

谢谢愿意改进 Hangar。提交前请先搜索已有 Issue，尽量把改动拆成单一、可复现的主题。

## 开发环境

- Node.js 20+
- `npm ci`
- 本地运行：`npm run dev`
- 提交前验证：`npm run typecheck`、`npm test`、`npm run build`

涉及客户端配置输出时，请再用真实客户端运行：

```bash
npm run check:clients -- sing-box /path/to/sing-box
npm run check:clients -- mihomo /path/to/mihomo
```

## 仓库约定

- Hangar 只支持 Cloudflare Workers + D1 + Cron + Static Assets。
- 渲染出口必须走 `src/hangar/render.ts` 的独立路径，不要引入旧版 `parseCustomItems`、proxy provider 注入或配置覆盖逻辑。
- 源算子必须保持声明式，不引入 `eval`；节点名称需在输出前清理控制字符。
- 修改状态机、配额、缓存、快照门禁或渲染路径时，请补并发交错、旧页面操作或回归测试。
- 测试夹具使用 RFC 文档地址（如 `example.com`、`192.0.2.0/24`）与合成凭据；不要加入真实订阅、Token、密码或账户信息。
- 默认不添加新的运行时依赖；若确需添加，请说明它为何兼容 Workers 运行时与免费版限制。

## 提交与许可

提交 PR 时说明变更动机、验证结果及可能的配置变化。参与贡献即表示同意按本仓库的 MIT License 提供你的贡献。
