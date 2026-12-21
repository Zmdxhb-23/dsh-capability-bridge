/**
 * dsh-capability-bridge —— 能力桥接插件（host 侧）
 *
 * 注册一个 capability_call 工具：当当前模型缺少某项能力（典型如识图/视觉，
 * 也可用于其它文本能力）时，Agent 可自主调用本工具，把任务转发给用户预先
 * 配置好的 OpenAI 兼容接口或 Google Vertex 原生接口完成。
 *
 * 支持端点格式：
 *   - OpenAI 兼容接口（默认）：如 https://api.deepseek.com/v1（发送 /chat/completions）
 *   - Google Vertex 原生接口：baseUrl 包含 aiplatform.googleapis.com 或以 vertex: 开头，
 *     自动转换成 :generateContent 格式、携带 x-goog-api-key 头，并支持 thinkingConfig。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import z from '@deepseek-ai/schemastery';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export const name = 'dsh-capability-bridge';
/** 硬依赖：工具注册表 + 系统提示注入 + LLM 能力查询。 */
export const inject = ['tools', 'systemPrompt', 'llm'];

export const Config = z.object({
  baseUrl: z.string().default('https://api.deepseek.com/v1').description('主模型接口基地址（OpenAI 兼容地址或 https://aiplatform.googleapis.com）').volatile(),
  apiKey: z.string().role('secret').default('').description('主模型 API 密钥（留空则不加 Authorization 头）').volatile(),
  model: z.string().default('').description('主模型 id（必填）').volatile(),
  fallbackBaseUrl: z.string().default('').description('兜底模型基地址（可选，留空则不启用兜底）').volatile(),
  fallbackApiKey: z.string().role('secret').default('').description('兜底模型 API 密钥').volatile(),
  fallbackModel: z.string().default('').description('兜底模型 id（可选，留空则不启用兜底）').volatile(),
  timeoutMs: z.number().default(120000).description('单次请求超时（毫秒）').volatile(),
  maxTokens: z.number().description('最大生成 token，留空 = 用服务端默认').volatile(),
  temperature: z.number().description('采样温度，留空 = 不发送该参数（部分推理模型不支持）').volatile(),
});

function isVertexBaseUrl(baseUrl) {
  const s = String(baseUrl ?? '').trim().toLowerCase();
  return s.includes('aiplatform.googleapis.com') || s.startsWith('vertex:') || s.startsWith('google-vertex:');
}

/** 归一化端点 */
function endpointOf(baseUrl, model) {
  const raw = String(baseUrl ?? '').trim();
  if (isVertexBaseUrl(raw)) {
    const cleanBase = raw.replace(/^(vertex|google-vertex):/i, '').replace(/\/+$/, '');
    const base = cleanBase || 'https://aiplatform.googleapis.com';
    return base + '/v1/publishers/google/models/' + encodeURIComponent(model) + ':generateContent';
  }
  if (!raw) return 'https://api.openai.com/v1/chat/completions';
  if (raw.endsWith('/chat/completions')) return raw;
  return raw.replace(/\/+$/, '') + '/chat/completions';
}

