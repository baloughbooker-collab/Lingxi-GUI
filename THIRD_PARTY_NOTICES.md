# 第三方组件与再分发核查

项目根目录的 MIT 许可仅覆盖灵犀自身适用代码。当前为本地候选。安装目录 resources/licenses/ 中包含项目许可、npm-licenses.txt、Apache-2.0.txt、模型来源和 ONNX Runtime 的第三方声明。

- Electron 和 Chromium 的声明随运行时提供，检查 LICENSE.electron.txt 和 LICENSES.chromium.html。Liquid Glass 的原始许可随包放在 licenses 目录。
- 运行依赖（含 DeepSeek Harness、onnxruntime-node、sherpa-onnx、Playwright）按锁文件记录在下表，安装时随包携带各依赖的许可文本。lazy-val 1.0.5 上游包只有作者及 MIT 元数据，使用标准 MIT 文本并注明作者。原生库静态链接的全部组件仍需独立核对。表中可能含未实际打包的可选依赖。
- 离线唤醒使用 [sherpa-onnx KWS 模型](https://github.com/k2-fsa/sherpa-onnx/releases/tag/kws-models) 的 sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20。上游已[确认模型为 Apache-2.0](https://github.com/k2-fsa/sherpa-onnx/issues/3802#issuecomment-6415898531)，且[覆盖整个目录](https://github.com/k2-fsa/sherpa-onnx/issues/3802#issuecomment-7663255872)。10 个 ONNX 文件及 tokens.txt 未改动。灵犀生成唤醒词并另加停词字典。详见 resources/licenses/KWS-NOTICE.txt。
- 本地声纹识别使用 [3D-Speaker ERes2Net-Base](https://modelscope.cn/models/iic/speech_eres2net_base_sv_zh-cn_3dspeaker_16k)。原模型卡标注 Apache License 2.0。灵犀随包提供 k2-fsa/sherpa-onnx 发布的 ONNX 转换版，未修改文件。来源、转换说明和校验值见 `resources/licenses/3D-Speaker-NOTICE.txt`。安装后该声明和 Apache-2.0.txt 均位于本文件所在的 licenses 目录。
- 本地完整候选内的 Conv-TasNet 由 Joris Cosentino 等训练，welcomyou 转换，按项目附带的 来源和 CC BY-SA 4.0 声明（安装包内 models/dialogue/NOTICE.txt） 核对，未修改权重。源码对应 resources/models/dialogue/NOTICE.txt。

## Windows x64 生产依赖锁定清单

| 名称 | 版本 | 声明许可 |
| --- | --- | --- |
| @deepseek-ai/cordis | 4.1.0 | MIT |
| @deepseek-ai/cosmokit | 1.9.0 | MIT |
| @deepseek-ai/dsh-agent | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-attachment | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-brand | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-commands | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-compaction | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-compaction-image-offload | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-error | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-llm | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-scope | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-session | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-session-format | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-session-format-catalog | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-session-format-v0-to-v1 | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-session-format-v1-to-v2 | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-session-format-v2-to-v3 | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-session-format-v3-to-v4 | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-session-projection | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-session-query | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-session-query-sqlite | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-session-title | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-system-prompt | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-timeout | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-tool-todo | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-tools | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-typert-protocol | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-user-approval | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-util-crypto | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-util-time | 0.2.2-rc.5 | MIT |
| @deepseek-ai/dsh-util-values | 0.2.2-rc.5 | MIT |
| @deepseek-ai/schemastery | 3.19.0 | MIT |
| @js-temporal/polyfill | 0.5.1 | ISC |
| @standard-schema/spec | 1.1.0 | MIT |
| adm-zip | 0.5.18 | MIT |
| argparse | 2.0.1 | Python-2.0 |
| boolean | 3.2.0 | MIT |
| builder-util-runtime | 9.7.0 | MIT |
| debug | 4.4.3 | MIT |
| define-data-property | 1.1.4 | MIT |
| define-properties | 1.2.1 | MIT |
| detect-node | 2.1.0 | MIT |
| electron-updater | 6.8.11 | MIT |
| fs-extra | 10.1.0 | MIT |
| jsonfile | 6.2.1 | MIT |
| semver | 7.7.4 | ISC |
| universalify | 2.0.1 | MIT |
| es-define-property | 1.0.1 | MIT |
| es-errors | 1.3.0 | MIT |
| es6-error | 4.1.1 | MIT |
| escape-string-regexp | 4.0.0 | MIT |
| global-agent | 3.0.0 | BSD-3-Clause |
| semver | 7.8.6 | ISC |
| globalthis | 1.0.4 | MIT |
| gopd | 1.2.0 | MIT |
| graceful-fs | 4.2.12 | BlueOak-1.0.0 |
| has-property-descriptors | 1.0.2 | MIT |
| js-yaml | 4.3.3 | MIT |
| jsbi | 4.3.2 | Apache-2.0 |
| json-stringify-safe | 5.0.1 | ISC |
| koffi | 2.15.1 | MIT |
| lazy-val | 1.0.5 | MIT |
| lodash.escaperegexp | 4.1.2 | MIT |
| lodash.isequal | 4.5.0 | MIT |
| lucide-react | 0.468.0 | ISC |
| matcher | 3.0.0 | MIT |
| ms | 2.1.3 | MIT |
| object-keys | 1.1.1 | MIT |
| onnxruntime-common | 1.22.0 | MIT |
| onnxruntime-node | 1.22.0 | MIT |
| playwright-core | 1.66.0 | Apache-2.0 |
| react | 19.3.1 | MIT |
| react-dom | 19.3.1 | MIT |
| roarr | 2.15.4 | BSD-3-Clause |
| rrule | 2.8.1 | BSD-3-Clause |
| sax | 1.6.1 | BlueOak-1.0.0 |
| scheduler | 0.28.0 | MIT |
| semver-compare | 1.0.0 | MIT |
| serialize-error | 7.0.1 | MIT |
| sherpa-onnx-node | 2.0.3 | Apache-2.0 |
| sherpa-onnx-win-x64 | 2.0.3 | Apache-2.0 |
| sprintf-js | 1.1.3 | BSD-3-Clause |
| tiny-typed-emitter | 2.1.0 | MIT |
| tslib | 2.9.1 | 0BSD |
| type-fest | 0.13.1 | (MIT OR CC0-1.0) |
| ws | 8.23.1 | MIT |
| zod | 4.6.6 | MIT |
