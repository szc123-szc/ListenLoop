/**
 * Browser / PWA Storage & Runtime Shim for ListenLoop Mobile
 *
 * Allows mobile/index.html to reuse the EXACT SAME core desktop modules
 * (`../src/fsrs.js`, `../src/vocab-store.js`, `../src/review-engine.js`,
 * `../src/dict-service.js`, `../src/subtitle-parser.js`, `../src/ai-service.js`)
 * with zero duplication and 100% identical data schemas.
 */
(function (root) {
  if (root.chrome && root.chrome.storage && root.chrome.storage.local && root.chrome.runtime?.getURL) {
    return;
  }

  const STORAGE_PREFIX = 'listenloop_pwa::';
  const MAX_RESPONSE_CHARS = 512 * 1024;

  function safeReadStorage(key) {
    try {
      const raw = root.localStorage.getItem(STORAGE_PREFIX + key);
      if (raw === null || raw === undefined) return undefined;
      return JSON.parse(raw);
    } catch (_) {
      return undefined;
    }
  }

  function safeWriteStorage(key, value) {
    try {
      root.localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
      return true;
    } catch (_) {
      return false;
    }
  }

  function safeRemoveStorage(key) {
    try {
      root.localStorage.removeItem(STORAGE_PREFIX + key);
    } catch (_) {}
  }

  function isAllowedEndpointUrl(rawUrl) {
    try {
      const parsed = new URL(String(rawUrl || '').trim());
      if (parsed.protocol === 'https:') return Boolean(parsed.hostname);
      if (parsed.protocol === 'http:') {
        const host = parsed.hostname.toLowerCase();
        return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  async function directBrowserAiFetch(msg) {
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

    const timeoutMs = Math.min(Math.max(Number(msg?.timeoutMs) || 45000, 5000), 90000);
    const method = String(msg?.method || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST';
    const headers = {};
    if (method !== 'GET') headers['Content-Type'] = 'application/json';
    const apiKey = String(msg?.apiKey || '').trim();
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    if (msg?.extraHeaders && typeof msg.extraHeaders === 'object') {
      for (const [k, v] of Object.entries(msg.extraHeaders)) {
        if (typeof k === 'string' && typeof v === 'string' && k && v) {
          const low = k.toLowerCase();
          if (low !== 'authorization' && low !== 'content-type' && low !== 'host') {
            headers[k] = v;
          }
        }
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();

    try {
      const fetchOpts = { method, headers, signal: controller.signal };
      if (method !== 'GET') {
        fetchOpts.body = typeof msg?.body === 'string' ? msg.body : JSON.stringify(msg?.body || {});
      }
      const res = await fetch(url, fetchOpts);
      const durationMs = Date.now() - startedAt;
      if (res.url && !isAllowedEndpointUrl(res.url)) {
        return {
          ok: false,
          status: 0,
          statusText: '',
          bodyText: '',
          durationMs,
          aborted: false,
          error: '接口重定向到了不安全的地址，已拦截。'
        };
      }
      const rawText = await res.text();
      const bodyText = rawText.length > MAX_RESPONSE_CHARS ? rawText.slice(0, MAX_RESPONSE_CHARS) : rawText;
      return {
        ok: res.ok,
        status: res.status,
        statusText: res.statusText || '',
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
          ? `请求超时（>${Math.round(timeoutMs / 1000)} 秒）`
          : '浏览器直连失败（可能因网络异常或该服务商未开启浏览器 CORS 跨域；Google Gemini / DeepSeek / OpenRouter 通常支持直连）。'
      };
    } finally {
      clearTimeout(timer);
    }
  }

  const chromeShim = {
    runtime: {
      lastError: null,
      getURL(relPath) {
        const clean = String(relPath || '').replace(/^\/+/, '');
        return new URL('../' + clean, root.location.href).toString();
      },
      sendMessage(message, callback) {
        if (message && message.type === 'YTLH_AI_REQUEST') {
          directBrowserAiFetch(message).then((res) => {
            if (typeof callback === 'function') callback(res);
          });
          return;
        }
        if (typeof callback === 'function') callback({ ok: false, error: 'Unsupported message' });
      }
    },
    storage: {
      local: {
        get(keys, callback) {
          const out = {};
          const list = Array.isArray(keys)
            ? keys
            : typeof keys === 'string'
            ? [keys]
            : keys && typeof keys === 'object'
            ? Object.keys(keys)
            : [];
          for (let i = 0; i < list.length; i++) {
            const k = list[i];
            const val = safeReadStorage(k);
            if (val !== undefined) {
              out[k] = val;
            } else if (keys && typeof keys === 'object' && !Array.isArray(keys)) {
              out[k] = keys[k];
            }
          }
          chromeShim.runtime.lastError = null;
          setTimeout(() => {
            if (typeof callback === 'function') callback(out);
          }, 0);
        },
        set(obj, callback) {
          let ok = true;
          if (obj && typeof obj === 'object') {
            for (const [k, v] of Object.entries(obj)) {
              if (!safeWriteStorage(k, v)) ok = false;
            }
          }
          chromeShim.runtime.lastError = ok ? null : { message: 'localStorage quota exceeded' };
          setTimeout(() => {
            if (typeof callback === 'function') callback();
          }, 0);
        },
        remove(keys, callback) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (let i = 0; i < list.length; i++) {
            safeRemoveStorage(list[i]);
          }
          chromeShim.runtime.lastError = null;
          setTimeout(() => {
            if (typeof callback === 'function') callback();
          }, 0);
        }
      }
    }
  };

  root.chrome = chromeShim;
})(typeof window !== 'undefined' ? window : globalThis);
