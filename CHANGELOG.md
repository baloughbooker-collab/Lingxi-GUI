# 更新日志（Changelog）

本文件记录 Lingxi-GUI（灵犀）各公开版本的主要改动。

## [0.5.0-beta.1] - 2026-12-21

### 变更与新增
- **品牌与定位统一为 Lingxi-GUI（灵犀）**：明确「开源 Windows 语音 GUI 个人助理」定位，对标 Skydive 体验（动口不动手，实时看屏、跨应用干活、随时可打断），同步更新 `README.md`、`package.json` 与 `resources/guide/START.html`。
- **实时语音默认限额翻倍**：本地防呆预算上限 `VOICE_LIMIT` 由 `2,000,000` 调整为 `4,000,000` Token（90% 预警暂停线为 `3,600,000` Token），并同步 `DynamicIsland`、`MODELS.json` 与 `START.html`；`verify-package.cjs` 新增说明与默认值一致性校验。
- **独立声纹录入向导**：内置 `--enroll-owner` 8 段本地录入向导，加密保存且拒绝覆盖已有档案。
- **版本通道对齐**：版本号升级至 `0.5.0-beta.1`，为 GitHub Pre-release 与 `beta.yml` 更新通道做准备。

### 修复与仓库卫生
- **关闭窗口测试隔离与断言修正**：`test-close-tab-and-glyph.mjs` 与 `test-close-context.mjs` 强制禁止真实桌面输入并模拟前台/关闭应用接口，对齐关闭语义（52/52 通过）。
- **测试夹具凭据误报清理**：将 `test-co030.mjs` 与 `test-selection-pbt.cjs` 中的 4 处模拟私钥头/模拟 API Key 改为运行时字符串拼接构造，保留全部安全断言并避免静态扫描误报。
- **第三方许可声明补齐**：更新 `THIRD_PARTY_NOTICES.md` 中 `3D-Speaker ERes2Net` 权重来源与公开再分发待确认说明。

## [0.4.1] - 2026-12-20

### 新增
- **GitHub Releases 自动更新（`electron-updater`）**：安装包版启动 15 秒后静默检查 `baloughbooker-collab/Lingxi-GUI` 的最新 Release，仅在发现更新、下载中或下载完成时显示轻量提示条（默认不自动下载，退出时支持自动安装）。
- **开源社区与打包元数据**：补齐 `package.json` 开源仓库字段、`CHANGELOG.md`、`CONTRIBUTING.md`、`SECURITY.md`，并在 `electron-builder.yml` 中内置 `lingxi-web-ext`（排除本机 `pairing.json`）到 `resources/web-ext`。
- **文档完善**：在 `README.md` 补充依赖与降级对照表、Chrome 扩展安装步骤、语音 API 现状、FAQ 与第三方模型许可说明。

### 修复
- **DS Bot 异步回执统一结算**：修复多角色并行回执时的误判断流与重复结算竞态，确保任务终态只落盘一次。
- **并行与长消息回执核验**：`ds-bot-adapter` 不再要求质检时间严格晚于主程时间，并优先保留主程/质检结构化回执避免超长噪声截断。
- **Windows 测试夹具预编译**：`scripts/hand-eye-windows.mjs` 将运行时 `Add-Type -TypeDefinition` 改为预编译 DLL，避免 Medium 完整性子进程触发 `Win32Exception 1314`。

### 隐私与仓库卫生
- 移除 `docs/tickets`、`docs/reports` 等内部归档与本机规则文件的 Git 追踪（保留本地），清理测试脚本中的本机路径与私有标识。
