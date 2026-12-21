# 灵犀岛桌面浮窗

灵犀常驻 Windows 桌面，用户随时可能在别的软件中工作。展开后第一眼应看到刚才的对话。优先保障读字、定位项目和继续说话。

## 结构

- 独立聊天窗沿用岛的日夜配色。选中文字可复制，拖标题栏移动，拖右下角缩放。看板在前台时，聊天窗让位。
- 待机保留海豚、小岛、尾鳍与静止水面。自主游动，间歇跃水。悬停只控制面板。
- 普通聊天宽 430 个逻辑像素。项目名超长省略，保留悬停全文。顶部一行放文件夹、状态和无底图标，避免欢迎语、插画、常驻深色工具条和按钮套框。
- 正文从上到下按时间排列，发言人固定在左，时间靠右，换行与正文对齐。最近的消息在下方，旧消息可滚动。成果用一行表示，成品和报告分别进入。
- 语音模式与开始对话在底部。拖出对话后沿用单行小条。看板展示密集信息，保持既有布局。

## 材质与交互

- 日间使用淡青玻璃、墨绿字，夜间使用海蓝玻璃、薄荷色重点。用浅色细边和内侧反光体现厚度，光点沿面板边缘移动。聊天正文上不放持续扫光。
- Windows 原生模糊仅覆盖交互区域。透明窗口不读取桌面像素。无法使用原生模糊时保留有底色的 CSS 材质。
- 语音模式只有一个滑动选中块。按住或拖动时预览，松手选中后按真实模式落位，按钮仍接受键盘操作。日夜切换由用户控制，在本机记住选择。减少动态时关闭扫光、位移与弹跳，保留选中反馈。
- 普通文字目标对比度至少 4.5:1。分别在黑白背景抽样。验证长项目名、多行消息、60 条历史、空状态、设置滚动、键盘焦点、分离及还原。检查折叠不阻挡其他应用。

## 复核

运行 `npm.cmd run build` 后用 `node scripts/shot-ui.mjs --delivery --studio --island` 检查隔离窗口。参考 [LeiBox](https://leibox.pantoria.cn/components?category=liquid-glass)、[Liquid Glass UI](https://github.com/bilalgursen/liquid-glass)、[Impeccable](https://github.com/pbakaus/impeccable)、[Raycast 设计分析](https://github.com/VoltAgent/awesome-design-md/blob/main/design-md/raycast/DESIGN.md)。光学层随应用离线分发。直接使用 [Liquid Glass 源码](https://github.com/bilalgursen/liquid-glass/tree/ce60ac1563d41a28db965233eeb793e6608b7774/src/components/liquid-glass) 中的 engine、dom-snapshot、glass-layer、glass-lens 四个原文件，保留 [MIT 许可](src/renderer/vendor/liquid-glass/LICENSE)，安装目录附 licenses/liquid-glass-LICENSE.txt。对话区透明，水平细线分隔上下操作，时间用等宽数字。顶栏图标直接放在面板上，开始对话沿用原有渐变，整片玻璃共用一圈高光，语音模式按住或拖动时折射字形。窗口外的桌面仅由系统做模糊。测试时设 LX_TEST_NO_GL=1 可在隔离窗口模拟无 WebGL2 环境。
