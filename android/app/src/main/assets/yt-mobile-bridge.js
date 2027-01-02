/**
 * ListenLoop Android — Mobile YouTube WebView Bridge
 *
 * Injected into https://m.youtube.com/watch?v=... inside the top 16:9 player WebView.
 * Responsibilities:
 * 1. Hide m.youtube.com chrome (header, comments, recommendations, open-in-app banners) so ONLY the clean video player fills the top 16:9 frame.
 * 2. Passively hook fetch & XHR to capture /api/timedtext English & Chinese response bodies directly from the player's own requests.
 * 3. Stream high-frequency playback telemetry (currentTime, paused, duration, adPlaying, title) to MainActivity -> bottom ListenLoop panel.
 * 4. Execute playback commands (play / pause / seek / setBlind / triggerCaptions / requestZh) sent from the bottom panel.
 */
(function () {
  if (window.__LL_YT_BRIDGE__) {
    return;
  }
  window.__LL_YT_BRIDGE__ = true;

  const STYLE_ID = 'll-mobile-yt-clean-style';
  const BLIND_STYLE_ID = 'll-mobile-yt-blind-style';
  const origFetch = window.fetch;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  let lastSentEnKey = '';
  let lastSentZhKey = '';
  let lastTitle = '';
  let autoTriggerScheduled = false;
  let hasCapturedEnForCurrentVideo = false;
  let currentUrlVideoId = getVideoIdFromUrl(window.location.href);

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
    if (player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))) {
      return true;
    }
    return false;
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
      if (key === lastSentZhKey) return;
      lastSentZhKey = key;
      postNative({
        type: 'ZH_TIMEDTEXT',
        videoId: vid,
        lang: tlang || lang,
        fmt,
        body: text,
        source: source || 'hook'
      });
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

  // Inject clean full-bleed 16:9 player CSS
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
        z-index: 9999 !important;
      }
      video.html5-main-video {
        width: 100vw !important;
        height: 100vh !important;
        left: 0 !important;
        top: 0 !important;
        object-fit: contain !important;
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

  function getCaptionTracks() {
    try {
      const pr =
        document.getElementById('movie_player')?.getPlayerResponse?.() ||
        window.ytInitialPlayerResponse;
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

  async function triggerEnglishCaptions() {
    if (isAdPlayingNow()) return;

    const tracks = getCaptionTracks();
    const enTrack = pickEnglishTrack(tracks);

    // 1. Try direct fetch first (instant when video is not POT-gated)
    if (enTrack && (await tryDirectTrackFetch(enTrack, ''))) {
      return;
    }

    // 2. Wake player controls & toggle native CC button to trigger player's own POT-signed /api/timedtext
    const player = document.querySelector('#movie_player, .html5-video-player');
    if (player) {
      try {
        player.click();
      } catch (_) {}
    }

    setTimeout(() => {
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
          message: '当前视频未检测到英文字幕轨（可点击视频画面开启 CC 按钮再点「重载字幕」重试）'
        });
      }
    }, 350);
  }

  async function triggerChineseCaptions() {
    const tracks = getCaptionTracks();
    const zhTrack = pickChineseTrack(tracks);
    if (zhTrack && (await tryDirectTrackFetch(zhTrack, ''))) {
      return;
    }
    const enTrack = pickEnglishTrack(tracks);
    if (enTrack && (await tryDirectTrackFetch(enTrack, 'zh-Hans'))) {
      return;
    }
    postNative({
      type: 'ZH_STATUS',
      videoId: getVideoIdFromUrl(window.location.href),
      status: 'unavailable',
      message: '当前视频暂无法直接获取中文字幕轨（可使用 AI 译 或桌面端自动捕获）'
    });
  }

  function getVideoEl() {
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function getVideoTitle() {
    try {
      const pr =
        document.getElementById('movie_player')?.getPlayerResponse?.() ||
        window.ytInitialPlayerResponse;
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
    }

    const title = getVideoTitle();
    if (title && title !== lastTitle) {
      lastTitle = title;
      postNative({ type: 'VIDEO_META', videoId: currentUrlVideoId, title });
    }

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
