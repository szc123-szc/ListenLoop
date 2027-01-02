/**
 * ListenLoop Mobile Offline PWA Application (Phase 8)
 *
 * 100% client-side, offline-first spaced repetition web app that reuses the exact same
 * FSRS-4.5 scheduler, VocabStore merge/export, ReviewEngine 3-stage flow, lazy-loaded
 * offline dictionary/phrases, and optional BYOK AI engine as the desktop extension.
 */
(function () {
  const FSRS = window.YTListeningFSRS;
  const VocabStore = window.YTListeningVocabStore;
  const Review = window.YTListeningReview;
  const Dict = window.YTListeningDict;
  const AI = window.YTListeningAI || null;
  const Parser = window.YTListeningParser || null;

  const PREF_KEY = 'ytlh_mobile_prefs';

  const SAMPLE_VOCAB_ITEMS = [
    {
      term: 'wing it',
      meaning: '即兴发挥；临场应付',
      sentence: "I didn't have time to prepare slides, so I'm just winging it today.",
      videoId: 'dQw4w9WgXcQ',
      videoTitle: 'ListenLoop 示例句 #1（可随时删除）',
      timestamp: 42
    },
    {
      term: 'nuance',
      meaning: 'n. 细微差别',
      sentence: 'Listening to native podcasts helps you catch the nuance in everyday speech.',
      videoId: 'dQw4w9WgXcQ',
      videoTitle: 'ListenLoop 示例句 #2（可随时删除）',
      timestamp: 118
    },
    {
      term: 'in terms of',
      meaning: '就……而言；在……方面',
      sentence: 'In terms of long-term memory, spaced repetition beats cramming every time.',
      videoId: 'dQw4w9WgXcQ',
      videoTitle: 'ListenLoop 示例句 #3（可随时删除）',
      timestamp: 205
    },
    {
      term: 'pragmatic',
      meaning: 'adj. 务实的；讲求实际的',
      sentence: 'We need a pragmatic plan that fits into three hours every evening.',
      videoId: 'dQw4w9WgXcQ',
      videoTitle: 'ListenLoop 示例句 #4（可随时删除）',
      timestamp: 310
    },
    {
      term: 'look forward to',
      meaning: '期待；盼望',
      sentence: "I'm really looking forward to testing the new offline review app on my phone.",
      videoId: 'dQw4w9WgXcQ',
      videoTitle: 'ListenLoop 示例句 #5（可随时删除）',
      timestamp: 420
    }
  ];

  // --- Application State ---
  const state = {
    activeTab: 'review', // 'review' | 'vocab' | 'sync' | 'settings'
    vocabList: [],
    dailyReview: Review.createEmptyDaily(),
    aiConfig: AI ? AI.getDefaultConfig() : { enabled: false },
    prefs: {
      ttsLang: 'en-US',
      ttsRate: 0.95
    },

    // Vocab tab filters
    vocabSearch: '',
    vocabFilter: 'all', // 'all' | 'due' | 'new' | 'mastered'
    expandedSentenceIds: new Set(),

    // Active review session
    reviewSession: null,

    // PWA install prompt & SW cache status
    deferredInstallPrompt: null,
    swStatus: 'checking', // 'checking' | 'ready' | 'unsupported' | 'error'
    toastTimer: null
  };

  // --- DOM References ---
  const mainEl = document.getElementById('main-content');
  const modalBackdropEl = document.getElementById('modal-backdrop');
  const toastEl = document.getElementById('toast');
  const fileInputEl = document.getElementById('json-file-input');
  const netBadgeEl = document.getElementById('net-status-badge');
  const installBtnEl = document.getElementById('btn-install-pwa');
  const badgeDueEl = document.getElementById('badge-due');
  const badgeVocabEl = document.getElementById('badge-vocab');
  const tabBtns = Array.from(document.querySelectorAll('.ll-tab[data-tab]'));

  // --- Utilities ---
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

  function formatTimestamp(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(r).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function showToast(message, isWarn) {
    if (!toastEl) return;
    toastEl.textContent = String(message || '');
    toastEl.className = `ll-toast${isWarn ? ' is-warn' : ''}`;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      toastEl.classList.add('ll-hidden');
    }, 2800);
  }

  function isAiReady() {
    return Boolean(AI && AI.isConfigUsable(state.aiConfig, true));
  }

  function speakEnglish(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    if (typeof window.speechSynthesis === 'undefined') {
      showToast('当前浏览器不支持语音朗读', true);
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(clean);
      utter.lang = state.prefs.ttsLang || 'en-US';
      utter.rate = Number(state.prefs.ttsRate) || 0.95;
      window.speechSynthesis.speak(utter);
    } catch (_) {
      showToast('语音朗读启动失败', true);
    }
  }

  function loadPrefs() {
    return new Promise((resolve) => {
      chrome.storage.local.get([PREF_KEY], (res) => {
        const raw = res?.[PREF_KEY];
        if (raw && typeof raw === 'object') {
          state.prefs = {
            ttsLang: raw.ttsLang === 'en-GB' ? 'en-GB' : 'en-US',
            ttsRate: Number.isFinite(Number(raw.ttsRate))
              ? Math.min(Math.max(Number(raw.ttsRate), 0.7), 1.3)
              : 0.95
          };
        }
        resolve(state.prefs);
      });
    });
  }

  function savePrefs() {
    return new Promise((resolve) => {
      chrome.storage.local.set({ [PREF_KEY]: state.prefs }, () => resolve());
    });
  }

  function computeVocabStats() {
    const now = Date.now();
    let dueCount = 0;
    let newCount = 0;
    let masteredCount = 0;

    for (let i = 0; i < state.vocabList.length; i++) {
      const it = state.vocabList[i];
      const status = FSRS.getDueStatus(it?.review?.fsrs, now);
      if (status.code === 'new') {
        newCount += 1;
      } else if (status.code === 'due') {
        dueCount += 1;
      } else {
        masteredCount += 1;
      }
    }

    const today = Review.getTodayDateStr();
    const reviewedToday =
      state.dailyReview.date === today ? state.dailyReview.reviewedIds.length : 0;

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
    const stats = computeVocabStats();
    if (badgeDueEl) {
      badgeDueEl.textContent = stats.todoCount > 99 ? '99+' : String(stats.todoCount);
      badgeDueEl.classList.toggle('ll-hidden', stats.todoCount === 0);
    }
    if (badgeVocabEl) {
      badgeVocabEl.textContent = stats.total > 999 ? '999+' : String(stats.total);
      badgeVocabEl.classList.toggle('ll-hidden', stats.total === 0);
    }
  }

  function updateNetworkBadge() {
    if (!netBadgeEl) return;
    const online = navigator.onLine;
    if (!online) {
      netBadgeEl.textContent = '离线模式';
      netBadgeEl.className = 'll-net-badge is-offline';
      return;
    }
    if (state.swStatus === 'ready') {
      netBadgeEl.textContent = '离线已缓存';
      netBadgeEl.className = 'll-net-badge is-ready';
    } else {
      netBadgeEl.textContent = '在线';
      netBadgeEl.className = 'll-net-badge';
    }
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    for (let i = 0; i < tabBtns.length; i++) {
      const isActive = tabBtns[i].dataset.tab === tabName;
      tabBtns[i].classList.toggle('is-active', isActive);
      tabBtns[i].setAttribute('aria-selected', String(isActive));
    }
    renderCurrentTab();
    mainEl.scrollTop = 0;
  }

  function renderCurrentTab() {
    updateNavBadges();
    if (state.activeTab === 'review') {
      renderReviewTab();
    } else if (state.activeTab === 'vocab') {
      renderVocabTab();
    } else if (state.activeTab === 'sync') {
      renderSyncTab();
    } else {
      renderSettingsTab();
    }
  }

  // =========================================================================
  // Tab 1: FSRS 3-Stage Review
  // =========================================================================
  function getCurrentReviewItem() {
    const sess = state.reviewSession;
    if (!sess) return null;
    const id = sess.queueIds[sess.queuePos];
    if (!id) return null;
    return state.vocabList.find((it) => it.id === id) || null;
  }

  async function startReviewSession(forceAll = false) {
    if (state.vocabList.length === 0) {
      showToast('生词本为空，请先导入桌面端 JSON 或添加生词', true);
      return;
    }

    const today = Review.getTodayDateStr();
    if (state.dailyReview.date !== today) {
      state.dailyReview = Review.createEmptyDaily(today);
    }

    const { queue, allCompletedToday, dueCount, newCount } = Review.buildReviewQueue(
      state.vocabList,
      state.dailyReview
    );
    const chosen = forceAll ? state.vocabList.slice() : queue;

    state.reviewSession = {
      queueIds: chosen.map((it) => it.id),
      queuePos: 0,
      step: 1,
      loadingStep: true,
      replayingCompletedDay: allCompletedToday || Boolean(forceAll),
      initialDueCount: dueCount,
      initialNewCount: newCount,
      choiceData: null,
      clozeData: null,
      sentenceDraft: '',
      gradeData: null,
      sessionDone: 0,
      sessionCorrect: 0,
      ratingCounts: { 1: 0, 2: 0, 3: 0, 4: 0 }
    };

    await prepareCurrentReviewItem();
  }

  function exitReviewSession() {
    state.reviewSession = null;
    renderReviewTab();
  }

  async function prepareCurrentReviewItem() {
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

    sess.choiceData = {
      skipped: mc.skipped,
      options: mc.options,
      selectedIdx: -1,
      answered: false,
      isCorrect: mc.skipped ? true : null
    };
    sess.loadingStep = false;
    renderReviewTab();
  }

  function handleChoiceSelect(optIdx) {
    const sess = state.reviewSession;
    if (!sess || sess.step !== 1 || !sess.choiceData || sess.choiceData.answered) return;
    const opt = sess.choiceData.options[optIdx];
    if (!opt) return;
    sess.choiceData.selectedIdx = optIdx;
    sess.choiceData.answered = true;
    sess.choiceData.isCorrect = Boolean(opt.isCorrect);
    renderReviewTab();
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
    renderReviewTab();
  }

  async function generateAiCloze() {
    const sess = state.reviewSession;
    const item = getCurrentReviewItem();
    if (!sess || !item || sess.step !== 2 || !sess.clozeData || !AI) return;
    if (!isAiReady()) {
      showToast('请先在「设置」中开启并配置 AI 接口', true);
      return;
    }

    const ref = sess.clozeData;
    const seq = ++ref.aiSeq;
    ref.aiLoading = true;
    ref.aiError = '';
    renderReviewTab();

    try {
      const aiRes = await AI.generateNewCloze(item.term, item.meaning, item.sentence, state.aiConfig);
      if (state.reviewSession !== sess || sess.clozeData !== ref || ref.aiSeq !== seq) return;

      let challenge = Review.createClozeChallenge(aiRes.sentence, aiRes.answer || item.term, Dict);
      if (!challenge.blanked && aiRes.answer && aiRes.answer.toLowerCase() !== item.term.toLowerCase()) {
        challenge = Review.createClozeChallenge(aiRes.sentence, item.term, Dict);
      }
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

      ref.challenge = challenge;
      ref.source = 'ai';
      ref.aiTranslation = aiRes.translation || '';
      ref.aiHint = aiRes.hint || '';
      ref.aiLoading = false;
      ref.aiError = '';
      ref.submitted = false;
      ref.isCorrect = false;
      ref.revealed = false;
      ref.userInput = '';
      renderReviewTab();
    } catch (err) {
      if (state.reviewSession !== sess || sess.clozeData !== ref || ref.aiSeq !== seq) return;
      ref.aiLoading = false;
      ref.aiError = err?.message || '生成新语境失败';
      renderReviewTab();
    }
  }

  function restoreOriginalCloze() {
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
    renderReviewTab();
  }

  function enterSentenceStep() {
    const sess = state.reviewSession;
    if (!sess) return;
    sess.step = 3;
    sess.sentenceDraft = '';
    sess.gradeData = { loading: false, result: null, error: '', seq: 0 };
    renderReviewTab();
  }

  async function runAiGrade() {
    const sess = state.reviewSession;
    const item = getCurrentReviewItem();
    if (!sess || !item || sess.step !== 3 || !AI) return;
    if (!isAiReady()) {
      showToast('请先在「设置」中开启并配置 AI 接口', true);
      return;
    }
    const text = String(sess.sentenceDraft || '').trim();
    if (!text) {
      showToast('请先输入你造的英文句子再批改', true);
      return;
    }
    const ref = sess.gradeData || { loading: false, result: null, error: '', seq: 0 };
    sess.gradeData = ref;
    const seq = ++ref.seq;
    ref.loading = true;
    ref.error = '';
    renderReviewTab();

    try {
      const res = await AI.gradeUserSentence(item.term, item.meaning, item.sentence, text, state.aiConfig);
      if (state.reviewSession !== sess || sess.gradeData !== ref || ref.seq !== seq) return;
      ref.loading = false;
      ref.result = res;
      ref.error = '';
      renderReviewTab();
    } catch (err) {
      if (state.reviewSession !== sess || sess.gradeData !== ref || ref.seq !== seq) return;
      ref.loading = false;
      ref.error = err?.message || 'AI 批改失败';
      renderReviewTab();
    }
  }

  async function finishCurrentReviewItem(userSentence, ratingValue) {
    const sess = state.reviewSession;
    const item = getCurrentReviewItem();
    if (!sess || !item) return;

    const choiceOk = sess.choiceData ? sess.choiceData.isCorrect !== false : true;
    const clozeOk = sess.clozeData ? Boolean(sess.clozeData.isCorrect) : true;
    const recommended = FSRS.suggestRating(choiceOk, clozeOk);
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
    sess.ratingCounts[chosenRating] = (sess.ratingCounts[chosenRating] || 0) + 1;
    updateNavBadges();

    if (updated.nextIntervalText) {
      const meta = FSRS.RATING_META.find((m) => m.value === chosenRating);
      showToast(`「${item.term}」评为${meta ? meta.label : ''} · ${updated.nextIntervalText}后再复习`, false);
    }

    sess.queuePos += 1;
    if (sess.queuePos >= sess.queueIds.length) {
      sess.step = 4;
      renderReviewTab();
    } else {
      await prepareCurrentReviewItem();
    }
  }

  function renderReviewTab() {
    const sess = state.reviewSession;
    const stats = computeVocabStats();

    // Dashboard view when no active review session
    if (!sess) {
      if (stats.total === 0) {
        mainEl.innerHTML = `
          <section class="ll-card ll-hero-card">
            <div class="ll-hero-eyebrow">纯前端离线复习 · FSRS-4.5</div>
            <h2 class="ll-hero-title">把 YouTube 精听生词带在手机上刷</h2>
            <p class="ll-hero-desc">
              在电脑端 ListenLoop 扩展点击「导出 JSON」，传到手机后一键导入即可开始复习；刷完词再导出回电脑，两端 FSRS 遗忘曲线自动无损合并。
            </p>
            <div class="ll-stack">
              <button type="button" class="ll-btn-primary ll-btn-lg" data-action="go-import-file">📂 导入桌面端 JSON 生词本</button>
              <button type="button" class="ll-btn-secondary" data-action="load-sample">✨ 先加载 5 条示例生词体验</button>
              <button type="button" class="ll-btn-ghost-block" data-action="open-add-vocab">+ 手动添加第一条生词</button>
            </div>
          </section>
        `;
        mainEl.querySelector('[data-action="go-import-file"]').addEventListener('click', () => fileInputEl.click());
        mainEl.querySelector('[data-action="load-sample"]').addEventListener('click', loadSampleVocab);
        mainEl.querySelector('[data-action="open-add-vocab"]').addEventListener('click', () => openVocabModal(null));
        return;
      }

      const startLabel =
        stats.todoCount > 0
          ? `开始今日复习（${stats.todoCount} 词待刷）`
          : `今日任务已完成 · 再来一轮巩固（${stats.total} 词）`;

      mainEl.innerHTML = `
        <section class="ll-card ll-hero-card">
          <div class="ll-hero-eyebrow">今日 FSRS 遗忘曲线排期</div>
          <div class="ll-stat-grid">
            <div class="ll-stat-box is-due">
              <span class="ll-stat-num">${stats.dueCount}</span>
              <span class="ll-stat-label">到期复习</span>
            </div>
            <div class="ll-stat-box is-new">
              <span class="ll-stat-num">${stats.newCount}</span>
              <span class="ll-stat-label">待学新词</span>
            </div>
            <div class="ll-stat-box is-ok">
              <span class="ll-stat-num">${stats.reviewedToday}</span>
              <span class="ll-stat-label">今日已刷</span>
            </div>
            <div class="ll-stat-box">
              <span class="ll-stat-num">${stats.total}</span>
              <span class="ll-stat-label">词库总数</span>
            </div>
          </div>

          <div class="ll-stack" style="margin-top:16px;">
            <button type="button" class="ll-btn-primary ll-btn-lg" data-action="start-review">
              ${escapeHtml(startLabel)}
            </button>
            ${
              stats.todoCount > 0 && stats.todoCount < stats.total
                ? `<button type="button" class="ll-btn-secondary" data-action="start-all">复习全部生词（${stats.total} 词）</button>`
                : ''
            }
          </div>
        </section>

        <section class="ll-card ll-guide-card">
          <h3 class="ll-section-title">三阶段闭环复习流程</h3>
          <div class="ll-flow-list">
            <div class="ll-flow-item">
              <span class="ll-flow-num">1</span>
              <div>
                <strong>认义选择题</strong>
                <p>从生词本与本地 3.5 万离线词库抽取干扰项，快速激活语义记忆。</p>
              </div>
            </div>
            <div class="ll-flow-item">
              <span class="ll-flow-num">2</span>
              <div>
                <strong>语境挖空填空</strong>
                <p>基于原 YouTube 字幕句自动挖空词条与变形，检验真实拼写与搭配。</p>
              </div>
            </div>
            <div class="ll-flow-item">
              <span class="ll-flow-num">3</span>
              <div>
                <strong>自主造句 + FSRS 4 档评分</strong>
                <p>写下你的英文例句，按掌握程度选择忘记/困难/良好/简单，科学排期下次复习。</p>
              </div>
            </div>
          </div>
        </section>
      `;

      mainEl.querySelector('[data-action="start-review"]').addEventListener('click', () => startReviewSession(false));
      const allBtn = mainEl.querySelector('[data-action="start-all"]');
      if (allBtn) {
        allBtn.addEventListener('click', () => startReviewSession(true));
      }
      return;
    }

    // Active review session — Step 4: Completion Summary
    if (sess.step === 4) {
      const rate = sess.sessionDone > 0 ? Math.round((sess.sessionCorrect / sess.sessionDone) * 100) : 100;
      const rc = sess.ratingCounts || {};
      mainEl.innerHTML = `
        <section class="ll-card ll-done-card">
          <div class="ll-done-emoji">🎉</div>
          <h2 class="ll-done-title">本轮复习完成！</h2>
          <p class="ll-done-sub">
            本次共复习 <strong>${sess.sessionDone}</strong> 词，记忆通过率 <strong>${rate}%</strong>，
            今日累计已完成 <strong>${stats.reviewedToday}</strong> 词。
          </p>
          <div class="ll-rating-summary">
            <span class="ll-pill ll-pill-red">忘记 ${rc[1] || 0}</span>
            <span class="ll-pill ll-pill-amber">困难 ${rc[2] || 0}</span>
            <span class="ll-pill ll-pill-blue">良好 ${rc[3] || 0}</span>
            <span class="ll-pill ll-pill-green">简单 ${rc[4] || 0}</span>
          </div>
          <div class="ll-stack" style="margin-top:18px;">
            <button type="button" class="ll-btn-primary ll-btn-lg" data-action="export-after-review">📤 导出 JSON 同步回电脑</button>
            <button type="button" class="ll-btn-secondary" data-action="review-again">再巩固一轮</button>
            <button type="button" class="ll-btn-ghost-block" data-action="exit-review">返回复习主页</button>
          </div>
        </section>
      `;
      mainEl.querySelector('[data-action="export-after-review"]').addEventListener('click', handleExportJson);
      mainEl.querySelector('[data-action="review-again"]').addEventListener('click', () => startReviewSession(true));
      mainEl.querySelector('[data-action="exit-review"]').addEventListener('click', exitReviewSession);
      return;
    }

    const item = getCurrentReviewItem();
    if (!item) {
      exitReviewSession();
      return;
    }

    const totalInQueue = sess.queueIds.length;
    const currentPos = Math.min(sess.queuePos + 1, totalInQueue);
    const stepLabels = { 1: '第 1 步 · 认义选择', 2: '第 2 步 · 语境挖空', 3: '第 3 步 · 造句评分' };
    const pct = Math.round(((currentPos - 1 + (sess.step - 1) / 3) / Math.max(totalInQueue, 1)) * 100);

    const headerHtml = `
      <div class="ll-review-topbar">
        <button type="button" class="ll-btn-ghost" data-action="exit-review">← 退出</button>
        <div class="ll-review-meta">
          <span class="ll-pill ll-pill-blue">${stepLabels[sess.step]}</span>
          <span class="ll-review-count">${currentPos} / ${totalInQueue}</span>
        </div>
      </div>
      <div class="ll-progress-track"><div class="ll-progress-bar" style="width:${pct}%"></div></div>
    `;

    if (sess.loadingStep) {
      mainEl.innerHTML = `${headerHtml}<section class="ll-card ll-empty-box">正在准备题目（首次将按需加载离线词库）...</section>`;
      mainEl.querySelector('[data-action="exit-review"]').addEventListener('click', exitReviewSession);
      return;
    }

    // Step 1: Multiple Choice
    if (sess.step === 1 && sess.choiceData) {
      if (sess.choiceData.skipped) {
        mainEl.innerHTML = `
          ${headerHtml}
          <section class="ll-card ll-review-card">
            <div class="ll-term-row">
              <div class="ll-review-term">${escapeHtml(item.term)}</div>
              <button type="button" class="ll-speak-btn" data-action="speak-term" title="朗读发音">🔊</button>
            </div>
            <p class="ll-muted">该词条收藏时未填写中文释义，自动跳过选择题。</p>
            <div class="ll-field">
              <label class="ll-label">顺手补充中文释义（可选）</label>
              <input type="text" class="ll-input" id="skip-meaning-input" placeholder="输入释义后将自动保存到生词本" />
            </div>
            <button type="button" class="ll-btn-primary ll-btn-lg" data-action="to-cloze">进入第 2 步：语境挖空 →</button>
          </section>
        `;
        mainEl.querySelector('[data-action="exit-review"]').addEventListener('click', exitReviewSession);
        mainEl.querySelector('[data-action="speak-term"]').addEventListener('click', () => speakEnglish(item.term));
        mainEl.querySelector('[data-action="to-cloze"]').addEventListener('click', async () => {
          const val = document.getElementById('skip-meaning-input').value.trim();
          if (val) {
            const res = VocabStore.updateInList(state.vocabList, item.id, { term: item.term, meaning: val });
            if (res.ok) {
              state.vocabList = res.list;
              await VocabStore.saveAll(state.vocabList);
            }
          }
          enterClozeStep();
        });
        return;
      }

      const letters = ['A', 'B', 'C', 'D'];
      const optionsHtml = sess.choiceData.options
        .map((opt, idx) => {
          let cls = '';
          if (sess.choiceData.answered) {
            if (opt.isCorrect) cls = ' is-correct';
            else if (idx === sess.choiceData.selectedIdx) cls = ' is-wrong';
          }
          return `
            <button type="button" class="ll-opt-btn${cls}" data-opt-idx="${idx}" ${sess.choiceData.answered ? 'disabled' : ''}>
              <span class="ll-opt-key">${letters[idx] || idx + 1}</span>
              <span class="ll-opt-text">${escapeHtml(opt.text)}</span>
            </button>
          `;
        })
        .join('');

      const feedbackHtml = sess.choiceData.answered
        ? sess.choiceData.isCorrect
          ? `<div class="ll-feedback is-ok">回答正确！点击下方进入语境挖空。</div>`
          : `<div class="ll-feedback is-err">正确释义：${escapeHtml(item.meaning)}</div>`
        : `<div class="ll-muted-sm">请选择正确的中文释义</div>`;

      mainEl.innerHTML = `
        ${headerHtml}
        <section class="ll-card ll-review-card">
          <div class="ll-term-row">
            <div class="ll-review-term">${escapeHtml(item.term)}</div>
            <button type="button" class="ll-speak-btn" data-action="speak-term" title="朗读发音">🔊</button>
          </div>
          <div class="ll-opt-list">${optionsHtml}</div>
          ${feedbackHtml}
          ${
            sess.choiceData.answered
              ? `<button type="button" class="ll-btn-primary ll-btn-lg" data-action="to-cloze">下一步：语境挖空 →</button>`
              : ''
          }
        </section>
      `;

      mainEl.querySelector('[data-action="exit-review"]').addEventListener('click', exitReviewSession);
      mainEl.querySelector('[data-action="speak-term"]').addEventListener('click', () => speakEnglish(item.term));
      mainEl.querySelectorAll('[data-opt-idx]').forEach((btn) => {
        btn.addEventListener('click', () => handleChoiceSelect(Number(btn.dataset.optIdx)));
      });
      const toClozeBtn = mainEl.querySelector('[data-action="to-cloze"]');
      if (toClozeBtn) toClozeBtn.addEventListener('click', enterClozeStep);
      return;
    }

    // Step 2: Cloze Fill-in-the-Blank
    if (sess.step === 2 && sess.clozeData) {
      const { challenge, source, aiTranslation, aiHint, aiLoading, aiError, submitted, isCorrect, userInput } =
        sess.clozeData;
      const blankDisplay = submitted ? userInput || '（未填）' : '______';
      const blankCls = submitted ? (isCorrect ? ' is-correct' : ' is-wrong') : '';
      const sentenceHtml = challenge.blanked
        ? `${escapeHtml(challenge.before)}<span class="ll-cloze-blank${blankCls}">${escapeHtml(blankDisplay)}</span>${escapeHtml(challenge.after)}`
        : escapeHtml(challenge.before || '（无例句）');

      const aiReady = isAiReady();
      let aiBtns = '';
      if (aiReady) {
        if (aiLoading) {
          aiBtns = `<button type="button" class="ll-btn-mini" disabled>✨ 生成中...</button>`;
        } else if (source === 'ai') {
          aiBtns = `
            <button type="button" class="ll-btn-mini" data-action="restore-orig">回原句</button>
            <button type="button" class="ll-btn-mini is-primary" data-action="gen-ai-cloze">↻ 换一句</button>
          `;
        } else {
          aiBtns = `<button type="button" class="ll-btn-mini is-primary" data-action="gen-ai-cloze">✨ AI 新语境</button>`;
        }
      }

      const feedbackHtml = submitted
        ? isCorrect
          ? `<div class="ll-feedback is-ok">拼写正确！答案：${escapeHtml(challenge.displayAnswer)}</div>`
          : `<div class="ll-feedback is-err">不太对，正确答案：${escapeHtml(challenge.displayAnswer)}</div>`
        : '';

      const aiTransHtml =
        source === 'ai' && submitted && aiTranslation
          ? `<div class="ll-ai-box"><span class="ll-pill ll-pill-blue">新句意译</span> ${escapeHtml(aiTranslation)}</div>`
          : '';

      mainEl.innerHTML = `
        ${headerHtml}
        <section class="ll-card ll-review-card">
          <div class="ll-cloze-head">
            <span class="ll-pill ${source === 'ai' ? 'll-pill-blue' : ''}">${source === 'ai' ? '✨ AI 新语境' : '原视频例句'}</span>
            <div class="ll-inline-actions">
              <button type="button" class="ll-speak-btn" data-action="speak-sentence" title="朗读完整例句">🔊</button>
              ${aiBtns}
            </div>
          </div>
          ${item.meaning ? `<div class="ll-muted">中文提示：${escapeHtml(item.meaning)}</div>` : ''}
          <div class="ll-cloze-sentence">${sentenceHtml}</div>
          ${source === 'ai' && aiHint && !submitted ? `<div class="ll-muted-sm">提示：${escapeHtml(aiHint)}</div>` : ''}
          ${aiError ? `<div class="ll-feedback is-err">${escapeHtml(aiError)}</div>` : ''}
          <input
            type="text"
            class="ll-input ll-input-lg"
            id="cloze-input"
            value="${escapeHtml(userInput)}"
            placeholder="输入缺失的英文单词或短语..."
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            ${submitted || aiLoading ? 'disabled' : ''}
          />
          ${feedbackHtml}
          ${aiTransHtml}
          ${
            submitted
              ? `<button type="button" class="ll-btn-primary ll-btn-lg" data-action="to-sentence">下一步：造句与评分 →</button>`
              : `<div class="ll-row-2">
                   <button type="button" class="ll-btn-secondary" data-action="reveal-cloze" ${aiLoading ? 'disabled' : ''}>看答案</button>
                   <button type="button" class="ll-btn-primary" data-action="submit-cloze" ${aiLoading ? 'disabled' : ''}>提交检查</button>
                 </div>`
          }
        </section>
      `;

      mainEl.querySelector('[data-action="exit-review"]').addEventListener('click', exitReviewSession);
      mainEl.querySelector('[data-action="speak-sentence"]').addEventListener('click', () => {
        const fullText = submitted ? `${challenge.before}${challenge.matchedSurface || item.term}${challenge.after}` : item.sentence || item.term;
        speakEnglish(fullText);
      });

      const genBtn = mainEl.querySelector('[data-action="gen-ai-cloze"]');
      if (genBtn) genBtn.addEventListener('click', generateAiCloze);
      const restoreBtn = mainEl.querySelector('[data-action="restore-orig"]');
      if (restoreBtn) restoreBtn.addEventListener('click', restoreOriginalCloze);

      const clozeInput = document.getElementById('cloze-input');
      function submitCloze() {
        const val = clozeInput.value.trim();
        sess.clozeData.userInput = val;
        sess.clozeData.submitted = true;
        sess.clozeData.isCorrect = Review.checkClozeAnswer(val, challenge.expectedAnswers);
        renderReviewTab();
      }

      if (!submitted && !aiLoading) {
        mainEl.querySelector('[data-action="submit-cloze"]').addEventListener('click', submitCloze);
        mainEl.querySelector('[data-action="reveal-cloze"]').addEventListener('click', () => {
          sess.clozeData.userInput = clozeInput.value.trim();
          sess.clozeData.submitted = true;
          sess.clozeData.revealed = true;
          sess.clozeData.isCorrect = false;
          renderReviewTab();
        });
        clozeInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            submitCloze();
          }
        });
      } else if (submitted) {
        mainEl.querySelector('[data-action="to-sentence"]').addEventListener('click', enterSentenceStep);
      }
      return;
    }

    // Step 3: User Sentence + Optional AI 3D Grade + FSRS 4-Button Rating
    if (sess.step === 3) {
      const pastCount = Array.isArray(item.review?.userSentences) ? item.review.userSentences.length : 0;
      const choiceOk = sess.choiceData ? sess.choiceData.isCorrect !== false : true;
      const clozeOk = sess.clozeData ? Boolean(sess.clozeData.isCorrect) : true;
      const gradeData = sess.gradeData || { loading: false, result: null, error: '' };
      const aiGrade = gradeData.result;
      const baseRec = FSRS.suggestRating(choiceOk, clozeOk);
      const recommendedRating =
        aiGrade && aiGrade.suggestedRating >= 1 && aiGrade.suggestedRating <= 4
          ? aiGrade.suggestedRating
          : baseRec;
      const previews = FSRS.previewSchedule(item.review?.fsrs);

      const ratingBtnsHtml = FSRS.RATING_META.map((m) => {
        const isRec = m.value === recommendedRating;
        const intervalText = previews?.[m.value]?.intervalText || '';
        return `
          <button type="button" class="ll-fsrs-btn ${m.cls}${isRec ? ' is-recommended' : ''}" data-fsrs-rating="${m.value}">
            <span class="ll-fsrs-label">${escapeHtml(m.label)}</span>
            <span class="ll-fsrs-interval">${escapeHtml(intervalText)}</span>
          </button>
        `;
      }).join('');

      const aiGradeBtn = isAiReady()
        ? gradeData.loading
          ? `<button type="button" class="ll-btn-mini" disabled>✨ 批改中...</button>`
          : `<button type="button" class="ll-btn-mini is-primary" data-action="run-ai-grade">${aiGrade ? '↻ 重新批改' : '✨ AI 三维批改'}</button>`
        : '';

      const scoreCls = (s) => (s >= 4 ? 'is-high' : s >= 3 ? 'is-mid' : 'is-low');
      const gradeCardHtml = gradeData.error
        ? `<div class="ll-feedback is-err">${escapeHtml(gradeData.error)}</div>`
        : aiGrade
        ? `
          <div class="ll-grade-card">
            <div class="ll-grade-head">
              <span class="ll-pill ll-pill-blue">总评 ${aiGrade.overallScore}/100</span>
              <span class="ll-grade-verdict">${escapeHtml(aiGrade.verdict)}</span>
            </div>
            <div class="ll-grade-dims">
              <div class="ll-dim">
                <div class="ll-dim-top"><span>用法</span><strong class="${scoreCls(aiGrade.usage.score)}">${aiGrade.usage.score}/5</strong></div>
                <p>${escapeHtml(aiGrade.usage.comment)}</p>
              </div>
              <div class="ll-dim">
                <div class="ll-dim-top"><span>语法</span><strong class="${scoreCls(aiGrade.grammar.score)}">${aiGrade.grammar.score}/5</strong></div>
                <p>${escapeHtml(aiGrade.grammar.comment)}</p>
              </div>
              <div class="ll-dim">
                <div class="ll-dim-top"><span>地道</span><strong class="${scoreCls(aiGrade.naturalness.score)}">${aiGrade.naturalness.score}/5</strong></div>
                <p>${escapeHtml(aiGrade.naturalness.comment)}</p>
              </div>
            </div>
            ${
              aiGrade.correctedSentence
                ? `<div class="ll-polish-box">
                     <div class="ll-polish-head">
                       <span class="ll-pill ll-pill-green">地道润色</span>
                       <button type="button" class="ll-btn-mini is-primary" data-action="apply-polish">填入造句框</button>
                     </div>
                     <div class="ll-polish-text">${escapeHtml(aiGrade.correctedSentence)}</div>
                   </div>`
                : ''
            }
            ${aiGrade.tip ? `<div class="ll-tip-box">💡 ${escapeHtml(aiGrade.tip)}</div>` : ''}
          </div>
        `
        : '';

      mainEl.innerHTML = `
        ${headerHtml}
        <section class="ll-card ll-review-card">
          <div class="ll-term-row">
            <div class="ll-review-term">${escapeHtml(item.term)}</div>
            <button type="button" class="ll-speak-btn" data-action="speak-term" title="朗读发音">🔊</button>
          </div>
          ${item.meaning ? `<div class="ll-meaning-line">${escapeHtml(item.meaning)}</div>` : ''}
          ${item.sentence ? `<div class="ll-quote-box">原句：${escapeHtml(item.sentence)}</div>` : ''}

          <div class="ll-field">
            <div class="ll-field-head">
              <label class="ll-label">可选：自己造一个英文句${pastCount > 0 ? `（已有 ${pastCount} 条）` : ''}</label>
              ${aiGradeBtn}
            </div>
            <textarea class="ll-textarea" id="sentence-input" rows="3" placeholder="可留空直接点下方 FSRS 评分...">${escapeHtml(sess.sentenceDraft)}</textarea>
          </div>

          ${gradeCardHtml}

          <div class="ll-fsrs-block">
            <div class="ll-fsrs-title">FSRS 记忆评分（点击保存造句并排期下次复习）</div>
            <div class="ll-fsrs-grid">${ratingBtnsHtml}</div>
          </div>
        </section>
      `;

      mainEl.querySelector('[data-action="exit-review"]').addEventListener('click', exitReviewSession);
      mainEl.querySelector('[data-action="speak-term"]').addEventListener('click', () => speakEnglish(item.term));
      const ta = document.getElementById('sentence-input');
      ta.addEventListener('input', () => {
        sess.sentenceDraft = ta.value;
      });

      const runGradeBtn = mainEl.querySelector('[data-action="run-ai-grade"]');
      if (runGradeBtn) {
        runGradeBtn.addEventListener('click', () => {
          sess.sentenceDraft = ta.value;
          runAiGrade();
        });
      }
      const applyPolishBtn = mainEl.querySelector('[data-action="apply-polish"]');
      if (applyPolishBtn && aiGrade?.correctedSentence) {
        applyPolishBtn.addEventListener('click', () => {
          sess.sentenceDraft = aiGrade.correctedSentence;
          ta.value = aiGrade.correctedSentence;
          showToast('已填入润色后的地道例句', false);
        });
      }

      mainEl.querySelectorAll('[data-fsrs-rating]').forEach((btn) => {
        btn.addEventListener('click', () => {
          finishCurrentReviewItem(ta.value.trim(), Number(btn.dataset.fsrsRating));
        });
      });
    }
  }

  // =========================================================================
  // Tab 2: Vocabulary Book (Search, Filter, Add/Edit/Delete, TTS, Video Jump)
  // =========================================================================
  function highlightTerm(sentence, term) {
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

  function renderVocabTab() {
    const q = state.vocabSearch.trim().toLowerCase();
    const now = Date.now();

    const filtered = state.vocabList.filter((it) => {
      const status = FSRS.getDueStatus(it?.review?.fsrs, now);
      if (state.vocabFilter === 'due' && status.code !== 'due') return false;
      if (state.vocabFilter === 'new' && status.code !== 'new') return false;
      if (state.vocabFilter === 'mastered' && status.code !== 'scheduled' && status.code !== 'learning') return false;
      if (!q) return true;
      return (
        String(it.term || '').toLowerCase().includes(q) ||
        String(it.meaning || '').toLowerCase().includes(q) ||
        String(it.sentence || '').toLowerCase().includes(q)
      );
    });

    const filterPills = [
      { id: 'all', label: `全部 (${state.vocabList.length})` },
      { id: 'due', label: '待复习' },
      { id: 'new', label: '新词' },
      { id: 'mastered', label: '已排期' }
    ]
      .map(
        (f) =>
          `<button type="button" class="ll-chip${state.vocabFilter === f.id ? ' is-active' : ''}" data-filter="${f.id}">${escapeHtml(f.label)}</button>`
      )
      .join('');

    const cardsHtml =
      filtered.length === 0
        ? `<div class="ll-card ll-empty-box">${state.vocabList.length === 0 ? '生词本还没有词条，去「同步」导入桌面端 JSON 或点击右上角「+ 添加」吧。' : '没有匹配的生词。'}</div>`
        : filtered
            .map((it) => {
              const status = FSRS.getDueStatus(it?.review?.fsrs, now);
              const badgeCls =
                status.code === 'due' ? 'll-pill-amber' : status.code === 'new' ? 'll-pill-blue' : 'll-pill-green';
              const userSents = Array.isArray(it.review?.userSentences) ? it.review.userSentences : [];
              const expanded = state.expandedSentenceIds.has(it.id);
              const jumpUrl = VocabStore.buildVideoJumpUrl(it.videoId, it.timestamp);

              const userSentsHtml =
                userSents.length > 0
                  ? `
                    <div class="ll-user-sents">
                      <button type="button" class="ll-link-btn" data-toggle-sents="${escapeHtml(it.id)}">
                        ${expanded ? '▾' : '▸'} 我的造句（${userSents.length} 条）
                      </button>
                      ${
                        expanded
                          ? `<ul class="ll-sent-ul">${userSents
                              .map((s) => `<li>${escapeHtml(s.text)}</li>`)
                              .join('')}</ul>`
                          : ''
                      }
                    </div>
                  `
                  : '';

              return `
                <article class="ll-card ll-vocab-card">
                  <div class="ll-vocab-top">
                    <div class="ll-vocab-term-wrap">
                      <span class="ll-vocab-term">${escapeHtml(it.term)}</span>
                      <span class="ll-pill ${badgeCls}">${escapeHtml(status.text)}</span>
                    </div>
                    <div class="ll-inline-actions">
                      <button type="button" class="ll-speak-btn" data-speak-id="${escapeHtml(it.id)}" title="朗读">🔊</button>
                      <button type="button" class="ll-btn-mini" data-edit-id="${escapeHtml(it.id)}">编辑</button>
                      <button type="button" class="ll-btn-mini is-danger" data-del-id="${escapeHtml(it.id)}">删</button>
                    </div>
                  </div>
                  <div class="ll-vocab-meaning">${escapeHtml(it.meaning || '（暂无中文释义）')}</div>
                  ${it.sentence ? `<div class="ll-vocab-sentence">${highlightTerm(it.sentence, it.term)}</div>` : ''}
                  ${userSentsHtml}
                  ${
                    jumpUrl
                      ? `<a class="ll-vocab-source" href="${escapeHtml(jumpUrl)}" target="_blank" rel="noopener">▶ ${escapeHtml(it.videoTitle || it.videoId)} · ${formatTimestamp(it.timestamp)}</a>`
                      : ''
                  }
                </article>
              `;
            })
            .join('');

    mainEl.innerHTML = `
      <div class="ll-vocab-toolbar">
        <div class="ll-search-row">
          <input type="search" class="ll-input" id="vocab-search-input" value="${escapeHtml(state.vocabSearch)}" placeholder="搜索单词、短语或例句..." />
          <button type="button" class="ll-btn-primary" data-action="add-vocab">+ 添加</button>
        </div>
        <div class="ll-chip-row">${filterPills}</div>
      </div>
      <div class="ll-vocab-list">${cardsHtml}</div>
    `;

    const searchInput = document.getElementById('vocab-search-input');
    searchInput.addEventListener('input', () => {
      state.vocabSearch = searchInput.value;
      renderVocabTab();
      const el = document.getElementById('vocab-search-input');
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });

    mainEl.querySelector('[data-action="add-vocab"]').addEventListener('click', () => openVocabModal(null));

    mainEl.querySelectorAll('[data-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.vocabFilter = btn.dataset.filter;
        renderVocabTab();
      });
    });

    mainEl.querySelectorAll('[data-speak-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const it = state.vocabList.find((x) => x.id === btn.dataset.speakId);
        if (it) speakEnglish(it.term);
      });
    });

    mainEl.querySelectorAll('[data-edit-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const it = state.vocabList.find((x) => x.id === btn.dataset.editId);
        if (it) openVocabModal(it);
      });
    });

    mainEl.querySelectorAll('[data-del-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.delId;
        const it = state.vocabList.find((x) => x.id === id);
        if (!it) return;
        if (!window.confirm(`确定从生词本删除「${it.term}」吗？`)) return;
        state.vocabList = VocabStore.removeFromList(state.vocabList, id);
        await VocabStore.saveAll(state.vocabList);
        showToast(`已删除「${it.term}」`, false);
        renderVocabTab();
        updateNavBadges();
      });
    });

    mainEl.querySelectorAll('[data-toggle-sents]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.toggleSents;
        if (state.expandedSentenceIds.has(id)) state.expandedSentenceIds.delete(id);
        else state.expandedSentenceIds.add(id);
        renderVocabTab();
      });
    });
  }

  // --- Add / Edit Vocab Modal (with offline dict/phrases auto-lookup) ---
  function closeModal() {
    modalBackdropEl.classList.add('ll-hidden');
    modalBackdropEl.innerHTML = '';
  }

  function openVocabModal(editingItem) {
    const isEdit = Boolean(editingItem);
    modalBackdropEl.innerHTML = `
      <div class="ll-modal" role="dialog" aria-label="${isEdit ? '编辑生词' : '手动添加生词'}">
        <div class="ll-modal-head">
          <h3>${isEdit ? '编辑生词' : '手动添加生词'}</h3>
          <button type="button" class="ll-btn-ghost" data-modal-close>✕</button>
        </div>
        <div class="ll-field">
          <label class="ll-label">英文单词 / 短语</label>
          <input type="text" class="ll-input" id="m-term" value="${escapeHtml(editingItem?.term || '')}" placeholder="输入后自动查询离线词库..." autocomplete="off" />
        </div>
        <div class="ll-field">
          <label class="ll-label">中文释义</label>
          <input type="text" class="ll-input" id="m-meaning" value="${escapeHtml(editingItem?.meaning || '')}" placeholder="可留空或修改自动填充释义" />
          <div class="ll-muted-sm" id="m-lookup-hint"></div>
        </div>
        <div class="ll-field">
          <label class="ll-label">例句（用于第 2 步挖空填空，可选）</label>
          <textarea class="ll-textarea" id="m-sentence" rows="3" placeholder="粘贴包含该词条的英文句子...">${escapeHtml(editingItem?.sentence || '')}</textarea>
        </div>
        <div class="ll-row-2">
          <button type="button" class="ll-btn-secondary" data-modal-close>取消</button>
          <button type="button" class="ll-btn-primary" id="m-save-btn">${isEdit ? '保存修改' : '加入生词本'}</button>
        </div>
      </div>
    `;
    modalBackdropEl.classList.remove('ll-hidden');

    const termEl = document.getElementById('m-term');
    const meaningEl = document.getElementById('m-meaning');
    const sentenceEl = document.getElementById('m-sentence');
    const hintEl = document.getElementById('m-lookup-hint');
    let manuallyEdited = isEdit && Boolean(editingItem?.meaning);
    let lookupSeq = 0;
    let debounceTimer = null;

    meaningEl.addEventListener('input', () => {
      manuallyEdited = meaningEl.value.trim().length > 0;
    });

    if (!isEdit && Dict) {
      termEl.addEventListener('input', () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(async () => {
          const val = termEl.value.trim();
          if (!val) {
            hintEl.textContent = '';
            return;
          }
          const mySeq = ++lookupSeq;
          const res = await Dict.lookup(val);
          if (mySeq !== lookupSeq) return;
          if (res?.found) {
            if (!manuallyEdited) meaningEl.value = res.meaning;
            hintEl.textContent = res.source === 'phrase'
              ? `命中本地离线短语库：${res.matchedPhrase}`
              : res.isLemma
              ? `词形还原命中原型：${res.matchedWord}`
              : '已命中本地离线词库（0 联网）';
          } else {
            hintEl.textContent = '离线词库未收录，可手动填写释义';
          }
        }, 200);
      });
    }

    modalBackdropEl.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', closeModal));
    document.getElementById('m-save-btn').addEventListener('click', async () => {
      const term = termEl.value.trim();
      const meaning = meaningEl.value.trim();
      const sentence = Parser ? Parser.cleanSubtitleText(sentenceEl.value.trim()) : sentenceEl.value.trim();
      if (!term) {
        showToast('英文词条不能为空', true);
        termEl.focus();
        return;
      }

      if (isEdit) {
        const res = VocabStore.updateInList(state.vocabList, editingItem.id, { term, meaning, sentence });
        if (!res.ok) {
          showToast(res.reason === 'DUPLICATE' ? '该词条已存在' : '更新失败', true);
          return;
        }
        state.vocabList = res.list;
        await VocabStore.saveAll(state.vocabList);
        closeModal();
        showToast(`已更新「${term}」`, false);
        renderCurrentTab();
      } else {
        const res = VocabStore.addToList(state.vocabList, {
          term,
          meaning,
          sentence,
          videoId: '',
          videoTitle: '手机端手动添加',
          timestamp: 0
        });
        if (!res.ok) {
          showToast(res.reason === 'DUPLICATE' ? `「${term}」已在生词本中` : '添加失败', true);
          return;
        }
        state.vocabList = res.list;
        await VocabStore.saveAll(state.vocabList);
        closeModal();
        showToast(`已收藏「${term}」`, false);
        renderCurrentTab();
      }
    });

    setTimeout(() => termEl.focus(), 30);
  }

  // =========================================================================
  // Tab 3: Sync (JSON Smart Merge Import / Paste / Export JSON & CSV)
  // =========================================================================
  async function applyJsonImportText(rawText) {
    const merged = VocabStore.mergeImportedList(state.vocabList, rawText);
    if (!merged.ok) {
      showToast(merged.message || 'JSON 格式无效，导入失败', true);
      return false;
    }
    state.vocabList = merged.list;
    await VocabStore.saveAll(state.vocabList);
    const { added, merged: mergedCount, skipped, total } = merged.stats;
    showToast(`同步成功：新增 ${added} · 合并 ${mergedCount} · 跳过 ${skipped}（共 ${total} 词）`, false);
    renderCurrentTab();
    return true;
  }

  function handleExportJson() {
    if (state.vocabList.length === 0) {
      showToast('生词本为空，暂无可导出数据', true);
      return;
    }
    const content = VocabStore.exportToJson(state.vocabList);
    const filename = `ListenLoop_vocab_${VocabStore.formatDateYmd()}.json`;
    VocabStore.triggerDownload(filename, content, 'application/json;charset=utf-8');
    showToast(`已导出 ${state.vocabList.length} 条生词 JSON`, false);
  }

  function handleExportCsv() {
    if (state.vocabList.length === 0) {
      showToast('生词本为空，暂无可导出数据', true);
      return;
    }
    const content = VocabStore.exportToCsv(state.vocabList);
    const filename = `ListenLoop_vocab_${VocabStore.formatDateYmd()}.csv`;
    VocabStore.triggerDownload(filename, content, 'text/csv;charset=utf-8');
    showToast(`已导出 Excel CSV（${state.vocabList.length} 条）`, false);
  }

  async function loadSampleVocab() {
    const res = VocabStore.mergeImportedList(state.vocabList, SAMPLE_VOCAB_ITEMS);
    if (res.ok) {
      state.vocabList = res.list;
      await VocabStore.saveAll(state.vocabList);
      showToast(`已载入示例词条（新增 ${res.stats.added} 条）`, false);
      renderCurrentTab();
    }
  }

  function openPasteJsonModal() {
    modalBackdropEl.innerHTML = `
      <div class="ll-modal" role="dialog" aria-label="粘贴 JSON 导入">
        <div class="ll-modal-head">
          <h3>粘贴 JSON 文本合并</h3>
          <button type="button" class="ll-btn-ghost" data-modal-close>✕</button>
        </div>
        <p class="ll-muted-sm">如果通过微信/备忘录传了 JSON 文本，直接粘贴到下方即可智能去重合并，保留两端的 FSRS 进度与造句。</p>
        <textarea class="ll-textarea" id="paste-json-input" rows="7" placeholder='[{"term":"wing it", ...}]'></textarea>
        <div class="ll-row-2">
          <button type="button" class="ll-btn-secondary" data-modal-close>取消</button>
          <button type="button" class="ll-btn-primary" id="paste-json-confirm">开始智能合并</button>
        </div>
      </div>
    `;
    modalBackdropEl.classList.remove('ll-hidden');
    modalBackdropEl.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', closeModal));
    document.getElementById('paste-json-confirm').addEventListener('click', async () => {
      const txt = document.getElementById('paste-json-input').value.trim();
      if (!txt) {
        showToast('请先粘贴 JSON 内容', true);
        return;
      }
      const ok = await applyJsonImportText(txt);
      if (ok) closeModal();
    });
  }

  function renderSyncTab() {
    const stats = computeVocabStats();
    mainEl.innerHTML = `
      <section class="ll-card">
        <h2 class="ll-section-title">桌面端 ↔ 手机端双向无损同步</h2>
        <p class="ll-muted">
          当前手机本地已保存 <strong>${stats.total}</strong> 条生词（纯前端存储于本机浏览器，不上传任何服务器）。
        </p>
        <div class="ll-stack" style="margin-top:14px;">
          <button type="button" class="ll-btn-primary ll-btn-lg" data-action="import-file">📥 导入 JSON 文件（智能合并）</button>
          <button type="button" class="ll-btn-secondary" data-action="paste-json">📋 粘贴 JSON 文本合并</button>
          <div class="ll-row-2">
            <button type="button" class="ll-btn-secondary" data-action="export-json">📤 导出 JSON</button>
            <button type="button" class="ll-btn-secondary" data-action="export-csv">📊 导出 CSV</button>
          </div>
          <button type="button" class="ll-btn-ghost-block" data-action="copy-json">📑 一键复制 JSON 到剪贴板</button>
        </div>
      </section>

      <section class="ll-card">
        <h3 class="ll-section-title">怎么同步最顺手？</h3>
        <ol class="ll-steps-ol">
          <li><strong>电脑 → 手机</strong>：在 Edge 的 ListenLoop「生词本」点「导出 JSON」，通过微信文件传输助手发给手机并保存；在手机点上方「导入 JSON 文件」。</li>
          <li><strong>通勤/睡前刷词</strong>：断网也能打开桌面上的 ListenLoop 图标完成 FSRS 三阶段复习与造句。</li>
          <li><strong>手机 → 电脑</strong>：刷完后点「导出 JSON」传回电脑，在桌面端扩展点「导入 JSON」，自动取更新的遗忘曲线并合并造句，绝不覆盖丢失。</li>
        </ol>
      </section>

      <section class="ll-card">
        <h3 class="ll-section-title">离线词库与体验数据</h3>
        <p class="ll-muted-sm">内置 18,777 离线单词库 + 17,047 短语库，首次复习抽干扰项或手动加词时自动按需缓存到手机离线存储。</p>
        <div class="ll-row-2" style="margin-top:10px;">
          <button type="button" class="ll-btn-secondary" data-action="preload-dict">📦 预热离线词库</button>
          <button type="button" class="ll-btn-secondary" data-action="load-sample">✨ 加载 5 条示例词</button>
        </div>
      </section>
    `;

    mainEl.querySelector('[data-action="import-file"]').addEventListener('click', () => fileInputEl.click());
    mainEl.querySelector('[data-action="paste-json"]').addEventListener('click', openPasteJsonModal);
    mainEl.querySelector('[data-action="export-json"]').addEventListener('click', handleExportJson);
    mainEl.querySelector('[data-action="export-csv"]').addEventListener('click', handleExportCsv);
    mainEl.querySelector('[data-action="load-sample"]').addEventListener('click', loadSampleVocab);

    mainEl.querySelector('[data-action="copy-json"]').addEventListener('click', async () => {
      if (state.vocabList.length === 0) {
        showToast('生词本为空', true);
        return;
      }
      const txt = VocabStore.exportToJson(state.vocabList);
      try {
        await navigator.clipboard.writeText(txt);
        showToast(`已复制 ${state.vocabList.length} 条生词 JSON，可直接粘贴发给电脑`, false);
      } catch (_) {
        showToast('剪贴板写入受限，请改用「导出 JSON」', true);
      }
    });

    mainEl.querySelector('[data-action="preload-dict"]').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '缓存中...';
      try {
        await Promise.all([Dict.lookup('trendy'), Dict.lookup('wing it')]);
        showToast('离线单词库与短语库已就绪，断网也可用！', false);
      } catch (_) {
        showToast('词库加载失败，请确认当前在线或通过 HTTP(S) 访问', true);
      } finally {
        btn.disabled = false;
        btn.textContent = '📦 预热离线词库';
      }
    });
  }

  // =========================================================================
  // Tab 4: Settings (TTS Accent, Optional BYOK AI, Offline Cache & Danger Zone)
  // =========================================================================
  function renderSettingsTab() {
    const cfg = AI ? AI.normalizeConfig(state.aiConfig) : null;
    const presetOpts = AI
      ? AI.PRESETS.map(
          (p) =>
            `<option value="${escapeHtml(p.id)}"${p.id === cfg.presetId ? ' selected' : ''}>${escapeHtml(p.name)}</option>`
        ).join('')
      : '';

    mainEl.innerHTML = `
      <section class="ll-card">
        <h2 class="ll-section-title">语音朗读（Web Speech 离线发音）</h2>
        <div class="ll-row-2" style="margin-top:10px;">
          <div class="ll-field">
            <label class="ll-label">英语口音</label>
            <select class="ll-input ll-select" id="set-tts-lang">
              <option value="en-US"${state.prefs.ttsLang === 'en-US' ? ' selected' : ''}>美式英语 (en-US)</option>
              <option value="en-GB"${state.prefs.ttsLang === 'en-GB' ? ' selected' : ''}>英式英语 (en-GB)</option>
            </select>
          </div>
          <div class="ll-field">
            <label class="ll-label">语速 (${state.prefs.ttsRate}x)</label>
            <select class="ll-input ll-select" id="set-tts-rate">
              <option value="0.8"${state.prefs.ttsRate === 0.8 ? ' selected' : ''}>0.8x 慢速</option>
              <option value="0.95"${state.prefs.ttsRate === 0.95 ? ' selected' : ''}>0.95x 标准</option>
              <option value="1.1"${state.prefs.ttsRate === 1.1 ? ' selected' : ''}>1.1x 偏快</option>
            </select>
          </div>
        </div>
        <button type="button" class="ll-btn-secondary" style="margin-top:8px;" data-action="test-tts">🔊 试听朗读效果</button>
      </section>

      ${
        AI
          ? `
      <section class="ll-card">
        <div class="ll-modal-head" style="margin-bottom:8px;">
          <h2 class="ll-section-title" style="margin:0;">可选 AI 增强（BYOK，默认纯离线）</h2>
          <span class="ll-pill ${isAiReady() ? 'll-pill-green' : ''}" id="set-ai-badge">${isAiReady() ? '已启用' : '纯离线'}</span>
        </div>
        <label class="ll-switch-row">
          <input type="checkbox" id="set-ai-enabled" ${cfg.enabled ? 'checked' : ''} />
          <span>开启复习 AI 新语境挖空与造句三维批改（关闭时 0 外网请求）</span>
        </label>
        <p class="ll-muted-sm" style="margin:8px 0 12px;">
          Key 仅存手机本地 <code>localStorage</code>。手机端为浏览器直连，推荐使用支持跨域的 <strong>Google Gemini / DeepSeek / OpenRouter</strong>。
        </p>
        <div class="ll-field">
          <label class="ll-label">服务商预设</label>
          <select class="ll-input ll-select" id="set-ai-preset">${presetOpts}</select>
        </div>
        <div class="ll-field">
          <label class="ll-label">API Base URL</label>
          <input type="text" class="ll-input" id="set-ai-url" value="${escapeHtml(cfg.baseUrl)}" spellcheck="false" />
        </div>
        <div class="ll-field">
          <label class="ll-label">API Key</label>
          <div class="ll-search-row">
            <input type="password" class="ll-input" id="set-ai-key" value="${escapeHtml(cfg.apiKey)}" placeholder="AIza... / sk-..." spellcheck="false" />
            <button type="button" class="ll-btn-secondary" id="set-toggle-key">显示</button>
          </div>
        </div>
        <div class="ll-field">
          <label class="ll-label">模型名称（Model）</label>
          <div class="ll-search-row">
            <input type="text" class="ll-input" id="set-ai-model" value="${escapeHtml(cfg.model)}" spellcheck="false" />
            <button type="button" class="ll-btn-secondary" id="set-fetch-models">拉取模型</button>
          </div>
          <select class="ll-input ll-select ll-hidden" id="set-model-picker" style="margin-top:6px;"></select>
        </div>
        <div class="ll-feedback ll-hidden" id="set-ai-msg"></div>
        <div class="ll-row-2" style="margin-top:10px;">
          <button type="button" class="ll-btn-secondary" id="set-ai-test">测试连接</button>
          <button type="button" class="ll-btn-primary" id="set-ai-save">保存 AI 设置</button>
        </div>
      </section>
      `
          : ''
      }

      <section class="ll-card">
        <h2 class="ll-section-title">安装到主屏幕 & 数据管理</h2>
        <p class="ll-muted-sm">
          在安卓 Chrome / Edge 菜单点「添加到主屏幕 / 安装应用」，或在 iOS Safari 点分享按钮 →「添加到主屏幕」，即可全屏离线运行。
        </p>
        <div class="ll-stack" style="margin-top:12px;">
          <button type="button" class="ll-btn-danger-outline" data-action="clear-all">🗑 清空手机端生词本（不可撤销）</button>
        </div>
      </section>
    `;

    // TTS bindings
    const langSel = document.getElementById('set-tts-lang');
    const rateSel = document.getElementById('set-tts-rate');
    langSel.addEventListener('change', async () => {
      state.prefs.ttsLang = langSel.value;
      await savePrefs();
      showToast('已切换朗读口音', false);
    });
    rateSel.addEventListener('change', async () => {
      state.prefs.ttsRate = Number(rateSel.value) || 0.95;
      await savePrefs();
      showToast(`已调整语速为 ${state.prefs.ttsRate}x`, false);
    });
    mainEl.querySelector('[data-action="test-tts"]').addEventListener('click', () => {
      speakEnglish('ListenLoop spaced repetition keeps your vocabulary fresh every day.');
    });

    // AI bindings
    if (AI) {
      const enEl = document.getElementById('set-ai-enabled');
      const preEl = document.getElementById('set-ai-preset');
      const urlEl = document.getElementById('set-ai-url');
      const keyEl = document.getElementById('set-ai-key');
      const modEl = document.getElementById('set-ai-model');
      const pickerEl = document.getElementById('set-model-picker');
      const msgEl = document.getElementById('set-ai-msg');
      const testBtn = document.getElementById('set-ai-test');
      const fetchBtn = document.getElementById('set-fetch-models');

      const readDraft = () =>
        AI.normalizeConfig({
          enabled: enEl.checked,
          presetId: preEl.value,
          baseUrl: urlEl.value.trim(),
          apiKey: keyEl.value.trim(),
          model: modEl.value.trim(),
          temperature: state.aiConfig.temperature
        });

      const showAiMsg = (text, cls) => {
        msgEl.textContent = text;
        msgEl.className = `ll-feedback ${cls}`;
      };

      preEl.addEventListener('change', () => {
        const p = AI.getPresetById(preEl.value);
        if (p && p.id !== 'custom') {
          urlEl.value = p.baseUrl;
          modEl.value = p.model;
        }
      });

      document.getElementById('set-toggle-key').addEventListener('click', (e) => {
        const isPw = keyEl.type === 'password';
        keyEl.type = isPw ? 'text' : 'password';
        e.currentTarget.textContent = isPw ? '隐藏' : '显示';
      });

      fetchBtn.addEventListener('click', async () => {
        fetchBtn.disabled = true;
        fetchBtn.textContent = '拉取中...';
        showAiMsg('正在拉取可用模型列表...', 'is-info');
        try {
          const models = await AI.listModels(readDraft());
          pickerEl.innerHTML =
            `<option value="">— 选择模型（共 ${models.length} 个）—</option>` +
            models.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('');
          pickerEl.classList.remove('ll-hidden');
          if (!models.includes(modEl.value.trim()) && models[0]) {
            modEl.value = models[0];
            pickerEl.value = models[0];
          }
          showAiMsg(`已拉取 ${models.length} 个可用模型`, 'is-ok');
        } catch (err) {
          showAiMsg(err?.message || '拉取模型失败', 'is-err');
        } finally {
          fetchBtn.disabled = false;
          fetchBtn.textContent = '拉取模型';
        }
      });

      pickerEl.addEventListener('change', () => {
        if (pickerEl.value) modEl.value = pickerEl.value;
      });

      testBtn.addEventListener('click', async () => {
        const draft = readDraft();
        const missing = AI.getConfigMissingReason(draft, false);
        if (missing) {
          showAiMsg(missing, 'is-err');
          return;
        }
        testBtn.disabled = true;
        testBtn.textContent = '测试中...';
        showAiMsg('正在测试接口连通性...', 'is-info');
        try {
          const res = await AI.testConnection(draft);
          showAiMsg(`连接成功！模型 ${res.model} 响应「${res.reply}」（${res.latencyMs}ms）`, 'is-ok');
        } catch (err) {
          showAiMsg(err?.message || '连接失败', 'is-err');
        } finally {
          testBtn.disabled = false;
          testBtn.textContent = '测试连接';
        }
      });

      document.getElementById('set-ai-save').addEventListener('click', async () => {
        const draft = readDraft();
        if (draft.enabled) {
          const missing = AI.getConfigMissingReason(draft, true);
          if (missing) {
            showAiMsg(missing, 'is-err');
            return;
          }
        }
        await AI.saveConfig(draft);
        state.aiConfig = draft;
        AI.clearSessionCaches();
        showToast(AI.isConfigUsable(draft, true) ? `AI 增强已启用（${draft.model}）` : '已切回 100% 纯离线模式', false);
        renderSettingsTab();
      });
    }

    mainEl.querySelector('[data-action="clear-all"]').addEventListener('click', async () => {
      if (state.vocabList.length === 0) {
        showToast('生词本已经是空的', false);
        return;
      }
      if (!window.confirm(`确定清空手机端全部 ${state.vocabList.length} 条生词吗？建议先在「同步」页导出 JSON 备份。`)) {
        return;
      }
      state.vocabList = [];
      state.reviewSession = null;
      await VocabStore.saveAll([]);
      showToast('已清空手机端生词本', false);
      updateNavBadges();
    });
  }

  // =========================================================================
  // Global Event Wiring & PWA Service Worker Registration
  // =========================================================================
  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  modalBackdropEl.addEventListener('click', (e) => {
    if (e.target === modalBackdropEl) closeModal();
  });

  fileInputEl.addEventListener('change', () => {
    const file = fileInputEl.files?.[0];
    fileInputEl.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      await applyJsonImportText(String(reader.result || ''));
    };
    reader.onerror = () => showToast('读取文件失败，请重试', true);
    reader.readAsText(file, 'utf-8');
  });

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    if (installBtnEl) installBtnEl.classList.remove('ll-hidden');
  });

  if (installBtnEl) {
    installBtnEl.addEventListener('click', async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      try {
        await state.deferredInstallPrompt.userChoice;
      } catch (_) {}
      state.deferredInstallPrompt = null;
      installBtnEl.classList.add('ll-hidden');
    });
  }

  window.addEventListener('online', updateNetworkBadge);
  window.addEventListener('offline', updateNetworkBadge);

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) {
      state.swStatus = 'unsupported';
      updateNetworkBadge();
      return;
    }
    if (window.location.protocol !== 'https:' && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
      state.swStatus = 'unsupported';
      updateNetworkBadge();
      return;
    }
    navigator.serviceWorker
      .register('./sw.js', { scope: './' })
      .then(() => {
        state.swStatus = 'ready';
        updateNetworkBadge();
      })
      .catch(() => {
        state.swStatus = 'error';
        updateNetworkBadge();
      });
  }

  async function bootstrap() {
    const [vocab, daily, aiCfg] = await Promise.all([
      VocabStore.loadAll(),
      Review.loadDailyProgress(),
      AI ? AI.loadConfig() : Promise.resolve({ enabled: false }),
      loadPrefs()
    ]);

    state.vocabList = Array.isArray(vocab) ? vocab : [];
    state.dailyReview = daily || Review.createEmptyDaily();
    state.aiConfig = aiCfg;

    registerServiceWorker();
    updateNetworkBadge();
    renderCurrentTab();
  }

  bootstrap();
})();
