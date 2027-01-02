/**
 * Optional BYOK LLM Enhancement Engine (Phase 7)
 *
 * Principles:
 * - Strictly opt-in: disabled by default; zero external requests when disabled or unconfigured.
 * - OpenAI Chat Completions compatible (DeepSeek, OpenAI, SiliconFlow, Zhipu GLM, Qwen DashScope,
 *   OpenRouter, local Ollama/LM Studio, or any custom OpenAI-compatible endpoint).
 * - API key stored ONLY in chrome.storage.local (`ytlh_ai_config`) and forwarded directly via
 *   the MV3 background Service Worker (`YTLH_AI_REQUEST`) to avoid YouTube CORS/CSP issues.
 *
 * Features:
 * 1. testConnection(config) — quick ping & latency measurement
 * 2. analyzeSentenceChunks(sentence, config) — AI collocation / chunk breakdown + natural translation
 * 3. translateSentence(sentence, prev, next, config) — optional per-sentence contextual Chinese translation
 * 4. generateNewCloze(term, meaning, originalSentence, config) — fresh context cloze sentence for Stage 2 review
 * 5. gradeUserSentence(term, meaning, originalSentence, userSentence, config) — 3D grading (usage/grammar/naturalness)
 *
 * Exposes window.YTListeningAI (and module.exports for Node.js unit tests).
 */
