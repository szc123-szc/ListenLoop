/**
 * ISOLATED World Content Script (Unified Windowed Single-Panel + Fullscreen Modular Edition)
 *
 * Display Modes:
 * - Windowed mode: Single Liquid Glass panel with iOS Segmented Control tabs (字幕 / 生词本 / 复习),
 *   shown by default on every video open, refresh, and video switch (visibility NOT persisted).
 *   Can be minimized into a single circular Liquid Glass floating orb; clicking the orb restores the panel.
 * - Fullscreen mode: Automatically switches to 4 independent floating Liquid Glass modules
 *   (subtitles / detect / vocab / review), showing AT MOST ONE at a time (default: subtitles).
 *   Each module remembers its own dragged position & width. Cycling Tab to hidden leaves only the orb.
 * - Single Unified Floating Orb: Shared by minimized panel AND minimized shortcut legend bar —
 *   at most ONE orb can ever appear on screen, draggable anywhere, avoiding subtitles & player controls.
 *
 * Shortcuts (disabled when any input / textarea / contenteditable / YouTube search box is focused):
 * - Tab (prevents default focus jump): cycle subtitles -> detect -> vocab -> review -> hidden (orb) -> subtitles
 * - B: directly open phrase detection for current sentence; press B again to close
 * - H: toggle hide all (to orb) / restore
 * - Learning keys: Space (play/pause), R (replay), ←/→ (prev/next), S (sentence/continuous), V (blind mode)
 * - L / W / E are NOT bound.
 */
