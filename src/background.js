/**
 * MV3 Background Service Worker — Transparent Local CORS Proxy for Optional BYOK LLM API
 *
 * Security & Privacy Guarantees:
 * - Zero network requests are ever made unless the user explicitly configures and triggers an AI feature.
 * - API keys are never logged, stored here, or sent to any third-party relay; requests go directly to the
 *   user-configured HTTPS endpoint (or localhost / 127.0.0.1 for local Ollama / LM Studio).
 * - Uses AbortController timeout protection so hung endpoints fail cleanly.
 */

const MSG_AI_REQUEST = 'YTLH_AI_REQUEST';
const DEFAULT_TIMEOUT_MS = 45000;
const MIN_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 90000;
const MAX_RESPONSE_CHARS = 512 * 1024;

function isAllowedEndpointUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol === 'https:') {
      return Boolean(parsed.hostname);
    }
    if (parsed.protocol === 'http:') {
      const host = parsed.hostname.toLowerCase();
      return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    }
    return false;
  } catch (_) {
    return false;
  }
}

async function handleAiRequest(msg) {
  const url = String(msg?.url || '').trim();
  if (!isAllowedEndpointUrl(url)) {
    return {
      ok: false,
      status: 0,
      statusText: '',
      bodyText: '',
      durationMs: 0,
      aborted: false,
      error: '仅支持 HTTPS 接口地址，或本机 http://localhost / http://127.0.0.1 地址。'
    };
  }

  const timeoutMs = Math.min(
    Math.max(Number(msg?.timeoutMs) || DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS),
    MAX_TIMEOUT_MS
  );
  const method = String(msg?.method || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST';
  const headers = {};
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json';
  }

  const apiKey = String(msg?.apiKey || '').trim();
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  if (msg?.extraHeaders && typeof msg.extraHeaders === 'object') {
    for (const [k, v] of Object.entries(msg.extraHeaders)) {
      if (typeof k === 'string' && typeof v === 'string' && k && v) {
        const lower = k.toLowerCase();
        if (lower !== 'authorization' && lower !== 'content-type' && lower !== 'host') {
          headers[k] = v;
        }
      }
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const fetchOpts = {
      method,
      headers,
      signal: controller.signal
    };
    if (method !== 'GET') {
      fetchOpts.body = typeof msg?.body === 'string' ? msg.body : JSON.stringify(msg?.body || {});
    }
    const response = await fetch(url, fetchOpts);
    const durationMs = Date.now() - startedAt;

    // Guard against open-redirect SSRF (e.g. https://... -> 302 -> http://internal-ip)
    if (response.url && !isAllowedEndpointUrl(response.url)) {
      return {
        ok: false,
        status: 0,
        statusText: '',
        bodyText: '',
        durationMs,
        aborted: false,
        error: '目标接口重定向到了不被允许的非 HTTPS 地址，已拦截。'
      };
    }

    const rawBodyText = await response.text();
    const bodyText =
      rawBodyText.length > MAX_RESPONSE_CHARS
        ? rawBodyText.slice(0, MAX_RESPONSE_CHARS)
        : rawBodyText;

    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText || '',
      bodyText,
      durationMs,
      aborted: false,
      error: ''
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const isAbort = err && (err.name === 'AbortError' || String(err).includes('AbortError'));
    return {
      ok: false,
      status: 0,
      statusText: '',
      bodyText: '',
      durationMs,
      aborted: Boolean(isAbort),
      error: isAbort
        ? `请求超时（>${Math.round(timeoutMs / 1000)} 秒），请检查网络或模型响应速度。`
        : err?.message || String(err || '网络请求失败')
    };
  } finally {
    clearTimeout(timer);
  }
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== MSG_AI_REQUEST) {
      return false;
    }
    if (sender && chrome.runtime.id && sender.id !== chrome.runtime.id) {
      return false;
    }

    handleAiRequest(message)
      .then((result) => {
        sendResponse(result);
      })
      .catch((err) => {
        sendResponse({
          ok: false,
          status: 0,
          statusText: '',
          bodyText: '',
          durationMs: 0,
          aborted: false,
          error: err?.message || '后台代理异常'
        });
      });

    // Keep message channel open for async response
    return true;
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    MSG_AI_REQUEST,
    isAllowedEndpointUrl,
    handleAiRequest
  };
}
