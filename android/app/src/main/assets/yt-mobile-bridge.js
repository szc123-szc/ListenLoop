/**
 * ListenLoop Android — Mobile YouTube WebView Bridge (v0.9.1)
 *
 * Injected into https://m.youtube.com/watch?v=... inside the top 16:9 player WebView.
 * Responsibilities:
 * 1. Keep the top 16:9 frame clean while preserving native YouTube ⚙️ settings / quality / caption popups above the player.
 * 2. Passively hook fetch & XHR to capture /api/timedtext English & Chinese response bodies directly from the player's own requests.
 * 3. Support native-menu automatic Chinese / auto-translate caption capture (Phase 6 parity) plus manual caption selection sync.
 * 4. Expose video quality inspection/switching, playback speed control, blind-mode CC hiding, and 80ms playback telemetry.
 */
(function () {
  if (window.__LL_YT_BRIDGE__) {
    return;
  }
  window.__LL_YT_BRIDGE__ = true;

  const STYLE_ID = 'll-mobile-yt-clean-style';
  const BLIND_STYLE_ID = 'll-mobile-yt-blind-style';
  const STEALTH_MENU_STYLE_ID = 'll-mobile-yt-stealth-menu-style';
  const origFetch = window.fetch;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  let lastSentEnKey = '';
  let lastSentZhKey = '';
  let lastTitle = '';
  let lastQualitySig = '';
  let autoTriggerScheduled = false;
  let hasCapturedEnForCurrentVideo = false;
  let cachedZhPayload = null;
  let zhCaptureInFlight = false;
  const zhWaiters = [];
  let currentUrlVideoId = getVideoIdFromUrl(window.location.href);

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function postNative(obj) {
    try {
      if (window.ListenLoopPlayerNative && typeof window.ListenLoopPlayerNative.postEvent === 'function') {
        window.ListenLoopPlayerNative.postEvent(JSON.stringify(obj));
      }
    } catch (_) {}
  }

  function getVideoIdFromUrl(urlStr) {
    try {
      const u = new URL(urlStr, window.location.href);
      if (u.searchParams.get('v')) return u.searchParams.get('v');
      const m = u.pathname.match(/\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/);
      return m ? m[1] : '';
    } catch (_) {
      return '';
    }
  }

  function isEnglishLang(lang) {
    const l = String(lang || '').toLowerCase();
    return l === 'en' || l.startsWith('en-') || l.startsWith('en_');
  }

  function isChineseLang(lang) {
    const l = String(lang || '').toLowerCase();
    return l === 'zh' || l.startsWith('zh-') || l.startsWith('zh_');
  }

  function detectFmt(urlFmt, bodyText) {
    const trimmed = String(bodyText || '').replace(/^\)\]\}'\s*/, '').trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json3';
    if (/^WEBVTT\b/i.test(trimmed)) return 'vtt';
    if (/<timedtext\b/i.test(trimmed) || /<p\b[^>]*\bt="\d+"/i.test(trimmed)) return 'srv3';
    if (/<transcript\b/i.test(trimmed) || /<text\b[^>]*\bstart=/i.test(trimmed)) return 'xml';
    return urlFmt || 'json3';
  }

  function isAdPlayingNow() {
    const player = document.querySelector('#movie_player, .html5-video-player');
    return Boolean(
      player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))
    );
  }

  function notifyZhWaiters(payload) {
    while (zhWaiters.length > 0) {
      const fn = zhWaiters.shift();
      try {
        fn(payload);
      } catch (_) {}
    }
  }

  function waitForZhTimedtext(timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        const idx = zhWaiters.indexOf(onHit);
        if (idx >= 0) zhWaiters.splice(idx, 1);
        resolve(null);
      }, timeoutMs);
      function onHit(payload) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(payload);
      }
      zhWaiters.push(onHit);
    });
  }

  function handleCapturedTimedtext(urlStr, bodyText, source) {
    const text = String(bodyText || '');
    if (!text.trim()) return;
    if (isAdPlayingNow()) return;

    let u;
    try {
      u = new URL(urlStr, window.location.href);
    } catch (_) {
      return;
    }

    const vid = u.searchParams.get('v') || getVideoIdFromUrl(window.location.href);
    if (!vid) return;

    const lang = u.searchParams.get('lang') || '';
    const tlang = u.searchParams.get('tlang') || '';
    const kind = u.searchParams.get('kind') || '';
    const fmt = detectFmt(u.searchParams.get('fmt') || '', text);

    if (isChineseLang(tlang) || (isChineseLang(lang) && !tlang)) {
      const key = `${vid}:${tlang || lang}:${text.length}`;
      const payload = {
        type: 'ZH_TIMEDTEXT',
        videoId: vid,
        lang: tlang || lang,
        fmt,
        body: text,
        source: source || 'hook'
      };
      cachedZhPayload = payload;
      notifyZhWaiters(payload);
      if (key === lastSentZhKey) return;
      lastSentZhKey = key;
      postNative(payload);
      return;
    }

    if (isEnglishLang(lang) && !tlang) {
      const key = `${vid}:${lang}:${kind}:${text.length}`;
      if (key === lastSentEnKey) return;
      lastSentEnKey = key;
      hasCapturedEnForCurrentVideo = true;
      postNative({
        type: 'EN_TIMEDTEXT',
        videoId: vid,
        lang,
        kind,
        fmt,
        body: text,
        source: source || 'hook'
      });
    }
  }

  // Hook fetch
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
          if (!res || !res.ok) return;
          const finalUrl = res.url || reqUrl;
          return res
            .clone()
            .text()
            .then((txt) => handleCapturedTimedtext(finalUrl, txt, 'fetch'))
            .catch(() => {});
        })
        .catch(() => {});
    }
    return promise;
  };

  // Hook XMLHttpRequest
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__llUrl = typeof url === 'string' ? url : String(url || '');
    return origXhrOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    const reqUrl = this.__llUrl || '';
    if (reqUrl.includes('/api/timedtext')) {
      this.addEventListener('load', function () {
        if (this.status < 200 || this.status >= 300) return;
        const finalUrl = this.responseURL || reqUrl;
        try {
          if (!this.responseType || this.responseType === 'text') {
            handleCapturedTimedtext(finalUrl, this.responseText || '', 'xhr');
          } else if (this.responseType === 'json' && this.response) {
            handleCapturedTimedtext(finalUrl, JSON.stringify(this.response), 'xhr');
          } else if (this.responseType === 'arraybuffer' && this.response) {
            const decoded = new TextDecoder('utf-8').decode(this.response);
            handleCapturedTimedtext(finalUrl, decoded, 'xhr');
          }
        } catch (_) {}
      });
    }
    return origXhrSend.apply(this, args);
  };

  // Clean 16:9 player CSS WITHOUT covering native YouTube ⚙️ settings / quality / caption menus!
  function ensureCleanPlayerCss() {
    if (!document.head && !document.documentElement) return;
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      html, body {
        margin: 0 !important;
        padding: 0 !important;
        background: #000 !important;
        overflow: hidden !important;
        width: 100vw !important;
        height: 100vh !important;
      }
      ytm-mobile-topbar-renderer,
      .mobile-topbar-header,
      ytm-watch-metadata,
      ytm-item-section-renderer,
      ytm-single-column-watch-next-results-renderer,
      ytm-engagement-panel-section-list-renderer,
      ytm-pivot-bar-renderer,
      ytm-promoted-sparkles-web-renderer,
      .watch-below-the-player,
      .related-chips-slot-wrapper,
      .open-in-app-banner,
      ytm-mealbar-promo-renderer,
      #below, #secondary, #masthead-container {
        display: none !important;
      }
      #player-container-id,
      .player-container,
      #movie_player,
      .html5-video-player,
      .html5-video-container {
        position: fixed !important;
        inset: 0 !important;
        width: 100vw !important;
        height: 100vh !important;
        max-height: 100vh !important;
        margin: 0 !important;
        padding: 0 !important;
        background: #000 !important;
        z-index: 1 !important;
      }
      video.html5-main-video {
        width: 100vw !important;
        height: 100vh !important;
        left: 0 !important;
        top: 0 !important;
        object-fit: contain !important;
      }
      /* Keep YouTube native settings, quality, and caption bottom-sheets / popups ABOVE the player */
      bottom-sheet-container,
      ytm-bottom-sheet-renderer,
      .bottom-sheet-media-menu-item,
      .menu-container,
      ytm-menu-renderer,
      .ytp-popup,
      .ytp-settings-menu,
      tp-yt-iron-dropdown,
      dialog,
      [role="dialog"],
      [role="menu"] {
        z-index: 100000 !important;
        max-height: 100vh !important;
        overflow-y: auto !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function setBlindNativeCaptions(hidden) {
    const existing = document.getElementById(BLIND_STYLE_ID);
    if (hidden) {
      if (!existing && (document.head || document.documentElement)) {
        const s = document.createElement('style');
        s.id = BLIND_STYLE_ID;
        s.textContent = `
          .ytp-caption-window-container,
          .caption-window,
          .captions-text {
            opacity: 0 !important;
            visibility: hidden !important;
          }
        `;
        (document.head || document.documentElement).appendChild(s);
      }
    } else if (existing) {
      existing.remove();
    }
  }

  function setStealthMenuHidden(hidden) {
    const existing = document.getElementById(STEALTH_MENU_STYLE_ID);
    if (hidden) {
      if (!existing && (document.head || document.documentElement)) {
        const s = document.createElement('style');
        s.id = STEALTH_MENU_STYLE_ID;
        s.textContent = `
          bottom-sheet-container,
          ytm-bottom-sheet-renderer,
          .ytp-popup,
          .ytp-settings-menu,
          [role="dialog"] {
            opacity: 0.01 !important;
          }
        `;
        (document.head || document.documentElement).appendChild(s);
      }
    } else if (existing) {
      existing.remove();
    }
  }

  function getPlayerEl() {
    return document.getElementById('movie_player') || document.querySelector('.html5-video-player');
  }

  function getVideoEl() {
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function getCaptionTracks() {
    try {
      const pr = getPlayerEl()?.getPlayerResponse?.() || window.ytInitialPlayerResponse;
      const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      return Array.isArray(tracks) ? tracks : [];
    } catch (_) {
      return [];
    }
  }

  function pickEnglishTrack(tracks) {
    const enList = tracks.filter((t) => isEnglishLang(t?.languageCode));
    if (enList.length === 0) return null;
    return enList.find((t) => t.kind !== 'asr') || enList[0];
  }

  function pickChineseTrack(tracks) {
    const zhList = tracks.filter((t) => isChineseLang(t?.languageCode));
    if (zhList.length === 0) return null;
    return (
      zhList.find((t) => /hans|cn|sg/i.test(t.languageCode || '')) ||
      zhList.find((t) => t.kind !== 'asr') ||
      zhList[0]
    );
  }

  async function tryDirectTrackFetch(track, extraTlang) {
    if (!track || !track.baseUrl) return false;
    try {
      const u = new URL(track.baseUrl, window.location.href);
      u.searchParams.set('fmt', 'json3');
      if (extraTlang) u.searchParams.set('tlang', extraTlang);
      const res = await origFetch(u.toString(), { credentials: 'include' });
      if (!res.ok) return false;
      const text = await res.text();
      if (!text.trim()) return false;
      handleCapturedTimedtext(u.toString(), text, 'direct');
      return true;
    } catch (_) {
      return false;
    }
  }

  function findMobileCcButton() {
    const selectors = [
      '.ytm-closed-captioning-button',
      'button.ytp-subtitles-button',
      'button[aria-label*="字幕"]',
      'button[aria-label*="Captions"]',
      'button[aria-label*="Subtitles"]'
    ];
    for (let i = 0; i < selectors.length; i++) {
      const el = document.querySelector(selectors[i]);
      if (el) return el;
    }
    return null;
  }

  function findSettingsButton() {
    const selectors = [
      'button.player-settings-icon',
      'button.ytp-settings-button',
      'button[aria-label*="设置"]',
      'button[aria-label*="设定"]',
      'button[aria-label*="Settings"]',
      'button[aria-label*="More options"]',
      'button[aria-label*="更多选项"]'
    ];
    for (let i = 0; i < selectors.length; i++) {
      const list = document.querySelectorAll(selectors[i]);
      for (let j = 0; j < list.length; j++) {
        const rect = list[j].getBoundingClientRect();
        if (rect.width > 8 && rect.height > 8) return list[j];
      }
    }
    return null;
  }

  function findMenuItems() {
    const selectors = [
      '.ytp-menuitem',
      'ytm-menu-item',
      'ytm-menu-service-item-renderer',
      'yt-list-item-view-model',
      '.bottom-sheet-media-menu-item',
      '[role="menuitem"]',
      '[role="menuitemradio"]',
      'bottom-sheet-container button',
      'bottom-sheet-container [role="button"]',
      'dialog button'
    ];
    const results = [];
    const seen = new Set();
    for (let i = 0; i < selectors.length; i++) {
      const nodes = document.querySelectorAll(selectors[i]);
      for (let j = 0; j < nodes.length; j++) {
        const el = nodes[j];
        if (seen.has(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width > 20 && rect.height > 12) {
          seen.add(el);
          results.push(el);
        }
      }
    }
    return results;
  }

  function findMenuItemByRegex(re) {
    const items = findMenuItems();
    for (let i = 0; i < items.length; i++) {
      const txt = String(items[i].innerText || items[i].textContent || '').replace(/\s+/g, ' ').trim();
      if (txt && re.test(txt)) return items[i];
    }
    return null;
  }

  function closeAnyOpenMenu() {
    try {
      const scrim = document.querySelector('.scrim, .bottom-sheet-backdrop, tp-yt-iron-overlay-backdrop');
      if (scrim) {
        scrim.click();
        return;
      }
      const closeBtn = document.querySelector(
        'bottom-sheet-container button[aria-label*="关闭"], bottom-sheet-container button[aria-label*="Close"]'
      );
      if (closeBtn) {
        closeBtn.click();
        return;
      }
      const player = getPlayerEl();
      if (player) player.click();
    } catch (_) {}
  }

  async function wakePlayerControls() {
    const player = getPlayerEl();
    if (player) {
      try {
        player.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
        player.click();
      } catch (_) {}
      await sleep(220);
    }
  }

  async function triggerEnglishCaptions() {
    if (isAdPlayingNow()) return;
    const tracks = getCaptionTracks();
    const enTrack = pickEnglishTrack(tracks);

    if (enTrack && (await tryDirectTrackFetch(enTrack, ''))) {
      return;
    }

    await wakePlayerControls();
    if (hasCapturedEnForCurrentVideo) return;

    const ccBtn = findMobileCcButton();
    if (ccBtn) {
      const pressed = ccBtn.getAttribute('aria-pressed') === 'true';
      ccBtn.click();
      if (pressed) {
        setTimeout(() => {
          const btn2 = findMobileCcButton();
          if (btn2 && btn2.getAttribute('aria-pressed') !== 'true') {
            btn2.click();
          }
        }, 450);
      }
    } else if (tracks.length === 0) {
      postNative({
        type: 'SUBTITLES_STATUS',
        videoId: getVideoIdFromUrl(window.location.href),
        status: 'no_captions',
        message: '当前视频未检测到英文字幕轨（可点击视频画面开启 CC 按钮再点「↻ 字幕」重试）'
      });
    }
  }

  async function triggerChineseCaptionsViaNativeMenu() {
    if (zhCaptureInFlight || isAdPlayingNow()) return false;
    zhCaptureInFlight = true;
    setStealthMenuHidden(true);

    try {
      await wakePlayerControls();
      const settingsBtn = findSettingsButton();
      if (!settingsBtn) return false;

      const waitPromise = waitForZhTimedtext(5500);
      settingsBtn.click();
      await sleep(360);

      // Step 1: Click Captions / Subtitles entry
      const captionsItem = findMenuItemByRegex(/(字幕|Captions|Subtitles)/i);
      if (!captionsItem) return false;
      captionsItem.click();
      await sleep(380);

      // Step 2: Check for native Simplified Chinese track first
      const nativeZhItem = findMenuItemByRegex(/(中文（简体）|中文\(简体\)|中文（中国）|Chinese\s*\(Simplified\)|^中文$)/i);
      if (nativeZhItem) {
        nativeZhItem.click();
        const hit = await waitPromise;
        return Boolean(hit);
      }

      // Step 3: Click Auto-translate -> Simplified Chinese
      const autoTransItem = findMenuItemByRegex(/(自动翻译|自動翻譯|Auto-translate)/i);
      if (!autoTransItem) return false;
      autoTransItem.click();
      await sleep(380);

      const zhOption = findMenuItemByRegex(/(中文（简体）|中文\(简体\)|Chinese\s*\(Simplified\))/i);
      if (!zhOption) return false;
      zhOption.click();

      const hit = await waitPromise;
      return Boolean(hit);
    } catch (_) {
      return false;
    } finally {
      closeAnyOpenMenu();
      await sleep(160);
      setStealthMenuHidden(false);
      zhCaptureInFlight = false;
    }
  }

  async function triggerChineseCaptions() {
    // 1. Reuse already intercepted Chinese subtitles for current video
    if (cachedZhPayload && cachedZhPayload.videoId === currentUrlVideoId) {
      postNative(cachedZhPayload);
      return;
    }

    // 2. Try fast direct fetch (works when track is not POT-gated)
    const tracks = getCaptionTracks();
    const zhTrack = pickChineseTrack(tracks);
    if (zhTrack && (await tryDirectTrackFetch(zhTrack, ''))) {
      return;
    }
    const enTrack = pickEnglishTrack(tracks);
    if (enTrack && (await tryDirectTrackFetch(enTrack, 'zh-Hans'))) {
      return;
    }

    // 3. Plan A: Stealth native ⚙️ menu automation (triggers player's own POT-signed Chinese timedtext!)
    const ok = await triggerChineseCaptionsViaNativeMenu();
    if (ok) return;

    // 4. Honest fallback guidance: user can tap ⚙️ in top video and pick Chinese; our hook syncs it immediately!
    postNative({
      type: 'ZH_STATUS',
      videoId: currentUrlVideoId,
      status: 'manual_hint',
      message: '请轻点上方视频右上角 ⚙️ → 字幕 → 选择「中文（简体）」或自动翻译，选完即自动同步到下方双语！'
    });
  }

  // Quality inspection & switching
  function readQualityInfo() {
    const player = getPlayerEl();
    let levels = [];
    let current = 'auto';
    try {
      if (player && typeof player.getAvailableQualityLevels === 'function') {
        const raw = player.getAvailableQualityLevels();
        if (Array.isArray(raw)) {
          levels = raw.filter((x) => typeof x === 'string' && x);
        }
      }
      if (player && typeof player.getPlaybackQuality === 'function') {
        current = String(player.getPlaybackQuality() || 'auto');
      }
    } catch (_) {}
    return { levels, current };
  }

  function pushQualityInfo(force) {
    const info = readQualityInfo();
    const sig = `${info.current}|${info.levels.join(',')}`;
    if (!force && sig === lastQualitySig) return;
    lastQualitySig = sig;
    postNative({
      type: 'QUALITY_INFO',
      videoId: currentUrlVideoId,
      current: info.current,
      levels: info.levels
    });
  }

  function applyQuality(level) {
    const player = getPlayerEl();
    const target = String(level || 'auto');
    let applied = false;
    try {
      if (player) {
        if (target === 'auto') {
          if (typeof player.setPlaybackQualityRange === 'function') {
            player.setPlaybackQualityRange('tiny', 'highres');
            applied = true;
          }
        } else {
          if (typeof player.setPlaybackQualityRange === 'function') {
            player.setPlaybackQualityRange(target, target);
            applied = true;
          }
          if (typeof player.setPlaybackQuality === 'function') {
            player.setPlaybackQuality(target);
            applied = true;
          }
        }
      }
    } catch (_) {}

    setTimeout(() => pushQualityInfo(true), 500);
    if (!applied) {
      openNativePlayerSettings();
    }
  }

  async function openNativePlayerSettings() {
    setStealthMenuHidden(false);
    await wakePlayerControls();
    const btn = findSettingsButton();
    if (btn) {
      btn.click();
    }
  }

  function getVideoTitle() {
    try {
      const pr = getPlayerEl()?.getPlayerResponse?.() || window.ytInitialPlayerResponse;
      const t = pr?.videoDetails?.title;
      if (t) return String(t).trim();
    } catch (_) {}
    return String(document.title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim();
  }

  // Expose command receiver for MainActivity
  window.__LL_YT_CMD__ = function (cmd) {
    if (!cmd || typeof cmd !== 'object') return;
    const video = getVideoEl();

    switch (cmd.action) {
      case 'play':
        if (video) video.play().catch(() => {});
        break;
      case 'pause':
        if (video) video.pause();
        break;
      case 'togglePlay':
        if (video) {
          if (video.paused) video.play().catch(() => {});
          else video.pause();
        }
        break;
      case 'seek':
        if (video && Number.isFinite(Number(cmd.time))) {
          video.currentTime = Math.max(0, Number(cmd.time));
          if (cmd.play !== false) {
            video.play().catch(() => {});
          }
        }
        break;
      case 'setBlind':
        setBlindNativeCaptions(Boolean(cmd.hidden));
        break;
      case 'setQuality':
        applyQuality(cmd.quality);
        break;
      case 'getQuality':
        pushQualityInfo(true);
        break;
      case 'openNativeSettings':
        openNativePlayerSettings();
        break;
      case 'setRate':
        if (video && Number.isFinite(Number(cmd.rate))) {
          video.playbackRate = Math.min(Math.max(Number(cmd.rate), 0.5), 2.0);
        }
        break;
      case 'triggerCaptions':
        hasCapturedEnForCurrentVideo = false;
        lastSentEnKey = '';
        triggerEnglishCaptions();
        break;
      case 'requestZh':
        lastSentZhKey = '';
        triggerChineseCaptions();
        break;
      default:
        break;
    }
  };

  // Telemetry & cleanup loop
  setInterval(() => {
    ensureCleanPlayerCss();

    const vid = getVideoIdFromUrl(window.location.href);
    if (vid && vid !== currentUrlVideoId) {
      currentUrlVideoId = vid;
      hasCapturedEnForCurrentVideo = false;
      autoTriggerScheduled = false;
      lastSentEnKey = '';
      lastSentZhKey = '';
      lastQualitySig = '';
      cachedZhPayload = null;
    }

    const title = getVideoTitle();
    if (title && title !== lastTitle) {
      lastTitle = title;
      postNative({ type: 'VIDEO_META', videoId: currentUrlVideoId, title });
    }

    pushQualityInfo(false);

    const video = getVideoEl();
    if (video) {
      postNative({
        type: 'TIME_UPDATE',
        videoId: currentUrlVideoId,
        currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
        duration: Number.isFinite(video.duration) ? video.duration : 0,
        paused: Boolean(video.paused),
        adPlaying: isAdPlayingNow()
      });
    }

    if (currentUrlVideoId && !hasCapturedEnForCurrentVideo && !autoTriggerScheduled && !isAdPlayingNow()) {
      autoTriggerScheduled = true;
      setTimeout(() => {
        if (!hasCapturedEnForCurrentVideo) {
          triggerEnglishCaptions();
        }
      }, 1400);
    }
  }, 80);

  ensureCleanPlayerCss();
})();
