/**
 * dsh-capability-bridge —— 能力桥接插件（host 侧）
 *
 * 注册一个 `capability_call` 工具：当当前模型缺少某项能力（典型如识图/视觉，
 * 也可用于其它文本能力）时，Agent 可自主调用本工具，把任务转发给用户预先
 * 配置好的 OpenAI 兼容接口完成。
 *
 * 两级模型（均与 DSH 对话主模型无关，专用于能力桥接）：
 *   - 主模型（baseUrl/apiKey/model）：默认先调用，快、便宜。
 *   - 兜底模型（fallbackBaseUrl/fallbackApiKey/fallbackModel）：主模型超时或
 *     失败时自动切换；识图效果不满意时可用 forceFallback 强制走兜底。
 *
 * 入口契约与 dsh-cad / dsh-ops 一致：
 *   export const name / inject；export function apply(ctx, config)
 * 其中 config 即 cordis.patch.yml 里该行的配置（含用户在插件页/本 profile
 * cordis.patch.yml 中的覆盖）。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export const name = 'dsh-capability-bridge';
/** 硬依赖：工具注册表 + 系统提示注入 + LLM 能力查询。 */
export const inject = ['tools', 'systemPrompt', 'llm'];

/** 归一化端点：填到 /chat/completions 直接用，否则拼接。 */
function endpointOf(baseUrl) {
  const raw = String(baseUrl ?? '').trim();
  if (!raw) return 'https://api.openai.com/v1/chat/completions';
  if (raw.endsWith('/chat/completions')) return raw;
  return `${raw.replace(/\/+$/, '')}/chat/completions`;
}

/** 只保留有限数值；否则返回 undefined（不发送该参数）。 */
function finiteOrUndefined(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

/** 会话工作区 cwd（模型路径相对它解析）。 */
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

/**
 * 把一个图片引用转成 OpenAI `image_url` 的 url 值。
 * 支持：data: URL（原样）、http(s) URL（原样）、本地文件路径（读文件转 base64）。
 */
async function imageUrlOf(input, exec, fallbackRoot) {
  const s = String(input ?? '').trim();
  if (!s) throw new Error('空图片引用');
  if (s.startsWith('data:')) return s;
  if (/^https?:\/\//i.test(s)) return s;
  const filePath = resolvePath(s, exec, fallbackRoot);
  let info;
  try {
    info = await stat(filePath);
  } catch {
    throw new Error(`图片文件不存在: ${filePath}`);
  }
  if (!info.isFile()) throw new Error(`不是文件: ${filePath}`);
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  const bytes = await readFile(filePath);
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

/** 把各家的 content 归一成纯文本。 */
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

/** 调用一个端点；失败抛错（含端点和原因）。 */
async function callEndpoint(target, body, timeoutMs) {
  const { endpoint, apiKey } = target;
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`调用 ${endpoint} 失败: ${error?.message ?? String(error)}`);
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`API 返回 ${res.status} ${res.statusText}: ${detail.slice(0, 500)}`);
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`API 返回非 JSON 响应（状态 ${res.status}）`);
  }

  const text = textOf(data?.choices?.[0]?.message?.content);
  if (!text) {
    throw new Error(`API 未返回内容: ${JSON.stringify(data).slice(0, 500)}`);
  }
  return { text, data };
}

