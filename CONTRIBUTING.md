# 参与贡献（Contributing）

欢迎提交 Issue 或 Pull Request 改进 Lingxi AGI（灵犀）。

## 本地开发准备

- 环境：Windows 10+、Node.js 20+
- 安装依赖：`npm install`
- 可选下载离线唤醒词模型：`npm run setup:kws`
- 启动开发模式：`npm run dev`

## 提交前检查

请确保以下命令在本地通过后再提 PR：

```powershell
npx.cmd tsc --noEmit
npm run build
node scripts/build-electron.mjs
npm test
```

若改动涉及派单或状态机不变量，请额外运行：

```powershell
$env:LINGXI_TEST_NO_REAL_INPUT = "1"
node scripts/test-dispatch-engine.mjs
node scripts/test-lingxi-invariants-pbt.mjs
```

## 安全与隐私要求

- 不要提交 `.env`、`ds-bot-token.txt`、API Key、Token、私钥或本机绝对路径/个人账号 ID。
- 建议先安装仓库自带的推送前密钥扫描钩子：`npm run guard:install`。
- 提交 PR 时请附简短的改动说明与实际运行的测试结果。