(function (root) {
  const STORAGE_AI_CONFIG_KEY = 'ytlh_ai_config';
  const MSG_AI_REQUEST = 'YTLH_AI_REQUEST';
  const GEMINI_WEB_URL = 'https://gemini.google.com/app';

  const PRESETS = [
    {
      id: 'gemini',
      name: 'Google Gemini (AI Studio)',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-2.5-flash',
      requiresKey: true,
      note: 'Google 官方 OpenAI 兼容端点，填好 Key 后可点下方「拉取模型」一键选用当前可用模型'
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      requiresKey: true,
      note: '性价比高，中英解析自然'
    },
    {
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      requiresKey: true,
      note: '响应快，英文地道度高'
    },
    {
      id: 'siliconflow',
      name: '硅基流动 SiliconFlow',
      baseUrl: 'https://api.siliconflow.cn/v1',
      model: 'Qwen/Qwen2.5-7B-Instruct',
      requiresKey: true,
      note: '国内直连稳定，多模型可选'
    },
    {
      id: 'zhipu',
      name: '智谱 GLM',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      model: 'glm-4-flash',
      requiresKey: true,
      note: '国内直连，轻量模型速度极快'
    },
    {
      id: 'qwen',
      name: '通义千问 DashScope',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-plus',
      requiresKey: true,
      note: '阿里云百炼 OpenAI 兼容端点'
    },
    {
      id: 'openrouter',
      name: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      requiresKey: true,
      note: '聚合多家大模型统一接口'
    },
    {
      id: 'ollama',
      name: '本地 Ollama（免 Key）',
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen2.5:7b',
      requiresKey: false,
      note: '100% 本地模型运行，需先启动 Ollama'
    },
    {
      id: 'custom',
      name: '自定义 OpenAI 兼容接口',
      baseUrl: '',
      model: '',
      requiresKey: false,
      note: '手动填写 Base URL、模型名与可选 Key'
    }
  ];

  // Session-level caches (cleared on video change or config update; bounded to avoid unbounded growth)
  const MAX_CACHE_ENTRIES = 200;
  const chunkCache = new Map();
  const translateCache = new Map();
  let customTransport = null;

  function setBoundedCache(map, key, value) {
    if (map.has(key)) {
      map.delete(key);
    } else if (map.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, value);
  }

  function getPresetById(presetId) {
    return PRESETS.find((p) => p.id === presetId) || PRESETS[0];
  }

  function getDefaultConfig() {
    const def = PRESETS[0];
    return {
      enabled: false,
      presetId: def.id,
      baseUrl: def.baseUrl,
      apiKey: '',
      model: def.model,
      temperature: 0.3
    };
  }

  function normalizeConfig(raw) {
    const base = getDefaultConfig();
    if (!raw || typeof raw !== 'object') return base;

    const presetId = PRESETS.some((p) => p.id === raw.presetId) ? raw.presetId : 'custom';
    const tempNum = Number(raw.temperature);
    return {
      enabled: Boolean(raw.enabled),
      presetId,
      baseUrl: String(raw.baseUrl ?? base.baseUrl).trim(),
      apiKey: String(raw.apiKey ?? '').trim(),
      model: String(raw.model ?? base.model).trim(),
      temperature: Number.isFinite(tempNum) ? Math.min(Math.max(tempNum, 0), 1.2) : 0.3
    };
  }

  function isLocalEndpoint(urlStr) {
    try {
      const parsed = new URL(String(urlStr || '').trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      const host = parsed.hostname.toLowerCase();
      return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    } catch (_) {
      return false;
    }
  }

  function isValidBaseUrl(urlStr) {
    try {
      const parsed = new URL(String(urlStr || '').trim());
      if (parsed.protocol === 'https:') return Boolean(parsed.hostname);
      if (parsed.protocol === 'http:') return isLocalEndpoint(urlStr);
      return false;
    } catch (_) {
      return false;
    }
  }

  /**
   * Normalize user-supplied base URL into a full /chat/completions endpoint.
   * Examples:
   * - https://api.deepseek.com       -> https://api.deepseek.com/v1/chat/completions
   * - https://api.deepseek.com/v1    -> https://api.deepseek.com/v1/chat/completions
   * - https://open.bigmodel.cn/api/paas/v4 -> https://open.bigmodel.cn/api/paas/v4/chat/completions
   * - https://foo.com/v1/chat/completions  -> unchanged
   */
  function buildChatCompletionsUrl(rawBaseUrl) {
    const cleaned = String(rawBaseUrl || '').trim().replace(/\/+$/, '');
    if (!cleaned) return '';
    if (!isValidBaseUrl(cleaned)) return '';

    if (/\/chat\/completions$/i.test(cleaned)) {
      return cleaned;
    }
    try {
      const parsed = new URL(cleaned);
      const pathname = parsed.pathname.replace(/\/+$/, '');
      if (!pathname || pathname === '/') {
        return `${cleaned}/v1/chat/completions`;
      }
      return `${cleaned}/chat/completions`;
    } catch (_) {
      return '';
    }
  }

  function buildModelsUrl(rawBaseUrl) {
    const chatUrl = buildChatCompletionsUrl(rawBaseUrl);
    if (!chatUrl) return '';
    return chatUrl.replace(/\/chat\/completions$/i, '/models');
  }

  function isConfigUsable(config, requireEnabled = true) {
    const cfg = normalizeConfig(config);
    if (requireEnabled && !cfg.enabled) return false;
    if (!buildChatCompletionsUrl(cfg.baseUrl)) return false;
    if (!cfg.model) return false;
    if (!cfg.apiKey && !isLocalEndpoint(cfg.baseUrl)) return false;
    return true;
  }

  function getConfigMissingReason(config, requireEnabled = true) {
    const cfg = normalizeConfig(config);
    if (requireEnabled && !cfg.enabled) {
      return 'AI 增强尚未开启，请在右上角「AI」设置中开启并填写接口信息。';
    }
    if (!cfg.baseUrl) {
      return '请填写 API Base URL。';
    }
    if (!buildChatCompletionsUrl(cfg.baseUrl)) {
      return 'API Base URL 格式无效（仅支持 https:// 或本机 http://localhost）。';
    }
    if (!cfg.model) {
      return '请填写模型名称（例如 deepseek-chat / gpt-4o-mini）。';
    }
    if (!cfg.apiKey && !isLocalEndpoint(cfg.baseUrl)) {
      return '请填写 API Key（本机 Ollama 地址可留空）。';
    }
    return '';
  }

  function loadConfig() {
    return new Promise((resolve) => {
      try {
        if (typeof chrome === 'undefined' || !chrome.storage?.local) {
          resolve(getDefaultConfig());
          return;
        }
        chrome.storage.local.get([STORAGE_AI_CONFIG_KEY], (res) => {
          if (chrome.runtime?.lastError) {
            resolve(getDefaultConfig());
            return;
          }
          resolve(normalizeConfig(res?.[STORAGE_AI_CONFIG_KEY]));
        });
      } catch (_) {
        resolve(getDefaultConfig());
      }
    });
  }

  function saveConfig(config) {
    const normalized = normalizeConfig(config);
    return new Promise((resolve) => {
      try {
        if (typeof chrome === 'undefined' || !chrome.storage?.local) {
          resolve(false);
          return;
        }
        chrome.storage.local.set({ [STORAGE_AI_CONFIG_KEY]: normalized }, () => {
          resolve(!chrome.runtime?.lastError);
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  function clearSessionCaches() {
    chunkCache.clear();
    translateCache.clear();
  }

  function setTransportForTest(fn) {
    customTransport = typeof fn === 'function' ? fn : null;
  }

  function sendViaBackground(payload) {
    if (customTransport) {
      return Promise.resolve(customTransport(payload));
    }
    return new Promise((resolve) => {
      if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        resolve({
          ok: false,
          status: 0,
          statusText: '',
          bodyText: '',
          durationMs: 0,
          aborted: false,
          error: '扩展后台服务不可用，请重新加载扩展并刷新页面。'
        });
        return;
      }
      try {
        chrome.runtime.sendMessage({ type: MSG_AI_REQUEST, ...payload }, (response) => {
          if (chrome.runtime?.lastError) {
            resolve({
              ok: false,
              status: 0,
              statusText: '',
              bodyText: '',
              durationMs: 0,
              aborted: false,
              error: `无法连接扩展后台：${chrome.runtime.lastError.message || '请刷新页面重试'}`
            });
            return;
          }
          if (!response || typeof response !== 'object') {
            resolve({
              ok: false,
              status: 0,
              statusText: '',
              bodyText: '',
              durationMs: 0,
              aborted: false,
              error: '后台未返回响应，请检查扩展权限后重试。'
            });
            return;
          }
          resolve(response);
        });
      } catch (err) {
        resolve({
          ok: false,
          status: 0,
          statusText: '',
          bodyText: '',
          durationMs: 0,
          aborted: false,
          error: err?.message || '发送请求失败'
        });
      }
    });
  }

  function parseProviderErrorMessage(bodyText) {
    const raw = String(bodyText || '').trim();
    if (!raw) return '';
    try {
      const parsed = JSON.parse(raw);
      // Google Gemini OpenAI-compatible endpoint often returns [{ error: { message } }]
      const obj = Array.isArray(parsed) ? parsed[0] : parsed;
      const msg =
        obj?.error?.message ||
        (typeof obj?.error === 'string' ? obj.error : '') ||
        obj?.message ||
        obj?.detail ||
        '';
      return String(msg).trim().slice(0, 200);
    } catch (_) {
      return raw.replace(/\s+/g, ' ').slice(0, 140);
    }
  }

  function formatApiError(res) {
    if (!res) return '未知网络错误';
    if (res.error) return res.error;
    const status = Number(res.status) || 0;
    const detail = parseProviderErrorMessage(res.bodyText);
    const suffix = detail ? `（${detail}）` : '';

    if (status === 401) return `API Key 无效或已过期 (401)${suffix}`;
    if (status === 402) return `API 账户余额不足 (402)${suffix}`;
    if (status === 403) return `接口拒绝访问或无权限调用该模型 (403)${suffix}`;
    if (status === 404) return `接口地址或模型名称不存在 (404)${suffix}`;
    if (status === 429) return `请求过于频繁或触发限流 (429)${suffix}`;
    if (status >= 500) return `模型服务暂时异常 (HTTP ${status})${suffix}`;
    return `请求失败 (HTTP ${status || 'ERR'})${suffix}`;
  }

  /**
   * Robust JSON object extractor:
   * - Strips <think>...</think> reasoning tags (DeepSeek-R1 / QwQ etc.)
   * - Prefers fenced ```json ... ``` blocks
   * - Falls back to balanced brace scanning so surrounding prose never breaks parsing
   */
  function extractJsonObject(rawText) {
    let text = String(rawText || '').trim();
    if (!text) return null;

    // Strip reasoning blocks
    text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

    // 1. Direct parse
    try {
      const direct = JSON.parse(text);
      if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
        return direct;
      }
    } catch (_) {}

    // 2. Markdown code fence
    const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
    let m;
    while ((m = fenceRe.exec(text)) !== null) {
      const inner = String(m[1] || '').trim();
      try {
        const parsed = JSON.parse(inner);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch (_) {}
    }

    // 3. Balanced top-level brace scanner (respecting JSON strings & escapes)
    let startIdx = -1;
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        if (depth === 0) startIdx = i;
        depth += 1;
      } else if (ch === '}') {
        if (depth > 0) {
          depth -= 1;
          if (depth === 0 && startIdx >= 0) {
            const candidate = text.slice(startIdx, i + 1);
            try {
              const parsed = JSON.parse(candidate);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed;
              }
            } catch (_) {}
            startIdx = -1;
          }
        }
      }
    }

    return null;
  }

  async function callChatCompletion(config, messages, options = {}) {
    const cfg = normalizeConfig(config);
    const missing = getConfigMissingReason(cfg, options.requireEnabled !== false);
    if (missing) {
      throw new Error(missing);
    }

    const url = buildChatCompletionsUrl(cfg.baseUrl);
    const isGeminiModel =
      url.includes('generativelanguage.googleapis.com') || /^gemini/i.test(cfg.model);
    const payloadBody = {
      model: cfg.model,
      messages,
      temperature: options.temperature !== undefined ? options.temperature : cfg.temperature
    };
    if (Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0) {
      let maxTok = Math.floor(Number(options.maxTokens));
      // Gemini 2.5 thinking models consume internal reasoning tokens within max_tokens;
      // give generous headroom so short replies / JSON never get truncated to empty content.
      if (isGeminiModel) {
        maxTok = Math.max(maxTok * 3, 512);
      }
      payloadBody.max_tokens = maxTok;
    }

    const extraHeaders = {};
    if (url.includes('openrouter.ai')) {
      extraHeaders['X-Title'] = 'ListenLoop';
    }

    const res = await sendViaBackground({
      url,
      apiKey: cfg.apiKey,
      body: payloadBody,
      timeoutMs: options.timeoutMs || 45000,
      extraHeaders
    });

    if (!res.ok) {
      throw new Error(formatApiError(res));
    }

    let data;
    try {
      data = JSON.parse(res.bodyText || '{}');
    } catch (_) {
      throw new Error('接口返回的不是合法 JSON，请检查 Base URL 是否指向 OpenAI 兼容端点。');
    }

    const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
    const rawContent = choice?.message?.content;
    let content = '';
    if (typeof rawContent === 'string') {
      content = rawContent;
    } else if (Array.isArray(rawContent)) {
      content = rawContent
        .map((part) => (typeof part === 'string' ? part : part?.text || ''))
        .join('');
    }

    content = String(content || '').trim();
    if (!content) {
      throw new Error('模型返回内容为空，请确认模型名称正确或重试。');
    }

    return {
      content,
      durationMs: res.durationMs || 0,
      model: data?.model || cfg.model
    };
  }

  // =========================================================================
  // 0. List Available Models (GET /models)
  // =========================================================================
  async function listModels(config) {
    const cfg = normalizeConfig(config);
    const url = buildModelsUrl(cfg.baseUrl);
    if (!url) {
      throw new Error('请先填写有效的 API Base URL。');
    }
    if (!cfg.apiKey && !isLocalEndpoint(cfg.baseUrl)) {
      throw new Error('请先填写 API Key 再拉取可用模型列表。');
    }

    const extraHeaders = {};
    if (url.includes('openrouter.ai')) {
      extraHeaders['X-Title'] = 'ListenLoop';
    }

    const res = await sendViaBackground({
      method: 'GET',
      url,
      apiKey: cfg.apiKey,
      timeoutMs: 20000,
      extraHeaders
    });

    if (!res.ok) {
      throw new Error(formatApiError(res));
    }

    let data;
    try {
      data = JSON.parse(res.bodyText || '{}');
    } catch (_) {
      throw new Error('模型列表返回格式非 JSON，请手动输入模型名称。');
    }

    const rawList = Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.models)
      ? data.models
      : Array.isArray(data)
      ? data
      : [];

    const nonChatRe = /(embed|embedding|imagen|veo|tts|whisper|audio-only|aqa|moderation|dall-e|rerank|bge-|m3e-)/i;
    const seen = new Set();
    const models = [];

    for (let i = 0; i < rawList.length; i++) {
      const item = rawList[i];
      const rawId = typeof item === 'string' ? item : item?.id || item?.name || '';
      const cleanId = String(rawId).trim().replace(/^models\//i, '');
      if (!cleanId || seen.has(cleanId) || nonChatRe.test(cleanId)) continue;
      seen.add(cleanId);
      models.push(cleanId);
    }

    // Prioritize flash / chat / instruct / helium / hydrogen models at the top
    const scoreModel = (id) => {
      const low = id.toLowerCase();
      if (low.includes('flash') && !low.includes('image') && !low.includes('audio')) return 0;
      if (low.includes('helium') || low.includes('hydrogen') || low.includes('deepseek-chat') || low.includes('gpt-4o-mini')) return 1;
      if (low.includes('chat') || low.includes('instruct') || low.includes('pro')) return 2;
      return 3;
    };
    models.sort((a, b) => {
      const diff = scoreModel(a) - scoreModel(b);
      return diff !== 0 ? diff : a.localeCompare(b);
    });

    if (models.length === 0) {
      throw new Error('该接口未返回可用对话模型列表，请手动填写模型名称。');
    }
    return models;
  }

  // =========================================================================
  // 1. Test Connection
  // =========================================================================
  async function testConnection(config) {
    const res = await callChatCompletion(
      config,
      [
        { role: 'system', content: 'Reply with a single word: OK' },
        { role: 'user', content: 'Ping' }
      ],
      { requireEnabled: false, maxTokens: 16, temperature: 0, timeoutMs: 30000 }
    );
    return {
      ok: true,
      latencyMs: res.durationMs,
      reply: res.content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim().slice(0, 40) || 'OK',
      model: res.model
    };
  }

  // =========================================================================
  // 2. AI Chunk / Collocation Breakdown (for B-key Phrase Detect panel)
  // =========================================================================
  function normalizeChunkResult(parsed) {
    const translation = String(parsed?.translation || '').trim();
    const grammarNote = String(parsed?.grammarNote || parsed?.grammar_note || '').trim();
    const rawChunks = Array.isArray(parsed?.chunks) ? parsed.chunks : [];
    const seen = new Set();
    const chunks = [];

    for (let i = 0; i < rawChunks.length && chunks.length < 8; i++) {
      const item = rawChunks[i];
      if (!item || typeof item !== 'object') continue;
      const phrase = String(item.phrase || item.chunk || item.expression || '').trim();
      const surface = String(item.surface || item.inSentence || phrase).trim();
      const meaning = String(item.meaning || item.chinese || '').trim();
      const note = String(item.note || item.usage || '').trim();
      if (!phrase) continue;
      const key = phrase.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      chunks.push({ phrase, surface: surface || phrase, meaning, note });
    }

    return {
      translation,
      chunks,
      grammarNote
    };
  }

  async function analyzeSentenceChunks(sentence, config, options = {}) {
    const cleanSentence = String(sentence || '').trim();
    if (!cleanSentence) {
      throw new Error('当前句子为空，无法拆解。');
    }

    const cfg = normalizeConfig(config);
    const cacheKey = `${cfg.model}::${cleanSentence}`;
    if (!options.force && chunkCache.has(cacheKey)) {
      return { ...chunkCache.get(cacheKey), fromCache: true };
    }

    const systemPrompt = [
      '你是一位面向中国英语学习者（备考四六级与口语听力）的资深英语精听教练。',
      '请把用户提供的英文句子拆解成 2～6 个最值得积累的地道语块（短语动词、固定搭配、口语习语、实用句型框架），不要拆出过于琐碎的单个冠词/代词。',
      '严格只输出一个 JSON 对象，不要输出任何额外说明或 Markdown 之外的文字，格式如下：',
      '{"translation":"自然贴合口语语境的中文意译","chunks":[{"phrase":"语块原型（如 look forward to / wind up）","surface":"句中实际出现的原文片段","meaning":"简洁精准的中文释义（贴合本句）","note":"15～35字中文点拨用法、搭配或语气"}],"grammarNote":"一句话点出本句核心句式或口语省略/连读特点（可为空字符串）"}'
    ].join('\n');

    const res = await callChatCompletion(
      cfg,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `请拆解下面这句英语听力字幕：\n${cleanSentence}` }
      ],
      { maxTokens: 700, temperature: 0.25 }
    );

    const parsed = extractJsonObject(res.content);
    if (!parsed) {
      throw new Error('AI 语块拆解返回格式异常，请稍后重试。');
    }

    const normalized = normalizeChunkResult(parsed);
    if (normalized.chunks.length === 0 && !normalized.translation) {
      throw new Error('AI 未提取出有效语块，请重试。');
    }

    setBoundedCache(chunkCache, cacheKey, normalized);
    return { ...normalized, fromCache: false };
  }

  // =========================================================================
  // 3. Optional Per-Sentence Contextual AI Translation
  // =========================================================================
  async function translateSentence(sentence, contextPrev, contextNext, config, options = {}) {
    const cleanSentence = String(sentence || '').trim();
    if (!cleanSentence) {
      throw new Error('当前句子为空。');
    }

    const cfg = normalizeConfig(config);
    const cacheKey = `${cfg.model}::${cleanSentence}`;
    if (!options.force && translateCache.has(cacheKey)) {
      return { ...translateCache.get(cacheKey), fromCache: true };
    }

    const contextLines = [];
    if (contextPrev) contextLines.push(`上一句（仅供参考语境）：${String(contextPrev).trim()}`);
    contextLines.push(`目标句（请翻译此句）：${cleanSentence}`);
    if (contextNext) contextLines.push(`下一句（仅供参考语境）：${String(contextNext).trim()}`);

    const systemPrompt = [
      '你是英语听力字幕精译助手。请结合上下文，把「目标句」翻译为自然、准确、不生硬的简体中文，避免机翻腔。',
      '严格只输出一个 JSON 对象：',
      '{"translation":"目标句的自然中文意译","nuance":"如有重要口语语气、双关或隐含意思，用不超过25字说明；无则输出空字符串"}'
    ].join('\n');

    const res = await callChatCompletion(
      cfg,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: contextLines.join('\n') }
      ],
      { maxTokens: 260, temperature: 0.25 }
    );

    const parsed = extractJsonObject(res.content);
    let translation = '';
    let nuance = '';
    if (parsed && parsed.translation) {
      translation = String(parsed.translation).trim();
      nuance = String(parsed.nuance || '').trim();
    } else {
      // Graceful fallback if a lightweight model returns plain text translation
      const fallbackText = res.content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      if (fallbackText && fallbackText.length <= 240 && !fallbackText.startsWith('{')) {
        translation = fallbackText;
      }
    }

    if (!translation) {
      throw new Error('AI 翻译返回为空，请重试。');
    }

    const result = { translation, nuance };
    setBoundedCache(translateCache, cacheKey, result);
    return { ...result, fromCache: false };
  }

  // =========================================================================
  // 4. AI Fresh-Context Cloze Generator (Review Stage 2)
  // =========================================================================
  async function generateNewCloze(term, meaning, originalSentence, config) {
    const cleanTerm = String(term || '').trim();
    if (!cleanTerm) {
      throw new Error('目标词条为空。');
    }

    const systemPrompt = [
      '你是英语词汇迁移训练出题专家。请为目标英文单词或短语创作一个「全新、地道、贴近真实生活或播客/工作场景」的英文例句用于挖空填空。',
      '要求：',
      '1. 句子长度 10～22 个英文单词，语境线索清晰，避免照抄或简单改写原视频例句；',
      '2. 句子中必须真实包含目标词条（允许合理的时态、单复数或 be 动词变形，例如 wing it -> winging it）；',
      '3. answer 字段必须精确等于新例句中实际出现的那个连续片段（大小写/变形与句子一致），方便程序精准挖空；',
      '4. 严格只输出 JSON 对象：',
      '{"sentence":"全新英文例句","answer":"例句中需要挖空的目标片段","translation":"该新例句的自然中文翻译","hint":"可选的一句极短语法/时态提示（可留空）"}'
    ].join('\n');

    const userLines = [`目标词条：${cleanTerm}`];
    if (meaning) userLines.push(`中文释义：${String(meaning).trim()}`);
    if (originalSentence) userLines.push(`原视频例句（请换一个完全不同的场景，不要照抄）：${String(originalSentence).trim()}`);

    const res = await callChatCompletion(
      config,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userLines.join('\n') }
      ],
      { maxTokens: 320, temperature: 0.7 }
    );

    const parsed = extractJsonObject(res.content);
    if (!parsed) {
      throw new Error('AI 生成新语境例句格式异常，请重试。');
    }

    const sentence = String(parsed.sentence || '').trim();
    const answer = String(parsed.answer || cleanTerm).trim();
    const translation = String(parsed.translation || '').trim();
    const hint = String(parsed.hint || '').trim();

    if (!sentence) {
      throw new Error('AI 未生成有效英文例句，请重试。');
    }

    return {
      sentence,
      answer,
      translation,
      hint
    };
  }

  // =========================================================================
  // 5. AI 3D Sentence Grading (Review Stage 3: Usage / Grammar / Naturalness)
  // =========================================================================
  function clampScore(val, fallback = 3) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(Math.max(Math.round(n), 1), 5);
  }

  function normalizeGradeResult(parsed) {
    const uRaw = parsed?.usage || {};
    const gRaw = parsed?.grammar || {};
    const nRaw = parsed?.naturalness || {};

    const usage = {
      score: clampScore(uRaw.score, 3),
      comment: String(uRaw.comment || '').trim() || '用法基本清晰'
    };
    const grammar = {
      score: clampScore(gRaw.score, 3),
      comment: String(gRaw.comment || '').trim() || '语法结构基本正确'
    };
    const naturalness = {
      score: clampScore(nRaw.score, 3),
      comment: String(nRaw.comment || '').trim() || '表达可理解'
    };

    const rawOverall = Number(parsed?.overallScore);
    const computedOverall = Math.round(((usage.score + grammar.score + naturalness.score) / 15) * 100);
    const overallScore = Number.isFinite(rawOverall)
      ? Math.min(Math.max(Math.round(rawOverall), 0), 100)
      : computedOverall;

    const rawSuggested = Number(parsed?.suggestedRating);
    let suggestedRating;
    if (rawSuggested >= 1 && rawSuggested <= 4) {
      suggestedRating = Math.round(rawSuggested);
    } else if (overallScore >= 90) {
      suggestedRating = 4;
    } else if (overallScore >= 72) {
      suggestedRating = 3;
    } else if (overallScore >= 50) {
      suggestedRating = 2;
    } else {
      suggestedRating = 1;
    }

    return {
      usage,
      grammar,
      naturalness,
      overallScore,
      verdict: String(parsed?.verdict || '').trim() || '已完成三维评估',
      correctedSentence: String(parsed?.correctedSentence || parsed?.polishedSentence || '').trim(),
      tip: String(parsed?.tip || '').trim(),
      suggestedRating
    };
  }

  async function gradeUserSentence(term, meaning, originalSentence, userSentence, config) {
    const cleanTerm = String(term || '').trim();
    const cleanUserSentence = String(userSentence || '').trim();
    if (!cleanUserSentence) {
      throw new Error('请先输入你造的英文句子再进行批改。');
    }

    const systemPrompt = [
      '你是一位严谨但鼓励学生的英语写作与口语教练。请从「用法准确度 (usage)」「语法正确性 (grammar)」「表达地道度 (naturalness)」三个维度批改学生的造句。',
      '评分标准：每个维度 1～5 分整数（5=母语级准确自然，4=很好有极小瑕疵，3=可理解但有明显问题，2=错误较多，1=未用对词或严重偏离）。',
      'suggestedRating 对应 FSRS 记忆自评建议（1=忘记/完全用错，2=困难/勉强用对但语法问题大，3=良好/基本准确，4=简单/非常准确地道）。',
      '严格只输出一个 JSON 对象：',
      '{"usage":{"score":4,"comment":"简明中文点评目标词用法"},"grammar":{"score":4,"comment":"简明中文点评时态/冠词/介词等语法"},"naturalness":{"score":4,"comment":"简明中文点评是否地道或中式英语"},"overallScore":82,"verdict":"一句话总评（不超过30字）","correctedSentence":"最自然地道的修改/润色后英文整句（若原句已极佳可给更地道变体或保留原句）","tip":"一条最核心的改进建议（不超过40字）","suggestedRating":3}'
    ].join('\n');

    const userLines = [
      `目标词条：${cleanTerm}`,
      meaning ? `参考中文释义：${String(meaning).trim()}` : '',
      originalSentence ? `原视频例句：${String(originalSentence).trim()}` : '',
      `学生造句：${cleanUserSentence}`
    ].filter(Boolean);

    const res = await callChatCompletion(
      config,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userLines.join('\n') }
      ],
      { maxTokens: 560, temperature: 0.2 }
    );

    const parsed = extractJsonObject(res.content);
    if (!parsed) {
      throw new Error('AI 批改返回格式异常，请稍后重试。');
    }

    return normalizeGradeResult(parsed);
  }

  // =========================================================================
  // 6. Zero-API Web Prompt Builders (Copy & Open Gemini Web App directly)
  // =========================================================================
  function buildWebChunkPrompt(sentence, prevSentence, nextSentence) {
    const clean = String(sentence || '').trim();
    const lines = [
      '请作为我的英语精听教练，帮我深度拆解下面这句 YouTube 视频台词：',
      ''
    ];
    if (prevSentence) lines.push(`上一句上下文：${String(prevSentence).trim()}`);
    lines.push(`【目标句】：${clean}`);
    if (nextSentence) lines.push(`下一句上下文：${String(nextSentence).trim()}`);
    lines.push(
      '',
      '请按以下 4 点清晰讲解：',
      '1. 自然地道的中文意译（符合口语语境，不要机翻腔）；',
      '2. 拆解句中最值得积累的 2～6 个地道语块/短语搭配（给出原型、在本句里的含义、以及 1 个实用口语例句）；',
      '3. 拆解长难句结构或容易听漏的口语省略/连读/弱读点；',
      '4. 如果有值得注意的语气词或文化背景，顺带用一句话点出。'
    );
    return lines.join('\n');
  }

  function buildWebClozePrompt(term, meaning, originalSentence) {
    const lines = [
      '请作为英语词汇迁移训练教练，围绕下面这个词条帮我出迁移练习：',
      '',
      `- 目标词条：${String(term || '').trim()}`,
      meaning ? `- 参考释义：${String(meaning).trim()}` : '',
      originalSentence ? `- 原视频例句：${String(originalSentence).trim()}` : '',
      '',
      '请为我：',
      '1. 避开原视频场景，创作 2 个贴近真实生活/播客/职场的全新英文挖空填空题（把目标词条及其合理变形挖空成 ______），先不要直接写出答案；',
      '2. 用一句话区分这个词条最容易用错的搭配或近义表达；',
      '3. 在回复最后用折叠/分隔线给出答案、变形说明与自然中文翻译。'
    ].filter((x) => x !== null && x !== undefined);
    return lines.filter((line, idx) => line !== '' || (idx > 0 && lines[idx - 1] !== '')).join('\n');
  }

  function buildWebGradePrompt(term, meaning, originalSentence, userSentence) {
    const lines = [
      '请作为英语写作与口语教练，帮我三维批改下面这个造句：',
      '',
      `- 目标词条：${String(term || '').trim()}`,
      meaning ? `- 参考释义：${String(meaning).trim()}` : '',
      originalSentence ? `- 原视频例句：${String(originalSentence).trim()}` : '',
      `- 我的造句：${String(userSentence || '').trim()}`,
      '',
      '请按以下维度逐项点评：',
      '1. 用法准确度（1～5 分）：目标词条的词性、搭配、语境是否用对；',
      '2. 语法正确性（1～5 分）：时态、冠词、介词、主谓一致和句式有没有问题；',
      '3. 表达地道度（1～5 分）：是否像母语者自然表达，有没有中式英语痕迹；',
      '4. 给出 2 个更自然地道的润色版本（1 个日常口语版、1 个稍正式书面版），并点出最关键的 1 条改进建议。'
    ].filter((x) => x !== null && x !== undefined);
    return lines.filter((line, idx) => line !== '' || (idx > 0 && lines[idx - 1] !== '')).join('\n');
  }

  const api = {
    STORAGE_AI_CONFIG_KEY,
    GEMINI_WEB_URL,
    PRESETS,
    getPresetById,
    getDefaultConfig,
    normalizeConfig,
    isLocalEndpoint,
    isValidBaseUrl,
    buildChatCompletionsUrl,
    buildModelsUrl,
    isConfigUsable,
    getConfigMissingReason,
    loadConfig,
    saveConfig,
    clearSessionCaches,
    setTransportForTest,
    extractJsonObject,
    formatApiError,
    listModels,
    testConnection,
    analyzeSentenceChunks,
    translateSentence,
    generateNewCloze,
    gradeUserSentence,
    buildWebChunkPrompt,
    buildWebClozePrompt,
    buildWebGradePrompt
  };

  if (root) {
    root.YTListeningAI = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