(function () {
  if (window.__YTLH_CONTENT_INSTALLED__) {
    return;
  }
  window.__YTLH_CONTENT_INSTALLED__ = true;

  const MSG_SOURCE_MAIN = 'YTLH_MAIN';
  const MSG_SOURCE_CONTENT = 'YTLH_CONTENT';
  const HOST_ID = 'yt-listening-helper-host';
  const NATIVE_CC_STYLE_ID = 'ytlh-hide-native-cc-style';
  const STORAGE_LAYOUT_KEY = 'ytlh_panel_layout';
  const STORAGE_BILINGUAL_KEY = 'ytlh_bilingual_mode';

  const VIEW_CYCLE = ['subtitles', 'detect', 'vocab', 'review', 'hidden'];
  const BILINGUAL_CYCLE = ['off', 'peek', 'show'];
  const FS_MODULES = ['subtitles', 'detect', 'vocab', 'review'];

  const DEFAULT_WIDTHS = {
    windowed: 380,
    fs_subtitles: 380,
    fs_detect: 370,
    fs_vocab: 380,
    fs_review: 400
  };
  const ORB_SIZE = 46;
  const MIN_WIDTH = 280;
  const MAX_WIDTH = 760;
  const DEFAULT_TOP = 64;
  const EDGE_MARGIN = 12;
  const MIN_VISIBLE_HEIGHT = 260;
  const SUBTITLE_RETRY_MAX = 3;
  const SUBTITLE_RETRY_DELAY_MS = 2000;
  const AD_END_SETTLE_DELAY_MS = 350;
  const DURATION_CHANGE_THRESHOLD_SEC = 1.5;

  const LEARNING_SHORTCUT_CODES = new Set([
    'Space',
    'Enter',
    'NumpadEnter',
    'KeyR',
    'ArrowRight',
    'ArrowLeft',
    'KeyV',
    'KeyZ'
  ]);

  const Parser = window.YTListeningParser;
  const Dict = window.YTListeningDict;
  const FSRS = window.YTListeningFSRS || null;
  const VocabStore = window.YTListeningVocabStore;
  const Review = window.YTListeningReview;
  const AI = window.YTListeningAI || null;
  const LiquidGlass = window.YTListeningLiquidGlass || null;

  if (!Parser || !Dict || !VocabStore || !Review) {
    console.error('[YouTube英语精听] 核心模块未加载完成', {
      Parser: Boolean(Parser),
      Dict: Boolean(Dict),
      VocabStore: Boolean(VocabStore),
      Review: Boolean(Review)
    });
    return;
  }

  function createDefaultLayouts() {
    return {
      windowed: { left: null, top: DEFAULT_TOP, width: DEFAULT_WIDTHS.windowed, customized: false },
      fs_subtitles: { left: null, top: EDGE_MARGIN, width: DEFAULT_WIDTHS.fs_subtitles, customized: false },
      fs_detect: { left: null, top: null, width: DEFAULT_WIDTHS.fs_detect, customized: false },
      fs_vocab: { left: null, top: EDGE_MARGIN, width: DEFAULT_WIDTHS.fs_vocab, customized: false },
      fs_review: { left: null, top: EDGE_MARGIN, width: DEFAULT_WIDTHS.fs_review, customized: false },
      orb: { left: null, top: null, customized: false }
    };
  }

  function isBrowserFullscreen() {
    return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  }

  // --- Application state ---
  const state = {
    isWatchPage: false,
    isFullscreen: isBrowserFullscreen(),
    videoId: '',
    lastHref: '',

    // Session-only view & footer minimize state (NEVER persisted; reset to default on open/refresh/new video)
    activeView: 'subtitles', // 'subtitles' | 'detect' | 'vocab' | 'review' | 'hidden'
    lastVisibleView: 'subtitles',
    prevViewBeforeB: 'subtitles',
    footerMinimized: false,
    pendingDetectAfterLoad: false,

    // Subtitle data & sync state
    loading: false,
    sentences: [],
    trackLabel: '',
    statusType: 'idle', // idle | loading | ready | empty | error
    statusTitle: '',
    statusDesc: '',
    diagnostics: [],
    activeIndex: -1,
    requestSeq: 0,
    activeRequestId: '',
    rafId: null,
    manualScrollUntil: 0,
    interceptedCache: new Map(),

    // Ad-transition, auto-retry & video duration/id change lifecycle
    adPlaying: false,
    subtitleRetryCount: 0,
    subtitleRetryTimer: null,
    adEndReloadTimer: null,
    lastForceReinitAt: 0,
    lastVideoDuration: NaN,
    observedPlayerEl: null,
    adClassObserver: null,

    // Stage 2: Playback & Blind Listening state machine
    pauseMode: 'sentence', // 'sentence' (default) | 'continuous'
    subtitlesHidden: false,
    bilingualMode: 'off', // 'off' | 'peek' (hover/click reveal) | 'show' (always visible)
    zhTranslations: [],
    zhStatus: 'idle', // 'idle' | 'loading' | 'ready' | 'empty' | 'gated'
    zhStatusMessage: '',
    zhSourceLabel: '',
    zhRequestSeq: 0,
    activeZhRequestId: '',
    zhInterceptedCache: new Map(),
    targetSentenceIndex: -1,
    pausedAtSentenceIndex: -1,
    internalSeekGuardUntil: 0,
    internalPlayGuardUntil: 0,
    boundVideoEl: null,

    // Drag & Resize state + persisted per-surface positions
    isDragging: false,
    isResizing: false,
    layoutLoaded: false,
    layouts: createDefaultLayouts(),

    // Stage 3: Vocab Book & Collect Card state
    vocabList: [],
    vocabLoaded: false,
    vocabLoadPromise: null,
    vocabSearch: '',
    editingVocabId: null,
    collectCard: null,
    suppressNextWordClickUntil: 0,
    toastTimer: null,

    // Stage 3+: Whole-sentence phrase detection (B key & Tab cycle)
    selectedSentenceIndex: -1,
    phraseDetect: null, // { sentenceIndex, sentenceObj, matches, items, focusedIndex }
    phraseDetectSeq: 0,
    detectPausedVideo: false,

    // Stage 4: Pure-offline 3-stage review mode
    dailyReview: Review.createEmptyDaily(),
    reviewSession: null,

    // Phase 7: Optional BYOK LLM AI Enhancement (disabled by default; zero requests when off)
    aiConfig: AI ? AI.getDefaultConfig() : { enabled: false, presetId: 'deepseek', baseUrl: '', apiKey: '', model: '', temperature: 0.3 },
    aiConfigLoaded: false,
    aiSettingsOpen: false,
    aiSentenceTranslations: new Map(), // sentenceIndex -> { loading, translation, nuance, error, collapsed }
    aiChunkSeq: 0
  };

  // --- DOM references inside Shadow DOM ---
  let hostEl = null;
  let shadowRoot = null;

  // Windowed single panel shell
  let windowedPanelEl = null;
  let winBadgeEl = null;
  let winMetaEl = null;
  let winReloadBtnEl = null;
  let tabSubtitlesEl = null;
  let tabVocabEl = null;
  let tabReviewEl = null;
  let winSlotEl = null;

  // Fullscreen 4 independent module shells
  const fsModuleEls = {
    subtitles: null,
    detect: null,
    vocab: null,
    review: null
  };
  const fsSlotEls = {
    subtitles: null,
    detect: null,
    vocab: null,
    review: null
  };
  let fsSubBadgeEl = null;
  let fsSubMetaEl = null;
  let fsDetectTitleEl = null;
  let fsDetectCountEl = null;
  let fsVocabCountEl = null;

  // Shared live content nodes (reparented seamlessly between windowed panel & fullscreen modules)
  let controlsEl = null;
  let btnPrevEl = null;
  let btnReplayEl = null;
  let btnNextEl = null;
  let btnModeEl = null;
  let btnBlindEl = null;
  let btnBilingualEl = null;
  let bannerEl = null;
  let subBodyEl = null;
  let listEl = null;
  let itemElements = [];

  let detectDrawerEl = null;
  let detectDrawerTitleEl = null;
  let detectDrawerCountEl = null;
  let detectBodyEl = null;

  let vocabToolbarEl = null;
  let vocabSearchInputEl = null;
  let dailyProgressPillEl = null;
  let vocabBodyEl = null;

  let reviewBodyEl = null;

  let footerEl = null;
  let footerLeftEl = null;
  let footerRightEl = null;

  // Single Unified Floating Orb + Global Overlays
  let orbEl = null;
  let cardBackdropEl = null;
  let toastEl = null;

  // Liquid Glass SVG filter handles (attached ONLY to currently visible shell, orb, and collect modal)
  const glassHandles = {
    windowed: null,
    fs_subtitles: null,
    fs_detect: null,
    fs_vocab: null,
    fs_review: null,
    orb: null
  };
  let fsDetectResizeObserver = null;
  let modalGlassHandle = null;
  let modalResizeObserver = null;

  function clamp(val, min, max) {
    return Math.min(Math.max(val, min), max);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function escapeRegExp(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function getWatchVideoId(href) {
    try {
      const u = new URL(href || window.location.href);
      if (u.pathname === '/watch') {
        return u.searchParams.get('v') || '';
      }
      return '';
    } catch (_) {
      return '';
    }
  }

  function getCurrentVideoTitle() {
    const h1Text =
      document.querySelector('ytd-watch-metadata h1 yt-formatted-string')?.textContent?.trim() ||
      document.querySelector('#title h1')?.textContent?.trim();
    if (h1Text) return h1Text;
    return (document.title || '')
      .replace(/^\(\d+\)\s*/, '')
      .replace(/\s*-\s*YouTube$/i, '')
      .trim();
  }

  function getVideoElement() {
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function showToast(message, isWarn) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.toggle('is-warn', Boolean(isWarn));
    toastEl.classList.remove('ytlh-hidden');
    if (state.toastTimer) {
      clearTimeout(state.toastTimer);
    }
    state.toastTimer = setTimeout(() => {
      toastEl?.classList.add('ytlh-hidden');
    }, 2200);
  }

  // --- Fullscreen & Windowed Mount Sync ---
  function syncHostMountTarget() {
    if (!hostEl) return;
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement || null;
    const target = fsEl && fsEl.nodeType === 1 ? fsEl : document.documentElement;
    if (target && hostEl.parentNode !== target) {
      target.appendChild(hostEl);
    }
  }

  // --- Liquid Glass SVG Filter Lifecycle ---
  function destroySurfaceGlass(key) {
    if (key === 'fs_detect' && fsDetectResizeObserver) {
      fsDetectResizeObserver.disconnect();
      fsDetectResizeObserver = null;
    }
    const h = glassHandles[key];
    if (h) {
      h.destroy();
      glassHandles[key] = null;
    }
  }

  function getSurfaceElement(key) {
    if (key === 'windowed') return windowedPanelEl;
    if (key === 'orb') return orbEl;
    if (key.startsWith('fs_')) return fsModuleEls[key.slice(3)] || null;
    return null;
  }

  function isSurfaceCurrentlyVisible(key) {
    if (!state.isWatchPage) return false;
    if (key === 'orb') {
      return state.activeView === 'hidden' || state.footerMinimized;
    }
    if (state.activeView === 'hidden') return false;
    if (key === 'windowed') {
      return !state.isFullscreen;
    }
    if (key.startsWith('fs_')) {
      return state.isFullscreen && state.activeView === key.slice(3);
    }
    return false;
  }

  function syncSurfaceGlass(key, immediate) {
    if (!LiquidGlass || !shadowRoot) return;
    const el = getSurfaceElement(key);
    if (!el || !isSurfaceCurrentlyVisible(key)) {
      destroySurfaceGlass(key);
      return;
    }

    if (!glassHandles[key]) {
      if (key === 'orb') {
        glassHandles.orb = LiquidGlass.attach(el, shadowRoot, {
          width: ORB_SIZE,
          height: ORB_SIZE,
          radius: ORB_SIZE / 2,
          bezelWidth: 14,
          refractionStrength: 10,
          surfaceLens: 0.02,
          backdropTail: 'blur(18px) saturate(175%) brightness(1.08)'
        });
      } else {
        glassHandles[key] = LiquidGlass.attach(el, shadowRoot, {
          radius: 20,
          bezelWidth: 26,
          refractionStrength: 16,
          surfaceLens: 0.015,
          backdropTail: 'blur(22px) saturate(165%) brightness(1.05)'
        });
        if (key === 'fs_detect' && typeof ResizeObserver === 'function') {
          fsDetectResizeObserver = new ResizeObserver(() => {
            if (isSurfaceCurrentlyVisible('fs_detect')) {
              if (!state.layouts.fs_detect.customized) {
                applySurfaceLayout('fs_detect');
              }
              glassHandles.fs_detect?.scheduleUpdate(60);
            }
          });
          fsDetectResizeObserver.observe(el);
        }
      }
      return;
    }

    if (immediate) {
      glassHandles[key].update();
    } else {
      glassHandles[key].scheduleUpdate(100);
    }
  }

  function syncAllGlass(immediate) {
    const keys = ['windowed', 'fs_subtitles', 'fs_detect', 'fs_vocab', 'fs_review', 'orb'];
    for (let i = 0; i < keys.length; i++) {
      syncSurfaceGlass(keys[i], immediate);
    }
  }

  function destroyModalGlass() {
    if (modalResizeObserver) {
      modalResizeObserver.disconnect();
      modalResizeObserver = null;
    }
    if (modalGlassHandle) {
      modalGlassHandle.destroy();
      modalGlassHandle = null;
    }
  }

  function attachModalGlass(cardEl) {
    destroyModalGlass();
    if (!LiquidGlass || !cardEl || !shadowRoot) return;
    modalGlassHandle = LiquidGlass.attach(cardEl, shadowRoot, {
      radius: 24,
      bezelWidth: 24,
      refractionStrength: 14,
      surfaceLens: 0.014,
      backdropTail: 'blur(22px) saturate(175%) brightness(1.06)'
    });
    window.requestAnimationFrame(() => {
      modalGlassHandle?.update();
    });
    if (typeof ResizeObserver === 'function') {
      modalResizeObserver = new ResizeObserver(() => {
        modalGlassHandle?.scheduleUpdate(60);
      });
      modalResizeObserver.observe(cardEl);
    }
  }

  function loadAiConfig() {
    if (!AI) return;
    AI.loadConfig().then((cfg) => {
      state.aiConfig = cfg;
      state.aiConfigLoaded = true;
      updateAiHeaderButtons();
      if (state.statusType === 'ready') {
        renderSubtitlesView();
      }
      if (state.activeView === 'detect' && state.phraseDetect) {
        renderPhraseDetectPanel();
      }
      if (state.activeView === 'review' && state.reviewSession) {
        renderReviewView();
      }
    });
  }

  function isAiReady() {
    return Boolean(AI && AI.isConfigUsable(state.aiConfig, true));
  }

  async function copyTextToClipboard(text) {
    const str = String(text || '');
    if (!str) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch (_) {
      return false;
    }
  }

  async function sendPromptToGeminiWeb(promptText, label) {
    if (!AI || !promptText) return;
    const video = getVideoElement();
    if (video && !video.paused) {
      video.pause();
    }
    // Kick off clipboard copy in parallel so it never delays user activation before window.open
    const copyPromise = copyTextToClipboard(promptText);
    // Write one-shot pending prompt (60s TTL) for src/gemini-autofill.js on gemini.google.com
    await new Promise((resolve) => {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage?.local) {
          chrome.storage.local.set(
            {
              ytlh_pending_gemini_prompt: {
                text: promptText,
                label: String(label || ''),
                createdAt: Date.now()
              }
            },
            () => resolve()
          );
          return;
        }
      } catch (_) {}
      resolve();
    });
    const webUrl = AI.GEMINI_WEB_URL || 'https://gemini.google.com/app';
    let openedWin = null;
    try {
      openedWin = window.open(webUrl, '_blank', 'noopener');
    } catch (_) {}
    const copied = await copyPromise;
    if (!openedWin) {
      showToast(
        copied
          ? `浏览器拦截了新标签页；已复制「${label}」提示词，可手动打开 gemini.google.com 粘贴`
          : '浏览器拦截了新标签页，请允许弹窗后重试',
        true
      );
      return;
    }
    if (copied) {
      showToast(`已打开 Gemini 并自动填入「${label}」提示词（同时已复制到剪贴板兜底）`, false);
    } else {
      showToast(`已打开 Gemini，将自动填入「${label}」提示词`, false);
    }
  }

  function updateAiHeaderButtons() {
    if (!shadowRoot) return;
    const ready = isAiReady();
    const btns = shadowRoot.querySelectorAll('[data-role="ai-settings-btn"]');
    for (let i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('is-ai-active', ready);
      btns[i].title = ready
        ? `AI 增强已启用（${state.aiConfig.model}）· 点击管理配置`
        : 'AI 增强未开启（默认纯离线）· 点击配置 BYOK 大模型 API';
    }
  }

  function closeAiSettingsModal() {
    if (!state.aiSettingsOpen) return;
    state.aiSettingsOpen = false;
    destroyModalGlass();
    if (cardBackdropEl) {
      cardBackdropEl.classList.add('ytlh-hidden');
      cardBackdropEl.innerHTML = '';
    }
  }

  function openAiSettingsModal() {
    if (!cardBackdropEl || !AI) return;
    if (state.collectCard) {
      closeCollectCard(false);
    }
    state.aiSettingsOpen = true;

    const cfg = AI.normalizeConfig(state.aiConfig);
    const presetOptionsHtml = AI.PRESETS.map(
      (p) =>
        `<option value="${escapeHtml(p.id)}"${p.id === cfg.presetId ? ' selected' : ''}>${escapeHtml(p.name)}</option>`
    ).join('');
    const currentPreset = AI.getPresetById(cfg.presetId);

    cardBackdropEl.innerHTML = `
      <div class="ytlh-card ytlh-ai-modal" role="dialog" aria-label="AI 增强设置">
        <div class="ytlh-card-header">
          <div class="ytlh-ai-modal-title-wrap">
            <h3 class="ytlh-card-title">AI 增强设置（BYOK）</h3>
            <span class="ytlh-ai-pill ${cfg.enabled && AI.isConfigUsable(cfg, true) ? 'is-on' : ''}" data-role="ai-modal-status">
              ${cfg.enabled && AI.isConfigUsable(cfg, true) ? '已就绪' : '纯离线'}
            </span>
          </div>
          <button type="button" class="ytlh-icon-btn" data-role="ai-close" title="关闭 (Esc)">✕</button>
        </div>

        <label class="ytlh-ai-switch-row">
          <input type="checkbox" class="ytlh-ai-checkbox" data-role="ai-enabled" ${cfg.enabled ? 'checked' : ''} />
          <span class="ytlh-ai-switch-text">
            <strong>启用可选大模型 AI 增强</strong>
            <span>关闭时 100% 纯离线运行，不发出任何外部请求</span>
          </span>
        </label>

        <div class="ytlh-ai-privacy">
          API Key 仅保存在本机浏览器 <code>chrome.storage.local</code>，请求直接发往下方接口地址，不经过任何第三方中转。
        </div>

        <div class="ytlh-field">
          <label class="ytlh-field-label">快捷服务商预设（兼容 OpenAI Chat Completions 协议）</label>
          <select class="ytlh-input ytlh-select" data-role="ai-preset">${presetOptionsHtml}</select>
          <div class="ytlh-card-hint" data-role="ai-preset-note">${escapeHtml(currentPreset.note || '')}</div>
        </div>

        <div class="ytlh-field">
          <label class="ytlh-field-label">API Base URL</label>
          <input type="text" class="ytlh-input" data-role="ai-base-url" value="${escapeHtml(cfg.baseUrl)}" placeholder="例如 https://api.deepseek.com/v1 或 http://localhost:11434/v1" spellcheck="false" />
        </div>

        <div class="ytlh-field">
          <label class="ytlh-field-label">API Key（本机 Ollama 可留空）</label>
          <div class="ytlh-ai-key-row">
            <input type="password" class="ytlh-input" data-role="ai-api-key" value="${escapeHtml(cfg.apiKey)}" placeholder="sk-..." autocomplete="off" spellcheck="false" />
            <button type="button" class="ytlh-secondary-btn ytlh-ai-eye-btn" data-role="ai-toggle-key" title="显示或隐藏 API Key">显示</button>
          </div>
        </div>

        <div class="ytlh-field">
          <label class="ytlh-field-label">模型名称（Model）</label>
          <div class="ytlh-ai-key-row">
            <input type="text" class="ytlh-input" data-role="ai-model" value="${escapeHtml(cfg.model)}" placeholder="例如 gemini-2.5-flash / deepseek-chat" spellcheck="false" />
            <button type="button" class="ytlh-secondary-btn ytlh-ai-eye-btn" data-role="ai-fetch-models" title="从当前接口实时拉取该 Key 可用的模型列表">拉取模型</button>
          </div>
          <select class="ytlh-input ytlh-select ytlh-hidden" data-role="ai-model-picker" style="margin-top:6px;"></select>
        </div>

        <div class="ytlh-ai-features-tip">
          启用后可用：<strong>B 键 AI 语块拆解</strong> · <strong>按句 AI 精译</strong> · <strong>复习 AI 新语境挖空</strong> · <strong>造句三维批改</strong>
        </div>

        <div class="ytlh-ai-test-result ytlh-hidden" data-role="ai-test-result"></div>

        <div class="ytlh-card-footer ytlh-ai-modal-footer">
          <div class="ytlh-ai-footer-left">
            <button type="button" class="ytlh-secondary-btn" data-role="ai-test-btn">测试连接</button>
            <button type="button" class="ytlh-secondary-btn ytlh-ai-clear-btn" data-role="ai-clear-key" title="清空已保存的 API Key">清空 Key</button>
          </div>
          <div class="ytlh-ai-footer-right">
            <button type="button" class="ytlh-secondary-btn" data-role="ai-cancel">取消</button>
            <button type="button" class="ytlh-primary-btn" data-role="ai-save">保存设置</button>
          </div>
        </div>
      </div>
    `;

    cardBackdropEl.classList.remove('ytlh-hidden');
    attachModalGlass(cardBackdropEl.querySelector('.ytlh-card'));

    const enabledEl = cardBackdropEl.querySelector('[data-role="ai-enabled"]');
    const presetEl = cardBackdropEl.querySelector('[data-role="ai-preset"]');
    const presetNoteEl = cardBackdropEl.querySelector('[data-role="ai-preset-note"]');
    const baseUrlEl = cardBackdropEl.querySelector('[data-role="ai-base-url"]');
    const apiKeyEl = cardBackdropEl.querySelector('[data-role="ai-api-key"]');
    const toggleKeyBtn = cardBackdropEl.querySelector('[data-role="ai-toggle-key"]');
    const modelEl = cardBackdropEl.querySelector('[data-role="ai-model"]');
    const fetchModelsBtn = cardBackdropEl.querySelector('[data-role="ai-fetch-models"]');
    const modelPickerEl = cardBackdropEl.querySelector('[data-role="ai-model-picker"]');
    const statusPillEl = cardBackdropEl.querySelector('[data-role="ai-modal-status"]');
    const testResultEl = cardBackdropEl.querySelector('[data-role="ai-test-result"]');
    const testBtn = cardBackdropEl.querySelector('[data-role="ai-test-btn"]');
    const clearKeyBtn = cardBackdropEl.querySelector('[data-role="ai-clear-key"]');
    const saveBtn = cardBackdropEl.querySelector('[data-role="ai-save"]');

    function readDraftConfig() {
      return AI.normalizeConfig({
        enabled: enabledEl.checked,
        presetId: presetEl.value,
        baseUrl: baseUrlEl.value.trim(),
        apiKey: apiKeyEl.value.trim(),
        model: modelEl.value.trim(),
        temperature: state.aiConfig.temperature
      });
    }

    function refreshDraftStatus() {
      const draft = readDraftConfig();
      const ready = AI.isConfigUsable(draft, true);
      statusPillEl.textContent = ready ? '已就绪' : draft.enabled ? '待完善' : '纯离线';
      statusPillEl.classList.toggle('is-on', ready);
    }

    function showTestFeedback(text, type) {
      testResultEl.textContent = text;
      testResultEl.className = `ytlh-ai-test-result is-${type}`;
    }

    presetEl.addEventListener('change', () => {
      const p = AI.getPresetById(presetEl.value);
      if (p && p.id !== 'custom') {
        baseUrlEl.value = p.baseUrl;
        modelEl.value = p.model;
      }
      presetNoteEl.textContent = p?.note || '';
      refreshDraftStatus();
    });

    enabledEl.addEventListener('change', refreshDraftStatus);
    baseUrlEl.addEventListener('input', refreshDraftStatus);
    apiKeyEl.addEventListener('input', refreshDraftStatus);
    modelEl.addEventListener('input', refreshDraftStatus);

    toggleKeyBtn.addEventListener('click', () => {
      const isPassword = apiKeyEl.type === 'password';
      apiKeyEl.type = isPassword ? 'text' : 'password';
      toggleKeyBtn.textContent = isPassword ? '隐藏' : '显示';
    });

    if (fetchModelsBtn && modelPickerEl) {
      fetchModelsBtn.addEventListener('click', async () => {
        const draft = readDraftConfig();
        fetchModelsBtn.disabled = true;
        fetchModelsBtn.textContent = '拉取中...';
        showTestFeedback('正在查询当前接口可用模型列表...', 'info');
        try {
          const models = await AI.listModels(draft);
          if (!state.aiSettingsOpen) return;
          modelPickerEl.innerHTML =
            `<option value="">— 选择拉取到的可用模型（共 ${models.length} 个）—</option>` +
            models
              .map(
                (m) =>
                  `<option value="${escapeHtml(m)}"${m === modelEl.value.trim() ? ' selected' : ''}>${escapeHtml(m)}</option>`
              )
              .join('');
          modelPickerEl.classList.remove('ytlh-hidden');
          // If current model is not in returned list, pre-select the top recommended chat model
          if (!models.includes(modelEl.value.trim()) && models[0]) {
            modelEl.value = models[0];
            modelPickerEl.value = models[0];
            refreshDraftStatus();
          }
          showTestFeedback(`已拉取 ${models.length} 个可用模型，可在下拉框自由切换并点击「测试连接」。`, 'ok');
        } catch (err) {
          if (!state.aiSettingsOpen) return;
          showTestFeedback(err?.message || '拉取模型列表失败，请检查 Base URL 或 API Key。', 'err');
        } finally {
          if (state.aiSettingsOpen) {
            fetchModelsBtn.disabled = false;
            fetchModelsBtn.textContent = '拉取模型';
          }
        }
      });

      modelPickerEl.addEventListener('change', () => {
        if (modelPickerEl.value) {
          modelEl.value = modelPickerEl.value;
          refreshDraftStatus();
        }
      });
    }

    clearKeyBtn.addEventListener('click', () => {
      apiKeyEl.value = '';
      apiKeyEl.type = 'password';
      toggleKeyBtn.textContent = '显示';
      refreshDraftStatus();
      showTestFeedback('已清空输入框中的 API Key，点击「保存设置」生效。', 'info');
    });

    testBtn.addEventListener('click', async () => {
      const draft = readDraftConfig();
      const missing = AI.getConfigMissingReason(draft, false);
      if (missing) {
        showTestFeedback(missing, 'err');
        return;
      }
      testBtn.disabled = true;
      testBtn.textContent = '测试中...';
      showTestFeedback('正在直连测试接口连通性...', 'info');
      try {
        const res = await AI.testConnection(draft);
        if (!state.aiSettingsOpen) return;
        showTestFeedback(
          `连接成功！模型 ${res.model} 响应「${res.reply}」（耗时 ${res.latencyMs}ms）`,
          'ok'
        );
      } catch (err) {
        if (!state.aiSettingsOpen) return;
        showTestFeedback(err?.message || '连接失败，请检查配置。', 'err');
      } finally {
        if (state.aiSettingsOpen) {
          testBtn.disabled = false;
          testBtn.textContent = '测试连接';
        }
      }
    });

    saveBtn.addEventListener('click', async () => {
      const draft = readDraftConfig();
      if (draft.enabled) {
        const missing = AI.getConfigMissingReason(draft, true);
        if (missing) {
          showTestFeedback(missing, 'err');
          return;
        }
      }
      const saved = await AI.saveConfig(draft);
      state.aiConfig = draft;
      AI.clearSessionCaches();
      updateAiHeaderButtons();
      closeAiSettingsModal();
      if (state.statusType === 'ready') {
        renderSubtitlesView();
      }
      if (state.activeView === 'detect' && state.phraseDetect) {
        renderPhraseDetectPanel();
      }
      if (state.activeView === 'review' && state.reviewSession) {
        renderReviewView();
      }
      if (!saved) {
        showToast('AI 配置已在当前页面生效（本地存储写入受限）', true);
      } else if (AI.isConfigUsable(draft, true)) {
        showToast(`AI 增强已启用（${draft.model}）`, false);
      } else {
        showToast('已切换回 100% 纯离线模式', false);
      }
    });

    cardBackdropEl.querySelector('[data-role="ai-close"]').addEventListener('click', closeAiSettingsModal);
    cardBackdropEl.querySelector('[data-role="ai-cancel"]').addEventListener('click', closeAiSettingsModal);

    const modalInputs = cardBackdropEl.querySelectorAll('input, select');
    for (let i = 0; i < modalInputs.length; i++) {
      modalInputs[i].addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeAiSettingsModal();
        }
      });
    }
  }

  // --- Persisted layout positions (drag & width ONLY; visibility is NEVER persisted) ---
  function loadBilingualMode() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
      chrome.storage.local.get([STORAGE_BILINGUAL_KEY], (res) => {
        if (chrome.runtime?.lastError) return;
        const saved = res?.[STORAGE_BILINGUAL_KEY];
        if (BILINGUAL_CYCLE.includes(saved)) {
          state.bilingualMode = saved;
          updateControlsUI();
          if (state.bilingualMode !== 'off' && state.statusType === 'ready' && state.zhStatus === 'idle') {
            requestChineseSubtitlesForCurrentVideo();
          }
        }
      });
    } catch (_) {}
  }

  function saveBilingualMode() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
      chrome.storage.local.set({ [STORAGE_BILINGUAL_KEY]: state.bilingualMode });
    } catch (_) {}
  }

  function loadPanelLayout() {
    if (state.layoutLoaded) return;
    state.layoutLoaded = true;
    try {
      if (!chrome?.storage?.local) return;
      chrome.storage.local.get([STORAGE_LAYOUT_KEY], (res) => {
        if (chrome.runtime?.lastError) return;
        const saved = res?.[STORAGE_LAYOUT_KEY];
        if (!saved || typeof saved !== 'object') return;

        // Migrate legacy flat layout to windowed
        if (typeof saved.width === 'number' && !saved.windowed) {
          state.layouts.windowed = {
            left: typeof saved.left === 'number' && Number.isFinite(saved.left) ? saved.left : null,
            top: typeof saved.top === 'number' && Number.isFinite(saved.top) ? saved.top : DEFAULT_TOP,
            width: Number.isFinite(saved.width) ? saved.width : DEFAULT_WIDTHS.windowed,
            customized: Boolean(saved.customized)
          };
        } else {
          for (const key of Object.keys(state.layouts)) {
            const entry = saved[key];
            if (entry && typeof entry === 'object') {
              if (typeof entry.width === 'number' && Number.isFinite(entry.width) && key !== 'orb') {
                state.layouts[key].width = entry.width;
              }
              if (typeof entry.top === 'number' && Number.isFinite(entry.top)) {
                state.layouts[key].top = entry.top;
              }
              if (typeof entry.left === 'number' && Number.isFinite(entry.left)) {
                state.layouts[key].left = entry.left;
              }
              state.layouts[key].customized = Boolean(entry.customized);
            }
          }
        }
        applyAllLayouts();
      });
    } catch (_) {}
  }

  function savePanelLayout() {
    try {
      if (!chrome?.storage?.local) return;
      const payload = {};
      for (const [key, l] of Object.entries(state.layouts)) {
        payload[key] = {
          left: l.left === null ? null : Math.round(l.left),
          top: l.top === null ? null : Math.round(l.top),
          ...(key !== 'orb' ? { width: Math.round(l.width || DEFAULT_WIDTHS[key]) } : {}),
          customized: Boolean(l.customized)
        };
      }
      chrome.storage.local.set({ [STORAGE_LAYOUT_KEY]: payload });
    } catch (_) {}
  }

  function applySurfaceLayout(key) {
    const el = getSurfaceElement(key);
    if (!el) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const lay = state.layouts[key];

    if (key === 'orb') {
      // Default bottom-right above YouTube's bottom player control bar (~56px) and away from centered subtitles
      let left;
      let top;
      if (!lay.customized || lay.left === null || lay.top === null) {
        left = Math.max(EDGE_MARGIN, vw - ORB_SIZE - 20);
        top = Math.max(EDGE_MARGIN, vh - ORB_SIZE - 76);
      } else {
        left = clamp(lay.left, EDGE_MARGIN, Math.max(EDGE_MARGIN, vw - ORB_SIZE - EDGE_MARGIN));
        top = clamp(lay.top, EDGE_MARGIN, Math.max(EDGE_MARGIN, vh - ORB_SIZE - EDGE_MARGIN));
      }
      lay.left = left;
      lay.top = top;
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      return;
    }

    const maxW = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, vw - 24));
    const width = clamp(lay.width || DEFAULT_WIDTHS[key], MIN_WIDTH, maxW);
    const defaultTop = key === 'windowed' ? DEFAULT_TOP : EDGE_MARGIN;
    const maxTop = Math.max(EDGE_MARGIN, vh - (key === 'fs_detect' ? 160 : MIN_VISIBLE_HEIGHT));

    let left;
    let top;
    if (key === 'fs_detect') {
      const measuredH = Math.min(el.offsetHeight || 280, Math.min(420, vh - EDGE_MARGIN * 2));
      if (!lay.customized || lay.left === null || lay.top === null) {
        left = clamp(vw - width - EDGE_MARGIN, EDGE_MARGIN, Math.max(EDGE_MARGIN, vw - width - EDGE_MARGIN));
        top = clamp(vh - measuredH - 76, EDGE_MARGIN, maxTop);
      } else {
        left = clamp(lay.left, EDGE_MARGIN, Math.max(EDGE_MARGIN, vw - width - EDGE_MARGIN));
        top = clamp(lay.top, EDGE_MARGIN, maxTop);
      }
      lay.width = width;
      lay.left = left;
      lay.top = top;
      el.style.width = `${width}px`;
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      el.style.height = '';
      el.classList.toggle('is-floating', Boolean(lay.customized));
    } else {
      if (!lay.customized || lay.left === null) {
        top = Math.min(defaultTop, maxTop);
        left = Math.max(EDGE_MARGIN, vw - width - EDGE_MARGIN);
      } else {
        top = clamp(lay.top ?? defaultTop, EDGE_MARGIN, maxTop);
        left = clamp(lay.left, EDGE_MARGIN, Math.max(EDGE_MARGIN, vw - width - EDGE_MARGIN));
      }
      lay.width = width;
      lay.left = left;
      lay.top = top;
      const bottomGap = key.startsWith('fs_') ? 72 : EDGE_MARGIN;
      const height = Math.max(MIN_VISIBLE_HEIGHT, vh - top - (lay.customized ? EDGE_MARGIN : bottomGap));
      el.style.width = `${width}px`;
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      el.style.height = `${height}px`;
      el.classList.toggle('is-floating', Boolean(lay.customized));
    }

    if (isSurfaceCurrentlyVisible(key) && !state.isDragging && !state.isResizing) {
      syncSurfaceGlass(key, false);
    }
  }

  function applyAllLayouts() {
    for (const key of Object.keys(state.layouts)) {
      applySurfaceLayout(key);
    }
  }

  function resetSurfaceLayout(key) {
    if (key === 'orb') {
      state.layouts.orb = { left: null, top: null, customized: false };
    } else {
      state.layouts[key] = {
        left: null,
        top: key === 'windowed' ? DEFAULT_TOP : key === 'fs_detect' ? null : EDGE_MARGIN,
        width: DEFAULT_WIDTHS[key],
        customized: false
      };
    }
    applySurfaceLayout(key);
    savePanelLayout();
    syncSurfaceGlass(key, true);
  }

  // --- Stage 3 & 4: Load saved vocab list & daily review progress ---
  async function loadVocabList() {
    if (state.vocabLoaded) return state.vocabList;
    if (state.vocabLoadPromise) return state.vocabLoadPromise;

    state.vocabLoadPromise = (async () => {
      const [list, daily] = await Promise.all([
        VocabStore.loadAll(),
        Review.loadDailyProgress()
      ]);
      state.vocabList = list;
      state.dailyReview = daily;
      state.vocabLoaded = true;
      updateVocabBadges();
      updateDailyProgressUI();
      refreshSavedWordMarks();
      if (state.activeView === 'vocab') {
        renderVocabView();
      } else if (state.activeView === 'detect' && state.phraseDetect) {
        renderPhraseDetectPanel();
      }
      if (state.activeView === 'review' && !state.reviewSession) {
        await initReviewSessionIfNeeded(false);
      }
      return state.vocabList;
    })();

    return state.vocabLoadPromise;
  }

  function updateDailyProgressUI() {
    if (!dailyProgressPillEl) return;
    const today = Review.getTodayDateStr();
    if (state.dailyReview.date !== today) {
      state.dailyReview = Review.createEmptyDaily(today);
    }
    const { completedTodayCount, totalCount, dueCount, newCount } = Review.buildReviewQueue(
      state.vocabList,
      state.dailyReview
    );
    const pendingNow = dueCount + newCount;
    if (totalCount === 0) {
      dailyProgressPillEl.textContent = '今日 0/0';
    } else if (pendingNow > 0) {
      dailyProgressPillEl.textContent = `待学 ${pendingNow} · 今日 ${completedTodayCount}/${totalCount}`;
    } else {
      dailyProgressPillEl.textContent = `今日完成 ${completedTodayCount}/${totalCount}`;
    }
  }

  function getSavedNormalizedTermsSet() {
    const set = new Set();
    for (const item of state.vocabList) {
      const norm = VocabStore.normalizeTerm(item.term);
      if (norm) set.add(norm);
    }
    return set;
  }

  function updateVocabBadges() {
    if (tabVocabEl) {
      tabVocabEl.textContent = `生词本 (${state.vocabList.length})`;
    }
    if (fsVocabCountEl) {
      fsVocabCountEl.textContent = `${state.vocabList.length} 条`;
    }
  }

  function refreshSavedWordMarks() {
    if (!listEl) return;
    const savedSet = getSavedNormalizedTermsSet();
    const wordEls = listEl.querySelectorAll('.ytlh-word');
    for (let i = 0; i < wordEls.length; i++) {
      const el = wordEls[i];
      const norm = VocabStore.normalizeTerm(el.dataset.word || el.textContent);
      el.classList.toggle('is-saved', savedSet.has(norm));
    }
  }

  // --- Native YouTube CC visibility helper for blind listening mode ---
  function updateNativeCcVisibility() {
    const subtitlesShowing =
      state.isWatchPage &&
      (state.activeView === 'subtitles' || (!state.isFullscreen && state.activeView === 'detect'));
    const shouldHide = Boolean(subtitlesShowing && state.subtitlesHidden);
    let styleEl = document.getElementById(NATIVE_CC_STYLE_ID);

    if (shouldHide) {
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = NATIVE_CC_STYLE_ID;
        styleEl.textContent =
          '.ytp-caption-window-container { opacity: 0 !important; pointer-events: none !important; }';
        (document.head || document.documentElement).appendChild(styleEl);
      }
    } else if (styleEl) {
      styleEl.remove();
    }
  }

  // --- Bind native <video> seeked & play events ---
  function isSubtitleSyncActive() {
    if (!state.isWatchPage || state.statusType !== 'ready' || state.sentences.length === 0) return false;
    return state.activeView === 'subtitles' || (!state.isFullscreen && state.activeView === 'detect');
  }

  function isSyncLoopNeeded() {
    if (!state.isWatchPage || state.statusType !== 'ready' || state.sentences.length === 0) return false;
    return isSubtitleSyncActive() || state.pauseMode === 'sentence';
  }

  function onVideoSeeked() {
    if (!state.isWatchPage || state.statusType !== 'ready' || state.sentences.length === 0) return;
    if (Date.now() < state.internalSeekGuardUntil) return;

    const video = state.boundVideoEl || getVideoElement();
    if (!video || !Number.isFinite(video.currentTime)) return;
    state.pausedAtSentenceIndex = -1;
    state.selectedSentenceIndex = -1;
    const idx = findSentenceIndexByVideoTime(state.sentences, video.currentTime);
    state.targetSentenceIndex = idx;
    updatePausedSentenceUI();
    setActiveIndex(idx, false);
  }

  function onVideoPlay() {
    if (state.detectPausedVideo && Date.now() >= state.internalPlayGuardUntil) {
      state.detectPausedVideo = false;
    }
    if (!state.isWatchPage || state.statusType !== 'ready' || state.sentences.length === 0) return;
    if (Date.now() < state.internalPlayGuardUntil) return;

    if (state.pauseMode === 'sentence' && state.pausedAtSentenceIndex >= 0) {
      const video = state.boundVideoEl || getVideoElement();
      const parkedSentence = state.sentences[state.pausedAtSentenceIndex];
      if (video && parkedSentence && video.currentTime >= parkedSentence.end - 0.15) {
        const nextIdx = state.pausedAtSentenceIndex + 1;
        state.targetSentenceIndex = nextIdx < state.sentences.length ? nextIdx : -1;
      }
      state.pausedAtSentenceIndex = -1;
      updatePausedSentenceUI();
    }
  }

  function isAdShowingInDom() {
    const player = document.getElementById('movie_player');
    if (!player) return false;
    return (
      player.classList.contains('ad-showing') ||
      player.classList.contains('ad-interrupting')
    );
  }

  function clearSubtitleTimers() {
    if (state.subtitleRetryTimer) {
      clearTimeout(state.subtitleRetryTimer);
      state.subtitleRetryTimer = null;
    }
    if (state.adEndReloadTimer) {
      clearTimeout(state.adEndReloadTimer);
      state.adEndReloadTimer = null;
    }
  }

  function clearPageBridgeCache(videoId) {
    window.postMessage(
      {
        source: MSG_SOURCE_CONTENT,
        type: 'CLEAR_SUBTITLE_CACHE',
        payload: { videoId: videoId || '' }
      },
      '*'
    );
  }

  function renderAdWaitingState(diagnostics) {
    state.loading = true;
    state.statusType = 'loading';
    state.statusTitle = '广告播放中';
    state.statusDesc = '广告结束后将自动重新获取正文字幕...';
    if (Array.isArray(diagnostics)) {
      state.diagnostics = diagnostics;
    }
    renderSubtitlesView();
    if (state.activeView === 'detect') {
      state.pendingDetectAfterLoad = true;
      renderDetectLoadingState('广告播放中，正文开始后自动扫描短语...');
    }
  }

  function onVideoDurationChange() {
    if (!state.isWatchPage || !state.videoId) return;
    const video = state.boundVideoEl || getVideoElement();
    if (!video) return;
    const dur = video.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;

    const adNow = state.adPlaying || isAdShowingInDom();
    if (adNow) {
      state.lastVideoDuration = dur;
      return;
    }

    if (!Number.isFinite(state.lastVideoDuration) || state.lastVideoDuration <= 0) {
      state.lastVideoDuration = dur;
      return;
    }

    if (Math.abs(dur - state.lastVideoDuration) > DURATION_CHANGE_THRESHOLD_SEC) {
      state.lastVideoDuration = dur;
      if (Date.now() - state.lastForceReinitAt < 1200) {
        return;
      }
      reinitializeSubtitlesForCurrentVideo({
        forceRefresh: true,
        reason: 'duration-changed'
      });
    }
  }

  function handleAdStateTransition(isNowAd, sourceTag) {
    const nextAd = Boolean(isNowAd);
    const prevAd = state.adPlaying;
    state.adPlaying = nextAd;

    if (!state.isWatchPage || !state.videoId) return;

    if (nextAd) {
      // Entering ad: stop retry timer so we don't burn retry attempts against the ad player
      clearSubtitleTimers();
      const video = getVideoElement();
      if (video && Number.isFinite(video.duration) && video.duration > 0) {
        state.lastVideoDuration = video.duration;
      }
      if (state.statusType !== 'ready') {
        renderAdWaitingState(state.diagnostics);
      }
      return;
    }

    if (prevAd && !nextAd) {
      // Ad ended -> main content started: purge stale caches and force fresh captionTracks + subtitle load
      const vid = state.videoId;
      state.interceptedCache.delete(vid);
      clearPageBridgeCache(vid);
      clearSubtitleTimers();
      state.subtitleRetryCount = 0;

      state.adEndReloadTimer = setTimeout(() => {
        state.adEndReloadTimer = null;
        if (!state.isWatchPage || state.videoId !== vid) return;
        if (state.adPlaying || isAdShowingInDom()) return;

        const video = ensureVideoListeners();
        if (video && Number.isFinite(video.duration) && video.duration > 0) {
          state.lastVideoDuration = video.duration;
        }
        // Already loaded fresh post-ad subtitles via TIMEDTEXT_INTERCEPTED during settle window
        if (state.statusType === 'ready' && state.sentences.length > 0) {
          return;
        }
        // Ad caches were already purged at ad-end; preserve any fresh post-ad timedtext/POT that arrived during settle window
        reinitializeSubtitlesForCurrentVideo({
          forceRefresh: false,
          preserveCache: true,
          reason: `ad-ended:${sourceTag || 'unknown'}`
        });
      }, AD_END_SETTLE_DELAY_MS);
    }
  }

  function ensureAdClassObserver() {
    const player = document.getElementById('movie_player');
    if (player === state.observedPlayerEl) return;

    if (state.adClassObserver) {
      try {
        state.adClassObserver.disconnect();
      } catch (_) {}
      state.adClassObserver = null;
    }
    state.observedPlayerEl = player || null;

    if (state.observedPlayerEl && typeof MutationObserver !== 'undefined') {
      state.adClassObserver = new MutationObserver(() => {
        const nowAd = isAdShowingInDom();
        if (nowAd !== state.adPlaying) {
          handleAdStateTransition(nowAd, 'dom-observer');
        }
      });
      state.adClassObserver.observe(state.observedPlayerEl, {
        attributes: true,
        attributeFilter: ['class']
      });
      const nowAd = isAdShowingInDom();
      if (nowAd !== state.adPlaying) {
        handleAdStateTransition(nowAd, 'dom-init');
      }
    }
  }

  function ensureVideoListeners() {
    const video = getVideoElement();
    if (video === state.boundVideoEl) return video;

    if (state.boundVideoEl) {
      state.boundVideoEl.removeEventListener('seeked', onVideoSeeked);
      state.boundVideoEl.removeEventListener('play', onVideoPlay);
      state.boundVideoEl.removeEventListener('durationchange', onVideoDurationChange);
      state.boundVideoEl.removeEventListener('loadedmetadata', onVideoDurationChange);
    }

    state.boundVideoEl = video || null;
    if (state.boundVideoEl) {
      state.boundVideoEl.addEventListener('seeked', onVideoSeeked);
      state.boundVideoEl.addEventListener('play', onVideoPlay);
      state.boundVideoEl.addEventListener('durationchange', onVideoDurationChange);
      state.boundVideoEl.addEventListener('loadedmetadata', onVideoDurationChange);
      onVideoDurationChange();
    }
    return state.boundVideoEl;
  }

  function blurNonEditableFocus() {
    const activeDoc = document.activeElement;
    if (activeDoc && activeDoc !== document.body && !isElementEditable(activeDoc)) {
      try {
        activeDoc.blur();
      } catch (_) {}
    }
    const activeShadow = shadowRoot?.activeElement;
    if (activeShadow && !isElementEditable(activeShadow)) {
      try {
        activeShadow.blur();
      } catch (_) {}
    }
  }

  // --- Drag & Left-Edge Resize setup for panel / fullscreen modules ---
  function setupSurfaceDragAndResize(key, panelEl, headerEl, resizeHandleEl) {
    if (!panelEl || !headerEl) return;

    headerEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('button')) return;

      e.preventDefault();
      e.stopPropagation();
      blurNonEditableFocus();

      const startX = e.clientX;
      const startY = e.clientY;
      const rect = panelEl.getBoundingClientRect();
      const origLeft = state.layouts[key].left ?? rect.left;
      const origTop = state.layouts[key].top ?? rect.top;

      state.isDragging = true;
      panelEl.classList.add('is-interacting');
      try {
        headerEl.setPointerCapture(e.pointerId);
      } catch (_) {}

      function onMove(ev) {
        if (!state.isDragging) return;
        ev.preventDefault();
        state.layouts[key].left = origLeft + (ev.clientX - startX);
        state.layouts[key].top = origTop + (ev.clientY - startY);
        state.layouts[key].customized = true;
        applySurfaceLayout(key);
      }

      function onEnd(ev) {
        if (!state.isDragging) return;
        state.isDragging = false;
        panelEl.classList.remove('is-interacting');
        try {
          headerEl.releasePointerCapture(ev.pointerId);
        } catch (_) {}
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onEnd, true);
        window.removeEventListener('pointercancel', onEnd, true);
        savePanelLayout();
      }

      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onEnd, true);
      window.addEventListener('pointercancel', onEnd, true);
    });

    headerEl.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      e.preventDefault();
      e.stopPropagation();
      resetSurfaceLayout(key);
    });

    if (resizeHandleEl) {
      resizeHandleEl.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;

        e.preventDefault();
        e.stopPropagation();
        blurNonEditableFocus();

        const startX = e.clientX;
        const origWidth = state.layouts[key].width || DEFAULT_WIDTHS[key];
        const rect = panelEl.getBoundingClientRect();
        const origLeft = state.layouts[key].left ?? rect.left;
        const rightEdge = origLeft + origWidth;

        state.isResizing = true;
        panelEl.classList.add('is-interacting', 'is-resizing');
        try {
          resizeHandleEl.setPointerCapture(e.pointerId);
        } catch (_) {}

        function onMove(ev) {
          if (!state.isResizing) return;
          ev.preventDefault();
          const dx = ev.clientX - startX;
          const maxPossibleWidth = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, rightEdge - EDGE_MARGIN));
          const nextWidth = clamp(origWidth - dx, MIN_WIDTH, maxPossibleWidth);
          state.layouts[key].width = nextWidth;
          state.layouts[key].left = rightEdge - nextWidth;
          state.layouts[key].customized = true;
          applySurfaceLayout(key);
        }

        function onEnd(ev) {
          if (!state.isResizing) return;
          state.isResizing = false;
          panelEl.classList.remove('is-interacting', 'is-resizing');
          try {
            resizeHandleEl.releasePointerCapture(ev.pointerId);
          } catch (_) {}
          window.removeEventListener('pointermove', onMove, true);
          window.removeEventListener('pointerup', onEnd, true);
          window.removeEventListener('pointercancel', onEnd, true);
          savePanelLayout();
          syncSurfaceGlass(key, true);
        }

        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onEnd, true);
        window.addEventListener('pointercancel', onEnd, true);
      });
    }
  }

  // --- Draggable Unified Floating Orb Interaction ---
  function setupOrbInteraction() {
    if (!orbEl) return;

    orbEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      blurNonEditableFocus();

      const startX = e.clientX;
      const startY = e.clientY;
      const rect = orbEl.getBoundingClientRect();
      const origLeft = state.layouts.orb.left ?? rect.left;
      const origTop = state.layouts.orb.top ?? rect.top;
      let moved = false;

      state.isDragging = true;
      orbEl.classList.add('is-dragging');
      try {
        orbEl.setPointerCapture(e.pointerId);
      } catch (_) {}

      function onMove(ev) {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.hypot(dx, dy) > 5) {
          moved = true;
        }
        if (moved) {
          ev.preventDefault();
          state.layouts.orb.left = origLeft + dx;
          state.layouts.orb.top = origTop + dy;
          state.layouts.orb.customized = true;
          applySurfaceLayout('orb');
        }
      }

      function onEnd(ev) {
        state.isDragging = false;
        orbEl.classList.remove('is-dragging');
        try {
          orbEl.releasePointerCapture(ev.pointerId);
        } catch (_) {}
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onEnd, true);
        window.removeEventListener('pointercancel', onEnd, true);

        if (moved) {
          savePanelLayout();
        } else {
          handleOrbClick();
        }
      }

      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onEnd, true);
      window.addEventListener('pointercancel', onEnd, true);
    });
  }

  function handleOrbClick() {
    if (state.activeView === 'hidden') {
      // Restore panel/module (fullscreen -> subtitles module; windowed -> last visible view or subtitles)
      const target = state.isFullscreen ? 'subtitles' : state.lastVisibleView || 'subtitles';
      setActiveView(target, { pauseVideo: false });
      return;
    }
    if (state.footerMinimized) {
      state.footerMinimized = false;
      syncModeAndVisibility();
    }
  }

  function mountUI() {
    if (hostEl && shadowRoot) {
      syncHostMountTarget();
      return;
    }

    hostEl = document.createElement('div');
    hostEl.id = HOST_ID;
    hostEl.style.cssText =
      'position:fixed;inset:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    shadowRoot = hostEl.attachShadow({ mode: 'open' });

    // Airtight input isolation inside Shadow DOM
    function stopPanelEditableBubble(e) {
      if (isPanelEditableEvent(e)) {
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    }
    for (const evtType of ['keydown', 'keyup', 'keypress']) {
      shadowRoot.addEventListener(evtType, stopPanelEditableBubble, false);
      hostEl.addEventListener(evtType, stopPanelEditableBubble, false);
    }

    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = chrome.runtime.getURL('src/panel.css');
    shadowRoot.appendChild(link);

    // =========================================================================
    // 1. Build Shared Live Content Components (reparented between Windowed & Fullscreen)
    // =========================================================================
    controlsEl = document.createElement('div');
    controlsEl.className = 'ytlh-controls';
    controlsEl.dataset.role = 'controls';
    controlsEl.innerHTML = `
      <div class="ytlh-ctrl-group">
        <button type="button" class="ytlh-ctrl-btn" data-role="prev" title="上一句 (←)">← 上句</button>
        <button type="button" class="ytlh-ctrl-btn" data-role="replay" title="重播当前句 (R / Enter)">↻ 重播</button>
        <button type="button" class="ytlh-ctrl-btn" data-role="next" title="下一句 (→)">下句 →</button>
      </div>
      <div class="ytlh-ctrl-group">
        <button type="button" class="ytlh-ctrl-btn is-on" data-role="mode" title="切换逐句暂停 / 连续播放 (S)">逐句暂停</button>
        <button type="button" class="ytlh-ctrl-btn" data-role="blind" title="显示 / 隐藏字幕盲听 (V)">盲听</button>
        <button type="button" class="ytlh-ctrl-btn" data-role="bilingual" title="切换双语字幕：仅英文 / 悬停中文 / 常显双语 (Z)">双语</button>
      </div>
    `;
    btnPrevEl = controlsEl.querySelector('[data-role="prev"]');
    btnReplayEl = controlsEl.querySelector('[data-role="replay"]');
    btnNextEl = controlsEl.querySelector('[data-role="next"]');
    btnModeEl = controlsEl.querySelector('[data-role="mode"]');
    btnBlindEl = controlsEl.querySelector('[data-role="blind"]');
    btnBilingualEl = controlsEl.querySelector('[data-role="bilingual"]');

    btnPrevEl.addEventListener('click', (e) => { e.currentTarget.blur(); stepSentence(-1); });
    btnReplayEl.addEventListener('click', (e) => { e.currentTarget.blur(); replayCurrentSentence(); });
    btnNextEl.addEventListener('click', (e) => { e.currentTarget.blur(); stepSentence(1); });
    btnModeEl.addEventListener('click', (e) => { e.currentTarget.blur(); togglePauseMode(); });
    btnBlindEl.addEventListener('click', (e) => { e.currentTarget.blur(); toggleBlindMode(); });
    btnBilingualEl.addEventListener('click', (e) => { e.currentTarget.blur(); cycleBilingualMode(); });

    bannerEl = document.createElement('div');
    bannerEl.className = 'ytlh-banner ytlh-hidden';
    bannerEl.dataset.role = 'banner';

    subBodyEl = document.createElement('main');
    subBodyEl.className = 'ytlh-body';
    subBodyEl.dataset.role = 'sub-body';
    subBodyEl.addEventListener(
      'wheel',
      (e) => {
        if (state.isDragging || state.isResizing) {
          e.preventDefault();
          return;
        }
        state.manualScrollUntil = Date.now() + 4000;
      },
      { passive: false }
    );
    subBodyEl.addEventListener(
      'touchmove',
      () => {
        if (state.isDragging || state.isResizing) return;
        state.manualScrollUntil = Date.now() + 4000;
      },
      { passive: true }
    );

    // Inline detect drawer wrapper (used in windowed mode) + shared detectBodyEl
    detectDrawerEl = document.createElement('section');
    detectDrawerEl.className = 'ytlh-detect-drawer ytlh-hidden';
    detectDrawerEl.dataset.role = 'detect-drawer';
    detectDrawerEl.innerHTML = `
      <div class="ytlh-detect-drawer-header">
        <div class="ytlh-detect-drawer-title">
          <span data-role="drawer-detect-title">短语检测</span>
          <span class="ytlh-badge" data-role="drawer-detect-count">0 条</span>
        </div>
        <div class="ytlh-header-actions">
          <button type="button" class="ytlh-icon-btn" data-role="drawer-detect-rescan" title="重新检测当前句">↻</button>
          <button type="button" class="ytlh-icon-btn" data-role="drawer-detect-close" title="关闭短语检测 (B / Esc)">✕</button>
        </div>
      </div>
    `;
    detectDrawerTitleEl = detectDrawerEl.querySelector('[data-role="drawer-detect-title"]');
    detectDrawerCountEl = detectDrawerEl.querySelector('[data-role="drawer-detect-count"]');
    detectDrawerEl.querySelector('[data-role="drawer-detect-rescan"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      runPhraseDetectForCurrentSentence(false);
    });
    detectDrawerEl.querySelector('[data-role="drawer-detect-close"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      closePhraseDetectView();
    });

    detectBodyEl = document.createElement('div');
    detectBodyEl.className = 'ytlh-detect-body';
    detectBodyEl.dataset.role = 'detect-body';

    // Shared Vocab toolbar & body
    vocabToolbarEl = document.createElement('div');
    vocabToolbarEl.className = 'ytlh-vocab-toolbar';
    vocabToolbarEl.dataset.role = 'vocab-toolbar';
    vocabToolbarEl.innerHTML = `
      <div class="ytlh-vocab-toolbar-row">
        <input type="text" class="ytlh-input" data-role="vocab-search" placeholder="搜索词条、中文释义或例句..." />
      </div>
      <div class="ytlh-vocab-toolbar-row">
        <button type="button" class="ytlh-primary-btn" data-role="start-review">开始复习</button>
        <button type="button" class="ytlh-ctrl-btn" data-role="import-json" title="从 JSON 文件导入并合并生词（保留已有进度）">导入 JSON</button>
        <button type="button" class="ytlh-ctrl-btn" data-role="export-json">导出 JSON</button>
        <button type="button" class="ytlh-ctrl-btn" data-role="export-csv">导出 CSV</button>
        <span class="ytlh-progress-pill" data-role="daily-progress-pill">今日 0/0</span>
        <input type="file" accept=".json,application/json" data-role="import-json-file" style="display:none;" />
      </div>
    `;
    vocabSearchInputEl = vocabToolbarEl.querySelector('[data-role="vocab-search"]');
    dailyProgressPillEl = vocabToolbarEl.querySelector('[data-role="daily-progress-pill"]');
    const importJsonFileEl = vocabToolbarEl.querySelector('[data-role="import-json-file"]');

    vocabSearchInputEl.addEventListener('input', (e) => {
      state.vocabSearch = e.target.value || '';
      renderVocabView();
    });
    vocabToolbarEl.querySelector('[data-role="start-review"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      setActiveView('review', { pauseVideo: true });
    });
    vocabToolbarEl.querySelector('[data-role="import-json"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      importJsonFileEl.value = '';
      importJsonFileEl.click();
    });
    importJsonFileEl.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const res = VocabStore.mergeImportedList(state.vocabList, text);
        if (!res.ok) {
          showToast(res.message || '导入失败：文件格式无效', true);
          return;
        }
        state.vocabList = res.list;
        state.reviewSession = null;
        await VocabStore.saveAll(state.vocabList);
        updateVocabBadges();
        updateDailyProgressUI();
        refreshSavedWordMarks();
        renderVocabView();
        const { added, merged, skipped } = res.stats;
        showToast(`导入完成：新增 ${added} 条，合并 ${merged} 条，跳过 ${skipped} 条`, false);
      } catch (err) {
        showToast(`读取文件失败：${err.message || '未知错误'}`, true);
      } finally {
        importJsonFileEl.value = '';
      }
    });
    vocabToolbarEl.querySelector('[data-role="export-json"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      if (state.vocabList.length === 0) {
        showToast('生词本为空，暂无可导出内容', true);
        return;
      }
      const jsonStr = VocabStore.exportToJson(state.vocabList);
      VocabStore.triggerDownload(jsonStr, `yt-vocab-${VocabStore.formatDateYmd()}.json`, 'application/json;charset=utf-8;');
      showToast(`已导出 ${state.vocabList.length} 条生词 (JSON)`, false);
    });
    vocabToolbarEl.querySelector('[data-role="export-csv"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      if (state.vocabList.length === 0) {
        showToast('生词本为空，暂无可导出内容', true);
        return;
      }
      const csvStr = VocabStore.exportToCsv(state.vocabList);
      VocabStore.triggerDownload(csvStr, `yt-vocab-${VocabStore.formatDateYmd()}.csv`, 'text/csv;charset=utf-8;');
      showToast(`已导出 ${state.vocabList.length} 条生词 (CSV)`, false);
    });

    vocabBodyEl = document.createElement('main');
    vocabBodyEl.className = 'ytlh-body';
    vocabBodyEl.dataset.role = 'vocab-body';

    // Shared Review body
    reviewBodyEl = document.createElement('main');
    reviewBodyEl.className = 'ytlh-body';
    reviewBodyEl.dataset.role = 'review-body';

    // Shared Collapsible Shortcut Legend Footer (with right-end minimize button -> collapses into single orb)
    footerEl = document.createElement('footer');
    footerEl.className = 'ytlh-footer';
    footerEl.dataset.role = 'footer';
    footerEl.innerHTML = `
      <div class="ytlh-footer-top">
        <span data-role="footer-left">逐句暂停</span>
        <div class="ytlh-footer-top-right">
          <span data-role="footer-right">0 / 0</span>
        </div>
      </div>
      <div class="ytlh-footer-bottom">
        <div class="ytlh-shortcuts">
          <span><kbd class="ytlh-kbd">Tab</kbd>切模块</span>
          <span><kbd class="ytlh-kbd">B</kbd>测短语</span>
          <span><kbd class="ytlh-kbd">H</kbd>隐显</span>
          <span><kbd class="ytlh-kbd">Space</kbd>播停</span>
          <span><kbd class="ytlh-kbd">R</kbd>重播</span>
          <span><kbd class="ytlh-kbd">←</kbd><kbd class="ytlh-kbd">→</kbd>切句</span>
          <span><kbd class="ytlh-kbd">S</kbd>逐句</span>
          <span><kbd class="ytlh-kbd">V</kbd>盲听</span>
          <span><kbd class="ytlh-kbd">Z</kbd>双语</span>
        </div>
        <button type="button" class="ytlh-footer-min-btn" data-role="minimize-footer" title="最小化快捷键说明栏">−</button>
      </div>
    `;
    footerLeftEl = footerEl.querySelector('[data-role="footer-left"]');
    footerRightEl = footerEl.querySelector('[data-role="footer-right"]');
    footerEl.querySelector('[data-role="minimize-footer"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      state.footerMinimized = true;
      syncModeAndVisibility();
    });

    // =========================================================================
    // 2. Windowed Mode Single Panel Shell (字幕 / 生词本 / 复习)
    // =========================================================================
    windowedPanelEl = document.createElement('aside');
    windowedPanelEl.className = 'ytlh-panel ytlh-windowed-panel ytlh-hidden';
    windowedPanelEl.dataset.role = 'windowed-panel';
    windowedPanelEl.innerHTML = `
      <div class="ytlh-resize-handle" data-role="resize-handle" title="拖拽左边缘调整宽度"></div>
      <header class="ytlh-header" data-role="header" title="按住拖动移动位置，双击复位">
        <div class="ytlh-title-group">
          <div class="ytlh-title-row">
            <span class="ytlh-drag-grip" aria-hidden="true">⋮⋮</span>
            <h2 class="ytlh-title">英语精听</h2>
            <span class="ytlh-badge" data-role="win-badge">准备中</span>
          </div>
          <div class="ytlh-meta" data-role="win-meta">点单词或划短语收藏 · Tab 循环切模块</div>
        </div>
        <div class="ytlh-header-actions">
          <button type="button" class="ytlh-icon-btn ytlh-ai-header-btn" data-role="ai-settings-btn" title="AI 增强设置（可选 BYOK，默认关闭纯离线）">AI</button>
          <button type="button" class="ytlh-icon-btn" data-role="win-reload" title="重新加载字幕">↻</button>
          <button type="button" class="ytlh-icon-btn" data-role="win-minimize" title="最小化为悬浮小球 (H)">−</button>
        </div>
      </header>
      <nav class="ytlh-tabs" data-role="tabs">
        <button type="button" class="ytlh-tab-btn is-active" data-tab="subtitles">字幕</button>
        <button type="button" class="ytlh-tab-btn" data-tab="vocab">生词本 (0)</button>
        <button type="button" class="ytlh-tab-btn" data-tab="review">复习</button>
      </nav>
      <div data-role="win-slot" style="display:flex;flex-direction:column;flex:1;min-height:0;"></div>
    `;
    winBadgeEl = windowedPanelEl.querySelector('[data-role="win-badge"]');
    winMetaEl = windowedPanelEl.querySelector('[data-role="win-meta"]');
    winReloadBtnEl = windowedPanelEl.querySelector('[data-role="win-reload"]');
    tabSubtitlesEl = windowedPanelEl.querySelector('[data-tab="subtitles"]');
    tabVocabEl = windowedPanelEl.querySelector('[data-tab="vocab"]');
    tabReviewEl = windowedPanelEl.querySelector('[data-tab="review"]');
    winSlotEl = windowedPanelEl.querySelector('[data-role="win-slot"]');

    winReloadBtnEl.addEventListener('click', (e) => {
      e.currentTarget.blur();
      if (state.videoId) {
        state.interceptedCache.delete(state.videoId);
        if (state.activeView !== 'subtitles' && state.activeView !== 'detect') {
          setActiveView('subtitles', { pauseVideo: false });
        }
        requestSubtitlesForCurrentVideo();
      }
    });
    windowedPanelEl.querySelector('[data-role="win-minimize"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      hideToOrb();
    });
    tabSubtitlesEl.addEventListener('click', (e) => {
      e.currentTarget.blur();
      setActiveView('subtitles', { pauseVideo: false });
    });
    tabVocabEl.addEventListener('click', (e) => {
      e.currentTarget.blur();
      setActiveView('vocab', { pauseVideo: false });
    });
    tabReviewEl.addEventListener('click', (e) => {
      e.currentTarget.blur();
      setActiveView('review', { pauseVideo: true });
    });

    setupSurfaceDragAndResize(
      'windowed',
      windowedPanelEl,
      windowedPanelEl.querySelector('[data-role="header"]'),
      windowedPanelEl.querySelector('[data-role="resize-handle"]')
    );

    // =========================================================================
    // 3. Fullscreen Mode 4 Independent Floating Module Shells (only 1 visible at a time)
    // =========================================================================
    // 3a. Fullscreen Subtitles
    const fsSub = document.createElement('aside');
    fsSub.className = 'ytlh-panel ytlh-module-subtitles ytlh-hidden';
    fsSub.dataset.fsModule = 'subtitles';
    fsSub.innerHTML = `
      <div class="ytlh-resize-handle" data-role="resize-handle" title="拖拽左边缘调整宽度"></div>
      <header class="ytlh-header" data-role="header" title="按住拖动移动位置，双击复位">
        <div class="ytlh-title-group">
          <div class="ytlh-title-row">
            <span class="ytlh-drag-grip" aria-hidden="true">⋮⋮</span>
            <h2 class="ytlh-title">字幕列表</h2>
            <span class="ytlh-key-hint" title="Tab 切换模块">Tab</span>
            <span class="ytlh-badge" data-role="fs-sub-badge">准备中</span>
          </div>
          <div class="ytlh-meta" data-role="fs-sub-meta">全屏悬浮模式 · Tab 切模块 · B 测短语</div>
        </div>
        <div class="ytlh-header-actions">
          <button type="button" class="ytlh-icon-btn ytlh-ai-header-btn" data-role="ai-settings-btn" title="AI 增强设置（可选 BYOK）">AI</button>
          <button type="button" class="ytlh-icon-btn" data-role="fs-sub-reload" title="重新加载字幕">↻</button>
          <button type="button" class="ytlh-icon-btn" data-role="fs-minimize" title="最小化为悬浮小球 (H)">−</button>
        </div>
      </header>
      <div data-role="fs-slot" style="display:flex;flex-direction:column;flex:1;min-height:0;"></div>
    `;
    fsModuleEls.subtitles = fsSub;
    fsSlotEls.subtitles = fsSub.querySelector('[data-role="fs-slot"]');
    fsSubBadgeEl = fsSub.querySelector('[data-role="fs-sub-badge"]');
    fsSubMetaEl = fsSub.querySelector('[data-role="fs-sub-meta"]');
    fsSub.querySelector('[data-role="fs-sub-reload"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      if (state.videoId) {
        state.interceptedCache.delete(state.videoId);
        requestSubtitlesForCurrentVideo();
      }
    });
    fsSub.querySelector('[data-role="fs-minimize"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      hideToOrb();
    });
    setupSurfaceDragAndResize('fs_subtitles', fsSub, fsSub.querySelector('[data-role="header"]'), fsSub.querySelector('[data-role="resize-handle"]'));

    // 3b. Fullscreen Phrase Detect
    const fsDet = document.createElement('aside');
    fsDet.className = 'ytlh-panel ytlh-module-detect ytlh-hidden';
    fsDet.dataset.fsModule = 'detect';
    fsDet.innerHTML = `
      <header class="ytlh-header" data-role="header" title="按住拖动移动位置，双击复位">
        <div class="ytlh-title-group">
          <div class="ytlh-title-row">
            <span class="ytlh-drag-grip" aria-hidden="true">⋮⋮</span>
            <h2 class="ytlh-title" data-role="fs-detect-title">短语检测</h2>
            <span class="ytlh-key-hint" title="B 开关 / Tab 切模块">B</span>
            <span class="ytlh-badge" data-role="fs-detect-count">待检测</span>
          </div>
        </div>
        <div class="ytlh-header-actions">
          <button type="button" class="ytlh-icon-btn ytlh-ai-header-btn" data-role="ai-settings-btn" title="AI 增强设置（可选 BYOK）">AI</button>
          <button type="button" class="ytlh-icon-btn" data-role="fs-detect-rescan" title="重新检测当前句">↻</button>
          <button type="button" class="ytlh-icon-btn" data-role="fs-detect-close" title="关闭短语检测 (B / Esc)">✕</button>
        </div>
      </header>
      <div data-role="fs-slot" style="display:flex;flex-direction:column;flex:1;min-height:0;"></div>
    `;
    fsModuleEls.detect = fsDet;
    fsSlotEls.detect = fsDet.querySelector('[data-role="fs-slot"]');
    fsDetectTitleEl = fsDet.querySelector('[data-role="fs-detect-title"]');
    fsDetectCountEl = fsDet.querySelector('[data-role="fs-detect-count"]');
    fsDet.querySelector('[data-role="fs-detect-rescan"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      runPhraseDetectForCurrentSentence(false);
    });
    fsDet.querySelector('[data-role="fs-detect-close"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      closePhraseDetectView();
    });
    setupSurfaceDragAndResize('fs_detect', fsDet, fsDet.querySelector('[data-role="header"]'), null);

    // 3c. Fullscreen Vocab
    const fsVoc = document.createElement('aside');
    fsVoc.className = 'ytlh-panel ytlh-module-vocab ytlh-hidden';
    fsVoc.dataset.fsModule = 'vocab';
    fsVoc.innerHTML = `
      <div class="ytlh-resize-handle" data-role="resize-handle" title="拖拽左边缘调整宽度"></div>
      <header class="ytlh-header" data-role="header" title="按住拖动移动位置，双击复位">
        <div class="ytlh-title-group">
          <div class="ytlh-title-row">
            <span class="ytlh-drag-grip" aria-hidden="true">⋮⋮</span>
            <h2 class="ytlh-title">生词本</h2>
            <span class="ytlh-key-hint" title="Tab 切换模块">Tab</span>
            <span class="ytlh-badge" data-role="fs-vocab-count">0 条</span>
          </div>
          <div class="ytlh-meta">本地离线存储 · 支持搜索、编辑与导出</div>
        </div>
        <div class="ytlh-header-actions">
          <button type="button" class="ytlh-icon-btn" data-role="fs-minimize" title="最小化为悬浮小球 (H)">−</button>
        </div>
      </header>
      <div data-role="fs-slot" style="display:flex;flex-direction:column;flex:1;min-height:0;"></div>
    `;
    fsModuleEls.vocab = fsVoc;
    fsSlotEls.vocab = fsVoc.querySelector('[data-role="fs-slot"]');
    fsVocabCountEl = fsVoc.querySelector('[data-role="fs-vocab-count"]');
    fsVoc.querySelector('[data-role="fs-minimize"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      hideToOrb();
    });
    setupSurfaceDragAndResize('fs_vocab', fsVoc, fsVoc.querySelector('[data-role="header"]'), fsVoc.querySelector('[data-role="resize-handle"]'));

    // 3d. Fullscreen Review
    const fsRev = document.createElement('aside');
    fsRev.className = 'ytlh-panel ytlh-module-review ytlh-hidden';
    fsRev.dataset.fsModule = 'review';
    fsRev.innerHTML = `
      <div class="ytlh-resize-handle" data-role="resize-handle" title="拖拽左边缘调整宽度"></div>
      <header class="ytlh-header" data-role="header" title="按住拖动移动位置，双击复位">
        <div class="ytlh-title-group">
          <div class="ytlh-title-row">
            <span class="ytlh-drag-grip" aria-hidden="true">⋮⋮</span>
            <h2 class="ytlh-title">三阶段复习</h2>
            <span class="ytlh-key-hint" title="Tab 切换模块">Tab</span>
            <span class="ytlh-badge">纯离线</span>
          </div>
          <div class="ytlh-meta">1. 选择题认义 · 2. 语境挖空 · 3. 自主造句</div>
        </div>
        <div class="ytlh-header-actions">
          <button type="button" class="ytlh-icon-btn ytlh-ai-header-btn" data-role="ai-settings-btn" title="AI 增强设置（可选 BYOK）">AI</button>
          <button type="button" class="ytlh-icon-btn" data-role="fs-minimize" title="最小化为悬浮小球 (H)">−</button>
        </div>
      </header>
      <div data-role="fs-slot" style="display:flex;flex-direction:column;flex:1;min-height:0;"></div>
    `;
    fsModuleEls.review = fsRev;
    fsSlotEls.review = fsRev.querySelector('[data-role="fs-slot"]');
    fsRev.querySelector('[data-role="fs-minimize"]').addEventListener('click', (e) => {
      e.currentTarget.blur();
      hideToOrb();
    });
    setupSurfaceDragAndResize('fs_review', fsRev, fsRev.querySelector('[data-role="header"]'), fsRev.querySelector('[data-role="resize-handle"]'));

    // =========================================================================
    // 4. Single Unified Circular Liquid Glass Floating Orb (Keyboard SVG Icon)
    // =========================================================================
    orbEl = document.createElement('button');
    orbEl.type = 'button';
    orbEl.className = 'ytlh-orb ytlh-hidden';
    orbEl.dataset.role = 'orb';
    orbEl.setAttribute('aria-label', '展开英语精听面板或快捷键说明栏');
    orbEl.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="2.5" y="5.5" width="19" height="13" rx="3"></rect>
        <path d="M6.5 9.5h.01M10 9.5h.01M13.5 9.5h.01M17 9.5h.01M6.5 12.5h.01M10 12.5h.01M13.5 12.5h.01M17 12.5h.01M8 15.5h8"></path>
      </svg>
      <span class="ytlh-orb-dot" aria-hidden="true"></span>
    `;
    setupOrbInteraction();

    // =========================================================================
    // 5. Global Overlays (Collect Card Modal + Toast)
    // =========================================================================
    cardBackdropEl = document.createElement('div');
    cardBackdropEl.className = 'ytlh-card-backdrop ytlh-hidden';
    cardBackdropEl.dataset.role = 'card-backdrop';
    cardBackdropEl.addEventListener('click', (e) => {
      if (e.target === cardBackdropEl) {
        if (state.aiSettingsOpen) {
          closeAiSettingsModal();
        } else {
          closeCollectCard(true);
        }
      }
    });

    toastEl = document.createElement('div');
    toastEl.className = 'ytlh-toast ytlh-hidden';
    toastEl.dataset.role = 'toast';

    shadowRoot.appendChild(windowedPanelEl);
    shadowRoot.appendChild(fsSub);
    shadowRoot.appendChild(fsDet);
    shadowRoot.appendChild(fsVoc);
    shadowRoot.appendChild(fsRev);
    shadowRoot.appendChild(orbEl);
    shadowRoot.appendChild(cardBackdropEl);
    shadowRoot.appendChild(toastEl);

    const aiHeaderBtns = shadowRoot.querySelectorAll('[data-role="ai-settings-btn"]');
    for (let i = 0; i < aiHeaderBtns.length; i++) {
      aiHeaderBtns[i].addEventListener('click', (e) => {
        e.currentTarget.blur();
        openAiSettingsModal();
      });
    }

    syncHostMountTarget();
    loadPanelLayout();
    loadBilingualMode();
    loadAiConfig();
    loadVocabList();
    updateControlsUI();
  }

  // --- Shared Container Reparenting & Visibility Sync ---
  function syncModeContainers() {
    if (!winSlotEl) return;
    if (!state.isFullscreen) {
      // Mount active tab content inside Windowed Single Panel
      if (state.activeView === 'subtitles' || state.activeView === 'detect') {
        if (controlsEl.parentNode !== winSlotEl) winSlotEl.appendChild(controlsEl);
        if (bannerEl.parentNode !== winSlotEl) winSlotEl.appendChild(bannerEl);
        if (subBodyEl.parentNode !== winSlotEl) winSlotEl.appendChild(subBodyEl);
        if (detectBodyEl.parentNode !== detectDrawerEl) detectDrawerEl.appendChild(detectBodyEl);
        if (detectDrawerEl.parentNode !== winSlotEl) winSlotEl.appendChild(detectDrawerEl);
        if (footerEl.parentNode !== winSlotEl) winSlotEl.appendChild(footerEl);

        controlsEl.classList.remove('ytlh-hidden');
        subBodyEl.classList.remove('ytlh-hidden');
        detectDrawerEl.classList.toggle('ytlh-hidden', state.activeView !== 'detect');
        footerEl.classList.toggle('ytlh-hidden', state.footerMinimized);
        vocabToolbarEl.classList.add('ytlh-hidden');
        vocabBodyEl.classList.add('ytlh-hidden');
        reviewBodyEl.classList.add('ytlh-hidden');
      } else if (state.activeView === 'vocab') {
        if (vocabToolbarEl.parentNode !== winSlotEl) winSlotEl.appendChild(vocabToolbarEl);
        if (vocabBodyEl.parentNode !== winSlotEl) winSlotEl.appendChild(vocabBodyEl);
        if (footerEl.parentNode !== winSlotEl) winSlotEl.appendChild(footerEl);

        vocabToolbarEl.classList.remove('ytlh-hidden');
        vocabBodyEl.classList.remove('ytlh-hidden');
        footerEl.classList.toggle('ytlh-hidden', state.footerMinimized);
        controlsEl.classList.add('ytlh-hidden');
        bannerEl.classList.add('ytlh-hidden');
        subBodyEl.classList.add('ytlh-hidden');
        detectDrawerEl.classList.add('ytlh-hidden');
        reviewBodyEl.classList.add('ytlh-hidden');
      } else if (state.activeView === 'review') {
        if (reviewBodyEl.parentNode !== winSlotEl) winSlotEl.appendChild(reviewBodyEl);
        if (footerEl.parentNode !== winSlotEl) winSlotEl.appendChild(footerEl);

        reviewBodyEl.classList.remove('ytlh-hidden');
        footerEl.classList.toggle('ytlh-hidden', state.footerMinimized);
        controlsEl.classList.add('ytlh-hidden');
        bannerEl.classList.add('ytlh-hidden');
        subBodyEl.classList.add('ytlh-hidden');
        detectDrawerEl.classList.add('ytlh-hidden');
        vocabToolbarEl.classList.add('ytlh-hidden');
        vocabBodyEl.classList.add('ytlh-hidden');
      }

      // Sync windowed iOS Segmented Control active tab state
      tabSubtitlesEl?.classList.toggle('is-active', state.activeView === 'subtitles' || state.activeView === 'detect');
      tabVocabEl?.classList.toggle('is-active', state.activeView === 'vocab');
      tabReviewEl?.classList.toggle('is-active', state.activeView === 'review');
    } else {
      // Mount each feature's live content inside its dedicated Fullscreen Floating Module
      if (controlsEl.parentNode !== fsSlotEls.subtitles) fsSlotEls.subtitles.appendChild(controlsEl);
      if (bannerEl.parentNode !== fsSlotEls.subtitles) fsSlotEls.subtitles.appendChild(bannerEl);
      if (subBodyEl.parentNode !== fsSlotEls.subtitles) fsSlotEls.subtitles.appendChild(subBodyEl);
      if (footerEl.parentNode !== fsSlotEls.subtitles) fsSlotEls.subtitles.appendChild(footerEl);

      controlsEl.classList.remove('ytlh-hidden');
      subBodyEl.classList.remove('ytlh-hidden');
      footerEl.classList.toggle('ytlh-hidden', state.footerMinimized);

      detectDrawerEl.classList.add('ytlh-hidden');
      if (detectBodyEl.parentNode !== fsSlotEls.detect) fsSlotEls.detect.appendChild(detectBodyEl);

      if (vocabToolbarEl.parentNode !== fsSlotEls.vocab) fsSlotEls.vocab.appendChild(vocabToolbarEl);
      if (vocabBodyEl.parentNode !== fsSlotEls.vocab) fsSlotEls.vocab.appendChild(vocabBodyEl);
      vocabToolbarEl.classList.remove('ytlh-hidden');
      vocabBodyEl.classList.remove('ytlh-hidden');

      if (reviewBodyEl.parentNode !== fsSlotEls.review) fsSlotEls.review.appendChild(reviewBodyEl);
      reviewBodyEl.classList.remove('ytlh-hidden');
    }
  }

  function syncModeAndVisibility() {
    syncHostMountTarget();
    syncModeContainers();

    if (!state.isWatchPage) {
      windowedPanelEl?.classList.add('ytlh-hidden');
      for (const m of FS_MODULES) fsModuleEls[m]?.classList.add('ytlh-hidden');
      orbEl?.classList.add('ytlh-hidden');
      closeCollectCard(false);
      stopSyncLoop();
      syncAllGlass(false);
      updateNativeCcVisibility();
      return;
    }

    const showWindowed = !state.isFullscreen && state.activeView !== 'hidden';
    windowedPanelEl?.classList.toggle('ytlh-hidden', !showWindowed);

    for (const m of FS_MODULES) {
      const showFsMod = state.isFullscreen && state.activeView === m;
      fsModuleEls[m]?.classList.toggle('ytlh-hidden', !showFsMod);
    }

    // Single Unified Floating Orb: visible when panel/modules are hidden OR shortcut bar is minimized (NEVER two orbs!)
    const showOrb = state.activeView === 'hidden' || state.footerMinimized;
    if (orbEl) {
      orbEl.classList.toggle('ytlh-hidden', !showOrb);
      orbEl.title =
        state.activeView === 'hidden'
          ? state.isFullscreen
            ? '点击恢复字幕模块（可拖动，按 Tab / H 也可恢复）'
            : '点击恢复英语精听面板（可拖动，按 Tab / H 也可恢复）'
          : '点击展开快捷键说明栏（可拖动）';
    }

    updateBannerUI();
    updateNativeCcVisibility();
    applyAllLayouts();
    window.requestAnimationFrame(() => {
      syncAllGlass(true);
    });
  }

  function ensureSubtitlesLoadingIfNeeded() {
    if (!state.isWatchPage || !state.videoId) return;
    if (state.statusType === 'ready' && state.sentences.length > 0) return;

    if (state.interceptedCache.has(state.videoId)) {
      applySubtitlePayload(state.interceptedCache.get(state.videoId));
      return;
    }

    if (!state.loading) {
      requestSubtitlesForCurrentVideo();
    }
  }

  function setActiveView(nextView, opts = {}) {
    if (!VIEW_CYCLE.includes(nextView)) return;
    const pauseVideo = Boolean(opts.pauseVideo);
    const prevView = state.activeView;

    if (prevView !== 'hidden') {
      state.lastVisibleView = prevView;
    }

    // Leaving detect -> clear phrase underlines and remember if detect auto-paused playback
    let shouldResumeFromDetect = false;
    if (prevView === 'detect' && nextView !== 'detect') {
      state.pendingDetectAfterLoad = false;
      clearPhraseDetectState();
      if (state.detectPausedVideo) {
        shouldResumeFromDetect = true;
        state.detectPausedVideo = false;
      }
    }

    // Leaving vocab -> exit inline edit
    if (prevView === 'vocab' && nextView !== 'vocab') {
      state.editingVocabId = null;
    }

    if (nextView === 'hidden') {
      closeCollectCard(false);
    }

    state.activeView = nextView;
    if (nextView !== 'hidden') {
      state.lastVisibleView = nextView;
    }

    // Resume playback if and only if entering detect was what paused the video
    if (shouldResumeFromDetect && !pauseVideo) {
      const video = ensureVideoListeners();
      if (video && video.paused) {
        state.internalPlayGuardUntil = Date.now() + 300;
        video.play().catch(() => {});
      }
    }

    // View-specific activation hooks (sentence-pause state is independent and NEVER reset on view switches)
    if (nextView === 'subtitles') {
      loadVocabList();
      updateControlsUI();
      ensureSubtitlesLoadingIfNeeded();
      if (state.statusType === 'ready' && state.sentences.length > 0) {
        ensureVideoListeners();
        syncTargetWithCurrentVideoTime({ preserveAutoPause: true });
        if (isSyncLoopNeeded()) startSyncLoop();
      } else {
        renderSubtitlesView();
      }
    } else if (nextView === 'detect') {
      if (prevView !== 'detect') {
        state.detectPausedVideo = false;
        if (opts.pauseVideo !== false) {
          const video = ensureVideoListeners();
          if (video && !video.paused) {
            video.pause();
            state.detectPausedVideo = true;
          }
        }
      }
      ensureSubtitlesLoadingIfNeeded();
      if (state.statusType === 'ready' && state.sentences.length > 0) {
        state.pendingDetectAfterLoad = false;
        runPhraseDetectForCurrentSentence(false);
        if (isSyncLoopNeeded()) {
          ensureVideoListeners();
          startSyncLoop();
        } else {
          stopSyncLoop();
        }
      } else {
        state.pendingDetectAfterLoad = true;
        renderDetectLoadingState('正在加载当前视频字幕并扫描短语...');
      }
    } else if (nextView === 'vocab') {
      if (!isSyncLoopNeeded()) stopSyncLoop();
      loadVocabList().then(() => {
        if (state.activeView === 'vocab') {
          renderVocabView();
        }
      });
    } else if (nextView === 'review') {
      if (!isSyncLoopNeeded()) stopSyncLoop();
      loadVocabList().then(() => {
        if (state.activeView === 'review') {
          initReviewSessionIfNeeded(pauseVideo);
        }
      });
    } else if (nextView === 'hidden') {
      // Keep pauseMode, pausedAtSentenceIndex, and targetSentenceIndex intact across minimize/restore!
      if (isSyncLoopNeeded()) {
        ensureVideoListeners();
        startSyncLoop();
      } else {
        stopSyncLoop();
      }
      updatePausedSentenceUI();
    }

    syncModeAndVisibility();
  }

  function cycleActiveView(delta) {
    const idx = VIEW_CYCLE.indexOf(state.activeView);
    const cur = idx >= 0 ? idx : 0;
    const nextIdx = (cur + delta + VIEW_CYCLE.length) % VIEW_CYCLE.length;
    const nextView = VIEW_CYCLE[nextIdx];
    setActiveView(nextView, { pauseVideo: nextView === 'detect' });
  }

  function togglePhraseDetectByB() {
    if (state.activeView === 'detect') {
      closePhraseDetectView();
    } else {
      state.prevViewBeforeB = state.activeView !== 'hidden' ? state.activeView : 'subtitles';
      setActiveView('detect', { pauseVideo: true });
    }
  }

  function closePhraseDetectView() {
    if (state.isFullscreen) {
      // In fullscreen mode, closing phrase detection enters orb-only hidden mode directly
      setActiveView('hidden', { pauseVideo: false });
      return;
    }
    const target =
      state.prevViewBeforeB && state.prevViewBeforeB !== 'detect' && state.prevViewBeforeB !== 'hidden'
        ? state.prevViewBeforeB
        : 'subtitles';
    setActiveView(target, { pauseVideo: false });
  }

  function hideToOrb() {
    if (state.activeView !== 'hidden') {
      state.lastVisibleView = state.activeView;
    }
    setActiveView('hidden', { pauseVideo: false });
  }

  function toggleHideAllByH() {
    if (state.activeView === 'hidden') {
      const target = state.isFullscreen ? 'subtitles' : state.lastVisibleView || 'subtitles';
      setActiveView(target, { pauseVideo: false });
    } else {
      hideToOrb();
    }
  }

  function updateControlsUI() {
    if (!btnModeEl || !btnBlindEl) return;

    const isSentenceMode = state.pauseMode === 'sentence';
    btnModeEl.textContent = isSentenceMode ? '逐句暂停' : '连续播放';
    btnModeEl.classList.toggle('is-on', isSentenceMode);

    btnBlindEl.textContent = state.subtitlesHidden ? '显示字幕' : '盲听';
    btnBlindEl.classList.toggle('is-blind-on', state.subtitlesHidden);

    if (btnBilingualEl) {
      let biLabel = '双语';
      if (state.zhStatus === 'loading' && state.bilingualMode !== 'off') {
        biLabel = '中文...';
      } else if (state.bilingualMode === 'peek') {
        biLabel = '悬停中文';
      } else if (state.bilingualMode === 'show') {
        biLabel = '常显双语';
      }
      btnBilingualEl.textContent = biLabel;
      btnBilingualEl.classList.toggle('is-bilingual-on', state.bilingualMode !== 'off');
      btnBilingualEl.title =
        state.zhStatus === 'ready' && state.zhSourceLabel
          ? `双语字幕（${state.zhSourceLabel}）· 按 Z 切换仅英文/悬停中文/常显双语`
          : state.zhStatusMessage || '切换双语字幕：仅英文 / 悬停中文 / 常显双语 (Z)';
    }

    if (listEl) {
      listEl.classList.toggle('is-blind', state.subtitlesHidden);
      listEl.classList.toggle('is-bilingual-peek', state.bilingualMode === 'peek');
      listEl.classList.toggle('is-bilingual-show', state.bilingualMode === 'show');
    }

    if (footerLeftEl) {
      const modeText = isSentenceMode ? '逐句暂停' : '连续播放';
      const blindText = state.subtitlesHidden ? ' · 盲听中' : '';
      const biText =
        state.bilingualMode === 'peek'
          ? ' · 悬停中文'
          : state.bilingualMode === 'show'
          ? ' · 双语'
          : '';
      footerLeftEl.textContent = `${modeText}${blindText}${biText}`;
    }

    updateBannerUI();
    updateNativeCcVisibility();
  }

  function updateBannerUI() {
    if (!bannerEl) return;

    const subVisible =
      state.isWatchPage &&
      (state.activeView === 'subtitles' || (!state.isFullscreen && state.activeView === 'detect'));
    if (!subVisible || state.statusType !== 'ready') {
      bannerEl.classList.add('ytlh-hidden');
      return;
    }

    if (state.pausedAtSentenceIndex >= 0 && state.pauseMode === 'sentence') {
      bannerEl.classList.remove('ytlh-hidden', 'is-blind');
      bannerEl.textContent = state.subtitlesHidden
        ? '本句已暂停（盲听中）· V 看字幕 · R 重播 · Space 下一句'
        : '本句已自动暂停 · R 重播本句 · Space / → 继续下句';
    } else if (state.subtitlesHidden) {
      bannerEl.classList.remove('ytlh-hidden');
      bannerEl.classList.add('is-blind');
      bannerEl.textContent = '盲听模式已开启 · 按 V 随时查看字幕';
    } else {
      bannerEl.classList.add('ytlh-hidden');
    }
  }

  function updatePausedSentenceUI() {
    for (let i = 0; i < itemElements.length; i++) {
      const el = itemElements[i];
      const isParked = i === state.pausedAtSentenceIndex && state.pauseMode === 'sentence';
      el.classList.toggle('is-paused-end', isParked);
    }
    updateBannerUI();
  }

  function resetSubtitleState() {
    clearSubtitleTimers();
    closeCollectCard(false);
    closeAiSettingsModal();
    clearPhraseDetectState();
    state.detectPausedVideo = false;
    state.subtitleRetryCount = 0;
    state.loading = false;
    state.sentences = [];
    state.trackLabel = '';
    state.statusType = 'idle';
    state.statusTitle = '';
    state.statusDesc = '';
    state.diagnostics = [];
    state.activeIndex = -1;
    state.selectedSentenceIndex = -1;
    state.targetSentenceIndex = -1;
    state.pausedAtSentenceIndex = -1;
    state.activeRequestId = '';
    state.zhTranslations = [];
    state.zhStatus = 'idle';
    state.zhStatusMessage = '';
    state.zhSourceLabel = '';
    state.activeZhRequestId = '';
    state.aiSentenceTranslations.clear();
    state.aiChunkSeq += 1;
    AI?.clearSessionCaches();
    itemElements = [];
    listEl = null;
    stopSyncLoop();
    renderSubtitlesView();
    updateControlsUI();
  }

  function syncTargetWithCurrentVideoTime(opts = {}) {
    const video = getVideoElement();
    if (!video || !Number.isFinite(video.currentTime) || state.sentences.length === 0) return;

    if (
      opts.preserveAutoPause &&
      state.pauseMode === 'sentence' &&
      state.pausedAtSentenceIndex >= 0 &&
      state.sentences[state.pausedAtSentenceIndex] &&
      video.paused
    ) {
      state.targetSentenceIndex = state.pausedAtSentenceIndex;
      setActiveIndex(state.pausedAtSentenceIndex, false);
      updatePausedSentenceUI();
      return;
    }

    state.pausedAtSentenceIndex = -1;
    state.selectedSentenceIndex = -1;
    const idx = findSentenceIndexByVideoTime(state.sentences, video.currentTime);
    state.targetSentenceIndex = idx;
    setActiveIndex(idx, false);
    updatePausedSentenceUI();
  }

  function reinitializeSubtitlesForCurrentVideo(opts = {}) {
    if (!state.isWatchPage || !state.videoId) return;
    const vid = state.videoId;
    const preserveCache = Boolean(opts.preserveCache);
    state.lastForceReinitAt = Date.now();
    if (!preserveCache) {
      state.interceptedCache.delete(vid);
      clearPageBridgeCache(vid);
    }
    resetSubtitleState();
    requestSubtitlesForCurrentVideo({
      forceRefresh: preserveCache ? false : opts.forceRefresh !== false,
      isRetry: false,
      reason: opts.reason || 'reinit'
    });
  }

  function scheduleSubtitleAutoRetry(reason, diagnostics) {
    if (!state.isWatchPage || !state.videoId) return false;
    if (state.adPlaying || isAdShowingInDom()) {
      renderAdWaitingState(diagnostics);
      return true;
    }
    if (state.subtitleRetryCount >= SUBTITLE_RETRY_MAX) {
      return false;
    }

    const vid = state.videoId;
    state.subtitleRetryCount += 1;
    const attemptNo = state.subtitleRetryCount;
    clearSubtitleTimers();

    state.loading = true;
    state.sentences = [];
    state.statusType = 'loading';
    state.statusTitle = `正在重试加载字幕（第 ${attemptNo}/${SUBTITLE_RETRY_MAX} 次）...`;
    state.statusDesc = '字幕获取暂未成功，2 秒后将清空旧缓存并重新获取字幕轨道。';
    state.diagnostics = diagnostics || [];
    renderSubtitlesView();
    if (state.activeView === 'detect') {
      state.pendingDetectAfterLoad = true;
      renderDetectLoadingState(`正在重试加载字幕（第 ${attemptNo}/${SUBTITLE_RETRY_MAX} 次）...`);
    }

    state.subtitleRetryTimer = setTimeout(() => {
      state.subtitleRetryTimer = null;
      if (!state.isWatchPage || state.videoId !== vid) return;
      if (state.statusType === 'ready' && state.sentences.length > 0) return;
      if (state.adPlaying || isAdShowingInDom()) {
        renderAdWaitingState(state.diagnostics);
        return;
      }
      requestSubtitlesForCurrentVideo({
        forceRefresh: true,
        isRetry: true,
        reason: `auto-retry-${attemptNo}:${reason || 'failed'}`
      });
    }, SUBTITLE_RETRY_DELAY_MS);

    return true;
  }

  function requestSubtitlesForCurrentVideo(opts = {}) {
    if (!state.videoId) return;
    const forceRefresh = Boolean(opts.forceRefresh);
    const isRetry = Boolean(opts.isRetry);

    if (state.subtitleRetryTimer) {
      clearTimeout(state.subtitleRetryTimer);
      state.subtitleRetryTimer = null;
    }
    if (!isRetry) {
      state.subtitleRetryCount = 0;
    }
    if (forceRefresh) {
      state.interceptedCache.delete(state.videoId);
    }

    if (state.adPlaying || isAdShowingInDom()) {
      state.adPlaying = true;
      renderAdWaitingState(state.diagnostics);
      return;
    }

    state.requestSeq += 1;
    const requestId = `req_${state.videoId}_${state.requestSeq}`;
    state.activeRequestId = requestId;
    state.loading = true;
    state.statusType = 'loading';
    state.statusTitle = isRetry
      ? `正在重试加载字幕（第 ${state.subtitleRetryCount}/${SUBTITLE_RETRY_MAX} 次）...`
      : '正在加载英文字幕...';
    state.statusDesc = isRetry
      ? '正在重新获取最新字幕轨道并拉取内容...'
      : '正在读取当前视频的字幕轨道并合并完整句子。';
    state.diagnostics = [];
    renderSubtitlesView();
    if (state.activeView === 'detect') {
      state.pendingDetectAfterLoad = true;
      renderDetectLoadingState(state.statusTitle);
    }

    window.postMessage(
      {
        source: MSG_SOURCE_CONTENT,
        type: 'REQUEST_SUBTITLES',
        payload: {
          requestId,
          videoId: state.videoId,
          forceRefresh
        }
      },
      '*'
    );
  }

  function applySubtitlePayload(payload) {
    try {
      const sentences = Parser.parseSubtitles(payload.body, payload.fmt);
      if (!sentences || sentences.length === 0) {
        if (scheduleSubtitleAutoRetry('EMPTY_PARSED', payload.diagnostics || [])) {
          return;
        }
        state.loading = false;
        state.sentences = [];
        state.statusType = 'empty';
        state.statusTitle = '该视频没有字幕';
        state.statusDesc = '字幕轨道返回内容为空，未能解析出有效句子。';
        state.diagnostics = payload.diagnostics || [];
        renderSubtitlesView();
        if (state.activeView === 'detect') {
          state.pendingDetectAfterLoad = false;
          renderDetectEmptyState('当前视频没有可用英文字幕');
        }
        return;
      }

      clearSubtitleTimers();
      state.subtitleRetryCount = 0;

      const kindText = payload.kind === 'asr' ? '自动字幕' : '人工字幕';
      const langText = (payload.lang || 'en').toUpperCase();
      const bodyLen = Number.isFinite(payload.bodyLength) ? payload.bodyLength : (payload.body?.length || 0);
      console.log(
        `[ListenLoop] 字幕解析成功: fmt=${payload.fmt || 'unknown'}, bodyLength=${bodyLen}, sentences=${sentences.length}, method=${payload.method || 'unknown'}`
      );
      state.loading = false;
      state.sentences = sentences;
      state.trackLabel = `${langText} · ${kindText}`;
      state.statusType = 'ready';
      state.diagnostics = [
        ...(payload.diagnostics || []),
        `解析完成: fmt=${payload.fmt || 'unknown'}, bodyLength=${bodyLen}, sentences=${sentences.length}`
      ];
      state.activeIndex = -1;
      state.targetSentenceIndex = -1;
      state.pausedAtSentenceIndex = -1;

      const video = ensureVideoListeners();
      if (video && Number.isFinite(video.duration) && video.duration > 0 && !state.adPlaying && !isAdShowingInDom()) {
        state.lastVideoDuration = video.duration;
      }

      renderSubtitlesView();
      updateControlsUI();

      if (isSubtitleSyncActive()) {
        ensureVideoListeners();
        syncTargetWithCurrentVideoTime();
        startSyncLoop();
      }

      if (state.activeView === 'detect' && (state.pendingDetectAfterLoad || !state.phraseDetect)) {
        state.pendingDetectAfterLoad = false;
        runPhraseDetectForCurrentSentence(false);
      }

      // Align cached Chinese subtitles if already captured, or lazy-fetch if bilingual mode is enabled
      if (state.zhInterceptedCache.has(state.videoId)) {
        applyChineseSubtitlePayload(state.zhInterceptedCache.get(state.videoId), { silent: true });
      } else if (state.bilingualMode !== 'off') {
        requestChineseSubtitlesForCurrentVideo();
      }
    } catch (err) {
      console.warn('[YouTube英语精听] 字幕解析失败:', err);
      state.loading = false;
      state.sentences = [];
      state.statusType = 'error';
      state.statusTitle = '字幕解析失败';
      state.statusDesc = err.message || '返回数据格式异常。';
      state.diagnostics = [...(payload.diagnostics || []), `Parser error: ${err.message}`];
      renderSubtitlesView();
      if (state.activeView === 'detect') {
        state.pendingDetectAfterLoad = false;
        renderDetectEmptyState('字幕解析失败，无法检测短语');
      }
    }
  }

  // --- Stage 3: Render clickable words & handle phrase drag selection ---
  function renderSentenceTokensHtml(text, savedTermsSet) {
    const wordRe = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;
    let html = '';
    let lastIndex = 0;
    let match;

    while ((match = wordRe.exec(text)) !== null) {
      if (match.index > lastIndex) {
        html += escapeHtml(text.slice(lastIndex, match.index));
      }
      const token = match[0];
      const norm = VocabStore.normalizeTerm(token);
      const savedClass = savedTermsSet.has(norm) ? ' is-saved' : '';
      html += `<span class="ytlh-word${savedClass}" data-word="${escapeHtml(token)}">${escapeHtml(token)}</span>`;
      lastIndex = match.index + token.length;
    }

    if (lastIndex < text.length) {
      html += escapeHtml(text.slice(lastIndex));
    }
    return html;
  }

  function getSelectionInsideElement(containerEl) {
    const selections = [];
    if (shadowRoot && typeof shadowRoot.getSelection === 'function') {
      selections.push(shadowRoot.getSelection());
    }
    selections.push(window.getSelection());

    for (const sel of selections) {
      if (!sel || sel.isCollapsed) continue;
      const text = sel.toString().trim().replace(/\s+/g, ' ');
      if (!text || !/[A-Za-z]/.test(text)) continue;
      const anchorIn = sel.anchorNode && containerEl.contains(sel.anchorNode);
      const focusIn = sel.focusNode && containerEl.contains(sel.focusNode);
      if (anchorIn && focusIn) {
        return { sel, text };
      }
    }
    return null;
  }

  function setSubtitleHeaderLabels(badgeText, metaText) {
    if (winBadgeEl) winBadgeEl.textContent = badgeText;
    if (winMetaEl) winMetaEl.textContent = metaText;
    if (fsSubBadgeEl) fsSubBadgeEl.textContent = badgeText;
    if (fsSubMetaEl) fsSubMetaEl.textContent = metaText;
  }

  function createZhSubtitleElement(zhText) {
    const zhEl = document.createElement('div');
    zhEl.className = 'ytlh-item-zh';
    zhEl.textContent = zhText;
    zhEl.title = '悬停或点击切换单句中文显示';
    zhEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (state.subtitlesHidden) return;
      if (state.bilingualMode === 'peek') {
        zhEl.classList.toggle('is-zh-revealed');
      }
    });
    return zhEl;
  }

  function applyTranslationsToRenderedRows() {
    if (!itemElements || itemElements.length === 0) return;
    for (let i = 0; i < itemElements.length; i++) {
      const row = itemElements[i];
      if (!row) continue;
      const zhText = state.zhTranslations[i] || '';
      let zhEl = row.querySelector('.ytlh-item-zh');
      if (zhText) {
        if (!zhEl) {
          zhEl = createZhSubtitleElement(zhText);
          row.appendChild(zhEl);
        } else if (zhEl.textContent !== zhText) {
          zhEl.textContent = zhText;
        }
      } else if (zhEl) {
        zhEl.remove();
      }
    }
    updateControlsUI();
  }

  function requestChineseSubtitlesForCurrentVideo() {
    if (!state.isWatchPage || !state.videoId || state.statusType !== 'ready' || state.sentences.length === 0) {
      return;
    }
    if (state.zhInterceptedCache.has(state.videoId)) {
      applyChineseSubtitlePayload(state.zhInterceptedCache.get(state.videoId), { silent: true });
      return;
    }
    if (state.zhStatus === 'loading') return;

    state.zhRequestSeq += 1;
    const requestId = `zh_${state.videoId}_${state.zhRequestSeq}`;
    state.activeZhRequestId = requestId;
    state.zhStatus = 'loading';
    state.zhStatusMessage = '正在获取中文字幕轨...';
    updateControlsUI();

    window.postMessage(
      {
        source: MSG_SOURCE_CONTENT,
        type: 'REQUEST_ZH_SUBTITLES',
        payload: {
          requestId,
          videoId: state.videoId
        }
      },
      '*'
    );
  }

  function applyChineseSubtitlePayload(payload, opts = {}) {
    if (!payload || !payload.body || state.sentences.length === 0) return false;
    try {
      const zhCues = Parser.parseRawCues(payload.body, payload.fmt);
      const aligned = Parser.alignBilingualSubtitles(state.sentences, zhCues);
      const nonEmptyCount = aligned.filter(Boolean).length;
      if (nonEmptyCount === 0) {
        state.zhStatus = 'empty';
        state.zhStatusMessage = '中文字幕解析为空';
        updateControlsUI();
        return false;
      }

      state.zhTranslations = aligned;
      state.zhStatus = 'ready';
      state.zhSourceLabel =
        payload.sourceType === 'auto-translate'
          ? '自动翻译'
          : String(payload.lang || 'ZH').toUpperCase();
      state.zhStatusMessage = `已对齐 ${nonEmptyCount}/${state.sentences.length} 句（${state.zhSourceLabel}）`;
      applyTranslationsToRenderedRows();

      if (!opts.silent) {
        if (state.bilingualMode === 'off') {
          showToast(`已捕获中文字幕（${state.zhSourceLabel}），按 Z 开启双语`, false);
        } else {
          showToast(`双语字幕已就绪（${state.zhSourceLabel}）`, false);
        }
      }
      return true;
    } catch (err) {
      console.warn('[ListenLoop] 中文字幕解析失败:', err);
      state.zhStatus = 'empty';
      state.zhStatusMessage = '中文字幕解析失败';
      updateControlsUI();
      return false;
    }
  }

  function cycleBilingualMode() {
    const idx = BILINGUAL_CYCLE.indexOf(state.bilingualMode);
    const next = BILINGUAL_CYCLE[(idx + 1) % BILINGUAL_CYCLE.length];
    state.bilingualMode = next;
    saveBilingualMode();
    updateControlsUI();

    if (next === 'off') {
      showToast('双语字幕：已关闭（仅英文）', false);
      return;
    }

    const modeTip = next === 'peek' ? '悬停/点击显示中文（防依赖）' : '常显英中双语';
    if (state.zhStatus === 'ready' && state.zhTranslations.some(Boolean)) {
      showToast(`双语字幕：${modeTip}`, false);
    } else if (state.statusType === 'ready') {
      showToast(`双语字幕：${modeTip} · 正在加载中文...`, false);
      requestChineseSubtitlesForCurrentVideo();
    } else {
      showToast(`双语字幕：${modeTip}`, false);
    }
  }

  function renderSubtitlesView() {
    if (!subBodyEl) return;

    if (state.statusType === 'ready') {
      setSubtitleHeaderLabels(
        state.trackLabel || 'EN',
        `共 ${state.sentences.length} 句 · 点词/划短语收藏 · 点时间戳跳转`
      );
      const currentDisplay = state.activeIndex >= 0 ? state.activeIndex + 1 : 0;
      if (footerRightEl) footerRightEl.textContent = `${currentDisplay} / ${state.sentences.length}`;

      const savedTermsSet = getSavedNormalizedTermsSet();
      listEl = document.createElement('div');
      listEl.className = 'ytlh-list';
      if (state.subtitlesHidden) {
        listEl.classList.add('is-blind');
      }
      if (state.bilingualMode === 'peek') {
        listEl.classList.add('is-bilingual-peek');
      } else if (state.bilingualMode === 'show') {
        listEl.classList.add('is-bilingual-show');
      }
      itemElements = [];

      const frag = document.createDocumentFragment();
      for (let i = 0; i < state.sentences.length; i++) {
        const s = state.sentences[i];
        const row = document.createElement('div');
        row.className = 'ytlh-item';
        if (i === state.activeIndex) row.classList.add('is-active');
        if (i === state.pausedAtSentenceIndex && state.pauseMode === 'sentence') {
          row.classList.add('is-paused-end');
        }
        row.dataset.index = String(i);

        const metaBar = document.createElement('div');
        metaBar.className = 'ytlh-item-meta';
        metaBar.title = '点击跳转到此句播放';
        const aiReadyForRow = isAiReady();
        const aiTransState = state.aiSentenceTranslations.get(i);
        const aiBtnLabel = aiTransState?.loading
          ? '译中...'
          : aiTransState?.translation && !aiTransState.collapsed
          ? '收起 AI 译'
          : 'AI 译';
        const aiBtnHtml = aiReadyForRow
          ? `<button type="button" class="ytlh-ai-inline-btn${aiTransState?.translation && !aiTransState.collapsed ? ' is-active' : ''}" data-role="ai-translate-btn" title="用 AI 结合上下文精译这一句">${aiBtnLabel}</button>`
          : '';
        metaBar.innerHTML = `
          <span class="ytlh-item-meta-left">
            <span>#${i + 1}</span>
            <span>▶ ${Parser.formatTimestamp(s.start)}</span>
          </span>
          ${aiBtnHtml}
        `;
        metaBar.addEventListener('click', (e) => {
          const aiBtn = e.target.closest('[data-role="ai-translate-btn"]');
          if (aiBtn) {
            e.stopPropagation();
            aiBtn.blur();
            handleAiTranslateSentence(i);
            return;
          }
          e.stopPropagation();
          jumpToSentence(i);
        });

        const textEl = document.createElement('div');
        textEl.className = 'ytlh-item-text';
        textEl.innerHTML = renderSentenceTokensHtml(s.text, savedTermsSet);

        textEl.addEventListener('mouseup', () => {
          if (state.subtitlesHidden || state.isDragging || state.isResizing) return;
          const hit = getSelectionInsideElement(textEl);
          if (hit && hit.text.length >= 2) {
            const cleanedPhrase = hit.text.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
            if (cleanedPhrase.length >= 2) {
              state.suppressNextWordClickUntil = Date.now() + 260;
              try {
                hit.sel.removeAllRanges();
              } catch (_) {}
              openCollectCard(cleanedPhrase, s);
            }
          }
        });

        textEl.addEventListener('click', (e) => {
          if (state.subtitlesHidden) {
            jumpToSentence(i);
            return;
          }
          if (Date.now() < state.suppressNextWordClickUntil) return;

          state.selectedSentenceIndex = i;

          const detectedSpan = e.target.closest('.ytlh-detected-phrase');
          if (
            detectedSpan &&
            state.phraseDetect &&
            state.phraseDetect.sentenceIndex === i
          ) {
            e.stopPropagation();
            const dIdx = Number(detectedSpan.dataset.detectIdx);
            if (Number.isFinite(dIdx) && state.phraseDetect.items[dIdx]) {
              state.phraseDetect.focusedIndex = dIdx;
              updatePhraseDetectFocusUI();
              openCollectCardFromDetected(dIdx);
              return;
            }
          }

          const wordSpan = e.target.closest('.ytlh-word');
          if (wordSpan) {
            e.stopPropagation();
            const word = wordSpan.dataset.word || wordSpan.textContent || '';
            openCollectCard(word, s);
          } else {
            jumpToSentence(i);
          }
        });

        row.addEventListener('click', (e) => {
          if (state.subtitlesHidden) {
            jumpToSentence(i);
            return;
          }
          if (e.target === row) {
            jumpToSentence(i);
          }
        });

        row.appendChild(metaBar);
        row.appendChild(textEl);
        if (state.zhTranslations[i]) {
          row.appendChild(createZhSubtitleElement(state.zhTranslations[i]));
        }
        const aiZhNode = createAiZhSubtitleElement(i);
        if (aiZhNode) {
          row.appendChild(aiZhNode);
        }
        itemElements.push(row);
        frag.appendChild(row);
      }

      listEl.appendChild(frag);
      subBodyEl.innerHTML = '';
      subBodyEl.appendChild(listEl);

      if (state.activeView === 'detect' && state.phraseDetect) {
        applyDetectedUnderlines(state.phraseDetect.sentenceIndex, false);
      }

      updateBannerUI();
      return;
    }

    itemElements = [];
    listEl = null;
    const badgeStr =
      state.statusType === 'loading'
        ? '加载中'
        : state.statusType === 'empty'
        ? '无字幕'
        : state.statusType === 'error'
        ? '加载异常'
        : '就绪';
    setSubtitleHeaderLabels(badgeStr, state.videoId ? `视频 ID: ${state.videoId}` : '等待视频页面');
    if (footerRightEl) footerRightEl.textContent = '0 / 0';
    updateBannerUI();

    const diagHtml =
      state.diagnostics && state.diagnostics.length > 0
        ? `<details class="ytlh-diag">
             <summary>查看排查信息（${state.diagnostics.length} 条）</summary>
             <pre>${escapeHtml(state.diagnostics.join('\n'))}</pre>
           </details>`
        : '';

    const retryHtml =
      state.statusType === 'error' || state.statusType === 'empty'
        ? `<div class="ytlh-status-actions">
             <button type="button" class="ytlh-primary-btn" data-role="retry-btn">重新尝试获取</button>
           </div>`
        : '';

    subBodyEl.innerHTML = `
      <div class="ytlh-status">
        <div class="ytlh-status-title">${escapeHtml(state.statusTitle || '正在准备字幕')}</div>
        <p class="ytlh-status-desc">${escapeHtml(state.statusDesc || '')}</p>
        ${retryHtml}
        ${diagHtml}
      </div>
    `;

    const retryBtn = subBodyEl.querySelector('[data-role="retry-btn"]');
    if (retryBtn) {
      retryBtn.addEventListener('click', (e) => {
        e.currentTarget.blur();
        if (state.videoId) {
          reinitializeSubtitlesForCurrentVideo({
            forceRefresh: true,
            reason: 'manual-retry'
          });
        }
      });
    }
  }

  // --- Phase 7: Optional Per-Sentence Contextual AI Translation ---
  function createAiZhSubtitleElement(sentenceIndex) {
    const entry = state.aiSentenceTranslations.get(sentenceIndex);
    if (!entry || entry.collapsed) return null;

    const el = document.createElement('div');
    el.className = 'ytlh-item-ai-zh';
    el.dataset.role = 'ai-zh';
    el.addEventListener('click', (e) => {
      e.stopPropagation();
    });

    if (entry.loading) {
      el.innerHTML = `<span class="ytlh-ai-mini-badge">AI</span><span class="ytlh-ai-zh-loading">正在结合上下文精译...</span>`;
      return el;
    }

    if (entry.error) {
      el.classList.add('is-error');
      el.innerHTML = `
        <span class="ytlh-ai-mini-badge">AI</span>
        <span class="ytlh-ai-zh-text">${escapeHtml(entry.error)}</span>
        <button type="button" class="ytlh-ai-retry-link" data-role="ai-zh-retry">重试</button>
      `;
      const retryBtn = el.querySelector('[data-role="ai-zh-retry"]');
      if (retryBtn) {
        retryBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          e.currentTarget.blur();
          handleAiTranslateSentence(sentenceIndex, true);
        });
      }
      return el;
    }

    const nuanceHtml = entry.nuance
      ? `<div class="ytlh-ai-zh-nuance">💡 ${escapeHtml(entry.nuance)}</div>`
      : '';
    el.innerHTML = `
      <div class="ytlh-ai-zh-main">
        <span class="ytlh-ai-mini-badge">AI 译</span>
        <span class="ytlh-ai-zh-text">${escapeHtml(entry.translation)}</span>
      </div>
      ${nuanceHtml}
    `;
    return el;
  }

  function updateSentenceAiTranslationDom(sentenceIndex) {
    const row = itemElements[sentenceIndex];
    if (!row) return;

    const entry = state.aiSentenceTranslations.get(sentenceIndex);
    const btn = row.querySelector('[data-role="ai-translate-btn"]');
    if (btn) {
      const showing = Boolean(entry?.translation && !entry.collapsed);
      btn.textContent = entry?.loading ? '译中...' : showing ? '收起 AI 译' : 'AI 译';
      btn.classList.toggle('is-active', showing);
      btn.disabled = Boolean(entry?.loading);
    }

    const oldNode = row.querySelector('[data-role="ai-zh"]');
    if (oldNode) oldNode.remove();

    const newNode = createAiZhSubtitleElement(sentenceIndex);
    if (newNode) {
      row.appendChild(newNode);
    }
  }

  async function handleAiTranslateSentence(sentenceIndex, forceRefresh = false) {
    const sentenceObj = state.sentences[sentenceIndex];
    if (!sentenceObj || !AI) return;

    if (!isAiReady()) {
      showToast('请先配置并启用 AI 增强', true);
      openAiSettingsModal();
      return;
    }

    const existing = state.aiSentenceTranslations.get(sentenceIndex);
    if (!forceRefresh && existing && existing.translation && !existing.loading) {
      existing.collapsed = !existing.collapsed;
      updateSentenceAiTranslationDom(sentenceIndex);
      return;
    }

    const videoIdAtStart = state.videoId;
    state.aiSentenceTranslations.set(sentenceIndex, {
      loading: true,
      translation: '',
      nuance: '',
      error: '',
      collapsed: false
    });
    updateSentenceAiTranslationDom(sentenceIndex);

    const prevText = sentenceIndex > 0 ? state.sentences[sentenceIndex - 1]?.text || '' : '';
    const nextText =
      sentenceIndex + 1 < state.sentences.length ? state.sentences[sentenceIndex + 1]?.text || '' : '';

    try {
      const res = await AI.translateSentence(sentenceObj.text, prevText, nextText, state.aiConfig, {
        force: forceRefresh
      });
      if (state.videoId !== videoIdAtStart || state.sentences[sentenceIndex] !== sentenceObj) {
        return;
      }
      state.aiSentenceTranslations.set(sentenceIndex, {
        loading: false,
        translation: res.translation,
        nuance: res.nuance || '',
        error: '',
        collapsed: false
      });
      updateSentenceAiTranslationDom(sentenceIndex);
    } catch (err) {
      if (state.videoId !== videoIdAtStart || state.sentences[sentenceIndex] !== sentenceObj) {
        return;
      }
      state.aiSentenceTranslations.set(sentenceIndex, {
        loading: false,
        translation: '',
        nuance: '',
        error: err?.message || 'AI 翻译失败',
        collapsed: false
      });
      updateSentenceAiTranslationDom(sentenceIndex);
    }
  }

  // --- Stage 3: Vocab Collect Modal Card ---
  function openCollectCard(rawTerm, sentenceObj, prefillMeaning) {
    if (!cardBackdropEl) return;
    if (state.aiSettingsOpen) {
      closeAiSettingsModal();
    }

    const initialTerm = String(rawTerm || '')
      .trim()
      .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
      .replace(/\s+/g, ' ');
    if (!initialTerm) return;

    const cleanPrefillMeaning = String(prefillMeaning || '').trim();

    const video = ensureVideoListeners();
    const wasPlaying = Boolean(video && !video.paused);
    if (wasPlaying) {
      video.pause();
    }

    const videoTitle = getCurrentVideoTitle() || `YouTube 视频 (${state.videoId})`;
    const timestampSec = Math.max(0, Math.floor(sentenceObj?.start || 0));
    const cleanSentence = Parser.cleanSubtitleText(sentenceObj?.text || '');

    state.collectCard = {
      sentenceObj,
      cleanSentence,
      videoTitle,
      timestampSec,
      wasPlaying,
      lookupSeq: 0,
      meaningManuallyEdited: Boolean(cleanPrefillMeaning),
      matchedLemma: '',
      matchedPhrase: ''
    };

    cardBackdropEl.innerHTML = `
      <div class="ytlh-card" role="dialog" aria-label="加入生词本">
        <div class="ytlh-card-header">
          <h3 class="ytlh-card-title">收藏到生词本</h3>
          <button type="button" class="ytlh-icon-btn" data-role="card-close" title="关闭 (Esc)">✕</button>
        </div>

        <div class="ytlh-field">
          <div class="ytlh-field-head">
            <label class="ytlh-field-label">词条 / 短语（保留原文，可编辑）</label>
            <button type="button" class="ytlh-lemma-pill ytlh-hidden" data-role="lemma-pill"></button>
          </div>
          <input type="text" class="ytlh-input" data-role="card-term" value="${escapeHtml(initialTerm)}" />
        </div>

        <div class="ytlh-match-box ytlh-hidden" data-role="match-box">
          <div class="ytlh-match-main">
            <div class="ytlh-match-phrase" data-role="match-phrase"></div>
            <div class="ytlh-match-meaning" data-role="match-meaning"></div>
          </div>
          <button type="button" class="ytlh-lemma-pill ytlh-hidden" data-role="use-full-phrase">改用完整短语</button>
        </div>

        <div class="ytlh-field">
          <label class="ytlh-field-label">中文释义 / 笔记（查离线词库自动填充，可修改或留空）</label>
          <input type="text" class="ytlh-input" data-role="card-meaning" placeholder="正在查询离线词库..." />
          <div class="ytlh-card-hint" data-role="card-hint"></div>
        </div>

        <div class="ytlh-card-warn ytlh-hidden" data-role="card-warn"></div>

        <div class="ytlh-card-context">
          <div class="ytlh-card-sentence">${escapeHtml(cleanSentence)}</div>
          <div class="ytlh-card-video" title="${escapeHtml(videoTitle)}">
            来源：${escapeHtml(videoTitle)} · ${Parser.formatTimestamp(timestampSec)}
          </div>
        </div>

        <div class="ytlh-card-footer">
          <button type="button" class="ytlh-secondary-btn" data-role="card-cancel">取消</button>
          <button type="button" class="ytlh-primary-btn" data-role="card-save">加入生词本</button>
        </div>
      </div>
    `;

    cardBackdropEl.classList.remove('ytlh-hidden');
    attachModalGlass(cardBackdropEl.querySelector('.ytlh-card'));

    const termInput = cardBackdropEl.querySelector('[data-role="card-term"]');
    const meaningInput = cardBackdropEl.querySelector('[data-role="card-meaning"]');
    const lemmaPill = cardBackdropEl.querySelector('[data-role="lemma-pill"]');
    const matchBox = cardBackdropEl.querySelector('[data-role="match-box"]');
    const matchPhraseEl = cardBackdropEl.querySelector('[data-role="match-phrase"]');
    const matchMeaningEl = cardBackdropEl.querySelector('[data-role="match-meaning"]');
    const useFullPhraseBtn = cardBackdropEl.querySelector('[data-role="use-full-phrase"]');
    const hintEl = cardBackdropEl.querySelector('[data-role="card-hint"]');
    const warnEl = cardBackdropEl.querySelector('[data-role="card-warn"]');
    const saveBtn = cardBackdropEl.querySelector('[data-role="card-save"]');

    function checkDuplicateBanner(termVal) {
      const norm = VocabStore.normalizeTerm(termVal);
      const exists = norm && state.vocabList.some((it) => VocabStore.normalizeTerm(it.term) === norm);
      if (exists) {
        warnEl.textContent = `「${termVal.trim()}」已存在于生词本中，不能重复收藏。`;
        warnEl.classList.remove('ytlh-hidden');
      } else {
        warnEl.classList.add('ytlh-hidden');
      }
      return exists;
    }

    async function runOfflineLookup(termVal, allowFillMeaning) {
      if (!state.collectCard) return;
      state.collectCard.lookupSeq += 1;
      const mySeq = state.collectCard.lookupSeq;
      checkDuplicateBanner(termVal);

      const res = await Dict.lookup(termVal);
      if (!state.collectCard || state.collectCard.lookupSeq !== mySeq) return;

      if (res.found) {
        if (allowFillMeaning && !state.collectCard.meaningManuallyEdited) {
          meaningInput.value = res.meaning;
        }

        if (res.source === 'phrase' && res.matchedPhrase) {
          state.collectCard.matchedLemma = '';
          state.collectCard.matchedPhrase = res.matchedPhrase;
          lemmaPill.classList.add('ytlh-hidden');

          matchPhraseEl.textContent = `匹配短语：${res.matchedPhrase}`;
          matchMeaningEl.textContent = res.meaning;
          matchBox.classList.remove('ytlh-hidden');

          const isDifferent = VocabStore.normalizeTerm(termVal) !== VocabStore.normalizeTerm(res.matchedPhrase);
          useFullPhraseBtn.classList.toggle('ytlh-hidden', !isDifferent);

          if (res.matchType === 'exact') {
            hintEl.textContent = '已精确命中本地离线短语库（0 联网）';
          } else if (res.matchType === 'normalized') {
            hintEl.textContent = '已按短语原型/变形归一化匹配离线短语库（保留划选原文）';
          } else {
            hintEl.textContent = '已按核心部分匹配离线短语库，可一键改用完整短语';
          }
        } else if (res.isLemma && res.matchedWord) {
          state.collectCard.matchedLemma = res.matchedWord;
          state.collectCard.matchedPhrase = '';
          matchBox.classList.add('ytlh-hidden');
          lemmaPill.textContent = `按原型 ${res.matchedWord} 匹配 · 改用原型`;
          lemmaPill.classList.remove('ytlh-hidden');
          hintEl.textContent = `离线词库已通过词形还原匹配原型「${res.matchedWord}」`;
        } else {
          state.collectCard.matchedLemma = '';
          state.collectCard.matchedPhrase = '';
          matchBox.classList.add('ytlh-hidden');
          lemmaPill.classList.add('ytlh-hidden');
          hintEl.textContent = '已命中本地离线词库（0 联网）';
        }
      } else {
        state.collectCard.matchedLemma = '';
        state.collectCard.matchedPhrase = '';
        matchBox.classList.add('ytlh-hidden');
        lemmaPill.classList.add('ytlh-hidden');
        if (allowFillMeaning && !state.collectCard.meaningManuallyEdited) {
          meaningInput.value = '';
        }
        const isMultiWord = termVal.trim().includes(' ');
        meaningInput.placeholder = isMultiWord
          ? '离线短语库未收录，可手填中文释义或留空直接保存'
          : '离线词库未收录，可手填中文释义或留空直接保存';
        hintEl.textContent = isMultiWord
          ? '离线短语库未命中该搭配，可手动填写释义或先留空保存'
          : '离线词库未收录该词，可手动填写或先留空保存';
      }
    }

    let termDebounce = null;
    termInput.addEventListener('input', () => {
      if (termDebounce) clearTimeout(termDebounce);
      termDebounce = setTimeout(() => {
        runOfflineLookup(termInput.value, true);
      }, 150);
    });

    meaningInput.addEventListener('input', () => {
      if (state.collectCard) {
        state.collectCard.meaningManuallyEdited = meaningInput.value.trim().length > 0;
      }
    });

    lemmaPill.addEventListener('click', () => {
      if (!state.collectCard?.matchedLemma) return;
      termInput.value = state.collectCard.matchedLemma;
      state.collectCard.meaningManuallyEdited = false;
      runOfflineLookup(termInput.value, true);
    });

    useFullPhraseBtn.addEventListener('click', () => {
      if (!state.collectCard?.matchedPhrase) return;
      termInput.value = state.collectCard.matchedPhrase;
      state.collectCard.meaningManuallyEdited = false;
      runOfflineLookup(termInput.value, true);
    });

    async function handleSave() {
      const termVal = termInput.value.trim();
      const meaningVal = meaningInput.value.trim();
      if (!termVal) {
        warnEl.textContent = '词条不能为空。';
        warnEl.classList.remove('ytlh-hidden');
        termInput.focus();
        return;
      }

      await loadVocabList();

      const result = VocabStore.addToList(state.vocabList, {
        term: termVal,
        meaning: meaningVal,
        sentence: cleanSentence,
        videoId: state.videoId,
        videoTitle,
        timestamp: timestampSec
      });

      if (!result.ok) {
        if (result.reason === 'DUPLICATE') {
          warnEl.textContent = `「${termVal}」已在生词本中，未重复保存。`;
          warnEl.classList.remove('ytlh-hidden');
          showToast(`「${termVal}」已存在，未重复收藏`, true);
        }
        return;
      }

      state.vocabList = result.list;
      await VocabStore.saveAll(state.vocabList);
      updateVocabBadges();
      updateDailyProgressUI();
      refreshSavedWordMarks();
      if (state.activeView === 'vocab') {
        renderVocabView();
      } else if (state.activeView === 'detect' && state.phraseDetect) {
        renderPhraseDetectPanel();
      }
      closeCollectCard(true);
      showToast(`已收藏「${result.item.term}」到生词本`, false);
    }

    saveBtn.addEventListener('click', handleSave);
    cardBackdropEl.querySelector('[data-role="card-close"]').addEventListener('click', () => {
      closeCollectCard(true);
    });
    cardBackdropEl.querySelector('[data-role="card-cancel"]').addEventListener('click', () => {
      closeCollectCard(true);
    });

    function onInputKeyDown(e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        handleSave();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeCollectCard(true);
      }
    }
    termInput.addEventListener('keydown', onInputKeyDown);
    meaningInput.addEventListener('keydown', onInputKeyDown);

    if (cleanPrefillMeaning) {
      meaningInput.value = cleanPrefillMeaning;
      hintEl.textContent = '已自动填入 AI 语块语境释义（可按需修改）';
    }

    runOfflineLookup(initialTerm, !cleanPrefillMeaning);
    setTimeout(() => {
      meaningInput.focus();
    }, 20);
  }

  function closeCollectCard(allowResume) {
    if (!state.collectCard) return;
    const { wasPlaying } = state.collectCard;
    state.collectCard = null;
    destroyModalGlass();
    if (cardBackdropEl) {
      cardBackdropEl.classList.add('ytlh-hidden');
      cardBackdropEl.innerHTML = '';
    }
    if (allowResume && wasPlaying && state.pauseMode === 'continuous') {
      const video = ensureVideoListeners();
      if (video && video.paused) {
        state.internalPlayGuardUntil = Date.now() + 300;
        video.play().catch(() => {});
      }
    }
  }

  // --- Stage 3: Vocab Book View ---
  function highlightTermInSentence(sentence, term) {
    const safeSentence = escapeHtml(sentence || '');
    const cleanTerm = String(term || '').trim();
    if (!cleanTerm) return safeSentence;
    try {
      const re = new RegExp(escapeRegExp(escapeHtml(cleanTerm)), 'gi');
      return safeSentence.replace(re, (m) => `<mark>${m}</mark>`);
    } catch (_) {
      return safeSentence;
    }
  }

  function renderVocabView() {
    if (!vocabBodyEl) return;

    updateVocabBadges();
    updateDailyProgressUI();

    const query = (state.vocabSearch || '').trim().toLowerCase();
    const filtered = query
      ? state.vocabList.filter((item) => {
          return (
            (item.term || '').toLowerCase().includes(query) ||
            (item.meaning || '').toLowerCase().includes(query) ||
            (item.sentence || '').toLowerCase().includes(query) ||
            (item.videoTitle || '').toLowerCase().includes(query)
          );
        })
      : state.vocabList;

    if (state.vocabList.length === 0) {
      vocabBodyEl.innerHTML = `
        <div class="ytlh-status">
          <div class="ytlh-status-title">生词本还是空的</div>
          <p class="ytlh-status-desc">在字幕列表点击单词/划选短语，或按 B 键检测当前句短语，即可快速收藏到这里。</p>
        </div>
      `;
      return;
    }

    if (filtered.length === 0) {
      vocabBodyEl.innerHTML = `
        <div class="ytlh-status">
          <div class="ytlh-status-title">没有匹配的生词</div>
          <p class="ytlh-status-desc">尝试换一个关键词搜索。</p>
        </div>
      `;
      return;
    }

    const container = document.createElement('div');
    container.className = 'ytlh-vocab-list';
    const frag = document.createDocumentFragment();

    for (const item of filtered) {
      const card = document.createElement('div');
      card.className = 'ytlh-vocab-card';

      if (state.editingVocabId === item.id) {
        card.innerHTML = `
          <div class="ytlh-edit-form">
            <label class="ytlh-edit-label">词条</label>
            <input type="text" class="ytlh-input" data-role="edit-term" value="${escapeHtml(item.term)}" />
            <label class="ytlh-edit-label">中文释义 / 笔记</label>
            <input type="text" class="ytlh-input" data-role="edit-meaning" value="${escapeHtml(item.meaning)}" placeholder="输入中文释义（可留空）" />
            <div class="ytlh-card-warn ytlh-hidden" data-role="edit-warn"></div>
            <div class="ytlh-edit-actions">
              <button type="button" class="ytlh-secondary-btn" data-role="edit-cancel">取消</button>
              <button type="button" class="ytlh-primary-btn" data-role="edit-save">保存</button>
            </div>
          </div>
        `;

        const editTermEl = card.querySelector('[data-role="edit-term"]');
        const editMeaningEl = card.querySelector('[data-role="edit-meaning"]');
        const editWarnEl = card.querySelector('[data-role="edit-warn"]');

        async function commitEdit() {
          const res = VocabStore.updateInList(state.vocabList, item.id, {
            term: editTermEl.value,
            meaning: editMeaningEl.value
          });
          if (!res.ok) {
            editWarnEl.textContent =
              res.reason === 'DUPLICATE' ? '该词条与生词本中其他条目重复。' : '词条不能为空。';
            editWarnEl.classList.remove('ytlh-hidden');
            return;
          }
          state.vocabList = res.list;
          state.editingVocabId = null;
          await VocabStore.saveAll(state.vocabList);
          updateVocabBadges();
          refreshSavedWordMarks();
          renderVocabView();
          showToast('已更新生词', false);
        }

        card.querySelector('[data-role="edit-save"]').addEventListener('click', commitEdit);
        card.querySelector('[data-role="edit-cancel"]').addEventListener('click', () => {
          state.editingVocabId = null;
          renderVocabView();
        });
        [editTermEl, editMeaningEl].forEach((inp) => {
          inp.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitEdit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              state.editingVocabId = null;
              renderVocabView();
            }
          });
        });
      } else {
        const meaningHtml = item.meaning
          ? `<div class="ytlh-vocab-meaning">${escapeHtml(item.meaning)}</div>`
          : `<div class="ytlh-vocab-meaning is-empty">（暂未填写中文释义，点右侧「编辑」可补充）</div>`;

        const tsText = Parser.formatTimestamp(item.timestamp || 0);
        const sourceTitle = item.videoTitle || item.videoId || '原视频';
        const reviewCount = Number(item.review?.count || 0);
        const dueStatus = FSRS ? FSRS.getDueStatus(item.review?.fsrs) : null;
        const dueBadgeHtml = dueStatus
          ? `<span class="ytlh-vocab-due-badge is-${dueStatus.code}" title="FSRS 复习排期">${escapeHtml(dueStatus.text)}</span>`
          : '';
        const reviewBadgeHtml =
          reviewCount > 0
            ? `<span class="ytlh-vocab-review-badge">已复习 ${reviewCount} 次</span>`
            : '';

        const userSentences = Array.isArray(item.review?.userSentences)
          ? item.review.userSentences
          : [];
        const historyHtml =
          userSentences.length > 0
            ? `<details class="ytlh-vocab-history">
                 <summary>我的造句（${userSentences.length} 条）</summary>
                 <ol class="ytlh-vocab-history-list">
                   ${userSentences
                     .map((entry) => {
                       const txt = typeof entry === 'string' ? entry : entry?.text || '';
                       return `<li>${escapeHtml(txt)}</li>`;
                     })
                     .join('')}
                 </ol>
               </details>`
            : '';

        card.innerHTML = `
          <div class="ytlh-vocab-head">
            <div class="ytlh-vocab-term">${escapeHtml(item.term)}</div>
            <div class="ytlh-vocab-actions">
              ${dueBadgeHtml}
              ${reviewBadgeHtml}
              <button type="button" class="ytlh-mini-btn" data-role="edit">编辑</button>
              <button type="button" class="ytlh-danger-btn" data-role="delete">删除</button>
            </div>
          </div>
          ${meaningHtml}
          <div class="ytlh-vocab-sentence">${highlightTermInSentence(item.sentence, item.term)}</div>
          ${historyHtml}
          <div class="ytlh-vocab-source">
            <button type="button" class="ytlh-source-link" data-role="jump-source" title="跳转到原视频 ${tsText}">
              ▶ ${escapeHtml(sourceTitle)} · ${tsText}
            </button>
          </div>
        `;

        card.querySelector('[data-role="edit"]').addEventListener('click', () => {
          state.editingVocabId = item.id;
          renderVocabView();
        });

        card.querySelector('[data-role="delete"]').addEventListener('click', async () => {
          state.vocabList = VocabStore.removeFromList(state.vocabList, item.id);
          await VocabStore.saveAll(state.vocabList);
          updateVocabBadges();
          updateDailyProgressUI();
          refreshSavedWordMarks();
          renderVocabView();
          showToast(`已删除「${item.term}」`, false);
        });

        card.querySelector('[data-role="jump-source"]').addEventListener('click', () => {
          if (item.videoId && item.videoId === state.videoId) {
            const video = ensureVideoListeners();
            if (video) {
              state.pausedAtSentenceIndex = -1;
              state.internalSeekGuardUntil = Date.now() + 300;
              state.internalPlayGuardUntil = Date.now() + 300;
              video.currentTime = item.timestamp || 0;
              video.play().catch(() => {});
              const idx = findActiveSentenceIndex(state.sentences, item.timestamp || 0);
              state.targetSentenceIndex = idx;
              setActiveView('subtitles', { pauseVideo: false });
              if (idx >= 0) setActiveIndex(idx, true);
              return;
            }
          }
          const url = VocabStore.buildVideoJumpUrl(item.videoId, item.timestamp);
          if (url) {
            window.open(url, '_blank', 'noopener,noreferrer');
          }
        });
      }

      frag.appendChild(card);
    }

    container.appendChild(frag);
    vocabBodyEl.innerHTML = '';
    vocabBodyEl.appendChild(container);
  }

  // --- Stage 4: Pure-Offline 3-Stage Review View ---
  function getCurrentReviewItem() {
    if (!state.reviewSession) return null;
    const id = state.reviewSession.queueIds[state.reviewSession.queuePos];
    if (!id) return null;
    return state.vocabList.find((it) => it.id === id) || null;
  }

  async function initReviewSessionIfNeeded(pauseVideo) {
    if (!reviewBodyEl) return;
    if (state.vocabList.length === 0) {
      state.reviewSession = null;
      reviewBodyEl.innerHTML = `
        <div class="ytlh-status">
          <div class="ytlh-status-title">生词本为空，暂无待复习词条</div>
          <p class="ytlh-status-desc">先在字幕列表点词/划短语收藏，或按 B 键检测短语收藏后再来复习。</p>
        </div>
      `;
      return;
    }
    if (!state.reviewSession) {
      await startReviewSession(false, pauseVideo);
    } else {
      renderReviewView();
    }
  }

  async function startReviewSession(forceAll, pauseVideo) {
    if (state.vocabList.length === 0) {
      initReviewSessionIfNeeded(false);
      return;
    }

    if (pauseVideo !== false) {
      const video = ensureVideoListeners();
      if (video && !video.paused) {
        video.pause();
      }
    }

    const today = Review.getTodayDateStr();
    if (state.dailyReview.date !== today) {
      state.dailyReview = Review.createEmptyDaily(today);
    }

    const { queue, allCompletedToday, dueCount, newCount } = Review.buildReviewQueue(
      state.vocabList,
      state.dailyReview
    );
    const chosenList = forceAll ? state.vocabList.slice() : queue;

    state.reviewSession = {
      queueIds: chosenList.map((it) => it.id),
      queuePos: 0,
      step: 1,
      loadingStep: true,
      replayingCompletedDay: allCompletedToday || Boolean(forceAll),
      initialDueCount: dueCount,
      initialNewCount: newCount,
      choiceData: null,
      clozeData: null,
      sentenceDraft: '',
      sessionDone: 0,
      sessionCorrect: 0,
      ratingCounts: { 1: 0, 2: 0, 3: 0, 4: 0 }
    };

    await prepareCurrentReviewItem();
  }

  function exitReviewSession() {
    state.reviewSession = null;
    setActiveView('vocab', { pauseVideo: false });
  }

  async function prepareCurrentReviewItem() {
    const sess = state.reviewSession;
    if (!sess) return;

    const item = getCurrentReviewItem();
    if (!item) {
      sess.step = 4;
      sess.loadingStep = false;
      renderReviewView();
      return;
    }

    sess.step = 1;
    sess.loadingStep = true;
    sess.choiceData = null;
    sess.clozeData = null;
    sess.sentenceDraft = '';
    sess.gradeData = null;
    renderReviewView();

    const mc = await Review.buildMultipleChoiceOptions(item, state.vocabList, Dict);
    if (!state.reviewSession || state.reviewSession !== sess) return;

    sess.choiceData = {
      skipped: mc.skipped,
      options: mc.options,
      selectedIdx: -1,
      answered: false,
      isCorrect: mc.skipped ? true : null
    };
    sess.loadingStep = false;
    renderReviewView();
  }

  function enterClozeStep() {
    const sess = state.reviewSession;
    const item = getCurrentReviewItem();
    if (!sess || !item) return;

    const challenge = Review.createClozeChallenge(item.sentence, item.term, Dict);
    sess.step = 2;
    sess.clozeData = {
      originalChallenge: challenge,
      challenge,
      source: 'original',
      aiTranslation: '',
      aiHint: '',
      aiLoading: false,
      aiError: '',
      aiSeq: 0,
      submitted: false,
      isCorrect: false,
      revealed: false,
      userInput: ''
    };
    renderReviewView();
  }

  async function generateAiClozeForCurrentReview() {
    const sess = state.reviewSession;
    const item = getCurrentReviewItem();
    if (!sess || !item || sess.step !== 2 || !sess.clozeData || !AI) return;

    if (!isAiReady()) {
      showToast('请先配置并启用 AI 增强', true);
      openAiSettingsModal();
      return;
    }

    const clozeRef = sess.clozeData;
    const mySeq = ++clozeRef.aiSeq;
    clozeRef.aiLoading = true;
    clozeRef.aiError = '';
    renderReviewView();

    try {
      const aiRes = await AI.generateNewCloze(item.term, item.meaning, item.sentence, state.aiConfig);
      if (state.reviewSession !== sess || sess.clozeData !== clozeRef || clozeRef.aiSeq !== mySeq) {
        return;
      }

      let challenge = Review.createClozeChallenge(aiRes.sentence, aiRes.answer || item.term, Dict);
      if (!challenge.blanked && aiRes.answer && aiRes.answer.toLowerCase() !== item.term.toLowerCase()) {
        challenge = Review.createClozeChallenge(aiRes.sentence, item.term, Dict);
      }
      // Ensure both base term and surface answer are accepted
      const normSet = new Set(challenge.expectedAnswers || []);
      const addNorm = (s) => {
        const v = String(s || '').replace(/[’‘]/g, "'").trim().replace(/\s+/g, ' ').toLowerCase();
        if (v) normSet.add(v);
      };
      addNorm(item.term);
      addNorm(aiRes.answer);
      challenge.expectedAnswers = Array.from(normSet);
      if (aiRes.answer && aiRes.answer.toLowerCase() !== item.term.toLowerCase()) {
        challenge.displayAnswer = `${item.term}（本句为 ${aiRes.answer}）`;
      }

      clozeRef.challenge = challenge;
      clozeRef.source = 'ai';
      clozeRef.aiTranslation = aiRes.translation || '';
      clozeRef.aiHint = aiRes.hint || '';
      clozeRef.aiLoading = false;
      clozeRef.aiError = '';
      clozeRef.submitted = false;
      clozeRef.isCorrect = false;
      clozeRef.revealed = false;
      clozeRef.userInput = '';
      renderReviewView();
    } catch (err) {
      if (state.reviewSession !== sess || sess.clozeData !== clozeRef || clozeRef.aiSeq !== mySeq) {
        return;
      }
      clozeRef.aiLoading = false;
      clozeRef.aiError = err?.message || '生成新语境例句失败';
      renderReviewView();
    }
  }

  function restoreOriginalClozeForCurrentReview() {
    const sess = state.reviewSession;
    if (!sess || sess.step !== 2 || !sess.clozeData) return;
    sess.clozeData.aiSeq += 1;
    sess.clozeData.challenge = sess.clozeData.originalChallenge;
    sess.clozeData.source = 'original';
    sess.clozeData.aiTranslation = '';
    sess.clozeData.aiHint = '';
    sess.clozeData.aiLoading = false;
    sess.clozeData.aiError = '';
    sess.clozeData.submitted = false;
    sess.clozeData.isCorrect = false;
    sess.clozeData.revealed = false;
    sess.clozeData.userInput = '';
    renderReviewView();
  }

  function enterSentenceStep() {
    const sess = state.reviewSession;
    if (!sess) return;
    sess.step = 3;
    sess.sentenceDraft = '';
    sess.gradeData = {
      loading: false,
      result: null,
      error: '',
      gradedText: '',
      seq: 0
    };
    renderReviewView();
  }

  async function runAiGradeForCurrentReview() {
    const sess = state.reviewSession;
    const item = getCurrentReviewItem();
    if (!sess || !item || sess.step !== 3 || !AI) return;

    if (!isAiReady()) {
      showToast('请先配置并启用 AI 增强', true);
      openAiSettingsModal();
      return;
    }

    const userSentence = String(sess.sentenceDraft || '').trim();
    if (!userSentence) {
      showToast('请先输入你造的英文句子再批改', true);
      return;
    }

    if (!sess.gradeData) {
      sess.gradeData = { loading: false, result: null, error: '', gradedText: '', seq: 0 };
    }
    const gradeRef = sess.gradeData;
    const mySeq = ++gradeRef.seq;
    gradeRef.loading = true;
    gradeRef.error = '';
    renderReviewView();

    try {
      const result = await AI.gradeUserSentence(
        item.term,
        item.meaning,
        item.sentence,
        userSentence,
        state.aiConfig
      );
      if (state.reviewSession !== sess || sess.gradeData !== gradeRef || gradeRef.seq !== mySeq) {
        return;
      }
      gradeRef.loading = false;
      gradeRef.result = result;
      gradeRef.gradedText = userSentence;
      gradeRef.error = '';
      renderReviewView();
    } catch (err) {
      if (state.reviewSession !== sess || sess.gradeData !== gradeRef || gradeRef.seq !== mySeq) {
        return;
      }
      gradeRef.loading = false;
      gradeRef.error = err?.message || 'AI 批改失败';
      renderReviewView();
    }
  }

  async function finishCurrentReviewItem(userSentence, ratingValue) {
    const sess = state.reviewSession;
    const item = getCurrentReviewItem();
    if (!sess || !item) return;

    const choiceOk = sess.choiceData ? sess.choiceData.isCorrect !== false : true;
    const clozeOk = sess.clozeData ? Boolean(sess.clozeData.isCorrect) : true;
    const recommended = FSRS ? FSRS.suggestRating(choiceOk, clozeOk) : choiceOk && clozeOk ? 3 : 1;
    const chosenRating =
      ratingValue >= 1 && ratingValue <= 4 ? Math.floor(Number(ratingValue)) : recommended;

    const updated = Review.recordItemReview(state.vocabList, state.dailyReview, item.id, {
      choiceCorrect: choiceOk,
      clozeCorrect: clozeOk,
      rating: chosenRating,
      userSentence
    });

    state.vocabList = updated.vocabList;
    state.dailyReview = updated.daily;

    await Promise.all([
      VocabStore.saveAll(state.vocabList),
      Review.saveDailyProgress(state.dailyReview)
    ]);

    sess.sessionDone += 1;
    if (chosenRating >= 2) sess.sessionCorrect += 1;
    if (sess.ratingCounts) {
      sess.ratingCounts[chosenRating] = (sess.ratingCounts[chosenRating] || 0) + 1;
    }
    updateDailyProgressUI();

    if (updated.nextIntervalText) {
      const meta = FSRS?.RATING_META?.find((m) => m.value === chosenRating);
      showToast(
        `「${item.term}」评为${meta ? meta.label : ''} · ${updated.nextIntervalText}后再复习`,
        false
      );
    }

    sess.queuePos += 1;
    if (sess.queuePos >= sess.queueIds.length) {
      sess.step = 4;
      renderReviewView();
    } else {
      await prepareCurrentReviewItem();
    }
  }

  function handleReviewChoiceSelect(optIndex) {
    const sess = state.reviewSession;
    if (!sess || sess.step !== 1 || !sess.choiceData || sess.choiceData.answered) return;
    const opt = sess.choiceData.options[optIndex];
    if (!opt) return;

    sess.choiceData.selectedIdx = optIndex;
    sess.choiceData.answered = true;
    sess.choiceData.isCorrect = Boolean(opt.isCorrect);
    renderReviewView();
  }

  function renderReviewView() {
    const sess = state.reviewSession;
    if (!reviewBodyEl || !sess) return;

    const { completedTodayCount, totalCount, dueCount, newCount, nextDueAt } = Review.buildReviewQueue(
      state.vocabList,
      state.dailyReview
    );
    const curNum = Math.min(sess.queuePos + 1, sess.queueIds.length);
    const queueSummary =
      dueCount + newCount > 0 ? ` · 待学 ${dueCount + newCount}` : '';

    const stepPillsHtml =
      sess.step <= 3
        ? `<div class="ytlh-review-step-dots">
             <span class="ytlh-review-step-pill ${sess.step === 1 ? 'is-current' : 'is-done'}">1. 选择题</span>
             <span class="ytlh-review-step-pill ${sess.step === 2 ? 'is-current' : sess.step > 2 ? 'is-done' : ''}">2. 挖空</span>
             <span class="ytlh-review-step-pill ${sess.step === 3 ? 'is-current' : ''}">3. 造句与评分</span>
           </div>`
        : `<div class="ytlh-review-step-dots">本轮复习已完成</div>`;

    const topbarHtml = `
      <div class="ytlh-review-topbar">
        <div class="ytlh-review-progress-group">
          <div class="ytlh-review-progress-text">
            今日 ${completedTodayCount}/${totalCount}${queueSummary} · 本轮 ${curNum}/${sess.queueIds.length}
          </div>
          ${stepPillsHtml}
        </div>
        <button type="button" class="ytlh-secondary-btn" data-role="review-exit">返回生词本</button>
      </div>
    `;

    if (sess.step === 4) {
      const nextDueText =
        nextDueAt && FSRS
          ? nextDueAt <= Date.now()
            ? '现在有词条到期'
            : `${FSRS.formatInterval(nextDueAt - Date.now())}后`
          : '暂无排期';
      const rc = sess.ratingCounts || {};
      const ratingStatsText = `忘记 ${rc[1] || 0} · 困难 ${rc[2] || 0} · 良好 ${rc[3] || 0} · 简单 ${rc[4] || 0}`;

      reviewBodyEl.innerHTML = `
        <div class="ytlh-review-wrap">
          ${topbarHtml}
          <div class="ytlh-review-card">
            <div class="ytlh-review-term">本轮复习完成</div>
            <div class="ytlh-review-feedback is-ok">
              本次共完成 ${sess.sessionDone} 个词条（记住 ${sess.sessionCorrect} 个），FSRS 评分：${ratingStatsText}。<br />
              当前待复习 ${dueCount} 条 · 新词 ${newCount} 条 · 下次复习：${escapeHtml(nextDueText)}。
            </div>
            <div class="ytlh-review-actions">
              <button type="button" class="ytlh-secondary-btn" data-role="review-again">提前再复习一轮</button>
              <button type="button" class="ytlh-primary-btn" data-role="review-back">返回生词本</button>
            </div>
          </div>
        </div>
      `;
      reviewBodyEl.querySelector('[data-role="review-exit"]').addEventListener('click', exitReviewSession);
      reviewBodyEl.querySelector('[data-role="review-back"]').addEventListener('click', exitReviewSession);
      reviewBodyEl.querySelector('[data-role="review-again"]').addEventListener('click', () => {
        startReviewSession(true, false);
      });
      return;
    }

    const item = getCurrentReviewItem();
    if (!item || sess.loadingStep) {
      reviewBodyEl.innerHTML = `
        <div class="ytlh-review-wrap">
          ${topbarHtml}
          <div class="ytlh-status">
            <div class="ytlh-status-title">正在准备离线复习题目...</div>
          </div>
        </div>
      `;
      reviewBodyEl.querySelector('[data-role="review-exit"]').addEventListener('click', exitReviewSession);
      return;
    }

    if (sess.step === 1 && sess.choiceData) {
      if (sess.choiceData.skipped) {
        reviewBodyEl.innerHTML = `
          <div class="ytlh-review-wrap">
            ${topbarHtml}
            <div class="ytlh-review-card">
              <div class="ytlh-review-term">${escapeHtml(item.term)}</div>
              <div class="ytlh-review-feedback is-info">
                该词条收藏时未填写中文释义，已自动跳过选择题（不会出现空白选项）。你也可以趁现在顺手补一句中文释义：
              </div>
              <input type="text" class="ytlh-input" data-role="quick-meaning" placeholder="可选：补充中文释义..." />
              <div class="ytlh-review-actions">
                <button type="button" class="ytlh-primary-btn" data-role="skip-to-cloze">进入挖空填空 →</button>
              </div>
            </div>
          </div>
        `;
        reviewBodyEl.querySelector('[data-role="review-exit"]').addEventListener('click', exitReviewSession);
        const quickInput = reviewBodyEl.querySelector('[data-role="quick-meaning"]');
        async function goNextFromSkipped() {
          const addedMeaning = quickInput.value.trim();
          if (addedMeaning) {
            const res = VocabStore.updateInList(state.vocabList, item.id, { meaning: addedMeaning });
            if (res.ok) {
              state.vocabList = res.list;
              await VocabStore.saveAll(state.vocabList);
            }
          }
          enterClozeStep();
        }
        reviewBodyEl.querySelector('[data-role="skip-to-cloze"]').addEventListener('click', goNextFromSkipped);
        quickInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            goNextFromSkipped();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            exitReviewSession();
          }
        });
        return;
      }

      const letters = ['A', 'B', 'C', 'D'];
      const optionsHtml = sess.choiceData.options
        .map((opt, idx) => {
          let cls = '';
          if (sess.choiceData.answered) {
            if (opt.isCorrect) cls = 'is-correct';
            else if (idx === sess.choiceData.selectedIdx) cls = 'is-wrong';
          }
          const disabledAttr = sess.choiceData.answered ? 'disabled' : '';
          return `
            <button type="button" class="ytlh-review-opt ${cls}" data-opt-idx="${idx}" ${disabledAttr}>
              <span class="ytlh-review-opt-key">${letters[idx] || idx + 1}</span>
              <span>${escapeHtml(opt.text)}</span>
            </button>
          `;
        })
        .join('');

      const feedbackHtml = sess.choiceData.answered
        ? sess.choiceData.isCorrect
          ? `<div class="ytlh-review-feedback is-ok">回答正确！按 Enter 或点下方按钮进入挖空填空。</div>`
          : `<div class="ytlh-review-feedback is-err">答错了，正确释义：${escapeHtml(item.meaning)}</div>`
        : `<div class="ytlh-card-hint">请选择正确的中文释义（支持按键盘 1～4 快选）</div>`;

      const nextBtnHtml = sess.choiceData.answered
        ? `<div class="ytlh-review-actions">
             <button type="button" class="ytlh-primary-btn" data-role="to-cloze">下一步：挖空填空 →</button>
           </div>`
        : '';

      reviewBodyEl.innerHTML = `
        <div class="ytlh-review-wrap">
          ${topbarHtml}
          <div class="ytlh-review-card">
            <div class="ytlh-review-term">${escapeHtml(item.term)}</div>
            <div class="ytlh-review-options">${optionsHtml}</div>
            ${feedbackHtml}
            ${nextBtnHtml}
          </div>
        </div>
      `;

      reviewBodyEl.querySelector('[data-role="review-exit"]').addEventListener('click', exitReviewSession);
      const optBtns = reviewBodyEl.querySelectorAll('[data-opt-idx]');
      for (let i = 0; i < optBtns.length; i++) {
        optBtns[i].addEventListener('click', (e) => {
          const idx = Number(e.currentTarget.dataset.optIdx);
          handleReviewChoiceSelect(idx);
        });
      }
      const toClozeBtn = reviewBodyEl.querySelector('[data-role="to-cloze"]');
      if (toClozeBtn) {
        toClozeBtn.addEventListener('click', enterClozeStep);
      }
      return;
    }

    if (sess.step === 2 && sess.clozeData) {
      const {
        challenge,
        source,
        aiTranslation,
        aiHint,
        aiLoading,
        aiError,
        submitted,
        isCorrect,
        userInput
      } = sess.clozeData;
      const blankDisplay = submitted ? userInput || '（未填）' : '______';
      const blankCls = submitted ? (isCorrect ? 'is-correct' : 'is-wrong') : '';
      const aiReady = isAiReady();

      const sentenceHtml = challenge.blanked
        ? `${escapeHtml(challenge.before)}<span class="ytlh-review-blank ${blankCls}">${escapeHtml(blankDisplay)}</span>${escapeHtml(challenge.after)}`
        : `${escapeHtml(challenge.before || '（无例句）')}`;

      const sourceBadgeHtml =
        source === 'ai'
          ? `<span class="ytlh-ai-mini-badge">✨ AI 新语境</span>`
          : `<span class="ytlh-review-source-tag">原视频例句</span>`;

      const webGeminiClozeBtn = `<button type="button" class="ytlh-ai-action-btn" data-role="cloze-ask-gemini-web" title="免 API：复制迁移出题提示词并打开 Gemini 网页（可用 Google AI Pro）">📋 问 Gemini</button>`;
      let aiClozeBtnsHtml = '';
      if (AI) {
        if (!aiReady) {
          aiClozeBtnsHtml = `${webGeminiClozeBtn}<button type="button" class="ytlh-ai-action-btn" data-role="cloze-open-ai">⚙ 配 API</button>`;
        } else if (aiLoading) {
          aiClozeBtnsHtml = `${webGeminiClozeBtn}<button type="button" class="ytlh-ai-action-btn" disabled>✨ 生成中...</button>`;
        } else if (source === 'ai') {
          aiClozeBtnsHtml = `
            ${webGeminiClozeBtn}
            <button type="button" class="ytlh-ai-action-btn" data-role="cloze-restore-orig">回原句</button>
            <button type="button" class="ytlh-ai-action-btn is-primary" data-role="cloze-gen-ai">↻ 换一句</button>
          `;
        } else {
          aiClozeBtnsHtml = `${webGeminiClozeBtn}<button type="button" class="ytlh-ai-action-btn is-primary" data-role="cloze-gen-ai">✨ AI 新语境</button>`;
        }
      }

      const meaningCue = item.meaning
        ? `<div class="ytlh-review-sub">中文提示：${escapeHtml(item.meaning)}</div>`
        : `<div class="ytlh-review-sub">根据例句语境填回缺失词条（忽略大小写）</div>`;

      const aiHintHtml =
        source === 'ai' && aiHint && !submitted
          ? `<div class="ytlh-card-hint">提示：${escapeHtml(aiHint)}</div>`
          : '';

      const aiErrHtml = aiError ? `<div class="ytlh-ai-chunk-err">${escapeHtml(aiError)}</div>` : '';

      const aiTransHtml =
        source === 'ai' && submitted && aiTranslation
          ? `<div class="ytlh-ai-cloze-trans"><span class="ytlh-ai-mini-badge">新句意译</span><span>${escapeHtml(aiTranslation)}</span></div>`
          : '';

      const feedbackHtml = submitted
        ? isCorrect
          ? `<div class="ytlh-review-feedback is-ok">拼写正确！正确答案：${escapeHtml(challenge.displayAnswer)}</div>`
          : `<div class="ytlh-review-feedback is-err">不太对哦，正确答案：${escapeHtml(challenge.displayAnswer)}</div>`
        : !challenge.blanked
        ? `<div class="ytlh-card-hint">例句未直接包含该词条，请根据释义直接拼写目标词条。</div>`
        : '';

      const actionsHtml = submitted
        ? `<div class="ytlh-review-actions">
             <button type="button" class="ytlh-primary-btn" data-role="to-sentence">下一步：自主造句 →</button>
           </div>`
        : `<div class="ytlh-review-actions">
             <button type="button" class="ytlh-secondary-btn" data-role="reveal-cloze">看答案</button>
             <button type="button" class="ytlh-primary-btn" data-role="submit-cloze" ${aiLoading ? 'disabled' : ''}>提交检查</button>
           </div>`;

      reviewBodyEl.innerHTML = `
        <div class="ytlh-review-wrap">
          ${topbarHtml}
          <div class="ytlh-review-card">
            <div class="ytlh-review-cloze-bar">
              ${sourceBadgeHtml}
              <div class="ytlh-review-cloze-bar-actions">${aiClozeBtnsHtml}</div>
            </div>
            ${meaningCue}
            <div class="ytlh-review-cloze">${sentenceHtml}</div>
            ${aiHintHtml}
            ${aiErrHtml}
            <input type="text" class="ytlh-input" data-role="cloze-input" value="${escapeHtml(userInput)}" placeholder="输入缺失的英文单词或短语..." ${submitted || aiLoading ? 'disabled' : ''} />
            ${feedbackHtml}
            ${aiTransHtml}
            ${actionsHtml}
          </div>
        </div>
      `;

      reviewBodyEl.querySelector('[data-role="review-exit"]').addEventListener('click', exitReviewSession);
      const clozeAskWebBtn = reviewBodyEl.querySelector('[data-role="cloze-ask-gemini-web"]');
      if (clozeAskWebBtn && AI) {
        clozeAskWebBtn.addEventListener('click', (e) => {
          e.currentTarget.blur();
          const prompt = AI.buildWebClozePrompt(item.term, item.meaning, item.sentence);
          sendPromptToGeminiWeb(prompt, '迁移挖空练习');
        });
      }
      const clozeOpenAiBtn = reviewBodyEl.querySelector('[data-role="cloze-open-ai"]');
      if (clozeOpenAiBtn) {
        clozeOpenAiBtn.addEventListener('click', (e) => {
          e.currentTarget.blur();
          openAiSettingsModal();
        });
      }
      const clozeGenAiBtn = reviewBodyEl.querySelector('[data-role="cloze-gen-ai"]');
      if (clozeGenAiBtn) {
        clozeGenAiBtn.addEventListener('click', (e) => {
          e.currentTarget.blur();
          generateAiClozeForCurrentReview();
        });
      }
      const clozeRestoreBtn = reviewBodyEl.querySelector('[data-role="cloze-restore-orig"]');
      if (clozeRestoreBtn) {
        clozeRestoreBtn.addEventListener('click', (e) => {
          e.currentTarget.blur();
          restoreOriginalClozeForCurrentReview();
        });
      }

      const clozeInput = reviewBodyEl.querySelector('[data-role="cloze-input"]');

      function submitCloze() {
        const val = clozeInput.value.trim();
        sess.clozeData.userInput = val;
        sess.clozeData.submitted = true;
        sess.clozeData.isCorrect = Review.checkClozeAnswer(val, challenge.expectedAnswers);
        renderReviewView();
      }

      if (!submitted && !aiLoading) {
        reviewBodyEl.querySelector('[data-role="submit-cloze"]').addEventListener('click', submitCloze);
        reviewBodyEl.querySelector('[data-role="reveal-cloze"]').addEventListener('click', () => {
          sess.clozeData.userInput = clozeInput.value.trim();
          sess.clozeData.submitted = true;
          sess.clozeData.revealed = true;
          sess.clozeData.isCorrect = false;
          renderReviewView();
        });
        clozeInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            submitCloze();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            exitReviewSession();
          }
        });
        setTimeout(() => clozeInput.focus(), 20);
      } else if (submitted) {
        reviewBodyEl.querySelector('[data-role="to-sentence"]').addEventListener('click', enterSentenceStep);
      }
      return;
    }

    if (sess.step === 3) {
      const pastCount = Array.isArray(item.review?.userSentences)
        ? item.review.userSentences.length
        : 0;
      const choiceOk = sess.choiceData ? sess.choiceData.isCorrect !== false : true;
      const clozeOk = sess.clozeData ? Boolean(sess.clozeData.isCorrect) : true;
      const gradeData = sess.gradeData || { loading: false, result: null, error: '', gradedText: '' };
      const aiGrade = gradeData.result;
      const aiReady = isAiReady();

      const baseRecommended = FSRS ? FSRS.suggestRating(choiceOk, clozeOk) : 3;
      const recommendedRating =
        aiGrade && aiGrade.suggestedRating >= 1 && aiGrade.suggestedRating <= 4
          ? aiGrade.suggestedRating
          : baseRecommended;

      const previews = FSRS ? FSRS.previewSchedule(item.review?.fsrs) : null;
      const ratingList = FSRS ? FSRS.RATING_META : [
        { value: 1, key: '1', label: '忘记', cls: 'is-again' },
        { value: 2, key: '2', label: '困难', cls: 'is-hard' },
        { value: 3, key: '3', label: '良好', cls: 'is-good' },
        { value: 4, key: '4', label: '简单', cls: 'is-easy' }
      ];

      const ratingButtonsHtml = ratingList
        .map((m) => {
          const isRec = m.value === recommendedRating;
          const intervalText = previews?.[m.value]?.intervalText || '';
          return `
            <button type="button" class="ytlh-fsrs-btn ${m.cls}${isRec ? ' is-recommended' : ''}" data-fsrs-rating="${m.value}" title="按 ${m.key} 快速评分并进入下一词${isRec ? '（推荐）' : ''}">
              <span class="ytlh-fsrs-key">${m.key}</span>
              <span class="ytlh-fsrs-label">${escapeHtml(m.label)}</span>
              <span class="ytlh-fsrs-interval">${escapeHtml(intervalText)}</span>
            </button>
          `;
        })
        .join('');

      const webGeminiGradeBtn = `<button type="button" class="ytlh-ai-action-btn" data-role="grade-ask-gemini-web" title="免 API：复制造句批改提示词并打开 Gemini 网页（可用 Google AI Pro）">📋 发 Gemini</button>`;
      let aiGradeBtnHtml = '';
      if (AI) {
        if (!aiReady) {
          aiGradeBtnHtml = `<span class="ytlh-review-cloze-bar-actions">${webGeminiGradeBtn}<button type="button" class="ytlh-ai-action-btn" data-role="grade-open-ai">⚙ 配 API</button></span>`;
        } else if (gradeData.loading) {
          aiGradeBtnHtml = `<span class="ytlh-review-cloze-bar-actions">${webGeminiGradeBtn}<button type="button" class="ytlh-ai-action-btn" disabled>✨ 批改中...</button></span>`;
        } else {
          aiGradeBtnHtml = `<span class="ytlh-review-cloze-bar-actions">${webGeminiGradeBtn}<button type="button" class="ytlh-ai-action-btn is-primary" data-role="grade-run-ai">${aiGrade ? '↻ 重新批改' : '✨ AI 三维批改'}</button></span>`;
        }
      }

      const scoreCls = (s) => (s >= 4 ? 'is-high' : s >= 3 ? 'is-mid' : 'is-low');
      const aiGradeHtml = gradeData.error
        ? `<div class="ytlh-ai-chunk-err">${escapeHtml(gradeData.error)}</div>`
        : aiGrade
        ? `
          <div class="ytlh-ai-grade-card" data-role="ai-grade-card">
            <div class="ytlh-ai-grade-head">
              <span class="ytlh-ai-grade-score">总评 ${aiGrade.overallScore}/100</span>
              <span class="ytlh-ai-grade-verdict">${escapeHtml(aiGrade.verdict)}</span>
            </div>
            <div class="ytlh-ai-grade-dims">
              <div class="ytlh-ai-dim-box">
                <div class="ytlh-ai-dim-top">
                  <span>用法准确</span>
                  <span class="ytlh-ai-dim-score ${scoreCls(aiGrade.usage.score)}">${aiGrade.usage.score}/5</span>
                </div>
                <div class="ytlh-ai-dim-comment">${escapeHtml(aiGrade.usage.comment)}</div>
              </div>
              <div class="ytlh-ai-dim-box">
                <div class="ytlh-ai-dim-top">
                  <span>语法正确</span>
                  <span class="ytlh-ai-dim-score ${scoreCls(aiGrade.grammar.score)}">${aiGrade.grammar.score}/5</span>
                </div>
                <div class="ytlh-ai-dim-comment">${escapeHtml(aiGrade.grammar.comment)}</div>
              </div>
              <div class="ytlh-ai-dim-box">
                <div class="ytlh-ai-dim-top">
                  <span>表达地道</span>
                  <span class="ytlh-ai-dim-score ${scoreCls(aiGrade.naturalness.score)}">${aiGrade.naturalness.score}/5</span>
                </div>
                <div class="ytlh-ai-dim-comment">${escapeHtml(aiGrade.naturalness.comment)}</div>
              </div>
            </div>
            ${
              aiGrade.correctedSentence
                ? `<div class="ytlh-ai-grade-polish">
                     <div class="ytlh-ai-grade-polish-top">
                       <span class="ytlh-ai-mini-badge">地道润色</span>
                       <button type="button" class="ytlh-ai-save-btn" data-role="grade-apply-polish">填入造句框</button>
                     </div>
                     <div class="ytlh-ai-grade-polish-text">${escapeHtml(aiGrade.correctedSentence)}</div>
                   </div>`
                : ''
            }
            ${aiGrade.tip ? `<div class="ytlh-ai-chunk-grammar">💡 ${escapeHtml(aiGrade.tip)}</div>` : ''}
          </div>
        `
        : '';

      const fsrsTitleText = aiGrade
        ? 'FSRS 记忆评分（AI 已高亮参考档位，点击保存并排期）'
        : 'FSRS 记忆评分（点击保存造句并自动排期下次复习）';

      reviewBodyEl.innerHTML = `
        <div class="ytlh-review-wrap">
          ${topbarHtml}
          <div class="ytlh-review-card">
            <div class="ytlh-review-term">${escapeHtml(item.term)}</div>
            ${item.meaning ? `<div class="ytlh-review-sub">${escapeHtml(item.meaning)}</div>` : ''}
            <div class="ytlh-vocab-sentence">原句参考：${escapeHtml(item.sentence || '（无）')}</div>
            <div class="ytlh-field">
              <div class="ytlh-field-head">
                <label class="ytlh-field-label">
                  可选：用「${escapeHtml(item.term)}」造英文句${pastCount > 0 ? `（已有 ${pastCount} 条）` : ''}
                </label>
                ${aiGradeBtnHtml}
              </div>
              <textarea class="ytlh-textarea" data-role="sentence-input" placeholder="可留空直接点下方评分... (Ctrl+Enter 用推荐评分保存)">${escapeHtml(sess.sentenceDraft)}</textarea>
            </div>
            ${aiGradeHtml}
            <div class="ytlh-fsrs-section">
              <div class="ytlh-fsrs-title">${fsrsTitleText}</div>
              <div class="ytlh-fsrs-grid">${ratingButtonsHtml}</div>
            </div>
          </div>
        </div>
      `;

      reviewBodyEl.querySelector('[data-role="review-exit"]').addEventListener('click', exitReviewSession);
      const sentTextarea = reviewBodyEl.querySelector('[data-role="sentence-input"]');
      sentTextarea.addEventListener('input', () => {
        sess.sentenceDraft = sentTextarea.value;
      });
      sentTextarea.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          finishCurrentReviewItem(sentTextarea.value.trim(), recommendedRating);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          exitReviewSession();
        }
      });

      const gradeAskWebBtn = reviewBodyEl.querySelector('[data-role="grade-ask-gemini-web"]');
      if (gradeAskWebBtn && AI) {
        gradeAskWebBtn.addEventListener('click', (e) => {
          e.currentTarget.blur();
          sess.sentenceDraft = sentTextarea.value;
          const userSent = sentTextarea.value.trim();
          if (!userSent) {
            showToast('请先输入你造的英文句子，再发给 Gemini 批改', true);
            sentTextarea.focus();
            return;
          }
          const prompt = AI.buildWebGradePrompt(item.term, item.meaning, item.sentence, userSent);
          sendPromptToGeminiWeb(prompt, '造句三维批改');
        });
      }
      const gradeOpenAiBtn = reviewBodyEl.querySelector('[data-role="grade-open-ai"]');
      if (gradeOpenAiBtn) {
        gradeOpenAiBtn.addEventListener('click', (e) => {
          e.currentTarget.blur();
          openAiSettingsModal();
        });
      }
      const gradeRunAiBtn = reviewBodyEl.querySelector('[data-role="grade-run-ai"]');
      if (gradeRunAiBtn) {
        gradeRunAiBtn.addEventListener('click', (e) => {
          e.currentTarget.blur();
          sess.sentenceDraft = sentTextarea.value;
          runAiGradeForCurrentReview();
        });
      }
      const applyPolishBtn = reviewBodyEl.querySelector('[data-role="grade-apply-polish"]');
      if (applyPolishBtn && aiGrade?.correctedSentence) {
        applyPolishBtn.addEventListener('click', (e) => {
          e.currentTarget.blur();
          sess.sentenceDraft = aiGrade.correctedSentence;
          sentTextarea.value = aiGrade.correctedSentence;
          showToast('已填入 AI 润色后的地道例句', false);
        });
      }

      const fsrsBtns = reviewBodyEl.querySelectorAll('[data-fsrs-rating]');
      for (let i = 0; i < fsrsBtns.length; i++) {
        fsrsBtns[i].addEventListener('click', (e) => {
          const rating = Number(e.currentTarget.dataset.fsrsRating);
          finishCurrentReviewItem(sentTextarea.value.trim(), rating);
        });
      }

      if (!gradeData.loading && !aiGrade) {
        setTimeout(() => sentTextarea.focus(), 20);
      }
    }
  }

  // --- Stage 3+: Whole-Sentence Phrase Detection (B key & Tab cycle) ---
  function renderSentenceWithDetectedSpans(text, savedTermsSet, matches, focusedItemIndex) {
    if (!Array.isArray(matches) || matches.length === 0) {
      return renderSentenceTokensHtml(text, savedTermsSet);
    }

    let html = '';
    let cursor = 0;

    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      if (m.start > cursor) {
        html += renderSentenceTokensHtml(text.slice(cursor, m.start), savedTermsSet);
      }
      const isFocused = m.itemIndex === focusedItemIndex;
      const focusCls = isFocused ? ' is-focused-phrase' : '';
      const innerHtml = renderSentenceTokensHtml(text.slice(m.start, m.end), savedTermsSet);
      html += `<span class="ytlh-detected-phrase${focusCls}" data-detect-idx="${m.itemIndex}" title="${escapeHtml(m.matchedPhrase)}: ${escapeHtml(m.meaning)}">${innerHtml}</span>`;
      cursor = Math.max(cursor, m.end);
    }

    if (cursor < text.length) {
      html += renderSentenceTokensHtml(text.slice(cursor), savedTermsSet);
    }
    return html;
  }

  function applyDetectedUnderlines(sentenceIndex, clearOnly) {
    const row = itemElements[sentenceIndex];
    const sentence = state.sentences[sentenceIndex];
    if (!row || !sentence) return;
    const textEl = row.querySelector('.ytlh-item-text');
    if (!textEl) return;

    const savedSet = getSavedNormalizedTermsSet();
    if (clearOnly || !state.phraseDetect || state.phraseDetect.sentenceIndex !== sentenceIndex) {
      textEl.innerHTML = renderSentenceTokensHtml(sentence.text, savedSet);
    } else {
      textEl.innerHTML = renderSentenceWithDetectedSpans(
        sentence.text,
        savedSet,
        state.phraseDetect.matches,
        state.phraseDetect.focusedIndex
      );
    }
  }

  function clearPhraseDetectState() {
    state.phraseDetectSeq += 1;
    state.aiChunkSeq += 1;
    if (state.phraseDetect) {
      const prevIdx = state.phraseDetect.sentenceIndex;
      state.phraseDetect = null;
      applyDetectedUnderlines(prevIdx, true);
    }
    if (detectBodyEl) {
      detectBodyEl.innerHTML = '';
    }
  }

  function setDetectHeaderLabels(titleText, countText) {
    if (detectDrawerTitleEl) detectDrawerTitleEl.textContent = titleText;
    if (detectDrawerCountEl) detectDrawerCountEl.textContent = countText;
    if (fsDetectTitleEl) fsDetectTitleEl.textContent = titleText;
    if (fsDetectCountEl) fsDetectCountEl.textContent = countText;
  }

  function renderDetectLoadingState(msg) {
    if (!detectBodyEl) return;
    setDetectHeaderLabels('短语检测', '扫描中');
    detectBodyEl.innerHTML = `<div class="ytlh-detect-empty">${escapeHtml(msg || '正在扫描当前句的短语搭配...')}</div>`;
  }

  function renderDetectEmptyState(msg) {
    if (!detectBodyEl) return;
    setDetectHeaderLabels('短语检测', '0 条');
    detectBodyEl.innerHTML = `
      <div class="ytlh-detect-empty">${escapeHtml(msg || '本句未检测到已知短语')}</div>
      <div class="ytlh-detect-hint"><kbd class="ytlh-kbd">B</kbd>/<kbd class="ytlh-kbd">Esc</kbd> 关闭 · <kbd class="ytlh-kbd">Tab</kbd> 下一模块</div>
    `;
  }

  function updatePhraseDetectFocusUI() {
    if (!state.phraseDetect || !detectBodyEl) return;
    const { focusedIndex, sentenceIndex } = state.phraseDetect;

    const btnEls = detectBodyEl.querySelectorAll('.ytlh-detect-item');
    for (let i = 0; i < btnEls.length; i++) {
      const isFocused = i === focusedIndex;
      btnEls[i].classList.toggle('is-focused', isFocused);
      if (isFocused) {
        btnEls[i].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }

    const previewSpans = detectBodyEl.querySelectorAll('.ytlh-detected-phrase');
    for (let i = 0; i < previewSpans.length; i++) {
      const idx = Number(previewSpans[i].dataset.detectIdx);
      previewSpans[i].classList.toggle('is-focused-phrase', idx === focusedIndex);
    }

    const row = itemElements[sentenceIndex];
    if (row) {
      const spans = row.querySelectorAll('.ytlh-detected-phrase');
      for (let i = 0; i < spans.length; i++) {
        const idx = Number(spans[i].dataset.detectIdx);
        spans[i].classList.toggle('is-focused-phrase', idx === focusedIndex);
      }
    }
  }

  function movePhraseDetectFocus(delta) {
    if (!state.phraseDetect || state.phraseDetect.items.length === 0) return;
    const len = state.phraseDetect.items.length;
    state.phraseDetect.focusedIndex = (state.phraseDetect.focusedIndex + delta + len) % len;
    updatePhraseDetectFocusUI();
  }

  function openCollectCardFromDetected(itemIndex) {
    if (!state.phraseDetect) return;
    const item = state.phraseDetect.items[itemIndex];
    if (!item) return;
    openCollectCard(item.surfaceText || item.matchedPhrase, state.phraseDetect.sentenceObj);
  }

  function buildAiChunkSectionHtml(savedSet) {
    if (!AI || !state.phraseDetect) return '';
    const aiState = state.phraseDetect.aiChunks;
    const ready = isAiReady();

    let actionBtnHtml = '';
    if (!ready) {
      actionBtnHtml = `<button type="button" class="ytlh-ai-action-btn" data-role="ai-chunk-open-settings">⚙ 配置 AI 解锁</button>`;
    } else if (aiState?.loading) {
      actionBtnHtml = `<button type="button" class="ytlh-ai-action-btn" disabled>✨ 拆解中...</button>`;
    } else if (aiState?.data) {
      actionBtnHtml = `<button type="button" class="ytlh-ai-action-btn" data-role="ai-chunk-run" data-force="1">↻ 重新拆解</button>`;
    } else {
      actionBtnHtml = `<button type="button" class="ytlh-ai-action-btn is-primary" data-role="ai-chunk-run">✨ AI 语块拆解</button>`;
    }

    let bodyHtml = '';
    if (!ready) {
      bodyHtml = `<div class="ytlh-ai-chunk-hint">可选功能：配置自己的大模型 Key 后，可深度拆解本句地道口语语块、句式与语境释义。</div>`;
    } else if (aiState?.loading) {
      bodyHtml = `<div class="ytlh-ai-chunk-hint">正在请求 ${escapeHtml(state.aiConfig.model)} 拆解本句语块...</div>`;
    } else if (aiState?.error) {
      bodyHtml = `<div class="ytlh-ai-chunk-err">${escapeHtml(aiState.error)}</div>`;
    } else if (aiState?.data) {
      const { translation, chunks, grammarNote } = aiState.data;
      const transHtml = translation
        ? `<div class="ytlh-ai-chunk-trans"><span class="ytlh-ai-mini-badge">意译</span><span>${escapeHtml(translation)}</span></div>`
        : '';
      const cardsHtml = (chunks || [])
        .map((c, idx) => {
          const isSaved = savedSet.has(VocabStore.normalizeTerm(c.phrase));
          const surfaceDiff =
            c.surface &&
            VocabStore.normalizeTerm(c.surface) !== VocabStore.normalizeTerm(c.phrase);
          return `
            <div class="ytlh-ai-chunk-card">
              <div class="ytlh-ai-chunk-card-top">
                <div class="ytlh-ai-chunk-phrase-wrap">
                  <span class="ytlh-ai-chunk-phrase">${escapeHtml(c.phrase)}</span>
                  ${surfaceDiff ? `<span class="ytlh-detect-surface">句中：${escapeHtml(c.surface)}</span>` : ''}
                </div>
                <button type="button" class="ytlh-ai-save-btn${isSaved ? ' is-saved' : ''}" data-ai-chunk-save="${idx}">
                  ${isSaved ? '已收藏' : '+ 收藏'}
                </button>
              </div>
              ${c.meaning ? `<div class="ytlh-ai-chunk-meaning">${escapeHtml(c.meaning)}</div>` : ''}
              ${c.note ? `<div class="ytlh-ai-chunk-note">${escapeHtml(c.note)}</div>` : ''}
            </div>
          `;
        })
        .join('');
      const grammarHtml = grammarNote
        ? `<div class="ytlh-ai-chunk-grammar">💡 ${escapeHtml(grammarNote)}</div>`
        : '';
      bodyHtml = `${transHtml}<div class="ytlh-ai-chunk-list">${cardsHtml}</div>${grammarHtml}`;
    } else {
      bodyHtml = `<div class="ytlh-ai-chunk-hint">点击上方按钮，由 AI 提取本句地道口语语块并一键加入生词本。</div>`;
    }

    return `
      <div class="ytlh-ai-chunk-section" data-role="ai-chunk-section">
        <div class="ytlh-ai-chunk-header">
          <span class="ytlh-ai-chunk-title">✨ AI 语块拆解</span>
          <div class="ytlh-review-cloze-bar-actions">
            <button type="button" class="ytlh-ai-action-btn" data-role="ai-chunk-ask-gemini-web" title="免 API：复制本句精讲提示词并打开 Gemini 网页（可用 Google AI Pro）">📋 问 Gemini</button>
            ${actionBtnHtml}
          </div>
        </div>
        ${bodyHtml}
      </div>
    `;
  }

  async function runAiChunkBreakdownForDetected(forceRefresh = false) {
    if (!AI || !state.phraseDetect) return;
    if (!isAiReady()) {
      showToast('请先配置并启用 AI 增强', true);
      openAiSettingsModal();
      return;
    }

    const detectRef = state.phraseDetect;
    const mySeq = ++state.aiChunkSeq;
    detectRef.aiChunks = { loading: true, data: null, error: '' };
    renderPhraseDetectPanel();

    try {
      const data = await AI.analyzeSentenceChunks(detectRef.sentenceObj.text, state.aiConfig, {
        force: forceRefresh
      });
      if (mySeq !== state.aiChunkSeq || state.phraseDetect !== detectRef) return;
      detectRef.aiChunks = { loading: false, data, error: '' };
      renderPhraseDetectPanel();
    } catch (err) {
      if (mySeq !== state.aiChunkSeq || state.phraseDetect !== detectRef) return;
      detectRef.aiChunks = {
        loading: false,
        data: null,
        error: err?.message || 'AI 语块拆解失败'
      };
      renderPhraseDetectPanel();
    }
  }

  function bindAiChunkSectionEvents() {
    if (!detectBodyEl || !state.phraseDetect) return;
    const askGeminiWebBtn = detectBodyEl.querySelector('[data-role="ai-chunk-ask-gemini-web"]');
    if (askGeminiWebBtn && AI) {
      askGeminiWebBtn.addEventListener('click', (e) => {
        e.currentTarget.blur();
        const idx = state.phraseDetect.sentenceIndex;
        const prevText = idx > 0 ? state.sentences[idx - 1]?.text || '' : '';
        const nextText = idx + 1 < state.sentences.length ? state.sentences[idx + 1]?.text || '' : '';
        const prompt = AI.buildWebChunkPrompt(state.phraseDetect.sentenceObj.text, prevText, nextText);
        sendPromptToGeminiWeb(prompt, '语块精讲');
      });
    }
    const openSettingsBtn = detectBodyEl.querySelector('[data-role="ai-chunk-open-settings"]');
    if (openSettingsBtn) {
      openSettingsBtn.addEventListener('click', (e) => {
        e.currentTarget.blur();
        openAiSettingsModal();
      });
    }
    const runBtn = detectBodyEl.querySelector('[data-role="ai-chunk-run"]');
    if (runBtn) {
      runBtn.addEventListener('click', (e) => {
        e.currentTarget.blur();
        runAiChunkBreakdownForDetected(e.currentTarget.dataset.force === '1');
      });
    }
    const saveBtns = detectBodyEl.querySelectorAll('[data-ai-chunk-save]');
    for (let i = 0; i < saveBtns.length; i++) {
      saveBtns[i].addEventListener('click', (e) => {
        e.currentTarget.blur();
        const idx = Number(e.currentTarget.dataset.aiChunkSave);
        const chunk = state.phraseDetect?.aiChunks?.data?.chunks?.[idx];
        if (!chunk) return;
        openCollectCard(chunk.phrase, state.phraseDetect.sentenceObj, chunk.meaning);
      });
    }
  }

  function renderPhraseDetectPanel() {
    if (!detectBodyEl || !state.phraseDetect) return;
    const { sentenceIndex, sentenceObj, matches, items, focusedIndex } = state.phraseDetect;

    setDetectHeaderLabels(
      `第 #${sentenceIndex + 1} 句短语`,
      items.length > 0 ? `检测到 ${items.length} 条` : '0 条'
    );

    const savedSet = getSavedNormalizedTermsSet();
    const previewHtml = renderSentenceWithDetectedSpans(
      sentenceObj.text,
      savedSet,
      matches,
      focusedIndex
    );

    // Show sentence preview in fullscreen standalone module (in windowed mode subtitle list is already right above)
    const previewBlock = state.isFullscreen
      ? `<div class="ytlh-detect-sentence-preview">${previewHtml}</div>`
      : '';

    const aiChunkSectionHtml = buildAiChunkSectionHtml(savedSet);

    if (items.length === 0) {
      detectBodyEl.innerHTML = `
        ${previewBlock}
        <div class="ytlh-detect-scroll-wrap">
          <div class="ytlh-detect-empty">离线短语库未检测到已知短语</div>
          ${aiChunkSectionHtml}
        </div>
        <div class="ytlh-detect-hint"><kbd class="ytlh-kbd">B</kbd>/<kbd class="ytlh-kbd">Esc</kbd> 关闭 · <kbd class="ytlh-kbd">Tab</kbd> 下一模块</div>
      `;
      bindAiChunkSectionEvents();
      applySurfaceLayout('fs_detect');
      if (state.isFullscreen) {
        window.requestAnimationFrame(() => syncSurfaceGlass('fs_detect', true));
      }
      return;
    }

    const listHtml = items
      .map((item, idx) => {
        const focusCls = idx === focusedIndex ? ' is-focused' : '';
        const showSurface =
          VocabStore.normalizeTerm(item.surfaceText) !== VocabStore.normalizeTerm(item.matchedPhrase);
        const surfaceHtml = showSurface
          ? `<span class="ytlh-detect-surface">句中：${escapeHtml(item.surfaceText)}</span>`
          : '';
        return `
          <button type="button" class="ytlh-detect-item${focusCls}" data-detect-item-idx="${idx}">
            <div class="ytlh-detect-item-top">
              <span class="ytlh-detect-phrase">${escapeHtml(item.matchedPhrase)}</span>
              ${surfaceHtml}
            </div>
            <div class="ytlh-detect-meaning">${escapeHtml(item.meaning)}</div>
          </button>
        `;
      })
      .join('');

    detectBodyEl.innerHTML = `
      ${previewBlock}
      <div class="ytlh-detect-scroll-wrap">
        <div class="ytlh-detect-list" data-role="detect-list">${listHtml}</div>
        ${aiChunkSectionHtml}
      </div>
      <div class="ytlh-detect-hint">
        <kbd class="ytlh-kbd">↑</kbd><kbd class="ytlh-kbd">↓</kbd> 切换 ·
        <kbd class="ytlh-kbd">Enter</kbd> 收藏 ·
        <kbd class="ytlh-kbd">B</kbd>/<kbd class="ytlh-kbd">Esc</kbd> 关闭 ·
        <kbd class="ytlh-kbd">Tab</kbd> 下一模块
      </div>
    `;

    bindAiChunkSectionEvents();

    const itemBtns = detectBodyEl.querySelectorAll('.ytlh-detect-item');
    for (let i = 0; i < itemBtns.length; i++) {
      itemBtns[i].addEventListener('click', (e) => {
        e.currentTarget.blur();
        const idx = Number(e.currentTarget.dataset.detectItemIdx);
        if (state.phraseDetect && Number.isFinite(idx)) {
          state.phraseDetect.focusedIndex = idx;
          updatePhraseDetectFocusUI();
          openCollectCardFromDetected(idx);
        }
      });
    }

    const previewEl = detectBodyEl.querySelector('.ytlh-detect-sentence-preview');
    if (previewEl) {
      previewEl.addEventListener('click', (e) => {
        const detectedSpan = e.target.closest('.ytlh-detected-phrase');
        if (detectedSpan && state.phraseDetect) {
          const dIdx = Number(detectedSpan.dataset.detectIdx);
          if (Number.isFinite(dIdx) && state.phraseDetect.items[dIdx]) {
            state.phraseDetect.focusedIndex = dIdx;
            updatePhraseDetectFocusUI();
            openCollectCardFromDetected(dIdx);
          }
        }
      });
    }

    if (state.isFullscreen) {
      applySurfaceLayout('fs_detect');
      window.requestAnimationFrame(() => syncSurfaceGlass('fs_detect', true));
    }
  }

  function getRealtimeSentenceIndexFromVideo() {
    if (state.sentences.length === 0) return -1;
    const video = ensureVideoListeners() || getVideoElement();
    if (video && Number.isFinite(video.currentTime)) {
      const idx = findSentenceIndexByVideoTime(state.sentences, video.currentTime);
      if (idx >= 0 && state.sentences[idx]) return idx;
    }
    return 0;
  }

  async function runPhraseDetectForCurrentSentence(shouldPauseVideo, forcedSentenceIndex = -1) {
    if (state.statusType !== 'ready' || state.sentences.length === 0) {
      return;
    }

    let targetIdx =
      Number.isInteger(forcedSentenceIndex) &&
      forcedSentenceIndex >= 0 &&
      state.sentences[forcedSentenceIndex]
        ? forcedSentenceIndex
        : getRealtimeSentenceIndexFromVideo();

    if (targetIdx < 0 || !state.sentences[targetIdx]) {
      targetIdx = 0;
    }

    // Keep cached indices aligned with real-time video.currentTime
    state.selectedSentenceIndex = -1;
    if (state.pausedAtSentenceIndex >= 0 && state.pausedAtSentenceIndex !== targetIdx) {
      state.pausedAtSentenceIndex = -1;
      updatePausedSentenceUI();
    }
    if (state.pauseMode === 'sentence') {
      state.targetSentenceIndex = targetIdx;
    }
    setActiveIndex(targetIdx, false);

    if (state.phraseDetect && state.phraseDetect.sentenceIndex !== targetIdx) {
      applyDetectedUnderlines(state.phraseDetect.sentenceIndex, true);
    }

    const sentenceObj = state.sentences[targetIdx];
    if (!sentenceObj) return;

    if (shouldPauseVideo) {
      const video = ensureVideoListeners();
      if (video && !video.paused) {
        video.pause();
      }
    }

    const detectSeq = ++state.phraseDetectSeq;
    renderDetectLoadingState(`正在扫描第 #${targetIdx + 1} 句的短语搭配...`);

    const { matches, items } = await Dict.scanSentenceForPhrases(sentenceObj.text);

    if (
      detectSeq !== state.phraseDetectSeq ||
      state.activeView !== 'detect' ||
      state.sentences[targetIdx] !== sentenceObj
    ) {
      return;
    }

    state.phraseDetect = {
      sentenceIndex: targetIdx,
      sentenceObj,
      matches,
      items,
      focusedIndex: 0,
      aiChunks: null
    };

    applyDetectedUnderlines(targetIdx, false);
    renderPhraseDetectPanel();

    if (!state.isFullscreen && itemElements[targetIdx]) {
      itemElements[targetIdx].scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  // --- Stage 2 Playback Actions ---
  function getCurrentReferenceIndex() {
    if (state.sentences.length === 0) return -1;
    if (state.pausedAtSentenceIndex >= 0) return state.pausedAtSentenceIndex;
    if (state.activeIndex >= 0) return state.activeIndex;
    const video = getVideoElement();
    if (video && Number.isFinite(video.currentTime)) {
      return findActiveSentenceIndex(state.sentences, video.currentTime);
    }
    return 0;
  }

  function jumpToSentence(index) {
    const sentence = state.sentences[index];
    if (!sentence) return;
    const video = ensureVideoListeners();
    if (!video) return;

    state.selectedSentenceIndex = index;
    state.manualScrollUntil = 0;
    state.targetSentenceIndex = index;
    state.pausedAtSentenceIndex = -1;
    state.internalSeekGuardUntil = Date.now() + 300;
    state.internalPlayGuardUntil = Date.now() + 300;

    video.currentTime = sentence.start;
    if (video.paused) {
      video.play().catch(() => {});
    }
    updatePausedSentenceUI();
    setActiveIndex(index, true);

    if (state.activeView === 'detect') {
      runPhraseDetectForCurrentSentence(false, index);
    }
  }

  function replayCurrentSentence() {
    if (state.sentences.length === 0) return;
    const cur = getCurrentReferenceIndex();
    jumpToSentence(cur >= 0 ? cur : 0);
  }

  function stepSentence(delta) {
    if (state.sentences.length === 0) return;
    const cur = getCurrentReferenceIndex();
    const targetIdx = cur < 0 ? 0 : clamp(cur + delta, 0, state.sentences.length - 1);
    jumpToSentence(targetIdx);
  }

  function togglePlayPause() {
    const video = ensureVideoListeners();
    if (!video) return;

    if (!video.paused) {
      video.pause();
      return;
    }

    if (
      state.pauseMode === 'sentence' &&
      state.pausedAtSentenceIndex >= 0 &&
      state.sentences.length > 0
    ) {
      const nextIdx = state.pausedAtSentenceIndex + 1;
      state.pausedAtSentenceIndex = -1;
      if (nextIdx < state.sentences.length) {
        state.targetSentenceIndex = nextIdx;
        const nextSentence = state.sentences[nextIdx];
        if (video.currentTime >= nextSentence.end - 0.05) {
          state.internalSeekGuardUntil = Date.now() + 300;
          video.currentTime = nextSentence.start;
        }
      } else {
        state.targetSentenceIndex = -1;
      }
      updatePausedSentenceUI();
    } else if (state.pauseMode === 'sentence' && state.sentences.length > 0) {
      const idx = findActiveSentenceIndex(state.sentences, video.currentTime);
      if (idx >= 0) {
        state.targetSentenceIndex = idx;
      }
    }

    state.internalPlayGuardUntil = Date.now() + 300;
    video.play().catch(() => {});
  }

  function togglePauseMode() {
    const wasAutoPaused = state.pausedAtSentenceIndex >= 0;
    state.pauseMode = state.pauseMode === 'sentence' ? 'continuous' : 'sentence';

    if (state.pauseMode === 'continuous') {
      state.pausedAtSentenceIndex = -1;
      state.targetSentenceIndex = -1;
      if (wasAutoPaused) {
        const video = ensureVideoListeners();
        if (video && video.paused) {
          state.internalPlayGuardUntil = Date.now() + 300;
          video.play().catch(() => {});
        }
      }
      if (!isSyncLoopNeeded()) {
        stopSyncLoop();
      }
      if (state.activeView === 'hidden' || state.activeView === 'vocab' || state.activeView === 'review') {
        showToast('逐句暂停：已关闭（连续播放）');
      }
    } else {
      syncTargetWithCurrentVideoTime({ preserveAutoPause: true });
      if (isSyncLoopNeeded()) {
        ensureVideoListeners();
        startSyncLoop();
      }
      if (state.activeView === 'hidden' || state.activeView === 'vocab' || state.activeView === 'review') {
        showToast('逐句暂停：已开启');
      }
    }

    updateControlsUI();
    updatePausedSentenceUI();
  }

  function toggleBlindMode() {
    state.subtitlesHidden = !state.subtitlesHidden;
    updateControlsUI();
  }

  // --- Editable target detection (works across Shadow DOM & YouTube search/comments via composedPath) ---
  function isElementEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      return true;
    }
    if (el.isContentEditable) return true;
    const ce = el.getAttribute?.('contenteditable');
    if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
    return false;
  }

  function isPanelEditableEvent(e) {
    if (!shadowRoot) return false;
    if (typeof e.composedPath === 'function') {
      const path = e.composedPath();
      for (let i = 0; i < path.length; i++) {
        const node = path[i];
        if (node === shadowRoot || node === hostEl) break;
        if (isElementEditable(node)) return true;
      }
    }
    if (isElementEditable(shadowRoot.activeElement)) return true;
    return false;
  }

  function isEditableEvent(e) {
    if (typeof e.composedPath === 'function') {
      const path = e.composedPath();
      for (let i = 0; i < path.length; i++) {
        if (isElementEditable(path[i])) return true;
      }
    }
    if (isElementEditable(e.target)) return true;
    if (isElementEditable(document.activeElement)) return true;
    if (isElementEditable(shadowRoot?.activeElement)) return true;
    return false;
  }

  // --- Capture-phase keyboard handlers (keydown + keyup) ---
  function onGlobalKeyDown(e) {
    if (!state.isWatchPage) return;

    // Never hijack modifier combos (Ctrl+..., Alt+..., Meta+...)
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    // Never trigger ANY shortcut when any input/textarea/contenteditable/YouTube search box is focused
    if (isEditableEvent(e)) return;

    // While AI settings modal or collect modal card is open: Esc closes it, H hides all, other keys stay blocked
    if (state.aiSettingsOpen) {
      if (e.code === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closeAiSettingsModal();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      return;
    }

    if (state.collectCard) {
      if (e.code === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closeCollectCard(true);
        return;
      }
      if (e.code === 'KeyH' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!e.repeat) {
          toggleHideAllByH();
        }
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      return;
    }

    // While dragging or resizing, suppress non-modifier shortcuts
    if (state.isDragging || state.isResizing) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      return;
    }

    // 1. Tab: cycle subtitles -> detect -> vocab -> review -> hidden (orb) -> subtitles
    // Always intercepts default browser focus jump!
    if (e.code === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      blurNonEditableFocus();
      if (!e.repeat) {
        cycleActiveView(e.shiftKey ? -1 : 1);
      }
      return;
    }

    // 2. B: directly open phrase detection (current sentence) / press B again to close
    if (e.code === 'KeyB' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      blurNonEditableFocus();
      if (!e.repeat) {
        togglePhraseDetectByB();
      }
      return;
    }

    // 3. H: toggle hide all (to orb) / restore
    if (e.code === 'KeyH' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      blurNonEditableFocus();
      if (!e.repeat) {
        toggleHideAllByH();
      }
      return;
    }

    // 4. S: toggle sentence pause globally (decoupled from panel visibility / orb / fullscreen)
    if (e.code === 'KeyS' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      blurNonEditableFocus();
      if (!e.repeat) {
        togglePauseMode();
      }
      return;
    }

    // Note: L / W / E are intentionally NOT bound!
    // If panel/modules are hidden (orb only), let YouTube handle all remaining keys natively.
    if (state.activeView === 'hidden') return;

    // 4. Review view shortcuts (1-4 / Enter / Esc)
    if (state.activeView === 'review' && state.reviewSession) {
      const sess = state.reviewSession;
      if (e.code === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        exitReviewSession();
        return;
      }
      if (sess.step === 1 && sess.choiceData && !sess.choiceData.skipped && !sess.choiceData.answered) {
        const digitMap = { Digit1: 0, Digit2: 1, Digit3: 2, Digit4: 3 };
        if (Object.prototype.hasOwnProperty.call(digitMap, e.code)) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          handleReviewChoiceSelect(digitMap[e.code]);
          return;
        }
      }
      if (sess.step === 3) {
        const ratingMap = { Digit1: 1, Digit2: 2, Digit3: 3, Digit4: 4 };
        if (Object.prototype.hasOwnProperty.call(ratingMap, e.code)) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          if (!e.repeat) {
            finishCurrentReviewItem(sess.sentenceDraft.trim(), ratingMap[e.code]);
          }
          return;
        }
      }
      if (e.code === 'Enter' || e.code === 'NumpadEnter') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (sess.step === 1 && sess.choiceData?.answered) {
          enterClozeStep();
        } else if (sess.step === 2 && sess.clozeData?.submitted) {
          enterSentenceStep();
        }
        return;
      }
      // Allow F (YouTube fullscreen toggle) while blocking stray YouTube hotkeys during review
      if (e.code !== 'KeyF') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
      return;
    }

    // 5. Phrase Detection view navigation (ArrowUp / ArrowDown / Enter / Esc)
    if (state.activeView === 'detect') {
      if (e.code === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!e.repeat) closePhraseDetectView();
        return;
      }
      if (e.code === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        movePhraseDetectFocus(1);
        return;
      }
      if (e.code === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        movePhraseDetectFocus(-1);
        return;
      }
      if (e.code === 'Enter' || e.code === 'NumpadEnter') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!e.repeat && state.phraseDetect && state.phraseDetect.items.length > 0) {
          openCollectCardFromDetected(state.phraseDetect.focusedIndex);
        }
        return;
      }
    }

    // 6. Learning operation shortcuts (Space, R, Enter, ←/→, S, V) active in subtitles & detect views
    if (state.activeView !== 'subtitles' && state.activeView !== 'detect') return;
    if (!LEARNING_SHORTCUT_CODES.has(e.code)) return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    blurNonEditableFocus();

    if (e.repeat) return;

    switch (e.code) {
      case 'Space':
        togglePlayPause();
        break;
      case 'KeyR':
      case 'Enter':
      case 'NumpadEnter':
        replayCurrentSentence();
        break;
      case 'ArrowRight':
        stepSentence(1);
        break;
      case 'ArrowLeft':
        stepSentence(-1);
        break;
      case 'KeyV':
        toggleBlindMode();
        break;
      case 'KeyZ':
        cycleBilingualMode();
        break;
      default:
        break;
    }
  }

  function onGlobalKeyUp(e) {
    if (!state.isWatchPage) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isEditableEvent(e)) return;

    if (state.aiSettingsOpen || state.collectCard || state.isDragging || state.isResizing) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      return;
    }

    if (e.code === 'Tab' || (!e.shiftKey && (e.code === 'KeyB' || e.code === 'KeyH' || e.code === 'KeyS'))) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      return;
    }

    if (state.activeView === 'hidden') return;

    if (
      state.activeView === 'detect' &&
      (e.code === 'ArrowUp' || e.code === 'ArrowDown' || e.code === 'Enter' || e.code === 'NumpadEnter' || e.code === 'Escape')
    ) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      return;
    }

    if (
      (state.activeView === 'subtitles' || state.activeView === 'detect') &&
      LEARNING_SHORTCUT_CODES.has(e.code)
    ) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }
  }

  // --- Binary search & high-precision rAF sync loop ---
  function findSentenceIndexByVideoTime(sentences, currentTime) {
    if (!sentences || sentences.length === 0 || !Number.isFinite(currentTime)) return -1;
    // Tiny 5ms epsilon absorbs float precision when seeking to exact sentence.start,
    // while staying well below the 35ms sentence-end auto-pause lead time.
    const t = currentTime + 0.005;
    if (t < sentences[0].start) return -1;

    let lo = 0;
    let hi = sentences.length - 1;
    let ans = 0;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sentences[mid].start <= t) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function findActiveSentenceIndex(sentences, currentTime) {
    if (!sentences || sentences.length === 0) return -1;
    const t = currentTime + 0.06;
    if (t < sentences[0].start) return -1;

    let lo = 0;
    let hi = sentences.length - 1;
    let ans = 0;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sentences[mid].start <= t) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function setActiveIndex(newIndex, forceScroll) {
    if (newIndex === state.activeIndex && !forceScroll) return;

    if (state.activeIndex >= 0 && itemElements[state.activeIndex]) {
      itemElements[state.activeIndex].classList.remove('is-active');
    }

    state.activeIndex = newIndex;
    if (state.selectedSentenceIndex >= 0 && state.selectedSentenceIndex !== newIndex) {
      state.selectedSentenceIndex = -1;
    }

    if (newIndex >= 0 && itemElements[newIndex]) {
      const el = itemElements[newIndex];
      el.classList.add('is-active');
      if (footerRightEl) {
        footerRightEl.textContent = `${newIndex + 1} / ${state.sentences.length}`;
      }

      if (
        isSubtitleSyncActive() &&
        !state.isDragging &&
        !state.isResizing &&
        !state.collectCard &&
        (forceScroll || Date.now() >= state.manualScrollUntil)
      ) {
        el.scrollIntoView({
          block: 'center',
          behavior: 'smooth'
        });
      }
    } else if (footerRightEl) {
      footerRightEl.textContent = `0 / ${state.sentences.length}`;
    }
  }

  function syncFrame() {
    if (!isSyncLoopNeeded()) {
      state.rafId = null;
      return;
    }

    if (state.adPlaying || isAdShowingInDom()) {
      state.rafId = window.requestAnimationFrame(syncFrame);
      return;
    }

    const video = ensureVideoListeners();
    if (video && Number.isFinite(video.currentTime)) {
      const t = video.currentTime;

      if (state.pauseMode === 'sentence') {
        if (state.pausedAtSentenceIndex >= 0) {
          setActiveIndex(state.pausedAtSentenceIndex, false);
        } else if (!video.paused) {
          if (state.targetSentenceIndex < 0) {
            const idx = findActiveSentenceIndex(state.sentences, t);
            if (idx >= 0) {
              state.targetSentenceIndex = idx;
            }
          }

          if (state.targetSentenceIndex >= 0) {
            const target = state.sentences[state.targetSentenceIndex];
            const isSettlingSeek = video.seeking || Date.now() < state.internalSeekGuardUntil;
            if (target && !isSettlingSeek && t >= target.end - 0.035) {
              video.pause();
              state.pausedAtSentenceIndex = state.targetSentenceIndex;
              setActiveIndex(state.targetSentenceIndex, false);
              updatePausedSentenceUI();
            } else if (target && t >= target.start - 0.06) {
              setActiveIndex(state.targetSentenceIndex, false);
            } else if (!isSettlingSeek) {
              const idx = findActiveSentenceIndex(state.sentences, t);
              setActiveIndex(idx, false);
            }
          }
        } else {
          const idx =
            state.targetSentenceIndex >= 0
              ? state.targetSentenceIndex
              : findActiveSentenceIndex(state.sentences, t);
          setActiveIndex(idx, false);
        }
      } else {
        const idx = findActiveSentenceIndex(state.sentences, t);
        setActiveIndex(idx, false);
      }
    }

    state.rafId = window.requestAnimationFrame(syncFrame);
  }

  function startSyncLoop() {
    if (state.rafId !== null) return;
    state.rafId = window.requestAnimationFrame(syncFrame);
  }

  function stopSyncLoop() {
    if (state.rafId !== null) {
      window.cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
  }

  // --- Handle SPA navigation & URL changes ---
  // Every video page open, refresh, or switch to a new video restores default display (subtitles + expanded footer).
  function handleRouteChange(forcedVideoId) {
    const href = window.location.href;
    const urlVideoId = getWatchVideoId(href);
    const videoId = urlVideoId || (typeof forcedVideoId === 'string' ? forcedVideoId : '');
    const isWatch = Boolean(videoId);

    const videoChanged = videoId !== state.videoId;
    state.lastHref = href;
    state.isWatchPage = isWatch;
    state.isFullscreen = isBrowserFullscreen();

    if (!isWatch) {
      state.videoId = '';
      state.adPlaying = false;
      state.lastVideoDuration = NaN;
      resetSubtitleState();
      syncModeAndVisibility();
      return;
    }

    mountUI();
    ensureAdClassObserver();
    ensureVideoListeners();

    if (videoChanged) {
      state.videoId = videoId;
      state.adPlaying = isAdShowingInDom();
      state.lastVideoDuration = NaN;
      state.lastForceReinitAt = 0;
      state.interceptedCache.delete(videoId);
      state.zhInterceptedCache.delete(videoId);
      state.footerMinimized = false;
      state.lastVisibleView = 'subtitles';
      state.prevViewBeforeB = 'subtitles';
      resetSubtitleState();
      const video = ensureVideoListeners();
      if (video && Number.isFinite(video.duration) && video.duration > 0) {
        state.lastVideoDuration = video.duration;
      }
      setActiveView('subtitles', { pauseVideo: false });
      return;
    }

    syncModeAndVisibility();
  }

  function handleFullscreenChange() {
    const nowFs = isBrowserFullscreen();
    const changed = nowFs !== state.isFullscreen;
    state.isFullscreen = nowFs;

    syncHostMountTarget();

    if (changed && state.isWatchPage) {
      if (nowFs) {
        // Entering fullscreen: default to standalone subtitles module (unless user intentionally hid everything)
        if (state.activeView !== 'hidden') {
          setActiveView('subtitles', { pauseVideo: false });
        } else {
          syncModeAndVisibility();
        }
      } else {
        // Exiting fullscreen: return to windowed single panel cleanly
        const target = state.activeView === 'hidden' ? 'subtitles' : state.activeView;
        setActiveView(target, { pauseVideo: false });
      }
      return;
    }

    applyAllLayouts();
    window.requestAnimationFrame(() => {
      syncAllGlass(true);
    });
  }

  // --- Listen to messages from MAIN world page-bridge.js ---
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== MSG_SOURCE_MAIN) return;

    if (data.type === 'YT_NAVIGATE_FINISH') {
      handleRouteChange();
      return;
    }

    if (data.type === 'AD_STATE_CHANGED' && data.payload) {
      handleAdStateTransition(Boolean(data.payload.adPlaying), 'bridge');
      return;
    }

    if (data.type === 'PLAYER_VIDEO_CHANGED' && data.payload?.videoId) {
      const nextVid = data.payload.videoId;
      if (state.isWatchPage && nextVid && nextVid === getWatchVideoId(window.location.href)) {
        if (nextVid !== state.videoId) {
          handleRouteChange(nextVid);
        } else if (Date.now() - state.lastForceReinitAt >= 1200) {
          reinitializeSubtitlesForCurrentVideo({
            forceRefresh: true,
            reason: 'player-video-changed'
          });
        }
      }
      return;
    }

    if (data.type === 'TIMEDTEXT_INTERCEPTED' && data.payload?.videoId) {
      const payload = data.payload;
      if (state.adPlaying || isAdShowingInDom()) {
        return;
      }
      state.interceptedCache.set(payload.videoId, payload);

      if (
        payload.videoId === state.videoId &&
        (state.activeView === 'subtitles' || state.activeView === 'detect') &&
        state.statusType !== 'ready'
      ) {
        applySubtitlePayload(payload);
      }
      return;
    }

    if (data.type === 'ZH_TIMEDTEXT_INTERCEPTED' && data.payload?.videoId) {
      const payload = data.payload;
      if (state.adPlaying || isAdShowingInDom()) {
        return;
      }
      state.zhInterceptedCache.set(payload.videoId, payload);
      if (payload.videoId === state.videoId && state.statusType === 'ready' && state.sentences.length > 0) {
        applyChineseSubtitlePayload(payload, { silent: false });
      }
      return;
    }

    if (data.type === 'ZH_SUBTITLES_RESULT' && data.payload) {
      const payload = data.payload;
      if (payload.videoId !== state.videoId || payload.requestId !== state.activeZhRequestId) {
        return;
      }
      if (payload.ok) {
        state.zhInterceptedCache.set(payload.videoId, payload);
        applyChineseSubtitlePayload(payload, { silent: false });
      } else {
        state.zhStatus = payload.reason === 'ZH_POT_GATED' ? 'gated' : 'empty';
        state.zhStatusMessage = payload.message || '当前视频暂无可用中文字幕';
        updateControlsUI();
        if (state.bilingualMode !== 'off' && payload.reason !== 'AD_PLAYING') {
          showToast(state.zhStatusMessage, true);
        }
      }
      return;
    }

    if (data.type === 'SUBTITLES_RESULT' && data.payload) {
      const payload = data.payload;
      if (payload.videoId !== state.videoId || payload.requestId !== state.activeRequestId) {
        return;
      }

      if (payload.ok) {
        state.interceptedCache.set(payload.videoId, payload);
        applySubtitlePayload(payload);
      } else {
        const diagnostics = payload.diagnostics || [];
        if (payload.reason === 'AD_PLAYING' || state.adPlaying || isAdShowingInDom()) {
          state.adPlaying = true;
          renderAdWaitingState(diagnostics);
          return;
        }

        if (payload.reason === 'FETCH_FAILED' || payload.reason === 'PLAYER_DATA_UNAVAILABLE') {
          if (scheduleSubtitleAutoRetry(payload.reason, diagnostics)) {
            return;
          }
        }

        clearSubtitleTimers();
        state.loading = false;
        state.sentences = [];
        state.diagnostics = diagnostics;

        if (payload.reason === 'NO_SUBTITLES') {
          state.statusType = 'empty';
          state.statusTitle = '该视频没有字幕';
          state.statusDesc = '当前 YouTube 视频未提供任何字幕轨道。';
        } else if (payload.reason === 'NO_ENGLISH_SUBTITLES') {
          state.statusType = 'empty';
          state.statusTitle = '该视频没有英文字幕';
          const langs = Array.isArray(payload.availableLangs) ? payload.availableLangs.join('、') : '';
          state.statusDesc = langs
            ? `该视频仅有其他语言字幕：${langs}`
            : '当前视频未提供英文字幕轨道。';
        } else {
          state.statusType = 'error';
          state.statusTitle = '未能获取到字幕';
          state.statusDesc = payload.message || '请展开下方排查信息或打开控制台查看报错。';
          console.warn('[ListenLoop] 获取字幕失败:', payload.reason, diagnostics);
        }

        renderSubtitlesView();
        if (state.activeView === 'detect') {
          state.pendingDetectAfterLoad = false;
          renderDetectEmptyState(state.statusTitle || '未能获取字幕');
        }
      }
    }
  });

  // Global document capture-phase shortcut listeners (decoupled from panel DOM & visibility state)
  document.addEventListener('keydown', onGlobalKeyDown, true);
  document.addEventListener('keyup', onGlobalKeyUp, true);
  window.addEventListener(
    'wheel',
    (e) => {
      if (state.isDragging || state.isResizing) {
        e.preventDefault();
      }
    },
    { capture: true, passive: false }
  );
  window.addEventListener('yt-navigate-finish', handleRouteChange);
  window.addEventListener('popstate', handleRouteChange);
  window.addEventListener('resize', applyAllLayouts);
  document.addEventListener('fullscreenchange', handleFullscreenChange);
  document.addEventListener('webkitfullscreenchange', handleFullscreenChange);

  setInterval(() => {
    const urlVid = getWatchVideoId(window.location.href);
    if (window.location.href !== state.lastHref || urlVid !== state.videoId) {
      handleRouteChange();
      return;
    }
    if (state.isWatchPage) {
      ensureAdClassObserver();
      const nowAd = isAdShowingInDom();
      if (nowAd !== state.adPlaying && nowAd) {
        handleAdStateTransition(true, 'poll');
      }
      ensureVideoListeners();
      onVideoDurationChange();
    }
  }, 800);

  // Initial check
  handleRouteChange();
})();
