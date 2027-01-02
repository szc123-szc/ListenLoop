/**
 * MAIN World Bridge Script (runs at document_start on https://www.youtube.com/*)
 *
 * Strategy: Intercept YouTube player's OWN /api/timedtext response bodies directly
 * (never re-fetch with POT, because YouTube binds POT tokens to the player's request).
 *
 * Responsibilities:
 * 1. Hook window.fetch and XMLHttpRequest at document_start, match /api/timedtext,
 *    clone/read the response body across text / json / arraybuffer / blob / document,
 *    detect actual fmt (json3 / srv3 / xml / vtt), and cache & log fmt + body length.
 * 2. Read real-time player captionTracks on demand for a given videoId.
 * 3. Trigger the player's own caption loader (open CC if off, or close-wait-reopen if
 *    already ON), wait directly for the player's response body, then restore CC state.
 * 4. Watch ad state (ad-showing / ad-interrupting / getAdState()) and player videoId
 *    transitions to purge stale ad caches and notify the content script immediately.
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
  // capturedTimedtext: Map<videoId, Array<{ url, lang, tlang, kind, fmt, body, bodyLength, source, capturedAt }>>
  const capturedTimedtext = new Map();
  // capturedPlayerTracks: Map<videoId, Array<CaptionTrack>>
  const capturedPlayerTracks = new Map();
  // Pending waiters for intercepted timedtext response body: Map<videoId, Array<Function>>
  const timedtextWaiters = new Map();
  // Recent intercept log lines per videoId (surfaced in UI diagnostics)
  const interceptLogs = new Map();

  // Ad & player videoId monitor state
  let lastAdPlaying = false;
  let lastObservedPlayerVideoId = '';
  let observedPlayerEl = null;
  let adClassObserver = null;
  let zhMenuTriggerInProgress = false;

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

  function recordInterceptLog(videoId, line) {
    console.log('[ListenLoop]', line);
    if (!videoId) return;
    const list = interceptLogs.get(videoId) || [];
    list.push(line);
    if (list.length > 20) {
      list.splice(0, list.length - 20);
    }
    interceptLogs.set(videoId, list);
  }

  function isAdPlayingNow() {
    try {
      const player = document.getElementById('movie_player');
      if (!player) return false;
      if (
        player.classList.contains('ad-showing') ||
        player.classList.contains('ad-interrupting')
      ) {
        return true;
      }
      if (typeof player.getAdState === 'function') {
        if (player.getAdState() === 1) return true;
      }
    } catch (_) {}
    return false;
  }

  function getLivePlayerVideoId() {
    try {
      const player = document.getElementById('movie_player');
      if (player && typeof player.getVideoData === 'function') {
        const vid = player.getVideoData()?.video_id;
        if (vid) return String(vid);
      }
      if (player && typeof player.getPlayerResponse === 'function') {
        const vid = player.getPlayerResponse()?.videoDetails?.videoId;
        if (vid) return String(vid);
      }
    } catch (_) {}
    return '';
  }

  function clearCachesForVideo(videoId) {
    if (videoId) {
      capturedTimedtext.delete(videoId);
      capturedPlayerTracks.delete(videoId);
      interceptLogs.delete(videoId);
    } else {
      capturedTimedtext.clear();
      capturedPlayerTracks.clear();
      interceptLogs.clear();
    }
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

  function isChineseLang(lang) {
    if (!lang) return false;
    const lower = String(lang).toLowerCase();
    return lower === 'zh' || lower.startsWith('zh-') || lower.startsWith('zh_');
  }

  function isSimplifiedChineseLang(lang) {
    if (!lang) return false;
    const lower = String(lang).toLowerCase();
    return lower === 'zh-hans' || lower === 'zh-cn' || lower === 'zh-sg' || lower.startsWith('zh-hans');
  }

  function detectTimedtextFormat(urlFmt, bodyText) {
    const trimmed = String(bodyText || '').trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json3';
    if (trimmed.startsWith('WEBVTT')) return 'vtt';
    if (trimmed.startsWith('<')) {
      if (/format=["']3["']|<p\b/i.test(trimmed)) return 'srv3';
      return 'xml';
    }
    return String(urlFmt || 'unknown').toLowerCase();
  }

  function extractTrackListFromPlayerResponse(resp) {
    try {
      const tracks = resp?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      return Array.isArray(tracks) ? tracks : null;
    } catch (_) {
      return null;
    }
  }

  function safeGetPlayerCaptionTrack(player) {
    try {
      if (player && typeof player.getOption === 'function') {
        const track = player.getOption('captions', 'track');
        if (track && typeof track === 'object' && track.languageCode) {
          return track;
        }
      }
    } catch (_) {}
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

  function saveCapturedTimedtext(urlStr, bodyText, source, statusCode, meta = {}) {
    const u = safeParseUrl(urlStr);
    if (!u) return;

    const urlVid = u.searchParams.get('v') || '';
    const pageVid = getCurrentUrlVideoId();
    const videoId = urlVid || pageVid;
    if (!videoId) return;

    const urlFmt = u.searchParams.get('fmt') || '';
    const lang = u.searchParams.get('lang') || '';
    const tlang = u.searchParams.get('tlang') || '';
    const kind = u.searchParams.get('kind') || '';
    const hasPot = Boolean(u.searchParams.get('pot'));
    const text = typeof bodyText === 'string' ? bodyText : '';
    const fmt = detectTimedtextFormat(urlFmt, text);
    const bodyLength = text.length;
    const rtInfo = meta.responseType !== undefined ? `, rt=${meta.responseType || 'text'}` : '';
    const ctInfo = meta.contentType ? `, ct=${meta.contentType}` : '';

    recordInterceptLog(
      videoId,
      `拦截到 /api/timedtext [${source || 'hook'}]: HTTP ${statusCode ?? '?'}, fmt=${fmt}${urlFmt && urlFmt !== fmt ? `(url:${urlFmt})` : ''}, bodyLength=${bodyLength}, lang=${lang || 'none'}, kind=${kind || 'manual'}, pot=${hasPot ? '有' : '无'}${rtInfo}${ctInfo}`
    );

    if (!text.trim()) return;

    // Never let an ad's timedtext response poison the main video's cache
    if (isAdPlayingNow() && (!urlVid || (pageVid && urlVid !== pageVid))) {
      recordInterceptLog(videoId, '广告播放期间的非正文 timedtext 响应已忽略');
      return;
    }

    const entry = {
      videoId,
      url: u.toString(),
      lang,
      tlang,
      kind,
      fmt,
      body: text,
      bodyLength,
      source: source || 'hook',
      capturedAt: Date.now()
    };

    const list = capturedTimedtext.get(videoId) || [];
    const idx = list.findIndex(
      (item) => item.lang === entry.lang && item.kind === entry.kind && item.tlang === entry.tlang
    );
    if (idx >= 0) {
      list[idx] = entry;
    } else {
      list.push(entry);
    }
    capturedTimedtext.set(videoId, list);

    // Notify any waiters waiting for this videoId's actual response body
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
        bodyLength: entry.bodyLength,
        body: entry.body,
        method: `player-response-${entry.source}`
      });
    }

    // Proactively notify content script if a Chinese track (native or auto-translated) is intercepted
    if (isChineseLang(entry.tlang) || (isChineseLang(entry.lang) && !entry.tlang)) {
      const zhLang = isChineseLang(entry.tlang) ? entry.tlang : entry.lang;
      const sourceType = isChineseLang(entry.tlang) ? 'auto-translate' : 'native-zh';
      postToContent('ZH_TIMEDTEXT_INTERCEPTED', {
        videoId: entry.videoId,
        lang: zhLang,
        kind: entry.kind,
        fmt: entry.fmt,
        bodyLength: entry.bodyLength,
        body: entry.body,
        sourceType,
        method: `player-response-${entry.source}`
      });
    }
  }

  function pickBestCapturedEnglish(videoId) {
    const list = capturedTimedtext.get(videoId);
    if (!list || list.length === 0) return null;

    // 1. Original English manual captions (no tlang, kind !== 'asr')
    const manualEn = list.find((e) => isEnglishLang(e.lang) && !e.tlang && e.kind !== 'asr');
    if (manualEn) return manualEn;

    // 2. Auto-generated English captions (no tlang)
    const asrEn = list.find((e) => isEnglishLang(e.lang) && !e.tlang);
    if (asrEn) return asrEn;

    // 3. Translated to English (only if player specifically served tlang=en)
    const transEn = list.find((e) => isEnglishLang(e.tlang));
    if (transEn) return transEn;

    return null;
  }

  function pickBestCapturedChinese(videoId) {
    const list = capturedTimedtext.get(videoId);
    if (!list || list.length === 0) return null;

    // 1. Simplified Chinese manual
    const simpManual = list.find((e) => isSimplifiedChineseLang(e.lang) && !e.tlang && e.kind !== 'asr');
    if (simpManual) return { ...simpManual, resolvedLang: simpManual.lang, sourceType: 'native-zh' };

    // 2. Any Chinese manual (e.g. zh-Hant / zh-TW / zh)
    const anyManual = list.find((e) => isChineseLang(e.lang) && !e.tlang && e.kind !== 'asr');
    if (anyManual) return { ...anyManual, resolvedLang: anyManual.lang, sourceType: 'native-zh' };

    // 3. Auto-translated Simplified Chinese (tlang=zh-Hans / zh-CN)
    const simpTrans = list.find((e) => isSimplifiedChineseLang(e.tlang));
    if (simpTrans) return { ...simpTrans, resolvedLang: simpTrans.tlang, sourceType: 'auto-translate' };

    // 4. Any auto-translated Chinese
    const anyTrans = list.find((e) => isChineseLang(e.tlang));
    if (anyTrans) return { ...anyTrans, resolvedLang: anyTrans.tlang, sourceType: 'auto-translate' };

    // 5. Chinese ASR
    const zhAsr = list.find((e) => isChineseLang(e.lang) && !e.tlang);
    if (zhAsr) return { ...zhAsr, resolvedLang: zhAsr.lang, sourceType: 'native-zh' };

    return null;
  }

  // Safely extract text from XMLHttpRequest regardless of responseType (text / json / arraybuffer / blob / document)
  function extractXhrResponseText(xhr, onDone) {
    try {
      const rt = xhr.responseType;
      if (!rt || rt === 'text') {
        onDone(typeof xhr.responseText === 'string' ? xhr.responseText : '');
        return;
      }
      if (rt === 'json') {
        onDone(xhr.response != null ? JSON.stringify(xhr.response) : '');
        return;
      }
      if (rt === 'document') {
        if (xhr.response && typeof XMLSerializer !== 'undefined') {
          onDone(new XMLSerializer().serializeToString(xhr.response));
        } else {
          onDone('');
        }
        return;
      }
      if (rt === 'arraybuffer') {
        if (xhr.response && typeof TextDecoder !== 'undefined') {
          onDone(new TextDecoder('utf-8').decode(xhr.response));
        } else {
          onDone('');
        }
        return;
      }
      if (rt === 'blob' && xhr.response && typeof xhr.response.text === 'function') {
        xhr.response
          .text()
          .then((t) => onDone(t || ''))
          .catch(() => onDone(''));
        return;
      }
      onDone('');
    } catch (_) {
      onDone('');
    }
  }

  // --- Patch fetch (clone response and read body directly) ---
  window.fetch = function (...args) {
    const req = args[0];
    const reqUrl =
      typeof req === 'string'
        ? req
        : req?.url || req?.href || (req instanceof URL ? req.toString() : '');
    const promise = origFetch.apply(this, args);

    if (reqUrl.includes('/api/timedtext')) {
      promise
        .then((res) => {
          if (!res) return;
          const finalUrl = res.url || reqUrl;
          const status = res.status;
          if (!res.ok) {
            recordInterceptLog(
              getCurrentUrlVideoId(),
              `拦截到 /api/timedtext [fetch]: HTTP ${status} (non-ok)`
            );
            return;
          }
          const contentType = res.headers?.get?.('content-type') || '';
          return res
            .clone()
            .text()
            .then((text) => saveCapturedTimedtext(finalUrl, text, 'fetch', status, { contentType }))
            .catch(() => {});
        })
        .catch(() => {});
    } else if (reqUrl.includes('/youtubei/v1/player')) {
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

  // --- Patch XMLHttpRequest (read response body directly across all responseTypes) ---
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__ytlhUrl = typeof url === 'string' ? url : String(url || '');
    return origXhrOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    const reqUrl = this.__ytlhUrl || '';
    if (reqUrl.includes('/api/timedtext')) {
      this.addEventListener('load', function () {
        const finalUrl = this.responseURL || reqUrl;
        const status = this.status;
        if (status < 200 || status >= 300) {
          recordInterceptLog(
            getCurrentUrlVideoId(),
            `拦截到 /api/timedtext [xhr]: HTTP ${status} (non-ok)`
          );
          return;
        }
        const responseType = this.responseType;
        let contentType = '';
        try {
          contentType = this.getResponseHeader('content-type') || '';
        } catch (_) {}
        extractXhrResponseText(this, (text) => {
          saveCapturedTimedtext(finalUrl, text, 'xhr', status, { responseType, contentType });
        });
      });
    } else if (reqUrl.includes('/youtubei/v1/player')) {
      this.addEventListener('load', function () {
        try {
          if (this.status >= 200 && this.status < 300) {
            extractXhrResponseText(this, (text) => {
              try {
                const data = JSON.parse(text);
                const vid = data?.videoDetails?.videoId;
                const tracks = extractTrackListFromPlayerResponse(data);
                if (vid && tracks) {
                  capturedPlayerTracks.set(vid, tracks);
                }
              } catch (_) {}
            });
          }
        } catch (_) {}
      });
    }
    return origXhrSend.apply(this, args);
  };

  // --- Read captionTracks from live player / page globals / cache ---
  function getCaptionTracksForVideo(videoId, diagnostics, opts = {}) {
    const forceRefresh = Boolean(opts?.forceRefresh);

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

    // Source 2: intercepted /youtubei/v1/player cache (skipped on forceRefresh)
    if (!forceRefresh && capturedPlayerTracks.has(videoId)) {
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

    // Source 4: movie_player.getOption('captions', 'tracklist') (never read during an ad!)
    if (!isAdPlayingNow()) {
      try {
        const player = document.getElementById('movie_player');
        const liveVid = getLivePlayerVideoId();
        if (
          player &&
          typeof player.getOption === 'function' &&
          (!liveVid || liveVid === videoId)
        ) {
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

  function selectChineseTrack(tracks) {
    if (!Array.isArray(tracks) || tracks.length === 0) return null;

    // 1. Simplified Chinese manual
    const simpManual = tracks.find((t) => isSimplifiedChineseLang(t.languageCode) && t.kind !== 'asr');
    if (simpManual) return simpManual;

    // 2. Traditional / generic Chinese manual
    const anyManual = tracks.find((t) => isChineseLang(t.languageCode) && t.kind !== 'asr');
    if (anyManual) return anyManual;

    // 3. Simplified Chinese ASR
    const simpAsr = tracks.find((t) => isSimplifiedChineseLang(t.languageCode));
    if (simpAsr) return simpAsr;

    // 4. Any Chinese ASR
    return tracks.find((t) => isChineseLang(t.languageCode)) || null;
  }

  function waitForInterceptedEnglishBody(videoId, timeoutMs) {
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
        if (isEnglishLang(entry.lang) && !entry.tlang && entry.body && entry.body.trim()) {
          done = true;
          clearTimeout(timer);
          cleanup();
          resolve(entry);
        }
      }

      function cleanup() {
        const list = timedtextWaiters.get(videoId) || [];
        const next = list.filter((fn) => fn !== onEntry);
        if (next.length > 0) timedtextWaiters.set(videoId, next);
        else timedtextWaiters.delete(videoId);
      }

      const list = timedtextWaiters.get(videoId) || [];
      list.push(onEntry);
      timedtextWaiters.set(videoId, list);
    });
  }

  function restoreCcButtonOnly(ccBtn, wasCcOn) {
    try {
      if (!ccBtn) return;
      const nowOn = ccBtn.getAttribute('aria-pressed') === 'true';
      if (nowOn !== wasCcOn) {
        ccBtn.click();
      }
    } catch (_) {}
  }

  async function tryInterceptPlayerTimedtextBody(videoId, enTrack, diagnostics) {
    if (isAdPlayingNow()) {
      diagnostics.push('检测到广告正在播放，跳过触发播放器 CC');
      return null;
    }

    const player = document.getElementById('movie_player');
    const ccBtn = document.querySelector('.ytp-subtitles-button');
    // Read-only state check: do NOT mutate player.setOption() or call reload!
    const btnPressedBefore = ccBtn?.getAttribute('aria-pressed') === 'true';
    const trackBefore = safeGetPlayerCaptionTrack(player);
    const wasCcOn = btnPressedBefore;

    diagnostics.push(
      `CC 初始状态: aria-pressed=${ccBtn ? String(btnPressedBefore) : '无按钮'}, playerTrack=${trackBefore?.languageCode || 'none'}`
    );

    if (!ccBtn) {
      diagnostics.push('未找到播放器 CC 按钮，跳过响应拦截触发');
      return null;
    }

    // Give the player a brief window to deliver its own request naturally (no CC click, no setOption)
    if (wasCcOn) {
      const natural = await waitForInterceptedEnglishBody(videoId, 700);
      if (natural) {
        diagnostics.push(
          `自然拦截到播放器 /api/timedtext 响应体 [${natural.source}]: fmt=${natural.fmt}, bodyLength=${natural.bodyLength}, lang=${natural.lang}`
        );
        return natural;
      }
      if (isAdPlayingNow()) {
        diagnostics.push('等待期间广告开始播放，中止 CC 拦截');
        return null;
      }
      diagnostics.push('CC 当前已开启，仅通过原生 CC 按钮先关再开（不调用 setOption/reload）以拦截响应体');
      ccBtn.click();
      await new Promise((r) => setTimeout(r, 500));
      if (isAdPlayingNow()) {
        diagnostics.push('等待期间广告开始播放，中止 CC 拦截');
        return null;
      }
    } else {
      diagnostics.push('CC 当前未开启，仅通过原生 CC 按钮临时开启（不调用 setOption/reload）以拦截响应体');
    }

    // Register waiter BEFORE clicking CC ON so we never miss fast responses
    const waitPromise = waitForInterceptedEnglishBody(videoId, 6000);
    if (ccBtn.getAttribute('aria-pressed') !== 'true') {
      ccBtn.click();
    }

    const intercepted = await waitPromise;

    // Restore CC button back to user's original state ONLY AFTER reading the response body
    restoreCcButtonOnly(ccBtn, wasCcOn);

    if (intercepted) {
      diagnostics.push(
        `成功拦截播放器 /api/timedtext 响应体 [${intercepted.source}]: fmt=${intercepted.fmt}, bodyLength=${intercepted.bodyLength}, lang=${intercepted.lang}`
      );
      return intercepted;
    }

    diagnostics.push('等待播放器 /api/timedtext 响应体超时 (6000ms)');
    return null;
  }

  async function handleSubtitleRequest(requestId, videoId, opts = {}) {
    const diagnostics = [];
    const forceRefresh = Boolean(opts?.forceRefresh);

    if (forceRefresh) {
      clearCachesForVideo(videoId);
      diagnostics.push('强制刷新：已清空旧字幕与轨道缓存，重新监听播放器响应');
    }

    // 0. If an ad is currently playing, wait for ad-end instead of touching the ad player
    if (isAdPlayingNow()) {
      diagnostics.push('检测到广告正在播放（ad-showing / getAdState=1），等待正文开始后自动拉取字幕');
      postToContent('SUBTITLES_RESULT', {
        requestId,
        videoId,
        ok: false,
        reason: 'AD_PLAYING',
        message: '广告播放中，正文开始后将自动加载字幕...',
        diagnostics
      });
      return;
    }

    // 1. Check already-intercepted non-empty English response body first (0ms, zero extra requests)
    if (!forceRefresh) {
      const cached = pickBestCapturedEnglish(videoId);
      if (cached) {
        diagnostics.push(
          `直接命中已拦截的播放器 /api/timedtext 响应缓存 [${cached.source}]: fmt=${cached.fmt}, bodyLength=${cached.bodyLength}, lang=${cached.lang}`
        );
        postToContent('SUBTITLES_RESULT', {
          requestId,
          videoId,
          ok: true,
          lang: cached.lang,
          kind: cached.kind,
          fmt: cached.fmt,
          bodyLength: cached.bodyLength,
          body: cached.body,
          method: `player-response-cache-${cached.source}`,
          diagnostics
        });
        return;
      }
    }

    // 2. Read fresh captionTracks to verify video has English captions
    let tracks = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      if (isAdPlayingNow()) {
        diagnostics.push('读取轨道期间检测到广告播放，转为等待广告结束');
        postToContent('SUBTITLES_RESULT', {
          requestId,
          videoId,
          ok: false,
          reason: 'AD_PLAYING',
          message: '广告播放中，正文开始后将自动加载字幕...',
          diagnostics
        });
        return;
      }
      tracks = getCaptionTracksForVideo(videoId, diagnostics, { forceRefresh });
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

    // 3. Primary strategy: Intercept the player's OWN /api/timedtext response body (do NOT re-fetch with POT!)
    const intercepted = await tryInterceptPlayerTimedtextBody(videoId, enTrack, diagnostics);
    if (intercepted) {
      const recent = interceptLogs.get(videoId) || [];
      for (const l of recent.slice(-5)) {
        if (!diagnostics.includes(l)) diagnostics.push(l);
      }
      postToContent('SUBTITLES_RESULT', {
        requestId,
        videoId,
        ok: true,
        lang: intercepted.lang || enTrack.languageCode || 'en',
        kind: intercepted.kind || enTrack.kind || '',
        fmt: intercepted.fmt,
        bodyLength: intercepted.bodyLength,
        body: intercepted.body,
        method: `player-response-${intercepted.source}`,
        diagnostics
      });
      return;
    }

    // 4. Last-resort fallback for non-POT-gated tracks / environments without CC button
    if (enTrack.baseUrl && !isAdPlayingNow()) {
      try {
        const u = safeParseUrl(enTrack.baseUrl);
        if (u) {
          u.searchParams.set('fmt', 'json3');
          const res = await origFetch(u.toString(), { credentials: 'include' });
          const text = await res.text();
          const fmt = detectTimedtextFormat(u.searchParams.get('fmt'), text);
          diagnostics.push(
            `兜底直连 timedtext (非 pot 复用): HTTP ${res.status}, fmt=${fmt}, bodyLength=${text.length}`
          );
          if (res.ok && text && text.trim().length > 0) {
            postToContent('SUBTITLES_RESULT', {
              requestId,
              videoId,
              ok: true,
              lang: enTrack.languageCode || 'en',
              kind: enTrack.kind || '',
              fmt,
              bodyLength: text.length,
              body: text,
              method: 'direct-fallback-fetch',
              diagnostics
            });
            return;
          }
        }
      } catch (err) {
        diagnostics.push(`兜底直连 timedtext 失败: ${err.message}`);
      }
    }

    // Append recent raw hook logs so user can immediately inspect fmt & bodyLength
    const recent = interceptLogs.get(videoId) || [];
    for (const l of recent.slice(-6)) {
      if (!diagnostics.includes(l)) diagnostics.push(l);
    }

    // 5. All channels failed -> report exact diagnostics honestly
    if (isAdPlayingNow()) {
      diagnostics.push('拉取结束时检测到广告播放中，转为等待广告结束');
      postToContent('SUBTITLES_RESULT', {
        requestId,
        videoId,
        ok: false,
        reason: 'AD_PLAYING',
        message: '广告播放中，正文开始后将自动加载字幕...',
        diagnostics
      });
      return;
    }

    postToContent('SUBTITLES_RESULT', {
      requestId,
      videoId,
      ok: false,
      reason: 'FETCH_FAILED',
      message: '检测到英文字幕轨道，但未能拦截到播放器返回的字幕内容。',
      diagnostics
    });
  }

  function waitForInterceptedChineseBody(videoId, timeoutMs) {
    return new Promise((resolve) => {
      const existing = pickBestCapturedChinese(videoId);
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
        const isZh = isChineseLang(entry.tlang) || (isChineseLang(entry.lang) && !entry.tlang);
        if (isZh && entry.body && entry.body.trim()) {
          done = true;
          clearTimeout(timer);
          cleanup();
          resolve({
            ...entry,
            resolvedLang: isChineseLang(entry.tlang) ? entry.tlang : entry.lang,
            sourceType: isChineseLang(entry.tlang) ? 'auto-translate' : 'native-zh'
          });
        }
      }

      function cleanup() {
        const list = timedtextWaiters.get(videoId) || [];
        const next = list.filter((fn) => fn !== onEntry);
        if (next.length > 0) timedtextWaiters.set(videoId, next);
        else timedtextWaiters.delete(videoId);
      }

      const list = timedtextWaiters.get(videoId) || [];
      list.push(onEntry);
      timedtextWaiters.set(videoId, list);
    });
  }

  function getActiveSettingsMenuItems() {
    const menu = document.querySelector('.ytp-settings-menu');
    if (!menu) return [];
    const panels = Array.from(menu.querySelectorAll('.ytp-panel'));
    // Prefer the visible/topmost panel inside .ytp-settings-menu
    const visiblePanel = panels.find((p) => {
      const st = window.getComputedStyle(p);
      return st.display !== 'none' && st.visibility !== 'hidden';
    });
    const scope = visiblePanel || menu;
    return Array.from(scope.querySelectorAll('.ytp-menuitem'));
  }

  function getMenuItemLabelText(itemEl) {
    if (!itemEl) return '';
    const labelEl = itemEl.querySelector('.ytp-menuitem-label');
    return String((labelEl ? labelEl.textContent : itemEl.textContent) || '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  async function waitForSettingsMenuItem(matcherFn, timeoutMs = 1500) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const items = getActiveSettingsMenuItems();
      for (let i = 0; i < items.length; i++) {
        const label = getMenuItemLabelText(items[i]);
        if (label && matcherFn(label, items[i])) {
          return { el: items[i], label };
        }
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    return null;
  }

  /**
   * Option A (Zero-cost native UI trigger):
   * Briefly clicks YouTube's native Settings -> Subtitles/CC -> Chinese (or Auto-translate -> Chinese)
   * without calling player.setOption, captures the player's own POT-authenticated /api/timedtext body,
   * and cleanly closes the menu & restores CC state.
   */
  async function tryInterceptChineseViaPlayerMenu(videoId, diagnostics) {
    if (zhMenuTriggerInProgress || isAdPlayingNow()) {
      return null;
    }
    const settingsBtn = document.querySelector('.ytp-settings-button');
    if (!settingsBtn) {
      diagnostics.push('未找到播放器设置按钮(.ytp-settings-button)，跳过原生菜单自动触发');
      return null;
    }

    zhMenuTriggerInProgress = true;
    const ccBtn = document.querySelector('.ytp-subtitles-button');
    const wasCcOn = ccBtn?.getAttribute('aria-pressed') === 'true';
    const wasMenuOpen = settingsBtn.getAttribute('aria-expanded') === 'true';
    const STEALTH_STYLE_ID = 'ytlh-stealth-yt-menu';
    let stealthStyleEl = null;

    try {
      // Hide menu visually via temporary style (works even if .ytp-settings-menu is lazily mounted on click)
      if (!wasMenuOpen) {
        stealthStyleEl = document.getElementById(STEALTH_STYLE_ID) || document.createElement('style');
        stealthStyleEl.id = STEALTH_STYLE_ID;
        stealthStyleEl.textContent =
          '.ytp-settings-menu { opacity: 0 !important; pointer-events: none !important; }';
        (document.head || document.documentElement).appendChild(stealthStyleEl);
      }

      // YouTube only displays "Auto-translate / 自动翻译" when CC is turned ON first
      if (ccBtn && !wasCcOn) {
        ccBtn.click();
        await new Promise((r) => setTimeout(r, 240));
        if (isAdPlayingNow()) return null;
      }

      // 1. Open Settings menu
      if (settingsBtn.getAttribute('aria-expanded') !== 'true') {
        settingsBtn.click();
      }

      // 2. Locate and click "Subtitles/CC / 字幕" row
      const subItem = await waitForSettingsMenuItem(
        (label) => /(字幕|subtitles|captions)/i.test(label) && !/(选项|options)/i.test(label),
        1400
      );
      if (!subItem) {
        diagnostics.push('原生设置菜单中未找到「字幕 / Subtitles」入口');
        return null;
      }
      diagnostics.push(`原生菜单进入字幕选项: ${subItem.label}`);
      subItem.el.click();
      await new Promise((r) => setTimeout(r, 140));

      // 3. In Subtitles submenu, check for Native Chinese track OR Auto-translate
      const SIMP_ZH_RE = /中文\s*[（(](?:简体|中国)[）)]|简体中文|chinese\s*\(simplified\)/i;
      const ANY_ZH_RE = /中文|chinese/i;
      const AUTO_TRANS_RE = /自动翻译|自動翻譯|auto-translate/i;

      const subChoice = await waitForSettingsMenuItem(
        (label) => (ANY_ZH_RE.test(label) && !AUTO_TRANS_RE.test(label)) || AUTO_TRANS_RE.test(label),
        1400
      );
      if (!subChoice) {
        diagnostics.push('字幕子菜单中未找到中文轨或「自动翻译」选项');
        return null;
      }

      // Re-scan current submenu items to strictly prefer Simplified Native Chinese > Any Native Chinese > Auto-translate
      const submenuItems = getActiveSettingsMenuItems().map((el) => ({
        el,
        label: getMenuItemLabelText(el)
      }));
      const nativeSimp = submenuItems.find(
        (x) => SIMP_ZH_RE.test(x.label) && !AUTO_TRANS_RE.test(x.label)
      );
      const nativeAny = submenuItems.find(
        (x) => ANY_ZH_RE.test(x.label) && !AUTO_TRANS_RE.test(x.label)
      );
      const autoTrans = submenuItems.find((x) => AUTO_TRANS_RE.test(x.label));

      const directNativeChoice = nativeSimp || nativeAny;
      if (directNativeChoice) {
        diagnostics.push(`原生菜单直接选择自带中文字幕: ${directNativeChoice.label}`);
        const waitPromise = waitForInterceptedChineseBody(videoId, 6000);
        directNativeChoice.el.click();
        return await waitPromise;
      }

      if (autoTrans) {
        diagnostics.push(`原生菜单进入自动翻译列表: ${autoTrans.label}`);
        autoTrans.el.click();
        await new Promise((r) => setTimeout(r, 150));

        // Wait for the language list to render
        const langChoice = await waitForSettingsMenuItem(
          (label) => SIMP_ZH_RE.test(label) || ANY_ZH_RE.test(label),
          1600
        );
        if (!langChoice) {
          diagnostics.push('自动翻译列表中未找到中文选项');
          return null;
        }

        const langItems = getActiveSettingsMenuItems().map((el) => ({
          el,
          label: getMenuItemLabelText(el)
        }));
        const picked =
          langItems.find((x) => SIMP_ZH_RE.test(x.label)) ||
          langItems.find((x) => ANY_ZH_RE.test(x.label)) ||
          langChoice;

        diagnostics.push(`原生菜单选择自动翻译语言: ${picked.label}`);
        const waitPromise = waitForInterceptedChineseBody(videoId, 6000);
        picked.el.click();
        return await waitPromise;
      }

      return null;
    } catch (err) {
      diagnostics.push(`原生菜单触发中文字幕异常: ${err.message}`);
      return null;
    } finally {
      try {
        if (!wasMenuOpen && settingsBtn.getAttribute('aria-expanded') === 'true') {
          settingsBtn.click();
        }
      } catch (_) {}
      try {
        if (stealthStyleEl) {
          stealthStyleEl.remove();
        }
      } catch (_) {}
      try {
        if (!wasCcOn && ccBtn && ccBtn.getAttribute('aria-pressed') === 'true') {
          ccBtn.click();
        }
      } catch (_) {}
      zhMenuTriggerInProgress = false;
    }
  }

  /**
   * Non-invasive Chinese subtitle fetch (for Phase 6 Bilingual Subtitles):
   * Never mutates player.setOption (cannot interfere with English captions).
   * 1. Hit passively intercepted Chinese / auto-translate response cache.
   * 2. Try read-only fetch of native Chinese captionTrack baseUrl (json3, then raw baseUrl).
   * 3. Try read-only fetch of YouTube auto-translate (&tlang=zh-Hans&fmt=json3) from English track.
   * 4. Option A: Trigger YouTube's native Settings -> Subtitles -> Chinese / Auto-translate menu
   *    to intercept the player's own POT-authenticated response body, then restore menu & CC state.
   * 5. Otherwise honestly report unavailable so UI guides user cleanly.
   */
  async function handleChineseSubtitleRequest(requestId, videoId) {
    const diagnostics = [];

    if (isAdPlayingNow()) {
      postToContent('ZH_SUBTITLES_RESULT', {
        requestId,
        videoId,
        ok: false,
        reason: 'AD_PLAYING',
        message: '广告播放中，正文开始后可加载中文字幕',
        diagnostics
      });
      return;
    }

    // 1. Check already-intercepted Chinese response body (0ms)
    const cachedZh = pickBestCapturedChinese(videoId);
    if (cachedZh) {
      diagnostics.push(
        `命中已拦截中文字幕缓存 [${cachedZh.source}]: lang=${cachedZh.resolvedLang}, fmt=${cachedZh.fmt}, bodyLength=${cachedZh.bodyLength}`
      );
      postToContent('ZH_SUBTITLES_RESULT', {
        requestId,
        videoId,
        ok: true,
        lang: cachedZh.resolvedLang,
        kind: cachedZh.kind || '',
        fmt: cachedZh.fmt,
        bodyLength: cachedZh.bodyLength,
        body: cachedZh.body,
        sourceType: cachedZh.sourceType,
        method: `zh-cache-${cachedZh.source}`,
        diagnostics
      });
      return;
    }

    // 2. Read live captionTracks
    const tracks = getCaptionTracksForVideo(videoId, diagnostics, { forceRefresh: false });
    if (!tracks || tracks.length === 0) {
      postToContent('ZH_SUBTITLES_RESULT', {
        requestId,
        videoId,
        ok: false,
        reason: 'NO_ZH_SUBTITLES',
        hasZhTrack: false,
        message: '当前视频未提供中文字幕轨道',
        diagnostics
      });
      return;
    }

    const zhTrack = selectChineseTrack(tracks);
    const enTrack = selectEnglishTrack(tracks);

    async function tryDirectZhFetch(rawUrl, extraParams, label) {
      const u = safeParseUrl(rawUrl);
      if (!u) return null;
      if (extraParams) {
        for (const [k, v] of Object.entries(extraParams)) {
          if (v === null) u.searchParams.delete(k);
          else u.searchParams.set(k, v);
        }
      }
      try {
        const res = await origFetch(u.toString(), { credentials: 'include' });
        const text = await res.text();
        const fmt = detectTimedtextFormat(u.searchParams.get('fmt'), text);
        diagnostics.push(`${label}: HTTP ${res.status}, fmt=${fmt}, bodyLength=${text.length}`);
        if (res.ok && text && text.trim().length > 0) {
          return { text, fmt, url: u.toString() };
        }
      } catch (err) {
        diagnostics.push(`${label} 失败: ${err.message}`);
      }
      return null;
    }

    // 3. Try native Chinese captionTrack (read-only fetch)
    if (zhTrack?.baseUrl) {
      const hit =
        (await tryDirectZhFetch(zhTrack.baseUrl, { fmt: 'json3' }, `请求自带中文字幕(${zhTrack.languageCode}, json3)`)) ||
        (await tryDirectZhFetch(zhTrack.baseUrl, null, `请求自带中文字幕(${zhTrack.languageCode}, 默认格式)`));
      if (hit) {
        saveCapturedTimedtext(hit.url, hit.text, 'direct-zh', 200);
        postToContent('ZH_SUBTITLES_RESULT', {
          requestId,
          videoId,
          ok: true,
          lang: zhTrack.languageCode || 'zh-Hans',
          kind: zhTrack.kind || '',
          fmt: hit.fmt,
          bodyLength: hit.text.length,
          body: hit.text,
          sourceType: 'native-zh',
          method: 'direct-zh-track',
          diagnostics
        });
        return;
      }
    }

    // 4. Try YouTube auto-translate (&tlang=zh-Hans) from English track (read-only fetch)
    if (enTrack?.baseUrl) {
      const hit = await tryDirectZhFetch(
        enTrack.baseUrl,
        { fmt: 'json3', tlang: 'zh-Hans' },
        '请求 YouTube 自动翻译中文字幕(tlang=zh-Hans)'
      );
      if (hit) {
        saveCapturedTimedtext(hit.url, hit.text, 'direct-zh-tlang', 200);
        postToContent('ZH_SUBTITLES_RESULT', {
          requestId,
          videoId,
          ok: true,
          lang: 'zh-Hans',
          kind: 'auto-translate',
          fmt: hit.fmt,
          bodyLength: hit.text.length,
          body: hit.text,
          sourceType: 'auto-translate',
          method: 'direct-zh-autotranslate',
          diagnostics
        });
        return;
      }
    }

    // 5. Option A: Trigger native YouTube Settings -> Subtitles -> Chinese / Auto-translate menu
    const interceptedZh = await tryInterceptChineseViaPlayerMenu(videoId, diagnostics);
    if (interceptedZh) {
      postToContent('ZH_SUBTITLES_RESULT', {
        requestId,
        videoId,
        ok: true,
        lang: interceptedZh.resolvedLang || 'zh-Hans',
        kind: interceptedZh.kind || '',
        fmt: interceptedZh.fmt,
        bodyLength: interceptedZh.bodyLength,
        body: interceptedZh.body,
        sourceType: interceptedZh.sourceType,
        method: `native-menu-${interceptedZh.source || 'intercept'}`,
        diagnostics
      });
      return;
    }

    // 6. Honest fallback message if native menu couldn't capture Chinese captions
    postToContent('ZH_SUBTITLES_RESULT', {
      requestId,
      videoId,
      ok: false,
      reason: zhTrack ? 'ZH_POT_GATED' : 'NO_ZH_SUBTITLES',
      hasZhTrack: Boolean(zhTrack),
      message: zhTrack
        ? '检测到中文字幕轨但未能自动捕获：可在视频 ⚙️ 字幕菜单手动切一次中文，插件会自动捕获'
        : '未能自动获取中文字幕：可在视频 ⚙️ 字幕菜单选「自动翻译 → 中文」由插件自动捕获',
      diagnostics
    });
  }

  // --- Monitor ad-showing class, player.getAdState(), and live player videoId ---
  function checkAdAndPlayerState() {
    const pageVid = getCurrentUrlVideoId();
    const nowAd = isAdPlayingNow();

    if (nowAd !== lastAdPlaying) {
      const ended = lastAdPlaying && !nowAd;
      lastAdPlaying = nowAd;
      if (ended && pageVid) {
        clearCachesForVideo(pageVid);
      }
      postToContent('AD_STATE_CHANGED', {
        adPlaying: nowAd,
        ended,
        videoId: pageVid
      });
    }

    if (!nowAd && pageVid) {
      const liveVid = getLivePlayerVideoId();
      if (liveVid && liveVid !== lastObservedPlayerVideoId) {
        const prevVid = lastObservedPlayerVideoId;
        lastObservedPlayerVideoId = liveVid;
        if (prevVid && liveVid === pageVid) {
          clearCachesForVideo(liveVid);
          postToContent('PLAYER_VIDEO_CHANGED', {
            videoId: liveVid,
            prevVideoId: prevVid
          });
        }
      }
    }
  }

  function ensurePlayerAdObserver() {
    const player = document.getElementById('movie_player');
    if (player === observedPlayerEl) return;

    if (adClassObserver) {
      try {
        adClassObserver.disconnect();
      } catch (_) {}
      adClassObserver = null;
    }
    observedPlayerEl = player || null;

    if (observedPlayerEl && typeof MutationObserver !== 'undefined') {
      adClassObserver = new MutationObserver(() => {
        checkAdAndPlayerState();
      });
      adClassObserver.observe(observedPlayerEl, {
        attributes: true,
        attributeFilter: ['class']
      });
      checkAdAndPlayerState();
    }
  }

  // Listen to requests from ISOLATED content script
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== MSG_SOURCE_CONTENT) return;

    if (data.type === 'REQUEST_SUBTITLES' && data.payload?.videoId) {
      handleSubtitleRequest(data.payload.requestId, data.payload.videoId, {
        forceRefresh: Boolean(data.payload.forceRefresh)
      });
      return;
    }

    if (data.type === 'REQUEST_ZH_SUBTITLES' && data.payload?.videoId) {
      handleChineseSubtitleRequest(data.payload.requestId, data.payload.videoId);
      return;
    }

    if (data.type === 'CLEAR_SUBTITLE_CACHE') {
      clearCachesForVideo(data.payload?.videoId || '');
    }
  });

  // Notify content script on YouTube SPA navigation finish
  window.addEventListener('yt-navigate-finish', () => {
    const vid = getCurrentUrlVideoId();
    lastObservedPlayerVideoId = vid || '';
    ensurePlayerAdObserver();
    checkAdAndPlayerState();
    postToContent('YT_NAVIGATE_FINISH', {
      href: window.location.href,
      videoId: vid
    });
  });

  // Lightweight watcher for player mount, getAdState() changes, and live player videoId transitions
  setInterval(() => {
    ensurePlayerAdObserver();
    checkAdAndPlayerState();
  }, 500);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      ensurePlayerAdObserver();
      checkAdAndPlayerState();
    });
  } else {
    ensurePlayerAdObserver();
    checkAdAndPlayerState();
  }
})();