export function apply(ctx, config = {}) {
  const fallbackRoot = typeof process.cwd === 'function' ? process.cwd() : '.';

  const primary = {
    label: 'primary',
    endpoint: endpointOf(config.baseUrl),
    apiKey: String(config.apiKey ?? '').trim(),
    model: String(config.model ?? '').trim(),
  };
  const fallback = {
    label: 'fallback',
    endpoint: endpointOf(config.fallbackBaseUrl),
    apiKey: String(config.fallbackApiKey ?? '').trim(),
    model: String(config.fallbackModel ?? '').trim(),
  };
  const timeoutMs = finiteOrUndefined(config.timeoutMs) ?? 120_000;
  const defaultMaxTokens = finiteOrUndefined(config.maxTokens);
  const defaultTemperature = finiteOrUndefined(config.temperature);

  // ---- 模型输入能力缓存：判断当前对话模型是否自带识图（image 输入）能力 ----
  // 键 `${provider}\u0000${model}`；值 = Set<'text'|'image'>（明确能力）、null（查过但无信息）、缺失（未查）。
  const capabilityCache = new Map();

  const rememberCapability = (provider, model, inputModalities) => {
    if (!provider || !model) return;
    const key = `${provider}\u0000${model}`;
    if (inputModalities == null) capabilityCache.set(key, null);
    else capabilityCache.set(key, new Set(inputModalities));
  };

  const capabilityOf = (provider, model) => capabilityCache.get(`${provider}\u0000${model}`);

  const DEFAULT_GUIDANCE = '当需要读取或理解图片内容（识图 / OCR / 分析截图或图片），而当前模型本身无法直接查看图片时，主动调用 capability_call 工具：把图片的文件路径、http(s) URL 或 data: URL 放入 imagePaths，并用 prompt 说明要完成的任务。默认走主模型（快、便宜）；主模型超时或失败会自动切兜底模型；若主模型识图结果明显不满意（乱码 / 明显错误 / 模糊），设 forceFallback=true 强制用更强的兜底模型。';
  const VISION_GUIDANCE = '你当前使用的模型本身具备识图（视觉）能力：需要读取或理解图片内容（识图 / OCR / 分析截图或图片）时，直接查看图片即可，不要调用 capability_call 工具。';

  const warmCapability = (provider, model) => {
    if (!provider || !model || capabilityCache.has(`${provider}\u0000${model}`)) return;
    try {
      void ctx.llm.resolveModelInfo(provider, model).then(
        (info) => rememberCapability(provider, model, info.inputModalities),
        () => {},
      );
    } catch {
      capabilityCache.set(`${provider}\u0000${model}`, null);
    }
  };

  // 预热：把已注册 provider 的模型目录一次性加载进缓存（失败无碍，section 里会懒查询兜底）。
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
      'Call a separately-configured model through its OpenAI-compatible API to perform a capability the current model may lack. ' +
      'Use this ONLY when your own model lacks the ability — most commonly vision: if you must read, OCR, or analyze an image/screenshot but CANNOT view it directly yourself, call this tool and pass the image (local file path, http(s) URL, or data: URL) in `imagePaths` with the task in `prompt`. ' +
      'If you can already see/read the image directly (your model has native vision), do NOT call this tool — just look at the image yourself. ' +
      'It tries the primary model first; on timeout/failure it automatically falls back to a stronger, more expensive model. ' +
      'If the primary model returned an unsatisfactory result, set `forceFallback` to true to skip it and go straight to the fallback model. ' +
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
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const messages = [];
      const system = String(args.system ?? '').trim()
        || '你是能力增强助手：按照用户的要求忠实完成任务，直接给出结论，不要客套。';
      messages.push({ role: 'system', content: system });

      const imagePaths = Array.isArray(args.imagePaths) ? args.imagePaths : (args.imagePaths ? [args.imagePaths] : []);
      const imageUrls = [];
      for (const ref of imagePaths) {
        imageUrls.push(await imageUrlOf(ref, exec, fallbackRoot));
      }

      if (imageUrls.length > 0) {
        const content = [
          ...(String(args.prompt ?? '').trim() ? [{ type: 'text', text: String(args.prompt).trim() }] : []),
          ...imageUrls.map((url) => ({ type: 'image_url', image_url: { url } })),
        ];
        messages.push({ role: 'user', content });
      } else {
        messages.push({ role: 'user', content: String(args.prompt ?? '').trim() });
      }

      const maxTokens = finiteOrUndefined(args.maxTokens) ?? defaultMaxTokens;
      const temperature = finiteOrUndefined(args.temperature) ?? defaultTemperature;

      const targets = args.forceFallback ? [fallback] : [primary, fallback];
      const errors = [];
      for (const target of targets) {
        if (!target.model) {
          errors.push(`${target.label === 'primary' ? '主模型' : '兜底模型'}: 未配置模型（请在插件配置里填写 ${target.label === 'primary' ? 'model' : 'fallbackModel'}）`);
          continue;
        }
        const body = { model: target.model, messages };
        if (maxTokens !== undefined) body.max_tokens = maxTokens;
        if (temperature !== undefined) body.temperature = temperature;
        try {
          const { text, data } = await callEndpoint(target, body, timeoutMs);
          return {
            text,
            model: String(data?.model ?? target.model),
            endpoint: target.endpoint,
            fallback: target.label === 'fallback',
            ...(data?.usage === undefined ? {} : { usage: data.usage }),
          };
        } catch (error) {
          errors.push(`${target.label === 'primary' ? '主模型' : '兜底模型'}(${target.model}): ${error?.message ?? String(error)}`);
        }
      }
      throw new Error(errors.join(' | '));
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `能力调用${args?.forceFallback ? '（兜底）' : ''}`,
      kind: 'other',
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: `能力桥接结果${result?.fallback ? '（兜底模型）' : ''}`,
    }),
  });

  const dispose = ctx.tools.register(tool);
  ctx.effect(() => () => dispose());

  // 注入识图引导规则，但按「当前对话模型是否自带识图能力」动态给不同提示：
  //   - 有 image 输入能力 → 明确让模型直接看图、不要调用 capability_call；
  //   - 无 image 输入能力 / 未知 → 引导在需要识图时调用 capability_call。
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
