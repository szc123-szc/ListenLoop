/**
 * Pure-JS Offline FSRS-4.5 Spaced Repetition Scheduler (Zero Dependencies)
 *
 * Implements the open-source FSRS-4.5 algorithm math for local vocabulary scheduling:
 * - States: NEW (0), LEARNING (1), REVIEW (2), RELEARNING (3)
 * - Ratings: AGAIN (1), HARD (2), GOOD (3), EASY (4)
 * - Persists compact numeric state inside each vocab item's `review.fsrs` object.
 * - Backward compatible with legacy items missing `review.fsrs`.
 *
 * Exposes window.YTListeningFSRS (and module.exports for Node.js unit tests).
 */
(function (root) {
  'use strict';

  const MINUTE_MS = 60 * 1000;
  const HOUR_MS = 60 * MINUTE_MS;
  const DAY_MS = 24 * HOUR_MS;

  const STATE = {
    NEW: 0,
    LEARNING: 1,
    REVIEW: 2,
    RELEARNING: 3
  };

  const RATING = {
    AGAIN: 1,
    HARD: 2,
    GOOD: 3,
    EASY: 4
  };

  const RATING_META = [
    { value: RATING.AGAIN, key: '1', label: '忘记', en: 'Again', cls: 'is-again' },
    { value: RATING.HARD, key: '2', label: '困难', en: 'Hard', cls: 'is-hard' },
    { value: RATING.GOOD, key: '3', label: '良好', en: 'Good', cls: 'is-good' },
    { value: RATING.EASY, key: '4', label: '简单', en: 'Easy', cls: 'is-easy' }
  ];

  // Default FSRS-4.5 weights (open-spaced-repetition standard defaults)
  const DEFAULT_WEIGHTS = [
    0.4872, 1.4003, 3.7145, 13.8206,
    5.1618, 1.2298, 0.8975, 0.031,
    1.6474, 0.1367, 1.0461, 2.1072,
    0.0793, 0.3246, 1.587, 0.2272,
    2.8755
  ];

  const DEFAULT_RETENTION = 0.9;
  const MAX_INTERVAL_DAYS = 36500;
  const DECAY = -0.5;
  const FACTOR = 19 / 81; // Ensures R(S, S) === 0.9

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function roundTo(val, digits) {
    const p = Math.pow(10, digits);
    return Math.round(val * p) / p;
  }

  function createEmptyCard(now) {
    const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    return {
      state: STATE.NEW,
      stability: 0,
      difficulty: 0,
      elapsedDays: 0,
      scheduledDays: 0,
      reps: 0,
      lapses: 0,
      due: ts,
      lastReview: null
    };
  }

  function normalizeCard(raw, fallbackNow) {
    const now = Number.isFinite(Number(fallbackNow)) ? Number(fallbackNow) : Date.now();
    if (!raw || typeof raw !== 'object') {
      return createEmptyCard(now);
    }
    const st = Number(raw.state);
    const validState =
      st === STATE.NEW || st === STATE.LEARNING || st === STATE.REVIEW || st === STATE.RELEARNING
        ? st
        : STATE.NEW;
    const due = Number.isFinite(Number(raw.due)) ? Number(raw.due) : now;
    const lastReview =
      raw.lastReview !== null && raw.lastReview !== undefined && Number.isFinite(Number(raw.lastReview))
        ? Number(raw.lastReview)
        : null;

    return {
      state: validState,
      stability: Number.isFinite(Number(raw.stability)) ? Math.max(0, Number(raw.stability)) : 0,
      difficulty: Number.isFinite(Number(raw.difficulty)) ? clamp(Number(raw.difficulty), 0, 10) : 0,
      elapsedDays: Number.isFinite(Number(raw.elapsedDays)) ? Math.max(0, Number(raw.elapsedDays)) : 0,
      scheduledDays: Number.isFinite(Number(raw.scheduledDays)) ? Math.max(0, Number(raw.scheduledDays)) : 0,
      reps: Number.isFinite(Number(raw.reps)) ? Math.max(0, Math.floor(Number(raw.reps))) : 0,
      lapses: Number.isFinite(Number(raw.lapses)) ? Math.max(0, Math.floor(Number(raw.lapses))) : 0,
      due,
      lastReview
    };
  }

  // --- Core FSRS-4.5 formulas ---
  function initStability(rating, w) {
    const g = clamp(Math.floor(rating), 1, 4);
    return Math.max(w[g - 1], 0.1);
  }

  function initDifficulty(rating, w) {
    return clamp(w[4] - (rating - 3) * w[5], 1, 10);
  }

  function meanReversion(init, current, w) {
    return w[7] * init + (1 - w[7]) * current;
  }

  function nextDifficulty(d, rating, w) {
    const nextD = d - w[6] * (rating - 3);
    return clamp(meanReversion(initDifficulty(RATING.GOOD, w), nextD, w), 1, 10);
  }

  function forgettingCurve(elapsedDays, stability) {
    if (stability <= 0) return 0;
    return Math.pow(1 + (FACTOR * Math.max(0, elapsedDays)) / stability, DECAY);
  }

  function nextIntervalDays(stability, retention) {
    const r = clamp(retention || DEFAULT_RETENTION, 0.7, 0.99);
    const interval = (stability / FACTOR) * (Math.pow(r, 1 / DECAY) - 1);
    return clamp(Math.round(interval), 1, MAX_INTERVAL_DAYS);
  }

  function nextRecallStability(d, s, r, rating, w) {
    const hardPenalty = rating === RATING.HARD ? w[15] : 1;
    const easyBonus = rating === RATING.EASY ? w[16] : 1;
    return (
      s *
      (1 +
        Math.exp(w[8]) *
          (11 - d) *
          Math.pow(s, -w[9]) *
          (Math.exp((1 - r) * w[10]) - 1) *
          hardPenalty *
          easyBonus)
    );
  }

  function nextForgetStability(d, s, r, w) {
    return (
      w[11] *
      Math.pow(d, -w[12]) *
      (Math.pow(s + 1, w[13]) - 1) *
      Math.exp((1 - r) * w[14])
    );
  }

  function formatInterval(ms) {
    const absMs = Math.max(0, Number(ms) || 0);
    if (absMs < HOUR_MS) {
      const mins = Math.max(1, Math.round(absMs / MINUTE_MS));
      return `${mins} 分钟`;
    }
    if (absMs < DAY_MS) {
      const hrs = Math.max(1, Math.round(absMs / HOUR_MS));
      return `${hrs} 小时`;
    }
    const days = Math.max(1, Math.round(absMs / DAY_MS));
    if (days < 30) {
      return `${days} 天`;
    }
    if (days < 365) {
      const months = Math.max(1, Math.round(days / 30));
      return `${months} 个月`;
    }
    const years = roundTo(days / 365, 1);
    return `${years} 年`;
  }

  /**
   * Compute the next scheduled card state for a given rating (1..4).
   */
  function schedule(inputCard, rating, now, opts) {
    const w = opts?.weights || DEFAULT_WEIGHTS;
    const retention = opts?.requestRetention || DEFAULT_RETENTION;
    const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const g = clamp(Math.floor(Number(rating) || RATING.GOOD), RATING.AGAIN, RATING.EASY);
    const card = normalizeCard(inputCard, ts);

    const elapsedDays =
      card.state === STATE.NEW || !card.lastReview
        ? 0
        : Math.max(0, (ts - card.lastReview) / DAY_MS);

    let nextState = card.state;
    let nextS = card.stability;
    let nextD = card.difficulty;
    let nextLapses = card.lapses;
    let dueMs = ts;
    let scheduledDays = 0;

    if (card.state === STATE.NEW) {
      nextD = initDifficulty(g, w);
      nextS = initStability(g, w);

      if (g === RATING.AGAIN) {
        nextState = STATE.LEARNING;
        dueMs = ts + 10 * MINUTE_MS;
        scheduledDays = 0;
      } else if (g === RATING.HARD) {
        nextState = STATE.LEARNING;
        dueMs = ts + 60 * MINUTE_MS;
        scheduledDays = 0;
      } else if (g === RATING.GOOD) {
        nextState = STATE.REVIEW;
        scheduledDays = Math.max(1, nextIntervalDays(nextS, retention));
        dueMs = ts + scheduledDays * DAY_MS;
      } else {
        nextState = STATE.REVIEW;
        const goodDays = Math.max(1, nextIntervalDays(initStability(RATING.GOOD, w), retention));
        scheduledDays = Math.max(goodDays + 1, nextIntervalDays(nextS, retention));
        dueMs = ts + scheduledDays * DAY_MS;
      }
    } else if (card.state === STATE.LEARNING || card.state === STATE.RELEARNING) {
      const r = forgettingCurve(elapsedDays, Math.max(card.stability, 0.1));
      nextD = nextDifficulty(card.difficulty || initDifficulty(RATING.GOOD, w), g, w);

      if (g === RATING.AGAIN) {
        nextState = card.state;
        nextS = Math.max(0.1, nextForgetStability(nextD, Math.max(card.stability, 0.1), r, w));
        dueMs = ts + 10 * MINUTE_MS;
        scheduledDays = 0;
      } else if (g === RATING.HARD) {
        nextState = card.state;
        nextS = Math.max(0.1, nextRecallStability(nextD, Math.max(card.stability, 0.1), r, RATING.HARD, w));
        dueMs = ts + 60 * MINUTE_MS;
        scheduledDays = 0;
      } else if (g === RATING.GOOD) {
        nextState = STATE.REVIEW;
        nextS = Math.max(0.1, nextRecallStability(nextD, Math.max(card.stability, 0.1), r, RATING.GOOD, w));
        scheduledDays = Math.max(1, nextIntervalDays(nextS, retention));
        dueMs = ts + scheduledDays * DAY_MS;
      } else {
        nextState = STATE.REVIEW;
        const sGood = Math.max(0.1, nextRecallStability(nextD, Math.max(card.stability, 0.1), r, RATING.GOOD, w));
        const goodDays = Math.max(1, nextIntervalDays(sGood, retention));
        nextS = Math.max(0.1, nextRecallStability(nextD, Math.max(card.stability, 0.1), r, RATING.EASY, w));
        scheduledDays = Math.max(goodDays + 1, nextIntervalDays(nextS, retention));
        dueMs = ts + scheduledDays * DAY_MS;
      }
    } else {
      // REVIEW state
      const curS = Math.max(card.stability, 0.1);
      const curD = card.difficulty || initDifficulty(RATING.GOOD, w);
      const r = forgettingCurve(elapsedDays, curS);
      nextD = nextDifficulty(curD, g, w);

      if (g === RATING.AGAIN) {
        nextState = STATE.RELEARNING;
        nextLapses += 1;
        nextS = Math.max(0.1, nextForgetStability(nextD, curS, r, w));
        dueMs = ts + 10 * MINUTE_MS;
        scheduledDays = 0;
      } else {
        const sHard = Math.max(0.1, nextRecallStability(nextD, curS, r, RATING.HARD, w));
        const sGood = Math.max(0.1, nextRecallStability(nextD, curS, r, RATING.GOOD, w));
        const sEasy = Math.max(0.1, nextRecallStability(nextD, curS, r, RATING.EASY, w));

        let hardDays = nextIntervalDays(sHard, retention);
        let goodDays = nextIntervalDays(sGood, retention);
        let easyDays = nextIntervalDays(sEasy, retention);

        // Enforce strictly monotonic spacing: Hard <= Good < Easy (prefer Hard < Good < Easy)
        hardDays = Math.max(1, Math.min(hardDays, goodDays));
        goodDays = Math.max(hardDays + 1, goodDays);
        easyDays = Math.max(goodDays + 1, easyDays);

        nextState = STATE.REVIEW;
        if (g === RATING.HARD) {
          nextS = sHard;
          scheduledDays = hardDays;
        } else if (g === RATING.GOOD) {
          nextS = sGood;
          scheduledDays = goodDays;
        } else {
          nextS = sEasy;
          scheduledDays = easyDays;
        }
        dueMs = ts + scheduledDays * DAY_MS;
      }
    }

    const updatedCard = {
      state: nextState,
      stability: roundTo(nextS, 4),
      difficulty: roundTo(nextD, 4),
      elapsedDays: roundTo(elapsedDays, 2),
      scheduledDays,
      reps: card.reps + 1,
      lapses: nextLapses,
      due: dueMs,
      lastReview: ts
    };

    return {
      card: updatedCard,
      intervalMs: Math.max(0, dueMs - ts),
      intervalText: formatInterval(dueMs - ts)
    };
  }

  /**
   * Preview scheduled intervals for all 4 ratings (1..4).
   */
  function previewSchedule(inputCard, now, opts) {
    const out = {};
    for (let i = 0; i < RATING_META.length; i++) {
      const meta = RATING_META[i];
      const res = schedule(inputCard, meta.value, now, opts);
      out[meta.value] = {
        ...meta,
        card: res.card,
        intervalMs: res.intervalMs,
        intervalText: res.intervalText
      };
    }
    return out;
  }

  function isDue(inputCard, now) {
    const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const card = normalizeCard(inputCard, ts);
    if (card.state === STATE.NEW) return true;
    return card.due <= ts;
  }

  function getDueStatus(inputCard, now) {
    const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const card = normalizeCard(inputCard, ts);
    if (card.state === STATE.NEW) {
      return { code: 'new', text: '新词', isDueNow: true };
    }
    const diff = card.due - ts;
    if (diff <= 0) {
      return { code: 'due', text: '待复习', isDueNow: true };
    }
    if (card.state === STATE.LEARNING || card.state === STATE.RELEARNING) {
      return { code: 'learning', text: `${formatInterval(diff)}后`, isDueNow: false };
    }
    return { code: 'scheduled', text: `${formatInterval(diff)}后`, isDueNow: false };
  }

  function suggestRating(choiceCorrect, clozeCorrect) {
    const cOk = choiceCorrect !== false;
    const clOk = clozeCorrect !== false;
    if (cOk && clOk) return RATING.GOOD;
    if (!cOk && !clOk) return RATING.AGAIN;
    return RATING.HARD;
  }

  const api = {
    MINUTE_MS,
    HOUR_MS,
    DAY_MS,
    STATE,
    RATING,
    RATING_META,
    DEFAULT_WEIGHTS,
    DEFAULT_RETENTION,
    createEmptyCard,
    normalizeCard,
    forgettingCurve,
    schedule,
    previewSchedule,
    formatInterval,
    isDue,
    getDueStatus,
    suggestRating
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.YTListeningFSRS = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