function finiteOrUndefined(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function readConfig(value) {
  return value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
}

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

function sessionCwdOf(exec) {
  const cwd = exec?.agent?.session?.header?.cwd;
  return typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : null;
}

function resolvePath(input, exec, fallbackRoot) {
  const s = String(input ?? '').trim();
  if (!s) return s;
  if (path.isAbsolute(s)) return s;
  return path.join(sessionCwdOf(exec) ?? fallbackRoot, s);
}

/** 转成 { mimeType, base64, url } 结构，兼容 OpenAI 与 Vertex */
async function imageDataOf(input, exec, fallbackRoot) {
  const s = String(input ?? '').trim();
  if (!s) throw new Error('空图片引用');
  if (s.startsWith('data:')) {
    const match = s.match(/^data:([^;]+);base64,(.+)$/);
    if (match) return { mimeType: match[1], base64: match[2], url: s };
    return { mimeType: 'image/png', base64: '', url: s };
  }
  if (/^https?:\/\//i.test(s)) {
    return { mimeType: 'image/png', base64: '', url: s };
  }
  const filePath = resolvePath(s, exec, fallbackRoot);
  let info;
  try {
    info = await stat(filePath);
  } catch {
    throw new Error('图片文件不存在: ' + filePath);
  }
  if (!info.isFile()) throw new Error('不是文件: ' + filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  const bytes = await readFile(filePath);
  const base64 = bytes.toString('base64');
  return { mimeType, base64, url: 'data:' + mimeType + ';base64,' + base64 };
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** 调用 OpenAI 兼容端点 */
async function callOpenAiEndpoint(target, body, timeoutMs) {
  const { endpoint, apiKey } = target;
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error('调用 ' + endpoint + ' 失败: ' + (error?.message ?? String(error)));
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error('API 返回 ' + res.status + ' ' + res.statusText + ': ' + detail.slice(0, 500));
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error('API 返回非 JSON 响应（状态 ' + res.status + '）');
  }

  const text = textOf(data?.choices?.[0]?.message?.content);
  if (!text) {
    throw new Error('API 未返回内容: ' + JSON.stringify(data).slice(0, 500));
  }
  return { text, data, model: String(data?.model ?? target.model), usage: data?.usage };
}

/** 调用 Google Vertex AI 原生端点 */
async function callVertexEndpoint(target, payload, timeoutMs) {
  const { endpoint, apiKey, model } = target;
  const { prompt, system, images, maxTokens, temperature } = payload;

  const parts = [];
  if (prompt) parts.push({ text: prompt });
  for (const img of images) {
    if (img.base64) {
      parts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.base64,
        },
      });
    }
  }

  const body = {
    contents: [
      {
        role: 'user',
        parts,
      },
    ],
    generationConfig: {},
  };

  if (system) {
    body.systemInstruction = {
      parts: [{ text: system }],
    };
  }

  if (maxTokens !== undefined) {
    body.generationConfig.maxOutputTokens = maxTokens;
  }
  if (temperature !== undefined) {
    body.generationConfig.temperature = temperature;
  }

  // 针对 gemini-3 / 2.5 系列模型开启深度思考支持 (high)
  if (model.includes('gemini-3') || model.includes('gemini-2.5')) {
    body.generationConfig.thinkingConfig = {
      thinkingBudget: -1, // dynamic high thinking
    };
  }

  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error('调用 Vertex ' + endpoint + ' 失败: ' + (error?.message ?? String(error)));
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error('Vertex API 返回 ' + res.status + ' ' + res.statusText + ': ' + detail.slice(0, 500));
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error('Vertex API 返回非 JSON 响应（状态 ' + res.status + '）');
  }

  const text = (data?.candidates?.[0]?.content?.parts ?? [])
    .map((p) => p.text || '')
    .join('')
    .trim();

  if (!text) {
    throw new Error('Vertex API 未返回有效内容: ' + JSON.stringify(data).slice(0, 500));
  }

  return {
    text,
    data,
    model: data?.modelVersion || model,
    usage: data?.usageMetadata,
  };
}

