# Security Policy

## 报告安全问题

请不要在公开 Issue 中披露漏洞细节、真实订阅链接、Token、密码或 Cloudflare 资源 ID。请通过本仓库 GitHub 的 **Security → Report a vulnerability** 私下提交安全报告。

报告中请尽量包含：

- 受影响的版本、提交或部署配置；
- 漏洞类型与可能影响；
- 最小复现步骤或请求样例；
- 必要的日志片段（务必先脱敏）。

重点范围包括：管理员认证与会话、`/sub/:token` 与配额原子性、订阅源抓取的 SSRF 边界、payload 加密与密钥轮换、渲染隔离、以及向客户端输出时是否可能泄露内部 URL 或 Token。

维护者会在确认问题后评估修复与披露安排；请先私下沟通，再公开细节。
