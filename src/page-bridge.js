/**
 * MAIN World Bridge Script (runs at document_start on https://www.youtube.com/*)
 *
 * Responsibilities:
 * 1. Passively intercept YouTube's own /api/timedtext and /youtubei/v1/player responses
 *    (reliable fallback when direct timedtext fetch is gated by YouTube pot tokens).
 * 2. Read real-time player captionTracks on demand for a given videoId.
 * 3. Attempt direct &fmt=json3 fetch; if empty/blocked, gently trigger the player's
 *    own caption loader once to capture an authenticated timedtext response, then
 *    restore the user's original CC toggle state.
 * 4. Communicate with the ISOLATED world content script via window.postMessage.
 */
(function () {
  if (window.__YTLH_BRIDGE_INSTALLED__) {
    return;
  }
  window.__YTLH_BRIDGE_INSTALLED__ = true;

  const MSG_SOURCE_MAIN = 'YTLH_MAIN';
  const MSG_SOURCE_CONTENT = 'YTLH_CONTENT';

  const origFetch = window.fetch;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  // In-memory caches keyed by videoId
  // capturedTimedtext: Map<videoId, Array<{ url, lang, tlang, kind, fmt, body, capturedAt }>>
  const capturedTimedtext = new Map();
  // capturedPlayerTracks: Map<videoId, Array<CaptionTrack>>
  const capturedPlayerTracks = new Map();
  // Pending waiters for intercepted timedtext: Map<videoId, Array<Function>>
  const timedtextWaiters = new Map();

  function postToContent(type, payload) {
    window.postMessage(
      {
        source: MSG_SOURCE_MAIN,
        type,
        payload
      },
      '*'
    );
  }

  function safeParseUrl(rawUrl) {
    try {
      return new URL(rawUrl, window.location.origin);
    } catch (_) {
      return null;
    }
  }

  function isEnglishLang(lang) {
    if (!lang) return false;
    const lower = String(lang).toLowerCase();
    return lower === 'en' || lower.startsWith('en-') || lower.startsWith('en_');
  }

  function extractTrackListFromPlayerResponse(resp) {
    try {
      const tracks = resp?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      return Array.isArray(tracks) ? tracks : null;
    } catch (_) {
      return null;
    }
  }

  function saveCapturedTimedtext(urlStr, bodyText) {
    if (!bodyText || !bodyText.trim()) return;
    const u = safeParseUrl(urlStr);
    if (!u) return;

    const videoId = u.searchParams.get('v') || getCurrentUrlVideoId();
    if (!videoId) return;

    const entry = {
      videoId,
      url: u.toString(),
      lang: u.searchParams.get('lang') || '',
      tlang: u.searchParams.get('tlang') || '',
      kind: u.searchParams.get('kind') || '',
      fmt: u.searchParams.get('fmt') || (bodyText.trim().startsWith('{') ? 'json3' : 'xml'),
      body: bodyText,
      capturedAt: Date.now()
    };

    const list = capturedTimedtext.get(videoId) || [];
    // Replace same lang+kind+tlang or append
    const idx = list.findIndex(
      (item) => item.lang === entry.lang && item.kind === entry.kind && item.tlang === entry.tlang
    );
    if (idx >= 0) {
      list[idx] = entry;
    } else {
      list.push(entry);
    }
    capturedTimedtext.set(videoId, list);

    // Notify any waiters waiting for this videoId
    const waiters = timedtextWaiters.get(videoId);
    if (waiters && waiters.length > 0) {
      for (const fn of waiters) {
        try {
          fn(entry);
        } catch (_) {}
      }
    }

    // Proactively notify content script if this is an English (non-translated) track
    if (isEnglishLang(entry.lang) && !entry.tlang) {
      postToContent('TIMEDTEXT_INTERCEPTED', {
        videoId: entry.videoId,
        lang: entry.lang,
        kind: entry.kind,
        fmt: entry.fmt,
        body: entry.body,
        method: 'network-intercept'
      });
    }
  }

  function pickBestCapturedEnglish(videoId) {
    const list = capturedTimedtext.get(videoId);
    if (!list || list.length === 0) return null;

    // Prefer original English manual captions (no tlang, kind !== 'asr')
    const manualEn = list.find((e) => isEnglishLang(e.lang) && !e.tlang && e.kind !== 'asr');
    if (manualEn) return manualEn;

    // Next: auto-generated English captions (no tlang)
    const asrEn = list.find((e) => isEnglishLang(e.lang) && !e.tlang);
    if (asrEn) return asrEn;

    // Next: translated to English
    const transEn = list.find((e) => isEnglishLang(e.tlang));
    if (transEn) return transEn;

    return null;
  }

  function getCurrentUrlVideoId() {
    try {
      const u = new URL(window.location.href);
      if (u.pathname === '/watch') {
        return u.searchParams.get('v') || '';
      }
      return '';
    } catch (_) {
      return '';
    }
  }

  // --- Patch fetch ---
  window.fetch = function (...args) {
    const req = args[0];
    const urlStr = typeof req === 'string' ? req : req?.url || '';
    const promise = origFetch.apply(this, args);

    if (urlStr.includes('/api/timedtext')) {
      promise
        .then((res) => {
          if (!res || !res.ok) return;
          return res
            .clone()
            .text()
            .then((text) => saveCapturedTimedtext(urlStr, text))
            .catch(() => {});
        })
        .catch(() => {});
    } else if (urlStr.includes('/youtubei/v1/player')) {
      promise
        .then((res) => {
          if (!res || !res.ok) return;
          return res
            .clone()
            .json()
            .then((data) => {
              const vid = data?.videoDetails?.videoId;
              const tracks = extractTrackListFromPlayerResponse(data);
              if (vid && tracks) {
                capturedPlayerTracks.set(vid, tracks);
              }
            })
            .catch(() => {});
        })
        .catch(() => {});
    }

    return promise;
  };

  // --- Patch XMLHttpRequest ---
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__ytlhUrl = typeof url === 'string' ? url : String(url || '');
    return origXhrOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    const urlStr = this.__ytlhUrl || '';
    if (urlStr.includes('/api/timedtext')) {
      this.addEventListener('load', function () {
        try {
          if (this.status >= 200 && this.status < 300 && typeof this.responseText === 'string') {
            saveCapturedTimedtext(urlStr, this.responseText);
          }
        } catch (_) {}
      });
    } else if (urlStr.includes('/youtubei/v1/player')) {
      this.addEventListener('load', function () {
        try {
          if (this.status >= 200 && this.status < 300 && typeof this.responseText === 'string') {
            const data = JSON.parse(this.responseText);
            const vid = data?.videoDetails?.videoId;
            const tracks = extractTrackListFromPlayerResponse(data);
            if (vid && tracks) {
              capturedPlayerTracks.set(vid, tracks);
            }
          }
        } catch (_) {}
      });
    }
    return origXhrSend.apply(this, args);
  };

  // --- Read captionTracks from live player / page globals / cache ---
  function getCaptionTracksForVideo(videoId, diagnostics) {
    // Source 1: movie_player.getPlayerResponse()
    try {
      const player = document.getElementById('movie_player');
      if (player && typeof player.getPlayerResponse === 'function') {
        const resp = player.getPlayerResponse();
        if (resp?.videoDetails?.videoId === videoId) {
          const tracks = extractTrackListFromPlayerResponse(resp);
          diagnostics.push(
            `movie_player.getPlayerResponse() 匹配成功，轨道数=${tracks ? tracks.length : 0}`
          );
          if (tracks) return tracks;
          return [];
        } else {
          diagnostics.push(
            `movie_player.getPlayerResponse() videoId 不匹配 (got=${resp?.videoDetails?.videoId || 'none'})`
          );
        }
      }
    } catch (err) {
      diagnostics.push(`movie_player.getPlayerResponse() 异常: ${err.message}`);
    }

    // Source 2: intercepted /youtubei/v1/player cache
    if (capturedPlayerTracks.has(videoId)) {
      const tracks = capturedPlayerTracks.get(videoId);
      diagnostics.push(`拦截到的 /youtubei/v1/player 缓存命中，轨道数=${tracks.length}`);
      return tracks;
    }

    // Source 3: window.ytInitialPlayerResponse (only if videoId matches!)
    try {
      const initResp = window.ytInitialPlayerResponse;
      if (initResp?.videoDetails?.videoId === videoId) {
        const tracks = extractTrackListFromPlayerResponse(initResp);
        diagnostics.push(
          `ytInitialPlayerResponse 匹配成功，轨道数=${tracks ? tracks.length : 0}`
        );
        return tracks || [];
      } else {
        diagnostics.push(
          `ytInitialPlayerResponse videoId 不匹配 (got=${initResp?.videoDetails?.videoId || 'none'})`
        );
      }
    } catch (err) {
      diagnostics.push(`ytInitialPlayerResponse 异常: ${err.message}`);
    }

    // Source 4: movie_player.getOption('captions', 'tracklist')
    try {
      const player = document.getElementById('movie_player');
      if (player && typeof player.getOption === 'function') {
        const tracklist = player.getOption('captions', 'tracklist');
        if (Array.isArray(tracklist) && tracklist.length > 0) {
          diagnostics.push(`movie_player.getOption(tracklist) 命中，轨道数=${tracklist.length}`);
          return tracklist.map((t) => ({
            languageCode: t.languageCode,
            kind: t.kind || '',
            name: { simpleText: t.displayName || t.languageName || t.languageCode },
            baseUrl: ''
          }));
        }
      }
    } catch (err) {
      diagnostics.push(`movie_player.getOption 异常: ${err.message}`);
    }

    return null;
  }

  function selectEnglishTrack(tracks) {
    if (!Array.isArray(tracks) || tracks.length === 0) return null;

    // Priority 1: Manual English
    const manualEn = tracks.find((t) => isEnglishLang(t.languageCode) && t.kind !== 'asr');
    if (manualEn) return manualEn;

    // Priority 2: Auto-generated English (ASR)
    const asrEn = tracks.find((t) => isEnglishLang(t.languageCode));
    if (asrEn) return asrEn;

    return null;
  }

  function waitForInterceptedEnglish(videoId, timeoutMs) {
    return new Promise((resolve) => {
      const existing = pickBestCapturedEnglish(videoId);
      if (existing) {
        resolve(existing);
        return;
      }

      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        resolve(null);
      }, timeoutMs);

      function onEntry(entry) {
        if (done) return;
        if (isEnglishLang(entry.lang) && !entry.tlang) {
          done = true;
          clearTimeout(timer);
          cleanup();
          resolve(entry);
        }
      }

      function cleanup() {
        const list = timedtextWaiters.get(videoId) || [];
        const next = list.filter((fn) => fn !== onEntry);
        if (next.length > 0) {
          timedtextWaiters.set(videoId, next);
        } else {
          timedtextWaiters.delete(videoId);
        }
      }

      const list = timedtextWaiters.get(videoId) || [];
      list.push(onEntry);
      timedtextWaiters.set(videoId, list);
    });
  }

  async function tryTriggerPlayerCaptionLoad(videoId, track, diagnostics) {
    const player = document.getElementById('movie_player');
    const ccBtn = document.querySelector('.ytp-subtitles-button');
    const wasPressed = ccBtn?.getAttribute('aria-pressed') === 'true';

    try {
      if (player && typeof player.loadModule === 'function') {
        player.loadModule('captions');
      }
      if (player && typeof player.setOption === 'function' && track?.languageCode) {
        player.setOption('captions', 'track', {
          languageCode: track.languageCode,
          kind: track.kind || ''
        });
      }
    } catch (err) {
      diagnostics.push(`player.setOption 触发字幕异常: ${err.message}`);
    }

    // Wait briefly to see if setOption triggered timedtext
    let intercepted = await waitForInterceptedEnglish(videoId, 1800);
    if (intercepted) {
      diagnostics.push('通过 player.setOption 拦截到 YouTube 认证字幕请求');
      if (!wasPressed && ccBtn && ccBtn.getAttribute('aria-pressed') === 'true') {
        ccBtn.click();
      }
      return intercepted;
    }

    // If still nothing, toggle CC button once to force an authenticated /api/timedtext request
    if (ccBtn && !wasPressed) {
      diagnostics.push('尝试临时触发播放器 CC 按钮以捕获带鉴权的 /api/timedtext 请求');
      const waitPromise = waitForInterceptedEnglish(videoId, 2500);
      ccBtn.click();
      // Also ensure English track is selected if player defaulted to another track
      try {
        if (player && typeof player.setOption === 'function' && track?.languageCode) {
          player.setOption('captions', 'track', {
            languageCode: track.languageCode,
            kind: track.kind || ''
          });
        }
      } catch (_) {}

      intercepted = await waitPromise;
      // Restore CC button back to off so we don't disturb user's player state
      if (ccBtn.getAttribute('aria-pressed') === 'true') {
        ccBtn.click();
      }
      if (intercepted) {
        diagnostics.push('通过临时触发 CC 按钮成功捕获认证字幕');
        return intercepted;
      }
    } else if (ccBtn && wasPressed) {
      diagnostics.push('CC 已开启但未命中缓存，尝试快速开关一次 CC 以重新捕获 /api/timedtext');
      const waitPromise = waitForInterceptedEnglish(videoId, 2500);
      ccBtn.click();
      await new Promise((r) => setTimeout(r, 150));
      ccBtn.click();
      intercepted = await waitPromise;
      if (intercepted) {
        diagnostics.push('通过重新开启 CC 成功捕获认证字幕');
        return intercepted;
      }
    }

    diagnostics.push('等待播放器 /api/timedtext 拦截超时');
    return null;
  }

  async function handleSubtitleRequest(requestId, videoId) {
    const diagnostics = [];

    // 1. Check already-intercepted timedtext first (fastest & always authenticated)
    const cached = pickBestCapturedEnglish(videoId);
    if (cached) {
      diagnostics.push(`直接命中已拦截的 /api/timedtext 缓存 (lang=${cached.lang}, kind=${cached.kind || 'manual'})`);
      postToContent('SUBTITLES_RESULT', {
        requestId,
        videoId,
        ok: true,
        lang: cached.lang,
        kind: cached.kind,
        fmt: cached.fmt,
        body: cached.body,
        method: 'network-intercept-cache',
        diagnostics
      });
      return;
    }

    // 2. Read captionTracks (retry a few times if SPA player response hasn't settled yet)
    let tracks = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      tracks = getCaptionTracksForVideo(videoId, diagnostics);
      if (tracks !== null) break;
      await new Promise((r) => setTimeout(r, 350));
    }

    if (tracks === null) {
      postToContent('SUBTITLES_RESULT', {
        requestId,
        videoId,
        ok: false,
        reason: 'PLAYER_DATA_UNAVAILABLE',
        message: '未能从 YouTube 页面读取到播放器字幕轨道数据（页面可能仍在加载或结构变化）。',
        diagnostics
      });
      return;
    }

    if (tracks.length === 0) {
      postToContent('SUBTITLES_RESULT', {
        requestId,
        videoId,
        ok: false,
        reason: 'NO_SUBTITLES',
        message: '该视频没有字幕',
        diagnostics
      });
      return;
    }

    const enTrack = selectEnglishTrack(tracks);
    if (!enTrack) {
      const availableLangs = tracks
        .map((t) => t?.name?.simpleText || t?.name?.runs?.[0]?.text || t.languageCode)
        .filter(Boolean);
      postToContent('SUBTITLES_RESULT', {
        requestId,
        videoId,
        ok: false,
        reason: 'NO_ENGLISH_SUBTITLES',
        message: '该视频没有英文字幕',
        availableLangs,
        diagnostics
      });
      return;
    }

    // 3. Channel 1: Direct fetch with &fmt=json3 (if baseUrl exists)
    if (enTrack.baseUrl) {
      try {
        const u = safeParseUrl(enTrack.baseUrl);
        if (u) {
          u.searchParams.set('fmt', 'json3');
          const res = await origFetch(u.toString(), { credentials: 'include' });
          const text = await res.text();
          diagnostics.push(`直接请求 timedtext(&fmt=json3): HTTP ${res.status}, length=${text.length}`);

          if (res.ok && text && text.trim().length > 0) {
            saveCapturedTimedtext(u.toString(), text);
            postToContent('SUBTITLES_RESULT', {
              requestId,
              videoId,
              ok: true,
              lang: enTrack.languageCode || 'en',
              kind: enTrack.kind || '',
              fmt: text.trim().startsWith('{') ? 'json3' : 'xml',
              body: text,
              method: 'direct-json3-fetch',
              diagnostics
            });
            return;
          }
        }
      } catch (err) {
        diagnostics.push(`直接请求 timedtext 失败: ${err.message}`);
      }
    } else {
      diagnostics.push('轨道缺少 baseUrl，转入播放器拦截兜底');
    }

    // 4. Channel 2: Trigger player's authenticated caption load & intercept
    const intercepted = await tryTriggerPlayerCaptionLoad(videoId, enTrack, diagnostics);
    if (intercepted) {
      postToContent('SUBTITLES_RESULT', {
        requestId,
        videoId,
        ok: true,
        lang: intercepted.lang || enTrack.languageCode || 'en',
        kind: intercepted.kind || enTrack.kind || '',
        fmt: intercepted.fmt,
        body: intercepted.body,
        method: 'player-trigger-intercept',
        diagnostics
      });
      return;
    }

    // 5. All channels failed -> report exact diagnostics honestly
    postToContent('SUBTITLES_RESULT', {
      requestId,
      videoId,
      ok: false,
      reason: 'FETCH_FAILED',
      message: '检测到英文字幕轨道，但未能拿到字幕内容（可能是 YouTube 接口校验或网络原因）。',
      diagnostics
    });
  }

  // Listen to requests from ISOLATED content script
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== MSG_SOURCE_CONTENT) return;

    if (data.type === 'REQUEST_SUBTITLES' && data.payload?.videoId) {
      handleSubtitleRequest(data.payload.requestId, data.payload.videoId);
    }
  });

  // Notify content script on YouTube SPA navigation finish
  window.addEventListener('yt-navigate-finish', () => {
    postToContent('YT_NAVIGATE_FINISH', {
      href: window.location.href,
      videoId: getCurrentUrlVideoId()
    });
  });
})();
