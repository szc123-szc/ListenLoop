/**
 * ListenLoop Android App — Bottom Panel Listening & Offline FSRS Review Controller
 *
 * Connects to MainActivity via window.ListenLoopNative & window.__LL_ON_NATIVE_EVENT__,
 * reusing the exact same desktop SubtitleParser, DictService, FSRS-4.5, VocabStore,
 * ReviewEngine, and optional BYOK AI engine bundled into APK assets/shared/.
 */
(function () {
  const Parser = window.YTListeningParser;
  const Dict = window.YTListeningDict;
  const FSRS = window.YTListeningFSRS;
  const VocabStore = window.YTListeningVocabStore;
  const Review = window.YTListeningReview;
  const AI = window.YTListeningAI || null;
  function getNative() {
    return window.ListenLoopNative || null;
  }

  const PREF_KEY = 'ytlh_android_prefs';
  const BILINGUAL_CYCLE = ['off', 'peek', 'show'];
  const RATE_CYCLE = [1.0, 0.8, 0.9, 1.25];
  const QUALITY_LABELS = {
    highres: '4K',
    hd2160: '2160p',
    hd1440: '1440p',
    hd1080: '1080p',
    hd720: '720p',
    large: '480p',
    medium: '360p',
    small: '240p',
    tiny: '144p',
    auto: '自动'
  };

  const state = {
    activeTab: 'listen', // 'listen' | 'review' | 'vocab' | 'sync' | 'settings'

    // Active YouTube video & subtitle state
    videoId: '',
    videoTitle: '',
    sentences: [],
    zhTranslations: [],
    subtitleStatus: 'idle', // 'idle' | 'loading' | 'ready' | 'empty'
    subtitleMessage: '',
    activeIndex: -1,
    currentTime: 0,
    paused: true,
    adPlaying: false,
    qualityCurrent: 'auto',
    qualityLevels: [],
    playbackRate: 1.0,

    // Listening controls
    pauseMode: 'sentence', // 'sentence' | 'continuous'
    blindMode: false,
    bilingualMode: 'off', // 'off' | 'peek' | 'show'
    targetSentenceIndex: -1,
    pausedAtSentenceIndex: -1,
    seekGuardUntil: 0,
    manualScrollUntil: 0,
    aiTranslations: new Map(), // idx -> { loading, translation, nuance, error, collapsed }

    // Phrase detection drawer
    detectOpen: false,
    detectData: null, // { sentenceIndex, sentenceObj, items, aiChunks }
    detectSeq: 0,

    // Vocab & Review
    vocabList: [],
    dailyReview: Review.createEmptyDaily(),
    vocabSearch: '',
    vocabFilter: 'all',
    expandedSentenceIds: new Set(),
    reviewSession: null,

    // Settings & Preferences
    aiConfig: AI ? AI.getDefaultConfig() : { enabled: false },
    prefs: { ttsLang: 'en-US', ttsRate: 0.95 },

    modalOpen: false,
    toastTimer: null
  };

  let sentenceRowEls = [];

  const mainEl = document.getElementById('main-content');
  const modalBackdropEl = document.getElementById('modal-backdrop');
  const toastEl = document.getElementById('toast');
  const fileInputEl = document.getElementById('json-file-input');
  const badgeDueEl = document.getElementById('badge-due');
  const badgeVocabEl = document.getElementById('badge-vocab');
  const tabBtns = Array.from(document.querySelectorAll('.ll-tab[data-tab]'));

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escapeRegExp(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function formatTs(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(r).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function showToast(msg, isWarn) {
    toastEl.textContent = String(msg || '');
    toastEl.className = `ll-toast${isWarn ? ' is-warn' : ''}`;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => toastEl.classList.add('ll-hidden'), 2600);
  }

  function isAiReady() {
    return Boolean(AI && AI.isConfigUsable(state.aiConfig, true));
  }

  function sendPlayerCmd(cmd) {
    const n = getNative();
    if (n && typeof n.playerCommand === 'function') {
      n.playerCommand(JSON.stringify(cmd));
    }
  }

  function speakEnglish(text) {
    const clean = String(text || '').trim();
    if (!clean || typeof window.speechSynthesis === 'undefined') return;
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(clean);
      u.lang = state.prefs.ttsLang || 'en-US';
      u.rate = Number(state.prefs.ttsRate) || 0.95;
      window.speechSynthesis.speak(u);
    } catch (_) {}
  }

  function getSavedTermsSet() {
    const set = new Set();
    for (let i = 0; i < state.vocabList.length; i++) {
      const norm = VocabStore.normalizeTerm(state.vocabList[i].term);
      if (norm) set.add(norm);
    }
    return set;
  }

  function computeStats() {
    const now = Date.now();
    let dueCount = 0;
    let newCount = 0;
    let masteredCount = 0;
    for (let i = 0; i < state.vocabList.length; i++) {
      const st = FSRS.getDueStatus(state.vocabList[i]?.review?.fsrs, now);
      if (st.code === 'new') newCount += 1;
      else if (st.code === 'due') dueCount += 1;
      else masteredCount += 1;
    }
    const today = Review.getTodayDateStr();
    const reviewedToday = state.dailyReview.date === today ? state.dailyReview.reviewedIds.length : 0;
    return {
      total: state.vocabList.length,
      dueCount,
      newCount,
      masteredCount,
      todoCount: dueCount + newCount,
      reviewedToday
    };
  }

  function updateNavBadges() {
    const st = computeStats();
    badgeDueEl.textContent = st.todoCount > 99 ? '99+' : String(st.todoCount);
    badgeDueEl.classList.toggle('ll-hidden', st.todoCount === 0);
    badgeVocabEl.textContent = st.total > 999 ? '999+' : String(st.total);
    badgeVocabEl.classList.toggle('ll-hidden', st.total === 0);
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    tabBtns.forEach((b) => b.classList.toggle('is-active', b.dataset.tab === tabName));
    const n = getNative();
    if (n && typeof n.setPlayerVisible === 'function') {
      n.setPlayerVisible(tabName === 'listen' && Boolean(state.videoId));
    }
    renderCurrentTab();
  }

  function renderCurrentTab() {
    updateNavBadges();
    if (state.activeTab === 'listen') renderListenTab();
    else if (state.activeTab === 'review') renderReviewTab();
    else if (state.activeTab === 'vocab') renderVocabTab();
    else if (state.activeTab === 'sync') renderSyncTab();
    else renderSettingsTab();
  }

  // =========================================================================
  // Native Event Receiver (from Top YouTube Player WebView via MainActivity)
  // =========================================================================
  function findSentenceIndex(timeSec) {
    const list = state.sentences;
    if (!list.length || !Number.isFinite(timeSec)) return -1;
    const t = timeSec + 0.04;
    if (t < list[0].start) return -1;
    let lo = 0;
    let hi = list.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].start <= t) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function handleTimeUpdate(ev) {
    const prevPaused = state.paused;
    state.currentTime = Number(ev.currentTime) || 0;
    state.paused = Boolean(ev.paused);
    state.adPlaying = Boolean(ev.adPlaying);

    if (prevPaused !== state.paused) {
      const playBtn = mainEl.querySelector('[data-action="toggle-play"]');
      if (playBtn) playBtn.textContent = state.paused ? '▶ 播放' : '⏸ 暂停';
    }

    if (state.adPlaying || state.sentences.length === 0) return;

    const now = Date.now();
    // Sentence-end auto pause check
    if (
      state.pauseMode === 'sentence' &&
      !state.paused &&
      now >= state.seekGuardUntil &&
      state.targetSentenceIndex >= 0 &&
      state.sentences[state.targetSentenceIndex]
    ) {
      const target = state.sentences[state.targetSentenceIndex];
      const nextSent = state.sentences[state.targetSentenceIndex + 1];
      const stopAt = nextSent ? Math.min(target.end, nextSent.start) : target.end;
      if (state.currentTime >= stopAt - 0.045) {
        state.pausedAtSentenceIndex = state.targetSentenceIndex;
        sendPlayerCmd({ action: 'pause' });
        updateActiveSentenceHighlight(state.targetSentenceIndex, false);
        return;
      }
    }

    const idx = findSentenceIndex(state.currentTime);
    if (idx >= 0 && idx !== state.activeIndex) {
      if (state.pauseMode === 'sentence' && state.pausedAtSentenceIndex < 0 && now >= state.seekGuardUntil) {
        state.targetSentenceIndex = idx;
      }
      updateActiveSentenceHighlight(idx, true);
    }
  }

  function updateActiveSentenceHighlight(newIdx, allowScroll) {
    const oldIdx = state.activeIndex;
    state.activeIndex = newIdx;
    if (state.activeTab !== 'listen') return;

    if (oldIdx >= 0 && sentenceRowEls[oldIdx]) {
      sentenceRowEls[oldIdx].classList.remove('is-active', 'is-paused-end');
    }
    if (newIdx >= 0 && sentenceRowEls[newIdx]) {
      sentenceRowEls[newIdx].classList.add('is-active');
      sentenceRowEls[newIdx].classList.toggle(
        'is-paused-end',
        state.pauseMode === 'sentence' && state.pausedAtSentenceIndex === newIdx
      );
      if (allowScroll && Date.now() >= state.manualScrollUntil) {
        try {
          sentenceRowEls[newIdx].scrollIntoView({ block: 'center', behavior: 'smooth' });
        } catch (_) {}
      }
    }
  }

  window.__LL_ON_NATIVE_EVENT__ = function (ev) {
    if (!ev || typeof ev !== 'object') return;

    if (ev.type === 'VIDEO_OPENED' && ev.videoId) {
      state.videoId = ev.videoId;
      state.videoTitle = '';
      state.sentences = [];
      state.zhTranslations = [];
      state.subtitleStatus = 'loading';
      state.subtitleMessage = '正在拦截 YouTube 字幕轨...';
      state.activeIndex = -1;
      state.targetSentenceIndex = -1;
      state.pausedAtSentenceIndex = -1;
      state.qualityCurrent = 'auto';
      state.qualityLevels = [];
      state.playbackRate = 1.0;
      state.detectOpen = false;
      state.detectData = null;
      state.aiTranslations.clear();
      AI?.clearSessionCaches();
      switchTab('listen');
      return;
    }

    if (ev.type === 'QUALITY_INFO') {
      if (ev.current) state.qualityCurrent = String(ev.current);
      if (Array.isArray(ev.levels) && ev.levels.length > 0) {
        state.qualityLevels = ev.levels;
      }
      const qBtn = mainEl.querySelector('[data-action="open-quality"]');
      if (qBtn) {
        const lbl = QUALITY_LABELS[state.qualityCurrent] || '画质';
        qBtn.textContent = `画质:${lbl}`;
      }
      return;
    }

    if (ev.type === 'VIDEO_META' && ev.title) {
      state.videoTitle = ev.title;
      return;
    }

    if (ev.type === 'TIME_UPDATE') {
      handleTimeUpdate(ev);
      return;
    }

    if (ev.type === 'EN_TIMEDTEXT' && ev.body) {
      try {
        const parsed = Parser.parseSubtitles(ev.body, ev.fmt || 'json3');
        if (parsed && parsed.length > 0) {
          state.sentences = parsed;
          state.subtitleStatus = 'ready';
          state.subtitleMessage = '';
          state.targetSentenceIndex = 0;
          state.pausedAtSentenceIndex = -1;
          sendPlayerCmd({ action: 'setBlind', hidden: state.blindMode });
          if (state.bilingualMode !== 'off') {
            sendPlayerCmd({ action: 'requestZh' });
          }
          if (state.activeTab === 'listen') renderListenTab();
          showToast(`已加载 ${parsed.length} 句英文字幕`, false);
        }
      } catch (err) {
        state.subtitleStatus = 'empty';
        state.subtitleMessage = `字幕解析异常：${err?.message || ''}`;
        if (state.activeTab === 'listen') renderListenTab();
      }
      return;
    }

    if (ev.type === 'ZH_TIMEDTEXT' && ev.body && state.sentences.length > 0) {
      try {
        const zhCues = Parser.parseRawCues ? Parser.parseRawCues(ev.body, ev.fmt || 'json3') : Parser.parseSubtitles(ev.body, ev.fmt || 'json3');
        if (zhCues && zhCues.length > 0) {
          state.zhTranslations = Parser.alignBilingualSubtitles(state.sentences, zhCues);
          if (state.bilingualMode === 'off') {
            state.bilingualMode = 'show';
          }
          if (state.activeTab === 'listen') renderListenTab();
          showToast('双语中文字幕已同步对齐', false);
        }
      } catch (_) {}
      return;
    }

    if (ev.type === 'SUBTITLES_STATUS') {
      if (state.sentences.length === 0) {
        state.subtitleStatus = 'empty';
        state.subtitleMessage = ev.message || '暂未获取到英文字幕';
        if (state.activeTab === 'listen') renderListenTab();
      }
      return;
    }

    if (ev.type === 'ZH_STATUS' && ev.message) {
      showToast(ev.message, true);
    }
  };

  window.__LL_HANDLE_BACK__ = function () {
    if (state.modalOpen) {
      closeModal();
      return true;
    }
    if (state.activeTab === 'listen' && state.detectOpen) {
      state.detectOpen = false;
      renderListenTab();
      return true;
    }
    if (state.activeTab === 'review' && state.reviewSession) {
      state.reviewSession = null;
      renderReviewTab();
      return true;
    }
    if (state.activeTab !== 'listen') {
      switchTab('listen');
      return true;
    }
    return false;
  };

  // =========================================================================
  // Tab 1: Listen (Split-screen YouTube Subtitles + Tap Word + Phrase Detect)
  // =========================================================================
  function jumpToSentence(idx) {
    if (idx < 0 || idx >= state.sentences.length) return;
    const s = state.sentences[idx];
    state.targetSentenceIndex = idx;
    state.pausedAtSentenceIndex = -1;
    state.seekGuardUntil = Date.now() + 450;
    updateActiveSentenceHighlight(idx, true);
    sendPlayerCmd({ action: 'seek', time: s.start, play: true });
  }

  function handlePlayPauseClick() {
    if (state.sentences.length === 0) {
      sendPlayerCmd({ action: 'togglePlay' });
      return;
    }
    if (state.pauseMode === 'sentence' && state.pausedAtSentenceIndex >= 0 && state.paused) {
      const nextIdx = state.pausedAtSentenceIndex + 1;
      if (nextIdx < state.sentences.length) {
        jumpToSentence(nextIdx);
        return;
      }
      state.pausedAtSentenceIndex = -1;
    }
    sendPlayerCmd({ action: 'togglePlay' });
  }

  function renderTokensHtml(text, savedSet) {
    const clean = String(text || '');
    const re = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(clean)) !== null) {
      if (m.index > last) out += escapeHtml(clean.slice(last, m.index));
      const word = m[0];
      const norm = VocabStore.normalizeTerm(word);
      const cls = savedSet.has(norm) ? 'll-word is-saved' : 'll-word';
      out += `<span class="${cls}" data-word="${escapeHtml(word)}">${escapeHtml(word)}</span>`;
      last = m.index + word.length;
    }
    if (last < clean.length) out += escapeHtml(clean.slice(last));
    return out;
  }

  async function openPhraseDetectForCurrentSentence() {
    if (state.sentences.length === 0) {
      showToast('请先加载带字幕的视频', true);
      return;
    }
    if (state.detectOpen) {
      state.detectOpen = false;
      renderListenTab();
      return;
    }
    const idx = Math.max(0, findSentenceIndex(state.currentTime));
    const sentenceObj = state.sentences[idx] || state.sentences[0];
    sendPlayerCmd({ action: 'pause' });
    const mySeq = ++state.detectSeq;
    state.detectOpen = true;
    state.detectData = { sentenceIndex: idx, sentenceObj, items: [], loading: true, aiChunks: null };
    renderListenTab();

    const { items } = await Dict.scanSentenceForPhrases(sentenceObj.text);
    if (mySeq !== state.detectSeq || !state.detectOpen) return;
    state.detectData = { sentenceIndex: idx, sentenceObj, items: items || [], loading: false, aiChunks: null };
    renderListenTab();
  }

  async function runAiChunkForAndroidDetect() {
    if (!AI || !state.detectData) return;
    if (!isAiReady()) {
      showToast('请先在底部「设置」中开启并配置 AI 接口', true);
      return;
    }
    const ref = state.detectData;
    ref.aiChunks = { loading: true, data: null, error: '' };
    renderListenTab();
    try {
      const data = await AI.analyzeSentenceChunks(ref.sentenceObj.text, state.aiConfig);
      if (state.detectData !== ref) return;
      ref.aiChunks = { loading: false, data, error: '' };
      renderListenTab();
    } catch (err) {
      if (state.detectData !== ref) return;
      ref.aiChunks = { loading: false, data: null, error: err?.message || 'AI 拆解失败' };
      renderListenTab();
    }
  }

  async function handleAiTranslateRow(idx) {
    const s = state.sentences[idx];
    if (!s || !AI) return;
    if (!isAiReady()) {
      showToast('请先在「设置」中开启并配置 AI', true);
      return;
    }
    const cur = state.aiTranslations.get(idx);
    if (cur && cur.translation && !cur.loading) {
      cur.collapsed = !cur.collapsed;
      renderListenTab();
      return;
    }
    const vid = state.videoId;
    state.aiTranslations.set(idx, { loading: true, translation: '', nuance: '', error: '', collapsed: false });
    renderListenTab();
    try {
      const prev = idx > 0 ? state.sentences[idx - 1]?.text || '' : '';
      const next = idx + 1 < state.sentences.length ? state.sentences[idx + 1]?.text || '' : '';
      const res = await AI.translateSentence(s.text, prev, next, state.aiConfig);
      if (state.videoId !== vid) return;
      state.aiTranslations.set(idx, { loading: false, translation: res.translation, nuance: res.nuance || '', error: '', collapsed: false });
      renderListenTab();
    } catch (err) {
      if (state.videoId !== vid) return;
      state.aiTranslations.set(idx, { loading: false, translation: '', nuance: '', error: err?.message || '翻译失败', collapsed: false });
      renderListenTab();
    }
  }

  function openCollectModal(rawTerm, sentenceObj, prefillMeaning) {
    const cleanTerm = String(rawTerm || '').trim().replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
    if (!cleanTerm) return;
    sendPlayerCmd({ action: 'pause' });

    const cleanSent = Parser.cleanSubtitleText(sentenceObj?.text || '');
    const ts = Math.max(0, Math.floor(sentenceObj?.start || 0));
    const initMeaning = String(prefillMeaning || '').trim();

    state.modalOpen = true;
    modalBackdropEl.innerHTML = `
      <div class="ll-modal">
        <div class="ll-modal-head">
          <h3>收藏到生词本</h3>
          <button type="button" class="ll-btn-ghost" data-modal-close>✕</button>
        </div>
        <div class="ll-field">
          <label class="ll-label">词条 / 短语</label>
          <input type="text" class="ll-input" id="c-term" value="${escapeHtml(cleanTerm)}" />
        </div>
        <div class="ll-field">
          <label class="ll-label">中文释义</label>
          <input type="text" class="ll-input" id="c-meaning" value="${escapeHtml(initMeaning)}" placeholder="正在查询本地离线词库..." />
          <div class="ll-muted-sm" id="c-hint"></div>
        </div>
        <div class="ll-muted-sm" style="padding:8px 10px;border-radius:10px;background:rgba(255,255,255,0.05);">
          ${escapeHtml(cleanSent)}
        </div>
        <div class="ll-row-2">
          <button type="button" class="ll-btn-secondary" data-modal-close>取消</button>
          <button type="button" class="ll-btn-primary" id="c-save">加入生词本</button>
        </div>
      </div>
    `;
    modalBackdropEl.classList.remove('ll-hidden');

    const termEl = document.getElementById('c-term');
    const meaningEl = document.getElementById('c-meaning');
    const hintEl = document.getElementById('c-hint');
    let edited = Boolean(initMeaning);
    meaningEl.addEventListener('input', () => { edited = meaningEl.value.trim().length > 0; });

    async function doLookup(val) {
      const res = await Dict.lookup(val);
      if (!state.modalOpen) return;
      if (res?.found) {
        if (!edited) meaningEl.value = res.meaning;
        hintEl.textContent = res.source === 'phrase'
          ? `命中离线短语库：${res.matchedPhrase}`
          : res.isLemma
          ? `词形还原命中原型：${res.matchedWord}`
          : '已命中本地 3.5 万离线词库（0 联网）';
      } else if (!edited) {
        hintEl.textContent = '离线词库未收录，可手填释义或留空保存';
      }
    }
    if (initMeaning) hintEl.textContent = '已自动预填 AI 语境释义';
    doLookup(cleanTerm);

    modalBackdropEl.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', closeModal));
    document.getElementById('c-save').addEventListener('click', async () => {
      const t = termEl.value.trim();
      const m = meaningEl.value.trim();
      if (!t) { showToast('词条不能为空', true); return; }
      const res = VocabStore.addToList(state.vocabList, {
        term: t,
        meaning: m,
        sentence: cleanSent,
        videoId: state.videoId,
        videoTitle: state.videoTitle || `YouTube (${state.videoId})`,
        timestamp: ts
      });
      if (!res.ok) {
        showToast(res.reason === 'DUPLICATE' ? `「${t}」已在生词本中` : '保存失败', true);
        return;
      }
      state.vocabList = res.list;
      await VocabStore.saveAll(state.vocabList);
      closeModal();
      updateNavBadges();
      renderListenTab();
      showToast(`已收藏「${t}」`, false);
    });
  }

  function renderListenTab() {
    sentenceRowEls = [];

    if (!state.videoId) {
      mainEl.innerHTML = `
        <div class="ll-scroll-page">
          <section class="ll-card ll-hero-card">
            <span class="ll-pill ll-pill-blue" style="margin-bottom:8px;">YouTube 手机原生精听</span>
            <h2 class="ll-title">从 YouTube 一键分享即可精听</h2>
            <p class="ll-muted" style="margin-bottom:14px;">
              在手机官方 YouTube App 刷到任意英文视频 → 点「分享」→ 选「ListenLoop」，上半屏自动播视频，下半屏同步逐句双语精听与点词收藏。
            </p>
            <div class="ll-field">
              <label class="ll-label">或者直接粘贴 YouTube 链接 / 视频 ID</label>
              <div class="ll-search-row">
                <input type="text" class="ll-input" id="yt-url-input" placeholder="https://youtu.be/... 或 watch?v=..." />
                <button type="button" class="ll-btn-primary" id="yt-url-go">打开</button>
              </div>
            </div>
          </section>

          <section class="ll-card">
            <h3 class="ll-section-title">内置全部离线核心能力</h3>
            <p class="ll-muted-sm">
              • 毫秒级逐句自动暂停、单句重播、盲听隐藏原生 CC<br/>
              • 点击任意单词秒查本地 18,777 离线词库（337 不规则动词还原）<br/>
              • 「短语」按钮扫描本地 17,047 短语库 + 可选 AI 语块拆解<br/>
              • 切到底部「复习」自动收起视频，全屏 FSRS-4.5 刷词并可导出 JSON 同步回电脑
            </p>
          </section>
        </div>
      `;

      const inp = document.getElementById('yt-url-input');
      const go = () => {
        const val = inp.value.trim();
        if (!val) { showToast('请先粘贴 YouTube 链接', true); return; }
        const n = getNative();
        if (n && typeof n.loadVideo === 'function') {
          const ok = n.loadVideo(val);
          if (!ok) showToast('未能识别有效的 YouTube 视频链接', true);
        } else {
          showToast('请在安卓 App 内打开视频', true);
        }
      };
      document.getElementById('yt-url-go').addEventListener('click', go);
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
      return;
    }

    const bilingualLabels = { off: '仅英文', peek: '悬停双语', show: '常显双语' };
    const aiReady = isAiReady();

    let bodyContentHtml = '';
    if (state.subtitleStatus === 'loading') {
      bodyContentHtml = `<div class="ll-scroll-page"><div class="ll-card" style="text-align:center;padding:24px;">
        <div style="font-weight:700;margin-bottom:6px;">正在拦截 YouTube 字幕...</div>
        <p class="ll-muted-sm">如视频广告正在播放，广告结束后会自动拉取；也可点上方「↻ 字幕」手动触发。</p>
      </div></div>`;
    } else if (state.sentences.length === 0) {
      bodyContentHtml = `<div class="ll-scroll-page"><div class="ll-card" style="text-align:center;padding:22px;">
        <div style="font-weight:700;margin-bottom:6px;">暂未获取到英文字幕</div>
        <p class="ll-muted-sm" style="margin-bottom:12px;">${escapeHtml(state.subtitleMessage || '请先点击上方视频画面开启 CC 按钮，再点击下方重试。')}</p>
        <button type="button" class="ll-btn-primary" data-action="reload-subs">重新拦截字幕</button>
      </div></div>`;
    }

    // Build detect drawer HTML if open
    let detectDrawerHtml = '';
    if (state.detectOpen && state.detectData) {
      const dd = state.detectData;
      const savedSet = getSavedTermsSet();
      const offlineItemsHtml = dd.loading
        ? `<div class="ll-muted-sm">正在扫描本地短语库...</div>`
        : dd.items.length === 0
        ? `<div class="ll-muted-sm">离线短语库未检测到搭配，可点右侧「✨ AI 拆解」。</div>`
        : dd.items
            .map(
              (it, idx) => `
              <button type="button" class="ll-detect-item" data-detect-idx="${idx}">
                <strong style="font-size:13.5px;">${escapeHtml(it.matchedPhrase)}</strong>
                <span style="font-size:12px;color:#8cc4ff;">${escapeHtml(it.meaning)}</span>
              </button>`
            )
            .join('');

      let aiSectionHtml = '';
      if (dd.aiChunks?.loading) {
        aiSectionHtml = `<div class="ll-muted-sm">✨ AI 正在拆解语块...</div>`;
      } else if (dd.aiChunks?.error) {
        aiSectionHtml = `<div class="ll-feedback is-err">${escapeHtml(dd.aiChunks.error)}</div>`;
      } else if (dd.aiChunks?.data) {
        const d = dd.aiChunks.data;
        aiSectionHtml = `
          ${d.translation ? `<div class="ll-sub-ai-zh">意译：${escapeHtml(d.translation)}</div>` : ''}
          ${(d.chunks || [])
            .map(
              (c, cIdx) => `
              <div class="ll-detect-item">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                  <strong>${escapeHtml(c.phrase)}</strong>
                  <button type="button" class="ll-btn-mini is-primary" data-ai-chunk-idx="${cIdx}">
                    ${savedSet.has(VocabStore.normalizeTerm(c.phrase)) ? '已收藏' : '+ 收藏'}
                  </button>
                </div>
                <span style="font-size:12px;color:#8cc4ff;">${escapeHtml(c.meaning)}</span>
                ${c.note ? `<span class="ll-muted-sm">${escapeHtml(c.note)}</span>` : ''}
              </div>`
            )
            .join('')}
        `;
      }

      detectDrawerHtml = `
        <section class="ll-detect-drawer">
          <div class="ll-detect-head">
            <span>第 #${dd.sentenceIndex + 1} 句短语 (${dd.items.length})</span>
            <div class="ll-inline-actions">
              ${aiReady ? `<button type="button" class="ll-btn-mini is-primary" data-action="run-ai-chunk">✨ AI 拆解</button>` : ''}
              <button type="button" class="ll-btn-mini" data-action="close-detect">关闭</button>
            </div>
          </div>
          <div class="ll-detect-body">
            ${offlineItemsHtml}
            ${aiSectionHtml}
          </div>
        </section>
      `;
    }

    mainEl.innerHTML = `
      <div class="ll-listen-bar">
        <div class="ll-listen-row">
          <button type="button" class="ll-ctrl" data-action="prev-sent">← 上句</button>
          <button type="button" class="ll-ctrl is-primary" data-action="toggle-play">${state.paused ? '▶ 播放' : '⏸ 暂停'}</button>
          <button type="button" class="ll-ctrl" data-action="replay-sent">↻ 重播</button>
          <button type="button" class="ll-ctrl" data-action="next-sent">下句 →</button>
        </div>
        <div class="ll-listen-row is-scroll">
          <button type="button" class="ll-ctrl ll-ctrl-chip ${state.pauseMode === 'sentence' ? 'is-on' : ''}" data-action="toggle-pause-mode">
            ${state.pauseMode === 'sentence' ? '逐句暂停' : '连续播放'}
          </button>
          <button type="button" class="ll-ctrl ll-ctrl-chip ${state.blindMode ? 'is-amber' : ''}" data-action="toggle-blind">盲听</button>
          <button type="button" class="ll-ctrl ll-ctrl-chip ${state.bilingualMode !== 'off' ? 'is-green' : ''}" data-action="cycle-bilingual">
            ${bilingualLabels[state.bilingualMode]}
          </button>
          <button type="button" class="ll-ctrl ll-ctrl-chip ${state.detectOpen ? 'is-on' : ''}" data-action="toggle-detect">短语</button>
          <button type="button" class="ll-ctrl ll-ctrl-chip" data-action="open-quality">画质:${escapeHtml(QUALITY_LABELS[state.qualityCurrent] || '自动')}</button>
          <button type="button" class="ll-ctrl ll-ctrl-chip ${state.playbackRate !== 1.0 ? 'is-on' : ''}" data-action="cycle-rate">${state.playbackRate}x</button>
          <button type="button" class="ll-ctrl ll-ctrl-chip" data-action="reload-subs">↻ 字幕</button>
          <button type="button" class="ll-ctrl ll-ctrl-chip" data-action="change-video">换视频</button>
        </div>
      </div>
      ${state.sentences.length > 0 ? `<div class="ll-sub-list${state.blindMode ? ' is-blind' : ''}${state.bilingualMode === 'peek' ? ' is-bilingual-peek' : ''}" id="sub-list"></div>` : bodyContentHtml}
      ${detectDrawerHtml}
    `;

    // Wire control bar
    mainEl.querySelector('[data-action="prev-sent"]').addEventListener('click', () => {
      const base = state.activeIndex >= 0 ? state.activeIndex : 0;
      jumpToSentence(Math.max(0, base - 1));
    });
    mainEl.querySelector('[data-action="next-sent"]').addEventListener('click', () => {
      const base = state.activeIndex >= 0 ? state.activeIndex : -1;
      jumpToSentence(Math.min(state.sentences.length - 1, base + 1));
    });
    mainEl.querySelector('[data-action="replay-sent"]').addEventListener('click', () => {
      const base = state.activeIndex >= 0 ? state.activeIndex : 0;
      jumpToSentence(base);
    });
    mainEl.querySelector('[data-action="toggle-play"]').addEventListener('click', handlePlayPauseClick);
    mainEl.querySelector('[data-action="toggle-pause-mode"]').addEventListener('click', () => {
      const wasPausedAtEnd = state.pausedAtSentenceIndex >= 0 && state.paused;
      state.pauseMode = state.pauseMode === 'sentence' ? 'continuous' : 'sentence';
      state.pausedAtSentenceIndex = -1;
      if (state.pauseMode === 'continuous' && wasPausedAtEnd) {
        sendPlayerCmd({ action: 'play' });
      }
      renderListenTab();
      showToast(state.pauseMode === 'sentence' ? '已开启逐句暂停' : '已切换为连续播放', false);
    });
    mainEl.querySelector('[data-action="toggle-blind"]').addEventListener('click', () => {
      state.blindMode = !state.blindMode;
      sendPlayerCmd({ action: 'setBlind', hidden: state.blindMode });
      renderListenTab();
    });
    mainEl.querySelector('[data-action="cycle-bilingual"]').addEventListener('click', () => {
      const next = BILINGUAL_CYCLE[(BILINGUAL_CYCLE.indexOf(state.bilingualMode) + 1) % BILINGUAL_CYCLE.length];
      state.bilingualMode = next;
      if (next !== 'off' && state.zhTranslations.length === 0) {
        sendPlayerCmd({ action: 'requestZh' });
      }
      renderListenTab();
    });
    mainEl.querySelector('[data-action="toggle-detect"]').addEventListener('click', openPhraseDetectForCurrentSentence);
    mainEl.querySelector('[data-action="open-quality"]').addEventListener('click', openQualityModal);
    mainEl.querySelector('[data-action="cycle-rate"]').addEventListener('click', () => {
      const idx = RATE_CYCLE.indexOf(state.playbackRate);
      const next = RATE_CYCLE[(idx + 1) % RATE_CYCLE.length];
      state.playbackRate = next;
      sendPlayerCmd({ action: 'setRate', rate: next });
      renderListenTab();
      showToast(`播放速度已切换为 ${next}x`, false);
    });
    mainEl.querySelectorAll('[data-action="reload-subs"]').forEach((b) =>
      b.addEventListener('click', () => {
        state.subtitleStatus = 'loading';
        renderListenTab();
        sendPlayerCmd({ action: 'triggerCaptions' });
      })
    );
    mainEl.querySelector('[data-action="change-video"]').addEventListener('click', () => {
      openChangeVideoModal();
    });

    // Wire detect drawer
    const closeDet = mainEl.querySelector('[data-action="close-detect"]');
    if (closeDet) closeDet.addEventListener('click', () => { state.detectOpen = false; renderListenTab(); });
    const runAiDet = mainEl.querySelector('[data-action="run-ai-chunk"]');
    if (runAiDet) runAiDet.addEventListener('click', runAiChunkForAndroidDetect);
    mainEl.querySelectorAll('[data-detect-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const it = state.detectData?.items?.[Number(btn.dataset.detectIdx)];
        if (it) openCollectModal(it.matchedPhrase, state.detectData.sentenceObj, it.meaning);
      });
    });
    mainEl.querySelectorAll('[data-ai-chunk-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = state.detectData?.aiChunks?.data?.chunks?.[Number(btn.dataset.aiChunkIdx)];
        if (c) openCollectModal(c.phrase, state.detectData.sentenceObj, c.meaning);
      });
    });

    // Populate subtitle rows
    const listEl = document.getElementById('sub-list');
    if (listEl) {
      listEl.addEventListener('touchstart', () => { state.manualScrollUntil = Date.now() + 4000; }, { passive: true });
      const savedSet = getSavedTermsSet();
      const frag = document.createDocumentFragment();

      for (let i = 0; i < state.sentences.length; i++) {
        const s = state.sentences[i];
        const row = document.createElement('div');
        row.className = 'll-sub-item';
        if (i === state.activeIndex) row.classList.add('is-active');
        if (i === state.pausedAtSentenceIndex && state.pauseMode === 'sentence') row.classList.add('is-paused-end');

        const aiTrans = state.aiTranslations.get(i);
        const aiBtnHtml = aiReady
          ? `<button type="button" class="ll-btn-mini" data-ai-row="${i}">${aiTrans?.loading ? '译中...' : aiTrans?.translation && !aiTrans.collapsed ? '收起' : 'AI 译'}</button>`
          : '';

        row.innerHTML = `
          <div class="ll-sub-meta">
            <span data-jump="${i}">#${i + 1} · ▶ ${formatTs(s.start)}</span>
            ${aiBtnHtml}
          </div>
          <div class="ll-sub-text">${renderTokensHtml(s.text, savedSet)}</div>
          ${state.bilingualMode !== 'off' && state.zhTranslations[i] ? `<div class="ll-sub-zh" data-zh-row="${i}">${escapeHtml(state.zhTranslations[i])}</div>` : ''}
          ${
            aiTrans && !aiTrans.collapsed
              ? `<div class="ll-sub-ai-zh">${aiTrans.loading ? '✨ AI 精译中...' : aiTrans.error ? escapeHtml(aiTrans.error) : `AI 译：${escapeHtml(aiTrans.translation)}${aiTrans.nuance ? `<div class="ll-muted-sm">💡 ${escapeHtml(aiTrans.nuance)}</div>` : ''}`}</div>`
              : ''
          }
        `;

        row.addEventListener('click', (e) => {
          const aiBtn = e.target.closest('[data-ai-row]');
          if (aiBtn) {
            e.stopPropagation();
            handleAiTranslateRow(Number(aiBtn.dataset.aiRow));
            return;
          }
          const zhEl = e.target.closest('[data-zh-row]');
          if (zhEl && state.bilingualMode === 'peek') {
            e.stopPropagation();
            zhEl.classList.toggle('is-revealed');
            return;
          }
          const wordEl = e.target.closest('.ll-word');
          if (wordEl && !state.blindMode) {
            e.stopPropagation();
            openCollectModal(wordEl.dataset.word || wordEl.textContent, s, '');
            return;
          }
          jumpToSentence(i);
        });

        sentenceRowEls.push(row);
        frag.appendChild(row);
      }

      listEl.appendChild(frag);
      if (state.activeIndex >= 0 && sentenceRowEls[state.activeIndex]) {
        try { sentenceRowEls[state.activeIndex].scrollIntoView({ block: 'center' }); } catch (_) {}
      }
    }
  }

  function openQualityModal() {
    sendPlayerCmd({ action: 'getQuality' });
    const rawLevels =
      state.qualityLevels && state.qualityLevels.length > 0
        ? state.qualityLevels
        : ['hd1080', 'hd720', 'large', 'medium', 'small', 'auto'];
    const levels = Array.from(new Set([...rawLevels, 'auto']));

    state.modalOpen = true;
    modalBackdropEl.innerHTML = `
      <div class="ll-modal">
        <div class="ll-modal-head">
          <h3>选择视频画质</h3>
          <button type="button" class="ll-btn-ghost" data-modal-close>✕</button>
        </div>
        <p class="ll-muted-sm">当前清晰度：<strong>${escapeHtml(QUALITY_LABELS[state.qualityCurrent] || state.qualityCurrent)}</strong>（若移动版播放器限制部分清晰度，也可直接打开播放器原生设置）</p>
        <div class="ll-stack">
          ${levels
            .map(
              (lv) =>
                `<button type="button" class="ll-opt-btn${lv === state.qualityCurrent ? ' is-correct' : ''}" data-pick-q="${escapeHtml(lv)}">
                  <span style="font-weight:700;">${escapeHtml(QUALITY_LABELS[lv] || lv)}</span>
                  <span class="ll-muted-sm" style="margin-left:auto;">${lv === state.qualityCurrent ? '当前' : ''}</span>
                </button>`
            )
            .join('')}
          <button type="button" class="ll-btn-secondary" data-act="open-native-settings">⚙ 打开 YouTube 原生设置菜单</button>
        </div>
      </div>
    `;
    modalBackdropEl.classList.remove('ll-hidden');
    modalBackdropEl.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', closeModal));
    modalBackdropEl.querySelectorAll('[data-pick-q]').forEach((b) => {
      b.addEventListener('click', () => {
        const q = b.dataset.pickQ;
        state.qualityCurrent = q;
        sendPlayerCmd({ action: 'setQuality', quality: q });
        closeModal();
        renderListenTab();
        showToast(`已切换画质为 ${QUALITY_LABELS[q] || q}`, false);
      });
    });
    modalBackdropEl.querySelector('[data-act="open-native-settings"]').addEventListener('click', () => {
      closeModal();
      sendPlayerCmd({ action: 'openNativeSettings' });
    });
  }

  function openChangeVideoModal() {
    state.modalOpen = true;
    modalBackdropEl.innerHTML = `
      <div class="ll-modal">
        <div class="ll-modal-head">
          <h3>切换 YouTube 视频</h3>
          <button type="button" class="ll-btn-ghost" data-modal-close>✕</button>
        </div>
        <div class="ll-field">
          <label class="ll-label">粘贴 YouTube 链接或视频 ID</label>
          <input type="text" class="ll-input" id="chg-vid-input" placeholder="https://youtu.be/..." />
        </div>
        <div class="ll-row-2">
          <button type="button" class="ll-btn-secondary" data-modal-close>取消</button>
          <button type="button" class="ll-btn-primary" id="chg-vid-go">加载视频</button>
        </div>
      </div>
    `;
    modalBackdropEl.classList.remove('ll-hidden');
    modalBackdropEl.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', closeModal));
    document.getElementById('chg-vid-go').addEventListener('click', () => {
      const val = document.getElementById('chg-vid-input').value.trim();
      if (!val) return;
      const n = getNative();
      if (n && n.loadVideo(val)) {
        closeModal();
      } else {
        showToast('未能识别有效的 YouTube 链接', true);
      }
    });
  }

  // =========================================================================
  // Tab 2: FSRS 3-Stage Review (Full Screen when video collapses)
  // =========================================================================
  function getCurrentReviewItem() {
    const sess = state.reviewSession;
    if (!sess) return null;
    return state.vocabList.find((it) => it.id === sess.queueIds[sess.queuePos]) || null;
  }

  async function startReview(forceAll) {
    if (state.vocabList.length === 0) {
      showToast('生词本为空，先去精听收藏或导入 JSON 吧', true);
      return;
    }
    const today = Review.getTodayDateStr();
    if (state.dailyReview.date !== today) state.dailyReview = Review.createEmptyDaily(today);
    const { queue } = Review.buildReviewQueue(state.vocabList, state.dailyReview);
    const chosen = forceAll ? state.vocabList.slice() : queue;
    state.reviewSession = {
      queueIds: chosen.map((it) => it.id),
      queuePos: 0,
      step: 1,
      loadingStep: true,
      choiceData: null,
      clozeData: null,
      sentenceDraft: '',
      gradeData: null,
      sessionDone: 0,
      sessionCorrect: 0,
      ratingCounts: { 1: 0, 2: 0, 3: 0, 4: 0 }
    };
    await prepareReviewItem();
  }

  async function prepareReviewItem() {
    const sess = state.reviewSession;
    if (!sess) return;
    const item = getCurrentReviewItem();
    if (!item) {
      sess.step = 4;
      sess.loadingStep = false;
      renderReviewTab();
      return;
    }
    sess.step = 1;
    sess.loadingStep = true;
    sess.choiceData = null;
    sess.clozeData = null;
    sess.sentenceDraft = '';
    sess.gradeData = null;
    renderReviewTab();
    const mc = await Review.buildMultipleChoiceOptions(item, state.vocabList, Dict);
    if (state.reviewSession !== sess) return;
    sess.choiceData = { skipped: mc.skipped, options: mc.options, selectedIdx: -1, answered: false, isCorrect: mc.skipped ? true : null };
    sess.loadingStep = false;
    renderReviewTab();
  }

  function enterCloze() {
    const sess = state.reviewSession;
    const item = getCurrentReviewItem();
    if (!sess || !item) return;
    const challenge = Review.createClozeChallenge(item.sentence, item.term, Dict);
    sess.step = 2;
    sess.clozeData = { originalChallenge: challenge, challenge, source: 'original', aiTranslation: '', aiLoading: false, aiError: '', submitted: false, isCorrect: false, userInput: '' };
    renderReviewTab();
  }

  function enterSentence() {
    const sess = state.reviewSession;
    if (!sess) return;
    sess.step = 3;
    sess.sentenceDraft = '';
    sess.gradeData = { loading: false, result: null, error: '' };
    renderReviewTab();
  }

  async function finishReviewItem(userSentence, ratingVal) {
    const sess = state.reviewSession;
    const item = getCurrentReviewItem();
    if (!sess || !item) return;
    const choiceOk = sess.choiceData ? sess.choiceData.isCorrect !== false : true;
    const clozeOk = sess.clozeData ? Boolean(sess.clozeData.isCorrect) : true;
    const rating = ratingVal >= 1 && ratingVal <= 4 ? ratingVal : FSRS.suggestRating(choiceOk, clozeOk);
    const updated = Review.recordItemReview(state.vocabList, state.dailyReview, item.id, { choiceCorrect: choiceOk, clozeCorrect: clozeOk, rating, userSentence });
    state.vocabList = updated.vocabList;
    state.dailyReview = updated.daily;
    await Promise.all([VocabStore.saveAll(state.vocabList), Review.saveDailyProgress(state.dailyReview)]);
    sess.sessionDone += 1;
    if (rating >= 2) sess.sessionCorrect += 1;
    sess.ratingCounts[rating] = (sess.ratingCounts[rating] || 0) + 1;
    updateNavBadges();
    if (updated.nextIntervalText) showToast(`「${item.term}」${updated.nextIntervalText}后再复习`, false);
    sess.queuePos += 1;
    if (sess.queuePos >= sess.queueIds.length) {
      sess.step = 4;
      renderReviewTab();
    } else {
      await prepareReviewItem();
    }
  }

  function renderReviewTab() {
    const sess = state.reviewSession;
    const st = computeStats();

    if (!sess) {
      mainEl.innerHTML = `
        <div class="ll-scroll-page">
          <section class="ll-card ll-hero-card">
            <span class="ll-pill ll-pill-blue" style="margin-bottom:8px;">FSRS-4.5 离线复习</span>
            <div class="ll-stat-grid" style="margin-bottom:14px;">
              <div class="ll-stat-box is-due"><span class="ll-stat-num">${st.dueCount}</span><span class="ll-stat-label">到期</span></div>
              <div class="ll-stat-box is-new"><span class="ll-stat-num">${st.newCount}</span><span class="ll-stat-label">新词</span></div>
              <div class="ll-stat-box is-ok"><span class="ll-stat-num">${st.reviewedToday}</span><span class="ll-stat-label">今日</span></div>
              <div class="ll-stat-box"><span class="ll-stat-num">${st.total}</span><span class="ll-stat-label">总计</span></div>
            </div>
            <div class="ll-stack">
              <button type="button" class="ll-btn-primary ll-btn-lg" data-act="start">${st.todoCount > 0 ? `开始今日复习（${st.todoCount} 词）` : st.total > 0 ? `巩固全部生词（${st.total} 词）` : '暂无生词 · 去精听或导入'}</button>
              ${st.todoCount > 0 && st.todoCount < st.total ? `<button type="button" class="ll-btn-secondary" data-act="start-all">复习全部生词（${st.total} 词）</button>` : ''}
            </div>
          </section>
        </div>
      `;
      mainEl.querySelector('[data-act="start"]').addEventListener('click', () => {
        if (st.total === 0) switchTab('sync');
        else startReview(st.todoCount === 0);
      });
      const allBtn = mainEl.querySelector('[data-act="start-all"]');
      if (allBtn) allBtn.addEventListener('click', () => startReview(true));
      return;
    }

    if (sess.step === 4) {
      const rate = sess.sessionDone ? Math.round((sess.sessionCorrect / sess.sessionDone) * 100) : 100;
      mainEl.innerHTML = `
        <div class="ll-scroll-page">
          <section class="ll-card" style="text-align:center;padding:24px 16px;">
            <div style="font-size:36px;">🎉</div>
            <h2 class="ll-title">本轮复习完成！</h2>
            <p class="ll-muted" style="margin-bottom:16px;">复习 ${sess.sessionDone} 词 · 通过率 ${rate}%</p>
            <div class="ll-stack">
              <button type="button" class="ll-btn-primary ll-btn-lg" data-act="export">📤 导出 JSON 同步回电脑</button>
              <button type="button" class="ll-btn-secondary" data-act="exit">返回复习主页</button>
            </div>
          </section>
        </div>
      `;
      mainEl.querySelector('[data-act="export"]').addEventListener('click', handleExportJson);
      mainEl.querySelector('[data-act="exit"]').addEventListener('click', () => { state.reviewSession = null; renderReviewTab(); });
      return;
    }

    const item = getCurrentReviewItem();
    if (!item) { state.reviewSession = null; renderReviewTab(); return; }
    const topHtml = `
      <div class="ll-review-topbar">
        <button type="button" class="ll-btn-ghost" data-act="exit">← 退出</button>
        <span class="ll-pill ll-pill-blue">第 ${sess.step}/3 步 · ${sess.queuePos + 1}/${sess.queueIds.length}</span>
      </div>
    `;

    if (sess.loadingStep) {
      mainEl.innerHTML = `<div class="ll-scroll-page">${topHtml}<section class="ll-card">正在出题...</section></div>`;
      mainEl.querySelector('[data-act="exit"]').addEventListener('click', () => { state.reviewSession = null; renderReviewTab(); });
      return;
    }

    if (sess.step === 1 && sess.choiceData) {
      if (sess.choiceData.skipped) {
        mainEl.innerHTML = `<div class="ll-scroll-page">${topHtml}<section class="ll-card ll-stack">
          <div style="display:flex;justify-content:space-between;align-items:center;"><span class="ll-review-term">${escapeHtml(item.term)}</span><button type="button" class="ll-speak-btn" data-act="speak">🔊</button></div>
          <p class="ll-muted-sm">无中文释义，跳过选择题。</p>
          <button type="button" class="ll-btn-primary ll-btn-lg" data-act="to-cloze">进入第 2 步：挖空 →</button>
        </section></div>`;
        mainEl.querySelector('[data-act="exit"]').addEventListener('click', () => { state.reviewSession = null; renderReviewTab(); });
        mainEl.querySelector('[data-act="speak"]').addEventListener('click', () => speakEnglish(item.term));
        mainEl.querySelector('[data-act="to-cloze"]').addEventListener('click', enterCloze);
        return;
      }

      const letters = ['A', 'B', 'C', 'D'];
      const optsHtml = sess.choiceData.options
        .map((opt, idx) => {
          let cls = '';
          if (sess.choiceData.answered) {
            if (opt.isCorrect) cls = ' is-correct';
            else if (idx === sess.choiceData.selectedIdx) cls = ' is-wrong';
          }
          return `<button type="button" class="ll-opt-btn${cls}" data-opt="${idx}" ${sess.choiceData.answered ? 'disabled' : ''}>
            <span class="ll-opt-key">${letters[idx]}</span><span>${escapeHtml(opt.text)}</span>
          </button>`;
        })
        .join('');

      mainEl.innerHTML = `<div class="ll-scroll-page">${topHtml}<section class="ll-card ll-stack">
        <div style="display:flex;justify-content:space-between;align-items:center;"><span class="ll-review-term">${escapeHtml(item.term)}</span><button type="button" class="ll-speak-btn" data-act="speak">🔊</button></div>
        ${optsHtml}
        ${sess.choiceData.answered ? `<button type="button" class="ll-btn-primary ll-btn-lg" data-act="to-cloze">下一步：语境挖空 →</button>` : ''}
      </section></div>`;
      mainEl.querySelector('[data-act="exit"]').addEventListener('click', () => { state.reviewSession = null; renderReviewTab(); });
      mainEl.querySelector('[data-act="speak"]').addEventListener('click', () => speakEnglish(item.term));
      mainEl.querySelectorAll('[data-opt]').forEach((b) =>
        b.addEventListener('click', () => {
          const i = Number(b.dataset.opt);
          sess.choiceData.selectedIdx = i;
          sess.choiceData.answered = true;
          sess.choiceData.isCorrect = Boolean(sess.choiceData.options[i]?.isCorrect);
          renderReviewTab();
        })
      );
      const nextBtn = mainEl.querySelector('[data-act="to-cloze"]');
      if (nextBtn) nextBtn.addEventListener('click', enterCloze);
      return;
    }

    if (sess.step === 2 && sess.clozeData) {
      const cd = sess.clozeData;
      const blank = cd.submitted ? cd.userInput || '（未填）' : '______';
      const blankCls = cd.submitted ? (cd.isCorrect ? ' is-correct' : ' is-wrong') : '';
      const sentHtml = cd.challenge.blanked
        ? `${escapeHtml(cd.challenge.before)}<span class="ll-cloze-blank${blankCls}">${escapeHtml(blank)}</span>${escapeHtml(cd.challenge.after)}`
        : escapeHtml(cd.challenge.before || '（无例句）');

      mainEl.innerHTML = `<div class="ll-scroll-page">${topHtml}<section class="ll-card ll-stack">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
          <span class="ll-pill ${cd.source === 'ai' ? 'll-pill-blue' : ''}">${cd.source === 'ai' ? '✨ AI 新语境' : '原视频例句'}</span>
          <div class="ll-inline-actions">
            ${isAiReady() ? `<button type="button" class="ll-btn-mini is-primary" data-act="ai-cloze" ${cd.aiLoading ? 'disabled' : ''}>${cd.aiLoading ? '生成中...' : '✨ AI 新语境'}</button>` : ''}
            ${cd.source === 'ai' ? `<button type="button" class="ll-btn-mini" data-act="orig-cloze">回原句</button>` : ''}
          </div>
        </div>
        ${item.meaning ? `<div class="ll-muted-sm">中文提示：${escapeHtml(item.meaning)}</div>` : ''}
        <div class="ll-cloze-sentence">${sentHtml}</div>
        ${cd.aiError ? `<div class="ll-feedback is-err">${escapeHtml(cd.aiError)}</div>` : ''}
        <input type="text" class="ll-input" id="r-cloze-input" value="${escapeHtml(cd.userInput)}" placeholder="输入缺失的词条..." ${cd.submitted ? 'disabled' : ''} />
        ${cd.submitted ? `<div class="ll-feedback ${cd.isCorrect ? 'is-ok' : 'is-err'}">${cd.isCorrect ? '拼写正确！' : '正确答案：' + escapeHtml(cd.challenge.displayAnswer)}</div>` : ''}
        ${cd.source === 'ai' && cd.submitted && cd.aiTranslation ? `<div class="ll-sub-ai-zh">意译：${escapeHtml(cd.aiTranslation)}</div>` : ''}
        ${
          cd.submitted
            ? `<button type="button" class="ll-btn-primary ll-btn-lg" data-act="to-sent">下一步：造句与评分 →</button>`
            : `<div class="ll-row-2"><button type="button" class="ll-btn-secondary" data-act="reveal">看答案</button><button type="button" class="ll-btn-primary" data-act="submit">提交</button></div>`
        }
      </section></div>`;

      mainEl.querySelector('[data-act="exit"]').addEventListener('click', () => { state.reviewSession = null; renderReviewTab(); });
      const inp = document.getElementById('r-cloze-input');
      const submitFn = () => {
        cd.userInput = inp.value.trim();
        cd.submitted = true;
        cd.isCorrect = Review.checkClozeAnswer(cd.userInput, cd.challenge.expectedAnswers);
        renderReviewTab();
      };
      const aiBtn = mainEl.querySelector('[data-act="ai-cloze"]');
      if (aiBtn) {
        aiBtn.addEventListener('click', async () => {
          cd.aiLoading = true;
          cd.aiError = '';
          renderReviewTab();
          try {
            const res = await AI.generateNewCloze(item.term, item.meaning, item.sentence, state.aiConfig);
            let ch = Review.createClozeChallenge(res.sentence, res.answer || item.term, Dict);
            if (!ch.blanked) ch = Review.createClozeChallenge(res.sentence, item.term, Dict);
            const set = new Set(ch.expectedAnswers || []);
            set.add(item.term.toLowerCase());
            if (res.answer) set.add(res.answer.toLowerCase());
            ch.expectedAnswers = Array.from(set);
            cd.challenge = ch;
            cd.source = 'ai';
            cd.aiTranslation = res.translation || '';
            cd.submitted = false;
            cd.userInput = '';
          } catch (e) {
            cd.aiError = e?.message || '生成失败';
          } finally {
            cd.aiLoading = false;
            renderReviewTab();
          }
        });
      }
      const origBtn = mainEl.querySelector('[data-act="orig-cloze"]');
      if (origBtn) {
        origBtn.addEventListener('click', () => {
          cd.challenge = cd.originalChallenge;
          cd.source = 'original';
          cd.submitted = false;
          cd.userInput = '';
          renderReviewTab();
        });
      }
      if (!cd.submitted) {
        mainEl.querySelector('[data-act="submit"]').addEventListener('click', submitFn);
        mainEl.querySelector('[data-act="reveal"]').addEventListener('click', () => {
          cd.userInput = inp.value.trim();
          cd.submitted = true;
          cd.isCorrect = false;
          renderReviewTab();
        });
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitFn(); });
      } else {
        mainEl.querySelector('[data-act="to-sent"]').addEventListener('click', enterSentence);
      }
      return;
    }

    if (sess.step === 3) {
      const gd = sess.gradeData || { loading: false, result: null, error: '' };
      const g = gd.result;
      const choiceOk = sess.choiceData ? sess.choiceData.isCorrect !== false : true;
      const clozeOk = sess.clozeData ? Boolean(sess.clozeData.isCorrect) : true;
      const rec = g?.suggestedRating >= 1 && g?.suggestedRating <= 4 ? g.suggestedRating : FSRS.suggestRating(choiceOk, clozeOk);
      const previews = FSRS.previewSchedule(item.review?.fsrs);
      const ratingsHtml = FSRS.RATING_META.map(
        (m) => `<button type="button" class="ll-fsrs-btn ${m.cls}${m.value === rec ? ' is-recommended' : ''}" data-rate="${m.value}">
          <strong style="font-size:13.5px;">${escapeHtml(m.label)}</strong>
          <span style="font-size:10.5px;color:rgba(255,255,255,0.68);">${escapeHtml(previews?.[m.value]?.intervalText || '')}</span>
        </button>`
      ).join('');

      const gradeHtml = gd.error
        ? `<div class="ll-feedback is-err">${escapeHtml(gd.error)}</div>`
        : g
        ? `<div class="ll-grade-card">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><span class="ll-pill ll-pill-blue">总评 ${g.overallScore}/100</span><strong>${escapeHtml(g.verdict)}</strong></div>
            <div class="ll-grade-dims">
              <div class="ll-dim"><div class="ll-dim-top"><span>用法</span><strong>${g.usage.score}/5</strong></div><p>${escapeHtml(g.usage.comment)}</p></div>
              <div class="ll-dim"><div class="ll-dim-top"><span>语法</span><strong>${g.grammar.score}/5</strong></div><p>${escapeHtml(g.grammar.comment)}</p></div>
              <div class="ll-dim"><div class="ll-dim-top"><span>地道</span><strong>${g.naturalness.score}/5</strong></div><p>${escapeHtml(g.naturalness.comment)}</p></div>
            </div>
            ${g.correctedSentence ? `<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;"><span style="font-size:12.5px;color:#b8ffca;">${escapeHtml(g.correctedSentence)}</span><button type="button" class="ll-btn-mini is-primary" data-act="use-polish">填入</button></div>` : ''}
          </div>`
        : '';

      mainEl.innerHTML = `<div class="ll-scroll-page">${topHtml}<section class="ll-card ll-stack">
        <div style="display:flex;justify-content:space-between;align-items:center;"><span class="ll-review-term">${escapeHtml(item.term)}</span><button type="button" class="ll-speak-btn" data-act="speak">🔊</button></div>
        ${item.meaning ? `<div style="color:#8cc4ff;font-size:13.5px;">${escapeHtml(item.meaning)}</div>` : ''}
        <div class="ll-field">
          <div class="ll-field-head">
            <label class="ll-label">可选：自己造一个英文句</label>
            ${isAiReady() ? `<button type="button" class="ll-btn-mini is-primary" data-act="ai-grade" ${gd.loading ? 'disabled' : ''}>${gd.loading ? '批改中...' : '✨ AI 三维批改'}</button>` : ''}
          </div>
          <textarea class="ll-textarea" id="r-sent-input" rows="3" placeholder="可留空直接点下方 FSRS 评分...">${escapeHtml(sess.sentenceDraft)}</textarea>
        </div>
        ${gradeHtml}
        <div class="ll-muted-sm">FSRS 记忆评分（点击保存造句并自动排期）</div>
        <div class="ll-fsrs-grid">${ratingsHtml}</div>
      </section></div>`;

      mainEl.querySelector('[data-act="exit"]').addEventListener('click', () => { state.reviewSession = null; renderReviewTab(); });
      mainEl.querySelector('[data-act="speak"]').addEventListener('click', () => speakEnglish(item.term));
      const ta = document.getElementById('r-sent-input');
      ta.addEventListener('input', () => { sess.sentenceDraft = ta.value; });
      const aiGradeBtn = mainEl.querySelector('[data-act="ai-grade"]');
      if (aiGradeBtn) {
        aiGradeBtn.addEventListener('click', async () => {
          const text = ta.value.trim();
          if (!text) { showToast('请先输入你造的英文句子', true); return; }
          gd.loading = true;
          gd.error = '';
          renderReviewTab();
          try {
            gd.result = await AI.gradeUserSentence(item.term, item.meaning, item.sentence, text, state.aiConfig);
          } catch (e) {
            gd.error = e?.message || '批改失败';
          } finally {
            gd.loading = false;
            renderReviewTab();
          }
        });
      }
      const polishBtn = mainEl.querySelector('[data-act="use-polish"]');
      if (polishBtn && g?.correctedSentence) {
        polishBtn.addEventListener('click', () => {
          sess.sentenceDraft = g.correctedSentence;
          ta.value = g.correctedSentence;
        });
      }
      mainEl.querySelectorAll('[data-rate]').forEach((b) =>
        b.addEventListener('click', () => finishReviewItem(ta.value.trim(), Number(b.dataset.rate)))
      );
    }
  }

  // =========================================================================
  // Tab 3: Vocab Book (Jump directly into Top YouTube Player at timestamp!)
  // =========================================================================
  function renderVocabTab() {
    const q = state.vocabSearch.trim().toLowerCase();
    const now = Date.now();
    const list = state.vocabList.filter((it) => {
      const st = FSRS.getDueStatus(it?.review?.fsrs, now);
      if (state.vocabFilter === 'due' && st.code !== 'due') return false;
      if (state.vocabFilter === 'new' && st.code !== 'new') return false;
      if (state.vocabFilter === 'mastered' && st.code !== 'scheduled' && st.code !== 'learning') return false;
      if (!q) return true;
      return (
        String(it.term || '').toLowerCase().includes(q) ||
        String(it.meaning || '').toLowerCase().includes(q) ||
        String(it.sentence || '').toLowerCase().includes(q)
      );
    });

    const cards = list.length === 0
      ? `<div class="ll-card" style="text-align:center;padding:24px;color:var(--text-sub);">暂无匹配生词</div>`
      : list
          .map((it) => {
            const st = FSRS.getDueStatus(it?.review?.fsrs, now);
            const cls = st.code === 'due' ? 'll-pill-amber' : st.code === 'new' ? 'll-pill-blue' : 'll-pill-green';
            const sents = Array.isArray(it.review?.userSentences) ? it.review.userSentences : [];
            const exp = state.expandedSentenceIds.has(it.id);
            return `
              <article class="ll-card ll-stack" style="gap:6px;">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:6px;">
                  <div style="display:flex;align-items:center;flex-wrap:wrap;gap:6px;">
                    <strong style="font-size:16px;">${escapeHtml(it.term)}</strong>
                    <span class="ll-pill ${cls}">${escapeHtml(st.text)}</span>
                  </div>
                  <div class="ll-inline-actions">
                    <button type="button" class="ll-speak-btn" data-spk="${escapeHtml(it.id)}">🔊</button>
                    <button type="button" class="ll-btn-mini is-danger" data-del="${escapeHtml(it.id)}">删</button>
                  </div>
                </div>
                <div style="color:#8cc4ff;font-size:13.5px;">${escapeHtml(it.meaning || '（无释义）')}</div>
                ${it.sentence ? `<div class="ll-muted-sm ll-vocab-sentence">${escapeHtml(it.sentence)}</div>` : ''}
                ${
                  sents.length > 0
                    ? `<div><button type="button" class="ll-btn-mini" data-exp="${escapeHtml(it.id)}">${exp ? '▾' : '▸'} 我的造句 (${sents.length})</button>${
                        exp ? `<div class="ll-muted-sm" style="margin-top:5px;">${sents.map((s) => `• ${escapeHtml(s.text)}`).join('<br/>')}</div>` : ''
                      }</div>`
                    : ''
                }
                ${
                  it.videoId
                    ? `<button type="button" class="ll-btn-mini is-primary" style="align-self:flex-start;" data-play-vid="${escapeHtml(it.videoId)}" data-play-ts="${Number(it.timestamp) || 0}">▶ 回原视频 ${formatTs(it.timestamp)}</button>`
                    : ''
                }
              </article>
            `;
          })
          .join('');

    mainEl.innerHTML = `
      <div class="ll-scroll-page">
        <div class="ll-search-row">
          <input type="search" class="ll-input" id="v-search" value="${escapeHtml(state.vocabSearch)}" placeholder="搜索生词、释义或例句..." />
        </div>
        <div class="ll-chip-row">
          ${[
            ['all', `全部 (${state.vocabList.length})`],
            ['due', '待复习'],
            ['new', '新词'],
            ['mastered', '已排期']
          ]
            .map(([id, lb]) => `<button type="button" class="ll-chip${state.vocabFilter === id ? ' is-active' : ''}" data-vf="${id}">${lb}</button>`)
            .join('')}
        </div>
        ${cards}
      </div>
    `;

    const sEl = document.getElementById('v-search');
    sEl.addEventListener('input', () => {
      state.vocabSearch = sEl.value;
      renderVocabTab();
      const el = document.getElementById('v-search');
      if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
    });
    mainEl.querySelectorAll('[data-vf]').forEach((b) => b.addEventListener('click', () => { state.vocabFilter = b.dataset.vf; renderVocabTab(); }));
    mainEl.querySelectorAll('[data-spk]').forEach((b) => b.addEventListener('click', () => {
      const it = state.vocabList.find((x) => x.id === b.dataset.spk);
      if (it) speakEnglish(it.term);
    }));
    mainEl.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      const it = state.vocabList.find((x) => x.id === b.dataset.del);
      if (!it || !window.confirm(`确定删除「${it.term}」？`)) return;
      state.vocabList = VocabStore.removeFromList(state.vocabList, it.id);
      await VocabStore.saveAll(state.vocabList);
      renderVocabTab();
      updateNavBadges();
    }));
    mainEl.querySelectorAll('[data-exp]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.exp;
      if (state.expandedSentenceIds.has(id)) state.expandedSentenceIds.delete(id);
      else state.expandedSentenceIds.add(id);
      renderVocabTab();
    }));
    mainEl.querySelectorAll('[data-play-vid]').forEach((b) => b.addEventListener('click', () => {
      const vid = b.dataset.playVid;
      const ts = Number(b.dataset.playTs) || 0;
      const n = getNative();
      if (vid === state.videoId && state.sentences.length > 0) {
        switchTab('listen');
        sendPlayerCmd({ action: 'seek', time: ts, play: true });
      } else if (n && n.loadVideo(vid)) {
        setTimeout(() => sendPlayerCmd({ action: 'seek', time: ts, play: true }), 1800);
      }
    }));
  }

  // =========================================================================
  // Tab 4: Sync (Bidirectional JSON Smart Merge + Native File Save)
  // =========================================================================
  async function applyJsonImport(rawText) {
    const res = VocabStore.mergeImportedList(state.vocabList, rawText);
    if (!res.ok) {
      showToast(res.message || 'JSON 格式无效', true);
      return false;
    }
    state.vocabList = res.list;
    await VocabStore.saveAll(state.vocabList);
    const { added, merged, skipped, total } = res.stats;
    showToast(`同步成功：新增 ${added} · 合并 ${merged} · 跳过 ${skipped}（共 ${total} 词）`, false);
    renderCurrentTab();
    return true;
  }

  function handleExportJson() {
    if (state.vocabList.length === 0) { showToast('生词本为空', true); return; }
    const content = VocabStore.exportToJson(state.vocabList);
    const filename = `ListenLoop_vocab_${VocabStore.formatDateYmd()}.json`;
    const n = getNative();
    if (n && typeof n.exportFile === 'function') {
      n.exportFile(filename, 'application/json', content);
    } else {
      VocabStore.triggerDownload(filename, content, 'application/json;charset=utf-8');
    }
  }

  function handleExportCsv() {
    if (state.vocabList.length === 0) { showToast('生词本为空', true); return; }
    const content = VocabStore.exportToCsv(state.vocabList);
    const filename = `ListenLoop_vocab_${VocabStore.formatDateYmd()}.csv`;
    const n = getNative();
    if (n && typeof n.exportFile === 'function') {
      n.exportFile(filename, 'text/csv', content);
    } else {
      VocabStore.triggerDownload(filename, content, 'text/csv;charset=utf-8');
    }
  }

  function renderSyncTab() {
    mainEl.innerHTML = `
      <div class="ll-scroll-page">
        <section class="ll-card ll-stack">
          <h2 class="ll-section-title">桌面扩展 ↔ 手机 App 双向同步</h2>
          <p class="ll-muted-sm">当前手机本地共保存 <strong>${state.vocabList.length}</strong> 条生词，纯离线保存在本机，随时通过 JSON 与电脑端无损双向合并。</p>
          <button type="button" class="ll-btn-primary ll-btn-lg" data-act="import-file">📥 导入桌面端 JSON 文件（智能合并）</button>
          <button type="button" class="ll-btn-secondary" data-act="paste-json">📋 粘贴 JSON 文本合并</button>
          <div class="ll-row-2">
            <button type="button" class="ll-btn-secondary" data-act="export-json">📤 导出 JSON</button>
            <button type="button" class="ll-btn-secondary" data-act="export-csv">📊 导出 CSV</button>
          </div>
        </section>
      </div>
    `;
    mainEl.querySelector('[data-act="import-file"]').addEventListener('click', () => fileInputEl.click());
    mainEl.querySelector('[data-act="export-json"]').addEventListener('click', handleExportJson);
    mainEl.querySelector('[data-act="export-csv"]').addEventListener('click', handleExportCsv);
    mainEl.querySelector('[data-act="paste-json"]').addEventListener('click', () => {
      state.modalOpen = true;
      modalBackdropEl.innerHTML = `
        <div class="ll-modal">
          <div class="ll-modal-head"><h3>粘贴 JSON 合并</h3><button type="button" class="ll-btn-ghost" data-modal-close>✕</button></div>
          <textarea class="ll-textarea" id="p-json" rows="6" placeholder='[{"term":"wing it", ...}]'></textarea>
          <div class="ll-row-2"><button type="button" class="ll-btn-secondary" data-modal-close>取消</button><button type="button" class="ll-btn-primary" id="p-ok">智能合并</button></div>
        </div>
      `;
      modalBackdropEl.classList.remove('ll-hidden');
      modalBackdropEl.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', closeModal));
      document.getElementById('p-ok').addEventListener('click', async () => {
        if (await applyJsonImport(document.getElementById('p-json').value.trim())) closeModal();
      });
    });
  }

  // =========================================================================
  // Tab 5: Settings (CORS-free Native BYOK AI Proxy + TTS + Danger Zone)
  // =========================================================================
  function renderSettingsTab() {
    const cfg = AI ? AI.normalizeConfig(state.aiConfig) : null;
    const presetOpts = AI
      ? AI.PRESETS.map((p) => `<option value="${escapeHtml(p.id)}"${p.id === cfg.presetId ? ' selected' : ''}>${escapeHtml(p.name)}</option>`).join('')
      : '';

    mainEl.innerHTML = `
      <div class="ll-scroll-page">
        <section class="ll-card ll-stack">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <h2 class="ll-section-title" style="margin:0;">可选 BYOK AI 增强（原生无 CORS）</h2>
            <span class="ll-pill ${isAiReady() ? 'll-pill-green' : ''}">${isAiReady() ? '已启用' : '纯离线'}</span>
          </div>
          <label class="ll-switch-row"><input type="checkbox" id="s-ai-en" ${cfg.enabled ? 'checked' : ''} /><span>启用 AI 语块拆解 / 按句精译 / 新语境挖空 / 三维批改</span></label>
          <div class="ll-field"><label class="ll-label">服务商预设</label><select class="ll-input ll-select" id="s-ai-pre">${presetOpts}</select></div>
          <div class="ll-field"><label class="ll-label">API Base URL</label><input type="text" class="ll-input" id="s-ai-url" value="${escapeHtml(cfg.baseUrl)}" /></div>
          <div class="ll-field"><label class="ll-label">API Key</label><div class="ll-search-row"><input type="password" class="ll-input" id="s-ai-key" value="${escapeHtml(cfg.apiKey)}" placeholder="AIza... / sk-..." /><button type="button" class="ll-btn-secondary" id="s-ai-eye">显示</button></div></div>
          <div class="ll-field"><label class="ll-label">模型名称</label><div class="ll-search-row"><input type="text" class="ll-input" id="s-ai-mod" value="${escapeHtml(cfg.model)}" /><button type="button" class="ll-btn-secondary" id="s-ai-list">拉取</button></div><select class="ll-input ll-select ll-hidden" id="s-ai-pick" style="margin-top:6px;"></select></div>
          <div class="ll-feedback ll-hidden" id="s-ai-msg"></div>
          <div class="ll-row-2"><button type="button" class="ll-btn-secondary" id="s-ai-test">测试连接</button><button type="button" class="ll-btn-primary" id="s-ai-save">保存设置</button></div>
        </section>

        <section class="ll-card ll-stack">
          <h2 class="ll-section-title" style="margin:0;">朗读与数据管理</h2>
          <div class="ll-row-2">
            <select class="ll-input ll-select" id="s-tts-lang">
              <option value="en-US"${state.prefs.ttsLang === 'en-US' ? ' selected' : ''}>美式英语</option>
              <option value="en-GB"${state.prefs.ttsLang === 'en-GB' ? ' selected' : ''}>英式英语</option>
            </select>
            <select class="ll-input ll-select" id="s-tts-rate">
              <option value="0.8"${state.prefs.ttsRate === 0.8 ? ' selected' : ''}>0.8x 慢速</option>
              <option value="0.95"${state.prefs.ttsRate === 0.95 ? ' selected' : ''}>0.95x 标准</option>
              <option value="1.1"${state.prefs.ttsRate === 1.1 ? ' selected' : ''}>1.1x 偏快</option>
            </select>
          </div>
          <button type="button" class="ll-btn-danger-outline" id="s-clear">清空手机端生词本</button>
        </section>
      </div>
    `;

    const enEl = document.getElementById('s-ai-en');
    const preEl = document.getElementById('s-ai-pre');
    const urlEl = document.getElementById('s-ai-url');
    const keyEl = document.getElementById('s-ai-key');
    const modEl = document.getElementById('s-ai-mod');
    const pickEl = document.getElementById('s-ai-pick');
    const msgEl = document.getElementById('s-ai-msg');
    const readDraft = () => AI.normalizeConfig({ enabled: enEl.checked, presetId: preEl.value, baseUrl: urlEl.value.trim(), apiKey: keyEl.value.trim(), model: modEl.value.trim(), temperature: 0.3 });
    const showMsg = (t, c) => { msgEl.textContent = t; msgEl.className = `ll-feedback ${c}`; };

    preEl.addEventListener('change', () => {
      const p = AI.getPresetById(preEl.value);
      if (p && p.id !== 'custom') { urlEl.value = p.baseUrl; modEl.value = p.model; }
    });
    document.getElementById('s-ai-eye').addEventListener('click', (e) => {
      keyEl.type = keyEl.type === 'password' ? 'text' : 'password';
      e.currentTarget.textContent = keyEl.type === 'password' ? '显示' : '隐藏';
    });
    document.getElementById('s-ai-list').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      showMsg('正在拉取可用模型...', 'is-info');
      try {
        const models = await AI.listModels(readDraft());
        pickEl.innerHTML = `<option value="">— 选择模型 (${models.length}) —</option>` + models.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('');
        pickEl.classList.remove('ll-hidden');
        if (!models.includes(modEl.value.trim()) && models[0]) { modEl.value = models[0]; pickEl.value = models[0]; }
        showMsg(`已拉取 ${models.length} 个模型`, 'is-ok');
      } catch (err) {
        showMsg(err?.message || '拉取失败', 'is-err');
      } finally {
        btn.disabled = false;
      }
    });
    pickEl.addEventListener('change', () => { if (pickEl.value) modEl.value = pickEl.value; });
    document.getElementById('s-ai-test').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      showMsg('正在测试连接...', 'is-info');
      try {
        const res = await AI.testConnection(readDraft());
        showMsg(`连接成功！${res.model} (${res.latencyMs}ms)`, 'is-ok');
      } catch (err) {
        showMsg(err?.message || '连接失败', 'is-err');
      } finally {
        btn.disabled = false;
      }
    });
    document.getElementById('s-ai-save').addEventListener('click', async () => {
      const d = readDraft();
      if (d.enabled) {
        const miss = AI.getConfigMissingReason(d, true);
        if (miss) { showMsg(miss, 'is-err'); return; }
      }
      await AI.saveConfig(d);
      state.aiConfig = d;
      AI.clearSessionCaches();
      showToast(AI.isConfigUsable(d, true) ? `AI 已启用 (${d.model})` : '已切回纯离线模式', false);
      renderSettingsTab();
    });

    document.getElementById('s-tts-lang').addEventListener('change', (e) => {
      state.prefs.ttsLang = e.target.value;
      chrome.storage.local.set({ [PREF_KEY]: state.prefs });
    });
    document.getElementById('s-tts-rate').addEventListener('change', (e) => {
      state.prefs.ttsRate = Number(e.target.value) || 0.95;
      chrome.storage.local.set({ [PREF_KEY]: state.prefs });
    });
    document.getElementById('s-clear').addEventListener('click', async () => {
      if (!state.vocabList.length || !window.confirm(`确定清空全部 ${state.vocabList.length} 条生词？`)) return;
      state.vocabList = [];
      state.reviewSession = null;
      await VocabStore.saveAll([]);
      showToast('已清空生词本', false);
      updateNavBadges();
    });
  }

  function closeModal() {
    state.modalOpen = false;
    modalBackdropEl.classList.add('ll-hidden');
    modalBackdropEl.innerHTML = '';
  }

  // --- Global listeners ---
  tabBtns.forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  modalBackdropEl.addEventListener('click', (e) => { if (e.target === modalBackdropEl) closeModal(); });
  fileInputEl.addEventListener('change', () => {
    const file = fileInputEl.files?.[0];
    fileInputEl.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => applyJsonImport(String(reader.result || ''));
    reader.readAsText(file, 'utf-8');
  });

  async function bootstrap() {
    const [vocab, daily, aiCfg] = await Promise.all([
      VocabStore.loadAll(),
      Review.loadDailyProgress(),
      AI ? AI.loadConfig() : Promise.resolve({ enabled: false }),
      new Promise((resolve) => {
        chrome.storage.local.get([PREF_KEY], (res) => {
          if (res?.[PREF_KEY]) state.prefs = { ...state.prefs, ...res[PREF_KEY] };
          resolve();
        });
      })
    ]);
    state.vocabList = Array.isArray(vocab) ? vocab : [];
    state.dailyReview = daily || Review.createEmptyDaily();
    state.aiConfig = aiCfg;

    const n = getNative();
    if (n && typeof n.getPendingVideoId === 'function') {
      const vid = n.getPendingVideoId();
      if (vid) {
        state.videoId = vid;
        state.subtitleStatus = 'loading';
      }
    }
    renderCurrentTab();
  }

  bootstrap();
})();
