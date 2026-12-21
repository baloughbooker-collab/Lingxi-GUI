# 离线唤醒词模型目录 (`resources/models/`)

Phase 1 启用“灵犀”本地离线唤醒词时，请下载以下任一官方流式 KWS 模型并解压到本目录子文件夹中：

1. **推荐（中英双语新版）**：`sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20`
2. **经典纯中文版**：`sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01`

官方发布页：<https://github.com/k2-fsa/sherpa-onnx/releases/tag/kws-models>

解压后示例目录结构：
```text
resources/models/sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01/
├── encoder-epoch-12-avg-2-chunk-16-left-64.onnx
├── decoder-epoch-12-avg-2-chunk-16-left-64.onnx
├── joiner-epoch-12-avg-2-chunk-16-left-64.onnx
├── tokens.txt
└── keywords.txt
```

`keywords.txt` 中的“灵犀”配置样例（具体音素分隔以模型内自带 `test_wavs/keywords.txt` 与 `tokens.txt` 为准）：
```text
l íng x ī @灵犀
```
