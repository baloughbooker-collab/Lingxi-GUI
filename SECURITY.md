# 安全策略（Security Policy）

## 漏洞报告

如果你发现安全漏洞、凭据泄露风险或安全守卫绕过问题，请**不要**在公开 Issue 中直接贴出复现细节、密钥或利用脚本。

请通过以下方式私下联系维护者：
- 优先使用 GitHub 仓库的 **Security → Report a vulnerability**（Private Vulnerability Reporting）。
- 若未开启该入口，请在公开 Issue 中仅说明“发现安全问题，请求私信联系方式”，切勿附带敏感信息。

## 密钥与隐私保护提醒

- 切勿提交或上传 `.env`、API Key、`ds-bot-token.txt`、`lingxi-web-ext/pairing.json`、私钥或本地聊天记录（`evidence.sqlite`、`transcripts.json`）。
- 建议安装仓库内置的 Git pre-push 密钥扫描钩子：

```powershell
npm run guard:install
```

- 如不慎提交密钥，请立即在对应平台（如阿里云百炼 / DSH 桌面端）吊销并轮换密钥，不要仅依赖后续提交删除。
