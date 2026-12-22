# dsh-capability-bridge

> 给 DeepSeek Harness（DSH）里的模型「补上」它缺失的能力 —— 内置**主模型 + 兜底模型**两级回退，同时支持 **OpenAI 兼容**与 **Google Vertex 原生**两类接口。

[![DSH Plugin](https://img.shields.io/badge/DSH-plugin-blue)](https://github.com/deepseek-ai/DeepSeek-Harness)
[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)

## 这是什么

当你在 DSH 里使用的模型**没有识图（视觉）能力**、或缺少其它能力时，本插件注册一个
`capability_call` 工具。Agent 会在需要时**自主调用**这个工具，把任务转发给你预先
设定好的模型去完成，例如：

- **识图 / OCR**：把图片交给支持视觉的模型，让它描述图片、提取图中文字、回答图片相关问题；
- **任意能力兜底**：任何文本任务都可以作为「通用回退」交给更强的模型处理。

## 特性

- 🔌 **即插即用**：注册一个 `capability_call` 工具，Agent 自动按需调用，无需手动编排；
- 🪜 **两级回退**：先调主模型（快、便宜），超时/失败自动切兜底模型（更强）；
- 🖼️ **多种图片来源**：本地路径 / http(s) URL / `data:` URL 均可；
- 🔀 **双协议**：OpenAI 兼容接口（`/chat/completions`）+ Google Vertex 原生接口（`:generateContent`）；
- 🧠 **Gemini 深度思考**：`gemini-3` / `gemini-2.5` 系列走 Vertex 时自动开启 `thinkingConfig`；
- 🖥️ **可视化设置页面**：在 DSH「插件」详情页直接改配置，无需手改 YAML；
- 🧭 **智能引导**：自动向 Agent 注入规则，让它在「需要识图却看不见图」时主动调用本工具。

## 支持的端点

### OpenAI 兼容接口（默认）

任何提供 `/chat/completions` 的服务都能接（DeepSeek、OpenAI、Ollama、LM Studio……）：

- `baseUrl` 填服务商基地址（含 `/v1`），插件自动拼成 `/chat/completions`；
- 鉴权用 `Authorization: Bearer <apiKey>` 头；
- 图片以 `image_url`（`data:` URL 或 http(s) URL）发送。

### Google Vertex 原生接口

当 `baseUrl` 包含 `aiplatform.googleapis.com`、或以 `vertex:` / `google-vertex:` 开头时，
插件自动切换到 Vertex 原生协议：

- 请求发到 `{baseUrl}/v1/publishers/google/models/{model}:generateContent`（`model` 直接填模型名，前缀自动拼接）；
- 鉴权用 `x-goog-api-key: <apiKey>` 头；
- 图片以 `inlineData`（`mimeType` + `base64`）结构发送；
- `model` 为 `gemini-3` / `gemini-2.5` 系列时，自动携带 `generationConfig.thinkingConfig`（深度思考）。

## 工作原理

```
当前对话模型（缺少某项能力，如无视觉）
        │ 需要识图 / 其它能力
        ▼
capability_call 工具（本插件注册）
        │ 先调主模型（快、便宜）
        │   ├─ 成功 → 返回结果
        ▼
        │ 超时 / 失败（非 2xx / 无内容 / 网络错误）
        ▼
自动切兜底模型（更强、更贵）
        │   ├─ 成功 → 返回结果（结果带 fallback: true）
        ▼
        └─ 也失败 → 抛错，附两级失败原因
```

若主模型**返回了结果但效果不满意**（如识图乱码、明显错误、模糊），Agent 可带
`forceFallback: true` 再次调用，跳过主模型、直接走更强的兜底模型。

## 安装

在 DSH 的插件市场 / 插件管理里安装，或本地开发安装：

```bash
# 本地开发安装（link 到源码目录，改动即时生效）
dsh plugin --profile desktop add link:<本目录绝对路径>
```

安装后，把 `dsh-capability-bridge` 加入该 profile 的 `package.json` 里
`dsh.profile.bundles` 列表，重启 DSH 即可。

## 配置

安装后，在 DSH「插件」页找到本插件、进入详情页，即可用**可视化表单**直接编辑
以下字段；也可直接编辑该 profile 的 `cordis.patch.yml` 覆盖：

```yaml
- id: dsh-capability-bridge
  config:
    # —— 主模型（默认先调用，必填）——
    baseUrl: "https://api.deepseek.com/v1"          # OpenAI 兼容基地址，或 Vertex 地址（见下）
    apiKey: "sk-..."                                # 主模型密钥（Vertex 时即 x-goog-api-key）
    model: "deepseek-chat"                          # 主模型 id（必填）
    # —— 兜底模型（可选，留空则只用主模型）——
    fallbackBaseUrl: "https://api.openai.com/v1"    # 兜底模型基地址
    fallbackApiKey: "sk-..."                        # 兜底模型密钥
    fallbackModel: "gpt-4o-mini"                    # 兜底模型 id
    # —— 共用 ——
    timeoutMs: 120000                               # 单次请求超时（毫秒）
    maxTokens: ""                                   # 最大生成 token；留空 = 用服务端默认
    temperature: ""                                 # 采样温度；留空 = 不发送（部分推理模型不支持）
```

Google Vertex 原生接口示例：

```yaml
- id: dsh-capability-bridge
  config:
    baseUrl: "https://aiplatform.googleapis.com"    # 命中 Vertex 原生协议
    apiKey: "..."                                   # Google API Key（x-goog-api-key）
    model: "gemini-2.5-flash"                       # gemini-3 / 2.5 系列自动开启深度思考
    # 兜底模型照常填 OpenAI 兼容或另一个 Vertex 端点均可
```

> ⚠️ `apiKey` / `fallbackApiKey` 会以明文保存在 profile 的 `cordis.yml` /
> `cordis.patch.yml` 中，请自行保管好，勿把 profile 目录分享给他人。

### 常用接口示例

| 服务 | baseUrl | 说明 |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com/v1` | 需 apiKey |
| OpenAI | `https://api.openai.com/v1` | 需 apiKey |
| Google Vertex AI | `https://aiplatform.googleapis.com` | 需 apiKey（`x-goog-api-key`） |
| 本地 Ollama | `http://127.0.0.1:11434/v1` | 留空 apiKey |
| 本地 LM Studio | `http://127.0.0.1:1234/v1` | 留空 apiKey |
| 其它 OpenAI 兼容服务 | 以服务商文档为准 | 通常兼容 `/chat/completions` |

## 用法（对 Agent 说）

安装并配置好后，直接给 Agent 一张图或一个它做不了的任务即可，例如：

- 「看一下这张图片，告诉我里面是什么」（Agent 会自动调 `capability_call` 识图）
- 「把这张截图里的文字提取出来」

也可以显式让 Agent 使用该工具：

- 「用 capability_call 识图：<图片路径>」

## 工具参数

`capability_call`：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `prompt` | string | 是 | 任务 / 问题 |
| `imagePaths` | string[] | 否 | 图片：本地路径 / http(s) URL / data: URL |
| `system` | string | 否 | 覆盖默认系统提示 |
| `maxTokens` | number | 否 | 覆盖插件设置 |
| `temperature` | number | 否 | 覆盖插件设置 |
| `forceFallback` | boolean | 否 | true = 跳过主模型、强制走兜底模型（主模型结果不满意时） |

## 目录结构

```
dsh-capability-bridge/
├── lib/
│   ├── index.js        # 插件入口（host）：注册 capability_call 工具 + 注入系统提示
│   └── client.js       # 插件入口（client）：可视化设置页面表单
├── cordis.patch.yml    # bundle patch：默认配置
├── package.json
└── README.md
```

## License

[MIT](./LICENSE)