export function apply(ctx, config = {}) {
  const fallbackRoot = typeof process.cwd === 'function' ? process.cwd() : '.';
  const initialTimeoutMs = finiteOrUndefined(readConfig(config.timeoutMs)) ?? 120_000;

  const capabilityCache = new Map();

  const rememberCapability = (provider, model, inputModalities) => {
    if (!provider || !model) return;
    const key = provider + '\u0000' + model;
    if (inputModalities == null) capabilityCache.set(key, null);
    else capabilityCache.set(key, new Set(inputModalities));
  };

  const capabilityOf = (provider, model) => capabilityCache.get(provider + '\u0000' + model);

  const DEFAULT_GUIDANCE = '当需要读取或理解图片内容（识图 / OCR / 分析截图或图片），而当前模型本身无法直接查看图片时，主动调用 capability_call 工具：把图片的文件路径、http(s) URL 或 data: URL 放入 imagePaths，并用 prompt 说明要完成的任务。默认走主模型（快、便宜）；主模型超时或失败会自动切兜底模型；若主模型识图结果明显不满意（乱码 / 明显错误 / 模糊），设 forceFallback=true 强制用更强的兜底模型。';
  const VISION_GUIDANCE = '你当前使用的模型本身具备识图（视觉）能力：需要读取或理解图片内容（识图 / OCR / 分析截图或图片）时，直接查看图片即可，不要调用 capability_call 工具。';

  const warmCapability = (provider, model) => {
    if (!provider || !model || capabilityCache.has(provider + '\u0000' + model)) return;
    try {
      void ctx.llm.resolveModelInfo(provider, model).then(
        (info) => rememberCapability(provider, model, info.inputModalities),
        () => {},
      );
    } catch {
      capabilityCache.set(provider + '\u0000' + model, null);
    }
  };

  try {
    const providers = ctx.llm.listProviders?.() ?? [];
    for (const p of providers) {
      void ctx.llm.listModels?.(p.id).then(
        (models) => { for (const m of models) rememberCapability(p.id, m.id, m.inputModalities); },
        () => {},
      );
    }
  } catch {
    // 预热失败无碍。
  }

  const tool = defineTool({
    name: 'capability_call',
    description:
      'Call a separately-configured model through its OpenAI-compatible API or Google Vertex API to perform a capability the current model may lack. ' +
      'Use this ONLY when your own model lacks the ability — most commonly vision: if you must read, OCR, or analyze an image/screenshot but CANNOT view it directly yourself, call this tool and pass the image (local file path, http(s) URL, or data: URL) in imagePaths with the task in prompt. ' +
      'If you can already see/read the image directly (your model has native vision), do NOT call this tool — just look at the image yourself. ' +
      'It tries the primary model first; on timeout/failure it automatically falls back to a stronger, more expensive model. ' +
      'If the primary model returned an unsatisfactory result, set forceFallback to true to skip it and go straight to the fallback model. ' +
      'The endpoints, API keys, models, timeout, max tokens and temperature are configured by the user on this plugin.',
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description: '要完成的任务 / 问题，例如「描述这张图片」「把图里的文字提取出来」「回答下面的问题」。',
      },
      imagePaths: {
        type: 'array',
        items: { type: 'string' },
        description: '要识别的图片：本地文件路径（相对工作区或绝对，可用 @引用 或文件工具拿到的路径）、http(s) URL、或 data:image/...;base64,... URL。文本任务可不填。',
      },
      system: {
        type: 'string',
        description: '可选：覆盖默认系统提示（默认会提示对方模型「你是能力增强助手，按用户要求完成任务」）。',
      },
      maxTokens: {
        type: 'number',
        description: '可选：本次调用覆盖插件的 maxTokens 设置。',
      },
      temperature: {
        type: 'number',
        description: '可选：本次调用覆盖插件的 temperature 设置；部分推理模型不支持，请勿对它们设置。',
      },
      forceFallback: {
        type: 'boolean',
        description: '可选：设 true 跳过主模型、强制走兜底模型（当主模型结果不满意 / 需要更强模型时）。默认 false。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true, description: '返回的正文文本。' },
          model: { type: 'string', required: true, description: '实际调用的模型 id。' },
          endpoint: { type: 'string', required: true, description: '实际请求的接口地址。' },
          fallback: { type: 'boolean', required: true, description: '是否使用了兜底模型（主模型超时/失败，或 forceFallback 强制）。' },
          usage: { type: 'object', additionalProperties: true, description: 'token 用量（服务端返回时）。' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: String(value.text ?? '') }],
    },
    timeoutMs: initialTimeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const primaryBaseUrl = readConfig(config.baseUrl);
      const primaryModel = String(readConfig(config.model) ?? '').trim();
      const primary = {
        label: 'primary',
        isVertex: isVertexBaseUrl(primaryBaseUrl),
        endpoint: endpointOf(primaryBaseUrl, primaryModel),
        apiKey: String(readConfig(config.apiKey) ?? '').trim(),
        model: primaryModel,
      };

      const fallbackBaseUrl = readConfig(config.fallbackBaseUrl);
      const fallbackModel = String(readConfig(config.fallbackModel) ?? '').trim();
      const fallback = {
        label: 'fallback',
        isVertex: isVertexBaseUrl(fallbackBaseUrl),
        endpoint: endpointOf(fallbackBaseUrl, fallbackModel),
        apiKey: String(readConfig(config.fallbackApiKey) ?? '').trim(),
        model: fallbackModel,
      };

      const timeoutMs = finiteOrUndefined(readConfig(config.timeoutMs)) ?? 120_000;
      const defaultMaxTokens = finiteOrUndefined(readConfig(config.maxTokens));
      const defaultTemperature = finiteOrUndefined(readConfig(config.temperature));

      const system = String(args.system ?? '').trim()
        || '你是能力增强助手：按照用户的要求忠实完成任务，直接给出结论，不要客套。';

      const imagePaths = Array.isArray(args.imagePaths) ? args.imagePaths : (args.imagePaths ? [args.imagePaths] : []);
      const images = [];
      for (const ref of imagePaths) {
        images.push(await imageDataOf(ref, exec, fallbackRoot));
      }

      const promptText = String(args.prompt ?? '').trim();
      const maxTokens = finiteOrUndefined(args.maxTokens) ?? defaultMaxTokens;
      const temperature = finiteOrUndefined(args.temperature) ?? defaultTemperature;

      const targets = args.forceFallback ? [fallback] : [primary, fallback];
      const errors = [];

      for (const target of targets) {
        if (!target.model) {
          errors.push((target.label === 'primary' ? '主模型' : '兜底模型') + ': 未配置模型（请在插件配置里填写 ' + (target.label === 'primary' ? 'model' : 'fallbackModel') + '）');
          continue;
        }

        try {
          if (target.isVertex) {
            const res = await callVertexEndpoint(
              target,
              { prompt: promptText, system, images, maxTokens, temperature },
              timeoutMs
            );
            return {
              text: res.text,
              model: res.model,
              endpoint: target.endpoint,
              fallback: target.label === 'fallback',
              ...(res.usage === undefined ? {} : { usage: res.usage }),
            };
          } else {
            const messages = [{ role: 'system', content: system }];
            if (images.length > 0) {
              const content = [
                ...(promptText ? [{ type: 'text', text: promptText }] : []),
                ...images.map((img) => ({ type: 'image_url', image_url: { url: img.url } })),
              ];
              messages.push({ role: 'user', content });
            } else {
              messages.push({ role: 'user', content: promptText });
            }

            const body = { model: target.model, messages };
            if (maxTokens !== undefined) body.max_tokens = maxTokens;
            if (temperature !== undefined) body.temperature = temperature;

            const res = await callOpenAiEndpoint(target, body, timeoutMs);
            return {
              text: res.text,
              model: res.model,
              endpoint: target.endpoint,
              fallback: target.label === 'fallback',
              ...(res.usage === undefined ? {} : { usage: res.usage }),
            };
          }
        } catch (error) {
          errors.push((target.label === 'primary' ? '主模型' : '兜底模型') + '(' + target.model + '): ' + (error?.message ?? String(error)));
        }
      }
      throw new Error(errors.join(' | '));
    },
    presentCall: (args) => ({
      card: 'generic',
      title: '能力调用' + (args?.forceFallback ? '（兜底）' : ''),
      kind: 'other',
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: '能力桥接结果' + (result?.fallback ? '（兜底模型）' : ''),
    }),
  });

  const dispose = ctx.tools.register(tool);
  ctx.effect(() => () => dispose());

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'dsh-capability-bridge:guidance',
    order: 3100,
    interpolate: false,
    text: (context) => {
      try {
        const rc = context?.session?.requestContext?.();
        const provider = rc?.provider;
        const model = rc?.model;
        const mods = provider && model ? capabilityOf(provider, model) : undefined;
        if (mods instanceof Set) {
          return mods.has('image') ? VISION_GUIDANCE : DEFAULT_GUIDANCE;
        }
        if (mods === undefined && provider && model) warmCapability(provider, model);
      } catch {
        // 任何异常都回落到默认引导。
      }
      return DEFAULT_GUIDANCE;
    },
  }), 'dsh-capability-bridge: system prompt guidance');
}
