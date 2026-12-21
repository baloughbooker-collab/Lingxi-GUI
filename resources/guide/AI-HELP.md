# 灵犀 0.4.1 Windows x64 故障分诊手册

给协助排障的 AI 和维护者。用户可以把本文件、MODELS.json 和经过脱敏的一句错误提示交给你。先确认安装版本、发生在哪一步和用户期望，再只读检查。以下是出厂默认值，不是对用户当前机器状态的断言。

## 最短使用路径

- 新安装从 START.html 开始。已有旧安装时不要自动执行覆盖安装。主程序为 Lingxi AGI.exe。右键托盘可退出或打开说明，Alt+Shift+B 是看板，Alt+Shift+Space 是默认实时语音快捷键。
- 用户在外或不能录音时跳过声纹即可；不要让用户当场提供语音。无声纹时本地 KWS 可以工作，其他人也可能唤醒。未配置百炼密钥时不能完成云端对话。
- 只在应用设置里输入个人 DashScope API Key，点「测试连通」后「保存配置」。MODELS.json 只供核对，不能覆盖 config.json。服务端权限、额度、地域均需账号自行满足。不要擅自切换模型、音色或端点。
- 默认走阿里云百炼北京通用语音端点。自定义 realtimeEndpoint 优先于 Workspace ID，再回落到默认地址。专属空间会使用对应的北京工作空间域名。实时语音、输入转写、任务摘要的模型 ID 见 MODELS.json。语音及上下文可能发往云端，测试连通和摘要可能计费。
- 不要索要 API Key、原始语音、owner.bin、.env、config.json、聊天记录、原始诊断日志。不要代用户删除数据、关闭安全检查、换 Windows 账户、重装或放宽授权。

## 按现象分流

| 现象 | 优先核对 | 正常结果 |
|---|---|---|
| 找不到悬浮条 | 托盘、是否已有另一版本运行、Alt+Shift+B | 可打开看板 |
| 有 KWS，无实时语音 | 麦克风、Key 是否配置、测试连通、空间权限、余额、用量暂停线 | 测试成功并保存，手动可对话 |
| 401 / 403 或模型访问失败 | 让用户自行核对账号、Key、区域、模型授权；检查自定义 Endpoint 是否误填 | 不回显密钥，不替换模型 |
| 手动可用，唤醒异常 | 确认已挂断且不处于按住说话，检查输入设备、KWS 词表和模型完整性 | 待机显示 KWS 或本人声纹 |
| 声纹异常 | 仅确认原账户、声纹文件是否存在、3D-Speaker 哈希，避免复制其他账户数据 | 已有档案不可读时保持保护，不能删 owner.required 来恢复 |
| 声纹未录入 | 可跳过。方便时退出主程序，从开始菜单打开「灵犀 - 声纹录入」或用 --enroll-owner | 两段普通句，灵犀、停、停一下各两段。保存重启后显示本人声纹 |
| 多人讲话效果差 | 本人声纹是否就绪、Conv-TasNet 文件及哈希、安静环境单人对照 | 可辅助分离，不保证准确 |
| 文字测试网关缺失 | 默认本机 3425 服务为选配，不能当成语音故障 | 基本语音无需文字网关 |
| 编程工具缺失 | 只在需要派发代码任务时核对所选 CLI 登录及项目授权 | 无 CLI 可打开本地看板 |

## 只读文件自检

在安装目录打开 PowerShell。这段命令不会打开个人档案、录音、联网或修改配置，仅打印模型相对路径和校验状态。源码开发者可在准备好模型的仓库根目录运行。

```powershell
$root = Join-Path (Get-Location) 'resources'
$spec = Get-Content (Join-Path $root 'guide/MODELS.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$hashes = Get-Content (Join-Path $root $spec.local.wake.hashes) -Raw -Encoding UTF8 | ConvertFrom-Json
$items = @($spec.local.owner,$spec.local.separation)
foreach ($entry in $hashes.PSObject.Properties) {
  $items += [PSCustomObject]@{file=($spec.local.wake.directory + '/' + $entry.Name); sha256=$entry.Value}
}
foreach ($item in $items) {
  $p = Join-Path $root $item.file
  $state = if (!(Test-Path -LiteralPath $p -PathType Leaf)) {'MISSING'} elseif ((Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash -eq $item.sha256) {'OK'} else {'MISMATCH'}
  "$state $($item.file)"
}
foreach ($name in $spec.local.wake.files) {
  $p = Join-Path (Join-Path $root $spec.local.wake.directory) $name
  "$name present=$(Test-Path -LiteralPath $p -PathType Leaf)"
}
```

预计 13 个 OK（12 个 ONNX 权重文件和一份 tokens.txt），五份词表均存在。若不符，先核对版本和可信安装来源，不从不明站点下载替代权重。校验成功仅表示文件匹配，不能证明麦克风、账号或真实识别效果。

## 反馈格式

版本 / Windows 版本 / 卡住的步骤 / KWS 或声纹状态 / 测试连通的脱敏提示 / 文件校验异常项 / 是否已确认解决。区分已验证和推测，优先给一条可撤销的操作。