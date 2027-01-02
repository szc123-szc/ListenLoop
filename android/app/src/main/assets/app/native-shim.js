/**
 * ListenLoop Android Native Shim
 *
 * Bridges chrome.storage.local, chrome.runtime.getURL (to APK assets/shared/),
 * chrome.runtime.sendMessage (to Kotlin HttpURLConnection CORS-free proxy),
 * and file export (to Android ACTION_CREATE_DOCUMENT) so all desktop src/*.js modules
 * run unmodified inside the Android APK.
 */
(function (root) {
  const PREFIX = 'listenloop_android::';
  const pendingAi = new Map();
  let aiReqSeq = 0;

  root.__LL_ON_AI_RESPONSE__ = function (reqId, responseObj) {
    const cb = pendingAi.get(reqId);
    if (cb) {
      pendingAi.delete(reqId);
      cb(responseObj || { ok: false, status: 0, error: '原生代理未返回结果' });
    }
  };

  function safeGet(key) {
    try {
      const raw = root.localStorage.getItem(PREFIX + key);
      return raw === null || raw === undefined ? undefined : JSON.parse(raw);
    } catch (_) {
      return undefined;
    }
  }

  function safeSet(key, val) {
    try {
      root.localStorage.setItem(PREFIX + key, JSON.stringify(val));
      return true;
    } catch (_) {
      return false;
    }
  }

  function safeRemove(key) {
    try {
      root.localStorage.removeItem(PREFIX + key);
    } catch (_) {}
  }

  const chromeShim = {
    runtime: {
      lastError: null,
      getURL(relPath) {
        const clean = String(relPath || '').replace(/^\/+/, '');
        return new URL('../shared/' + clean, root.location.href).toString();
      },
      sendMessage(message, callback) {
        if (message && message.type === 'YTLH_AI_REQUEST') {
          if (root.ListenLoopNative && typeof root.ListenLoopNative.aiRequest === 'function') {
            const reqId = `ai_${Date.now()}_${++aiReqSeq}`;
            pendingAi.set(reqId, (res) => {
              if (typeof callback === 'function') callback(res);
            });
            try {
              root.ListenLoopNative.aiRequest(reqId, JSON.stringify(message));
            } catch (err) {
              pendingAi.delete(reqId);
              if (typeof callback === 'function') {
                callback({ ok: false, status: 0, error: err?.message || '调用原生网络接口失败' });
              }
            }
            return;
          }
          if (typeof callback === 'function') {
            callback({ ok: false, status: 0, error: '原生 AI 代理未就绪' });
          }
          return;
        }
        if (typeof callback === 'function') callback({ ok: false });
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
            const val = safeGet(k);
            if (val !== undefined) out[k] = val;
            else if (keys && typeof keys === 'object' && !Array.isArray(keys)) out[k] = keys[k];
          }
          chromeShim.runtime.lastError = null;
          setTimeout(() => typeof callback === 'function' && callback(out), 0);
        },
        set(obj, callback) {
          let ok = true;
          if (obj && typeof obj === 'object') {
            for (const [k, v] of Object.entries(obj)) {
              if (!safeSet(k, v)) ok = false;
            }
          }
          chromeShim.runtime.lastError = ok ? null : { message: 'storage error' };
          setTimeout(() => typeof callback === 'function' && callback(), 0);
        },
        remove(keys, callback) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (let i = 0; i < list.length; i++) safeRemove(list[i]);
          chromeShim.runtime.lastError = null;
          setTimeout(() => typeof callback === 'function' && callback(), 0);
        }
      }
    }
  };

  root.chrome = chromeShim;
})(typeof window !== 'undefined' ? window : globalThis);
