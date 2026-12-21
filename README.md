# Lingxi-GUI（灵犀）· 开源 Windows 语音 GUI 个人助理

**对标 Skydive 体验：动口不动手，实时看屏、跨应用干活、随时可打断。** 它不是专门写代码的工具——日常办公、查资料、打开/关闭应用、读选区、跨应用操作电脑都能说话或打字指挥，全程可见、随时喊停纠偏。需要写代码时，也可以把任务交给已配置的本地工具，完成后查看成果。

[安装和使用说明](resources/guide/START.html) · [AI 排查手册](resources/guide/AI-HELP.md) · [模型清单](resources/guide/MODELS.json)

**[下载 Windows x64 安装包 · v0.5.0-beta.1](https://github.com/baloughbooker-collab/Lingxi-GUI/releases/download/v0.5.0-beta.1/Lingxi-GUI-0.5.0-beta.1-setup.exe)** · [版本说明与 SHA-256 校验](https://github.com/baloughbooker-collab/Lingxi-GUI/releases/tag/v0.5.0-beta.1)

这是未签名的公开测试版，首次运行可能出现 SmartScreen 提示。请先核对 SHA-256。安装后从开始菜单打开 Lingxi AGI（灵犀）。源码 ZIP 需要自行构建。

[源码快速开始](#快速开始) · [权限、隐私与费用](PRIVACY.md) · [第三方组件](THIRD_PARTY_NOTICES.md) · [安全反馈](SECURITY.md)

实时语音需要 DashScope 账号及额度。只看本地看板可跳过环境体检。桌面操作可能直接改变文件或窗口，请先用测试目录体验。

## 桌面个人助理

闲聊沿用实时语音。选人、进度、打开看板和约定提醒等明确操作，由 Windows 本地中文语音按回执朗读，音色可能和聊天不同。未安装中文语音时看文字，过长的记录也请看文字。自由说采用服务端停顿检测，长指令可切换到「口令结束」模式。

1. 双击启动灵犀，按 Alt + Shift + B 打开工作台。鼠标停在顶部灵犀条上展开面板，移出自动收起。看板打开时仍可使用。首次使用请在设置里添加允许工作的项目目录。唤醒词为“灵犀”，语音快捷键默认为 Alt + Shift + Space。
2. 说“帮我做一个商城首页，我在等，做好了叫我”，或点工作台右上角「新任务」，输入文字后点「提交任务」。顶部选择卡上点 Codex 或反重力，也可以明确说“这次交给 Codex”。听建议、超时、说“好”都不会派单。点「稍后再选」可在工作台的「待你决定」中找回草稿。
3. 新任务逐项选择。旧配置中的 desktop 不再作为选择。主脑不可用时会暂停，手动打开报告可重新选人。多项已选任务依次执行，等待时可以聊天。两分钟没有新事件会提示状态待核实，重启后不自动重做。
4. 技术检查通过后，关注的任务弹出成果卡，等你确认验收。说“放看板就好”只留记录。说“做好后直接打开”才自动展示可用预览。语音简报遵守播报和免打扰开关。报告保存在本地 deliveries 文件夹，按任务编号关联。预览支持本地静态网页、同目录的样式和脚本、常见图片等。预览不会替你启动服务器、安装依赖或接入线上支付。其他项目请看文件清单与验收记录。
5. 点「看报告」可补充要求、重新选主脑或继续原任务。跨项目接续需在看板指定当前工作项目并点选接续按钮，仅关联版本，不自动转入原项目内容。原来可编辑的卡片备注仍可单独编辑。
6. 在「交付验收」中可以先收前端，注明待做的后端。点「填入剩余工作」后仍由你决定交给谁。确认验收后自动管理的卡归入已完成。暂停或结束后，在工作台的「归档」里重新打开。
7. 左侧「Token 用量」按本地 DSH 会话记录汇总，支持按时间、项目、任务和会话细看。简报里的看板抽样用于查看近期压力，完整统计以用量页为准。

灵犀收集目标、跟踪任务、组织验收并汇报。主脑先在项目目录分析需求，自己负责关键决策、核心实现和整合。若有先行且可独立验收的工作，可交给 DSH 一项子任务。例如改版首页时由主脑设计布局，DSH 按既有清单整理图标。若素材选择本身影响视觉方向，则留给主脑。

每单通常调用所选 CLI 三次，分别规划、执行、复核。复核使用同一主脑的新调用，按目标和证据给出判断，不能替代独立人工或异构质检。未通过时保留原因。有可展示页面时显示「待验收」并开放试用入口。只跟踪灵犀发起的任务，不监听其他终端会话。

### 写代码时用语音查看结果

在灵犀语音会话里说下面这些话。待机时先唤醒灵犀。语音由现有的[千问实时转写](https://help.aliyun.com/zh/model-studio/client-events)提供，最终转写在本机匹配看板口令。它只操作灵犀自己的窗口，不接管其他编辑器。

- “我想看看”“看成品”直接打开对应的交付窗口。原验收未通过时窗口标明试用版。缺少可预览文件时会说明原因。
- “看报告”打开这次交付的完整记录。“打开看板”进入任务看板。不开麦也可以点「新任务」，输入口令后点「执行口令」。
- 预览可见时说“把这里改成深绿色”，要求会关联正在看的版本。希望重新选人时连同“重新选主脑”一起说。
- “我现在在忙，晚点再看”收起预览、看板、展开的灵动岛和结果提醒。同一进程中重新打开同一份未修改的预览时保留页面状态。后台工作继续，已有提醒不变。可以在 90 秒内接着说“半小时后”。
- “晚点提醒我”会追问时间。可以说“先收起来，十分钟后叫我”“明天下午三点提醒我看结果”“今晚八点到九点之间提醒我看板”。按电脑本地时间执行。缺少上午或下午、时间已过等情况需要补充时间。
- “改成明早九点”改同一张卡的时间。“取消提醒”只取消提醒。多条提醒没有明确对象时，先在看板点对应的卡片。

提醒按卡片保存到本地数据目录的 `board-reminders.json`，不写入对话原文。当前实现为单次提醒。到点使用 Windows 通知，遵守灵犀的任务语音播报开关，不自动拉起看板。电脑睡眠或灵犀退出时无法按时通知，恢复后核对记录。时段优先在起点提醒，结束后只留记录。单个时刻迟到不足一小时可补提醒，超出后只留记录。

### 本地记忆与 DeepSeek Harness

灵犀使用 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 Cordis、Session 和 SQLite Session Query 插件（DSH 0.2.2-rc.5）。本地检索无需启动 DS Bot 或配置 DeepSeek 模型。DS Bot 继续负责接收主脑明确委派的子任务。

短会话仍用 memory/sessions.jsonl 中的摘要接续。长期偏好在 memory/memory-v2.json。最近的字幕列表保存在 transcripts.json。新版本从启用后开始将有项目归属的用户和助手最终转录写入 evidence.sqlite，以项目编号和路径隔离。使用本机 SQLite 全文索引，包含原话和时间，请按私人数据保管。旧字幕缺少项目归属，不自动混入。置顶不代表用户亲自确认。

- 说或输入“确认规则，会员折扣，九折”“撤销规则，会员折扣”。同主题最新的明确确认或撤销优先。可在看板输入“查原话 会员折扣”后点「看板口令」核对出处。
- 问“之前为什么换首页配色”时，灵犀可以检索当前项目的原话和相邻发言。跨项目明确说“参考旧商城的会员折扣，修改新商城”。也可以先说“允许关联旧商城的会员折扣”，只在本项目缺少该主题证据时回查，之后可说“取消关联旧商城的会员折扣”。
- 一次只修改一个工作项目。需要引用哪个项目由用户原话、白名单和已确认关联共同限制。查到多个来源会要求澄清。取自其他项目的片段不附带旁边的聊天。检索结果进入语音或主脑提示时随相应请求发送。未登录语音服务时可用文字和卡片。
- 看板是本地数据，没有直接接入 Trello 云端。CLI 与语音服务仍依赖相应账号、网络、额度和本机权限。

## 本地总控

在项目根目录用 PowerShell 启动开发组总控。首次使用先安装项目依赖，并登录所选 CLI。默认沿用 Antigravity。切换只影响此入口下次启动的总控，不改变桌面语音模型、应用派单顺序或 DSH 群成员。

```powershell
npm.cmd run brain -- list
npm.cmd run brain -- use codex
npm.cmd run brain -- status
npm.cmd run brain -- start "检查开发组进度，先给我一份交接摘要"
```

切回时运行 `npm.cmd run brain -- use agy`，然后重新执行 `start`。先结束旧客户端，交接时用工单号、群历史和 runId 恢复进度。旧聊天上下文不会自动迁移。切换不会停止已发出的 DSH 任务。Codex 使用本地 Codex CLI，浏览器中的 ChatGPT 不能直接执行这些命令。

### 接入其他客户端

运行 `list` 查看配置文件位置（默认 `%APPDATA%\lingxi-agi\brain.json`）。在其中的 `profiles` 下添加一项即可。示例中的可执行文件、参数和模型家族需替换成实际值。请使用可信的本地程序，登录信息由客户端自己管理。

```json
{
  "active": "agy",
  "profiles": {
    "local": {
      "command": "C:/Tools/my-agent.exe",
      "args": ["--interactive", "{prompt}"],
      "family": "qwen"
    }
  }
}
```

执行 `npm.cmd run brain -- use local` 再启动。客户端要能接收一个完整提示词参数、读取仓库并运行本地命令。`{prompt}` 必须单独占一个参数。模型由客户端选定，也可在 args 中传它支持的模型参数。内置 agy、codex 分别假定 Gemini、GPT 家族，若客户端改用了其他模型，请在 profiles 中同名覆盖。总控必须核实真实家族，入口仅检查声明值，无法识别客户端内部模型切换。

### 开发组接口

各客户端共用以下命令，输出 JSON。沿用桌面端 DSH 本机接口和令牌。内部开发组按各自的团队协议操作，仅在工单和门禁就绪后派单。

```powershell
node scripts/brain.mjs status
node scripts/brain.mjs history
node scripts/brain.mjs send 灵犀主程 "按指定工单执行"
node scripts/dsh-wait-run.mjs <runId> --timeout=900
node scripts/brain.mjs run <runId>
```

把 `<runId>` 替换成返回的实际值。主程交单后用同一条 send 命令单独指定灵犀质检。群忙、状态未知或成员缺失时会拒绝投递。若请求中断，先查 history 再决定是否重发。

## 核心功能

1. **离线中文唤醒**（sherpa-onnx KWS，纯本机推理）+ 全局快捷键，待机零云端费用。
2. **端到端实时语音**（Qwen-Omni-Realtime / DashScope），服务端停顿检测、自然打断，静默超时自动挂断省费。
3. **主脑按项目分工**：Codex 或 Antigravity 负责决策、执行和整合，按需调用 DSH。
4. **分级安全守卫**（详见下文「安全模型」）。
5. **本地看板**：任务流转、Token 用量，配早晨简报和长期记忆。
6. **交互**：悬停自动展开、聊天区可拖出成独立窗口、语音按钮跟着聊天窗走。

## 快速开始

源码开发环境建议使用 Windows 10/11 x64、Git 和 Node.js 22 或 24。以下命令面向包含本页的源码版本。

```bat
git clone https://github.com/baloughbooker-collab/Lingxi-GUI.git
cd Lingxi-GUI
npm ci
npm run setup:models
npm run dev
```

启动后可以先跳过环境体检，按 Alt + Shift + B 查看本地看板。

1. 要用语音操控电脑，在设置中填写 [DashScope API Key](https://bailian.console.aliyun.com/)，允许麦克风访问。按 Alt + Shift + Space 开始，试说“打开计算器”。
2. 要派发编程任务，再添加测试项目目录并安装、登录一个受支持的 CLI。项目列表不构成操作系统沙箱。
3. 结束使用时从托盘退出。请先了解[数据保存和清理方式](PRIVACY.md)。

本地打包前运行 `npm run setup:models`，再运行 `npm run dist:win`。打包命令禁用发布，生成的安装包仍需单独验收。

## 桌面执行环境

安装并登录所选主脑的本地 CLI，确保 Windows 可找到 codex.exe 或 agy.exe。主脑不可用时停止并告知用户。DSH 协作为可选项，沿用本机 DS Bot API、config.json 的 dsBotGroup 与 dsBotMentions。派发前 DSH 不可用时由主脑自行处理。已经派出但结果不明时暂停，避免重复执行。

## 安全模型

灵犀是**本地全能助手**：本机上的操作——删文件、清目录、重置仓库、关机、动系统目录、读 `.env`——一律直接派单，不弹确认卡。

指令守卫重点检查**凭据/隐私出网**：卡密、密钥、私钥、`.env`、token、个人隐私信息被发布 / 上传 / push 到 GitHub 等外部渠道的指令，直接拒绝且不可批准。守卫/门禁自身的改写指令同样拒绝（否则这条保护会被 agent 自己关掉）。

守卫只看指令文本这一层，认不出「顺手推上去」的密钥。所以出网口另有一道兜底：`npm run guard:install` 给仓库装上 git pre-push 钩子（`scripts/secret-prepush.mjs`），推送前扫描待推送提交，命中密钥就拦下这次推送并指出文件和行号；本机操作完全不受影响，请先排查并修正命中的内容。给别的仓库装：`node scripts/secret-prepush.mjs --install <仓库路径>`。

回归表在 `scripts/test-safety-guard.mjs` 与 `scripts/test-task-runner.mjs`，`npm test` 一键复跑，欢迎用 PR 补漏拦/误拦用例。

## 开发

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 开发模式（Vite + Electron） |
| `npm test` | 守卫、派单、交付、记忆、语音和协作回归 |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | 双端构建 |
| `npm run smoke:electron` | 开发态自检，要求检测到编程工具 |
| `npm run smoke:electron -- --unpacked --expect-no-cli` | 用临时配置及精简 PATH 验证无 CLI 的 Windows 打包版，要求离线唤醒模型就绪 |
| `npm run verify:public` | 检查公开源码、权限基线、文档与依赖清单。内部 gate:fast 仍依赖私有工单及独立账本 |
| `node scripts/shot-ui.mjs --review` | 渲染两窗口截图供 UI 审阅 |
| `npm run dist:win` | NSIS 安装包 |
| `npm run guard:install` | 装推送前密钥扫描钩子（只影响 `git push`） |
| `npm run guard:scan -- origin/main..HEAD` | 手动扫描一段提交里的密钥 |

## 依赖与降级说明

首次启动时「环境体检」卡片会检测 Codex CLI、Antigravity、DS Bot 与本地文本网关，均可先点「跳过先用」。

| 组件 / 服务 | 用途 | 必需 / 可选 | 缺失或未启动时的表现 |
| --- | --- | --- | --- |
| DashScope / Qwen-Omni-Realtime | 端到端实时语音对话、打断与转写 | 实时语音必需（纯文字/看板可选） | 无法开启云端实时语音，仍可使用文字输入、看板与本地操作 |
| `MagpieGateway3425`（默认 `127.0.0.1:3425`） | 本地文本模型网关（文字测试、翻译与记忆检索调用） | 可选 | 体检显示「不可达」，相关文本网关调用不可用，主界面与看板仍可启动 |
| DS Bot / DeepSeek Harness（默认 `127.0.0.1:17830`） | 接收主脑明确委派的子任务（本地 SQLite 记忆检索不依赖 DS Bot） | 可选 | 体检显示「不可达」或「缺 Token」，派单改由所选主脑自行处理 |
| Codex CLI（`codex.exe`） | 作为 Codex 主脑规划、执行与复核代码任务 | 派单可选（至少装一个主脑） | 体检显示「缺失」，可手动指定路径或改用 Antigravity |
| Antigravity（`agy.exe`） | 作为 Antigravity 主脑规划、执行与复核代码任务 | 派单可选（至少装一个主脑） | 体检显示「缺失」，可手动指定路径或改用 Codex |
| `lingxi-web-ext`（Chrome 扩展） | 网页 DOM 极速桥接（翻页、点第几个、复制正文） | 可选 | 翻页/点击网页内容时会提示先加载该扩展，不影响桌面其他功能 |

## Chrome 扩展（`lingxi-web-ext`）安装步骤

`lingxi-web-ext` 为纯本地 DOM 桥接扩展，不发起任何外部网络请求。安装包版已将扩展文件内置到应用目录的 `resources/web-ext`（不包含本机 `pairing.json`）；源码运行请使用仓库根目录的 `lingxi-web-ext/`。

1. 打开 Chrome 地址栏输入 `chrome://extensions/`。
2. 打开右上角的「开发者模式」。
3. 点击左上角「加载已解压的扩展程序」。
4. 选择安装包目录中的 `resources/web-ext`（或源码目录中的 `lingxi-web-ext`）。
5. 扩展加载成功后，在网页中进行翻页、点击第几个或复制正文即可直接通过本地桥接完成。

## 语音 API 现状与扩展

- 当前端到端实时语音仅接入**阿里云百炼 DashScope / Qwen-Omni-Realtime**（`electron/main/voice/qwen-omni.ts`），本地明确操作回执使用 Windows 系统中文 TTS，唤醒词与说话人验证为纯本机 `sherpa-onnx` / ONNX 推理。
- 抽象接口 `RealtimeVoiceProvider`（`electron/main/voice/provider.ts`）已就绪，后续可按该接口扩展豆包、OpenAI Realtime 等其他语音服务商，欢迎提交 PR。

## 常见问题排查（FAQ）

- **语音无法启动或报错**：检查是否在「设置」或 `.env` 中填入了有效的 `DASHSCOPE_API_KEY`，以及网络能否连接阿里云百炼 WebSocket 端点。若使用专属工作空间，需同时填写 `DASHSCOPE_WORKSPACE_ID` 或 `DASHSCOPE_REALTIME_URL`。
- **Windows 提示发布者未知**：停止安装，核对官方来源、版本、签名和校验值。当前候选未公开，请勿安装来历不明的转载包。
- **提示缺少 Magpie / DSH / Codex**：这些组件均非强制启动项，可在首次启动的「环境体检」中点「跳过先用」。若已安装 Codex / Antigravity 但未自动找到，可在体检卡片中点「手动选择路径」。
- **GitHub Releases 自动更新如何工作**：安装包版启动 15 秒后会静默检查 `baloughbooker-collab/Lingxi-GUI` 的最新 Release，仅在有新版本、下载中或下载完成时弹出轻量提示条。默认不自动下载，点击下载完成后支持立即重启安装或在退出应用时自动安装。开发模式（`npm run dev`）不触发自动更新检查。

## 已知边界

- 语音小卡通过独立的 VoiceControls 组件控制。桌面任务已取消自动切换执行方，旧版兜底行为不再适用。
- `docs/tickets`、`docs/reports` 是开发过程归档（仅保留本地，不纳入公开仓库），不影响运行；
- 端到端语音依赖 DashScope 实时接口，暂无第二家 provider 实现（`RealtimeVoiceProvider` 接口已抽象好，欢迎 PR）。

## 第三方模型许可说明

默认安装包附带 [Apache-2.0 离线唤醒模型说明](resources/licenses/KWS-NOTICE.txt) 及许可文本。本地完整包包含声纹模型和语音分离模型，声纹权重公开分发许可尚未确认，请勿转发。

- 语音分离可选模型 `resources/models/dialogue/convtasnet_16k.onnx`（Conv-TasNet trained on Libri2Mix sepclean 16 kHz by Joris Cosentino et al.，ONNX conversion by welcomyou）采用 **Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)** 许可，完整来源与 SHA-256 校验见 `resources/models/dialogue/NOTICE.txt`。打包前可运行 `node scripts/setup-separator.mjs` 获取该可选模型。
- 离线唤醒词模型来自 `k2-fsa/sherpa-onnx` 官方发布（`sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20`），可通过 `npm run setup:models` 下载。

## License

[MIT](LICENSE)
