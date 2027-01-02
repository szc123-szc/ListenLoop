/**
 * Pure-Offline 3-Stage Review Engine (Stage 4 - Option A)
 *
 * Stage 1: Multiple choice (4 Chinese meanings: target + 3 unique distractors from vocab / offline dict)
 * Stage 2: Cloze fill-in-the-blank (smart surface/lemma blanking + case-insensitive check)
 * Stage 3: User sentence creation (persisted to item.review.userSentences)
 * Plus daily review progress persistence in chrome.storage.local (`ytlh_review_daily`).
 *
 * Exposes window.YTListeningReview (and module.exports for Node.js unit tests).
 */
(function (root) {
  const STORAGE_DAILY_KEY = 'ytlh_review_daily';

  function getTodayDateStr(now) {
    const d = now ? new Date(now) : new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  function escapeRegExp(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function normalizeAnswer(str) {
    return String(str || '')
      .replace(/[’‘]/g, "'")
      .trim()
      .replace(/\s+/g, ' ')
      .toLowerCase();
  }

  function shuffleArray(arr) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  }

  function createEmptyDaily(dateStr) {
    return {
      date: dateStr || getTodayDateStr(),
      reviewedIds: [],
      correctCount: 0,
      totalAnswered: 0
    };
  }

  function normalizeDailyRecord(raw, todayStr) {
    const today = todayStr || getTodayDateStr();
    if (!raw || typeof raw !== 'object' || raw.date !== today) {
      return createEmptyDaily(today);
    }
    const ids = Array.isArray(raw.reviewedIds)
      ? Array.from(new Set(raw.reviewedIds.filter((x) => typeof x === 'string' && x)))
      : [];
    return {
      date: today,
      reviewedIds: ids,
      correctCount: Number.isFinite(Number(raw.correctCount)) ? Number(raw.correctCount) : 0,
      totalAnswered: Number.isFinite(Number(raw.totalAnswered)) ? Number(raw.totalAnswered) : 0
    };
  }

  function loadDailyProgress() {
    return new Promise((resolve) => {
      const today = getTodayDateStr();
      try {
        if (typeof chrome === 'undefined' || !chrome.storage?.local) {
          resolve(createEmptyDaily(today));
          return;
        }
        chrome.storage.local.get([STORAGE_DAILY_KEY], (res) => {
          if (chrome.runtime?.lastError) {
            resolve(createEmptyDaily(today));
            return;
          }
          resolve(normalizeDailyRecord(res?.[STORAGE_DAILY_KEY], today));
        });
      } catch (_) {
        resolve(createEmptyDaily(today));
      }
    });
  }

  function saveDailyProgress(daily) {
    return new Promise((resolve) => {
      try {
        if (typeof chrome === 'undefined' || !chrome.storage?.local) {
          resolve(false);
          return;
        }
        chrome.storage.local.set({ [STORAGE_DAILY_KEY]: daily }, () => {
          resolve(!chrome.runtime?.lastError);
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  /**
   * Build Stage 1 multiple-choice options (1 correct + 3 unique distractors).
   * If target item has no Chinese meaning, gracefully returns { skipped: true }.
   */
  async function buildMultipleChoiceOptions(targetItem, allVocabItems, dictService) {
    const correctMeaning = String(targetItem?.meaning || '').trim();
    if (!correctMeaning) {
      return {
        skipped: true,
        reason: 'EMPTY_MEANING',
        options: []
      };
    }

    const usedMeanings = new Set([correctMeaning]);
    const distractors = [];

    // 1. Prefer distractors from other items in user's own vocab book
    const otherVocabMeanings = shuffleArray(
      (allVocabItems || [])
        .filter((it) => it && it.id !== targetItem.id && String(it.meaning || '').trim())
        .map((it) => String(it.meaning).trim())
    );

    for (let i = 0; i < otherVocabMeanings.length && distractors.length < 3; i++) {
      const m = otherVocabMeanings[i];
      if (!usedMeanings.has(m)) {
        usedMeanings.add(m);
        distractors.push(m);
      }
    }

    // 2. Top up remaining distractors from lazy-loaded offline dict/phrases
    if (distractors.length < 3 && dictService) {
      const needed = 3 - distractors.length;
      const isPhrase = String(targetItem.term || '').trim().includes(' ');
      let extra = [];
      if (typeof dictService.getRandomDistractors === 'function') {
        extra = await dictService.getRandomDistractors(isPhrase, usedMeanings, needed);
      } else if (typeof dictService.getRandomMeanings === 'function') {
        extra = await dictService.getRandomMeanings(usedMeanings, needed);
      }
      for (const m of extra) {
        if (distractors.length < 3 && m && !usedMeanings.has(m)) {
          usedMeanings.add(m);
          distractors.push(m);
        }
      }
    }

    const options = shuffleArray([
      { text: correctMeaning, isCorrect: true },
      ...distractors.map((text) => ({ text, isCorrect: false }))
    ]);

    return {
      skipped: false,
      reason: '',
      options
    };
  }

  /**
   * Build Stage 2 cloze challenge by blanking out the target term (or its conjugated/inflected surface form)
   * inside the saved example sentence.
   */
  function createClozeChallenge(sentence, term, dictService) {
    const rawSentence = String(sentence || '').trim();
    const rawTerm = String(term || '').trim().replace(/\s+/g, ' ');
    const normTerm = normalizeAnswer(rawTerm);

    const expectedSet = new Set();
    if (normTerm) expectedSet.add(normTerm);

    if (!rawSentence || !rawTerm) {
      return {
        before: rawSentence,
        after: '',
        blanked: false,
        matchedSurface: '',
        expectedAnswers: Array.from(expectedSet),
        displayAnswer: rawTerm
      };
    }

    // Helper to slice sentence cleanly at [start, end)
    function makeResult(start, end, matchedSurface) {
      const normSurface = normalizeAnswer(matchedSurface);
      if (normSurface) expectedSet.add(normSurface);
      return {
        before: rawSentence.slice(0, start),
        after: rawSentence.slice(end),
        blanked: true,
        matchedSurface,
        expectedAnswers: Array.from(expectedSet),
        displayAnswer:
          normSurface && normSurface !== normTerm ? `${rawTerm}（句中为 ${matchedSurface}）` : rawTerm
      };
    }

    // 1. Direct word-boundary case-insensitive match
    const exactBoundaryRe = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(rawTerm)}(?![A-Za-z0-9])`, 'i');
    const m1 = exactBoundaryRe.exec(rawSentence);
    if (m1) {
      return makeResult(m1.index, m1.index + m1[0].length, m1[0]);
    }

    // 2. If term starts with "be " (e.g. "be excited to"), match conjugated be-verb + rest in sentence
    if (normTerm.startsWith('be ') && normTerm.length > 3) {
      const rest = normTerm.slice(3);
      const beFlexRe = new RegExp(
        `(?:\\b(?:am|is|are|was|were|been|being|be)|(?:i|you|we|they|he|she|it|that|there)['’](?:m|re|s))\\s+(?:(?:just|really|very|so|actually|pretty|quite)\\s+)?${escapeRegExp(rest)}(?![A-Za-z0-9])`,
        'i'
      );
      const mBe = beFlexRe.exec(rawSentence);
      if (mBe) {
        return makeResult(mBe.index, mBe.index + mBe[0].length, mBe[0]);
      }
      // Fallback: match the core rest (e.g. "excited to")
      const restRe = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(rest)}(?![A-Za-z0-9])`, 'i');
      const mRest = restRe.exec(rawSentence);
      if (mRest) {
        return makeResult(mRest.index, mRest.index + mRest[0].length, mRest[0]);
      }
    }

    // 3. If multi-word phrase starting with a verb (e.g. "wing it" vs "winging it", "look forward to" vs "looking forward to")
    if (normTerm.includes(' ') && dictService && typeof dictService.getCandidateLemmas === 'function') {
      const spaceIdx = normTerm.indexOf(' ');
      const baseVerb = normTerm.slice(0, spaceIdx);
      const rest = normTerm.slice(spaceIdx + 1);
      const flexPhraseRe = new RegExp(
        `\\b([A-Za-z]+)\\s+${escapeRegExp(rest)}(?![A-Za-z0-9])`,
        'gi'
      );
      let mp;
      while ((mp = flexPhraseRe.exec(rawSentence)) !== null) {
        const candidateVerb = mp[1].toLowerCase();
        if (candidateVerb === baseVerb || dictService.getCandidateLemmas(candidateVerb).includes(baseVerb)) {
          return makeResult(mp.index, mp.index + mp[0].length, mp[0]);
        }
      }
    }

    // 4. Single-word lemmatized surface match (e.g. saved "run" or "company", sentence has "running" or "companies")
    if (!normTerm.includes(' ') && dictService && typeof dictService.getCandidateLemmas === 'function') {
      const tokenRe = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;
      let mt;
      while ((mt = tokenRe.exec(rawSentence)) !== null) {
        const tok = mt[0];
        const lowerTok = tok.replace(/[’‘]/g, "'").toLowerCase();
        if (lowerTok === normTerm || dictService.getCandidateLemmas(lowerTok).includes(normTerm)) {
          return makeResult(mt.index, mt.index + tok.length, tok);
        }
      }
    }

    // 5. Fallback: plain case-insensitive substring match
    const lowerSent = rawSentence.toLowerCase();
    const subIdx = lowerSent.indexOf(normTerm);
    if (subIdx >= 0) {
      return makeResult(subIdx, subIdx + normTerm.length, rawSentence.slice(subIdx, subIdx + normTerm.length));
    }

    return {
      before: rawSentence,
      after: '',
      blanked: false,
      matchedSurface: '',
      expectedAnswers: Array.from(expectedSet),
      displayAnswer: rawTerm
    };
  }

  function checkClozeAnswer(userInput, expectedAnswers) {
    const normInput = normalizeAnswer(userInput);
    if (!normInput) return false;
    return (expectedAnswers || []).some((ans) => normalizeAnswer(ans) === normInput);
  }

  /**
   * Build the FSRS-prioritized review queue:
   * 1. Due learning / relearning / review items (most overdue first)
   * 2. New items (oldest createdAt first)
   * 3. Future scheduled items (only returned when forceAll/early review is used)
   */
  function buildReviewQueue(vocabList, daily, now) {
    const list = Array.isArray(vocabList) ? vocabList : [];
    const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const doneSet = new Set(daily?.reviewedIds || []);
    const fsrsMod = root?.YTListeningFSRS || null;

    if (!fsrsMod) {
      const pending = list.filter((it) => !doneSet.has(it.id));
      return {
        queue: pending.length > 0 ? pending : list.slice(),
        allCompletedToday: list.length > 0 && pending.length === 0,
        completedTodayCount: list.filter((it) => doneSet.has(it.id)).length,
        totalCount: list.length,
        dueCount: pending.length,
        newCount: 0,
        learningCount: 0,
        scheduledCount: list.length - pending.length,
        nextDueAt: null
      };
    }

    const dueLearning = [];
    const dueReview = [];
    const newItems = [];
    const scheduledItems = [];
    let nextDueAt = null;

    for (const item of list) {
      const card = fsrsMod.normalizeCard(item?.review?.fsrs, ts);
      if (card.state === fsrsMod.STATE.NEW) {
        newItems.push({ item, card });
      } else if (card.due <= ts) {
        if (card.state === fsrsMod.STATE.LEARNING || card.state === fsrsMod.STATE.RELEARNING) {
          dueLearning.push({ item, card });
        } else {
          dueReview.push({ item, card });
        }
      } else {
        scheduledItems.push({ item, card });
        if (nextDueAt === null || card.due < nextDueAt) {
          nextDueAt = card.due;
        }
      }
    }

    dueLearning.sort((a, b) => a.card.due - b.card.due);
    dueReview.sort((a, b) => a.card.due - b.card.due);
    newItems.sort((a, b) => (Number(a.item.createdAt) || 0) - (Number(b.item.createdAt) || 0));
    scheduledItems.sort((a, b) => a.card.due - b.card.due);

    const priorityEntries = [...dueLearning, ...dueReview, ...newItems];
    const priorityItems = priorityEntries.map((x) => x.item);
    const earlyItems = scheduledItems.map((x) => x.item);

    return {
      queue: priorityItems.length > 0 ? priorityItems : earlyItems,
      allCompletedToday: list.length > 0 && priorityItems.length === 0,
      completedTodayCount: list.filter((it) => doneSet.has(it.id)).length,
      totalCount: list.length,
      dueCount: dueLearning.length + dueReview.length,
      learningCount: dueLearning.length,
      newCount: newItems.length,
      scheduledCount: scheduledItems.length,
      nextDueAt
    };
  }

  /**
   * Pure helper: record completion of one reviewed vocab item (updating FSRS schedule,
   * review stats, userSentences, and daily progress).
   */
  function recordItemReview(vocabList, daily, itemId, outcome) {
    const now = Number.isFinite(Number(outcome?.now)) ? Number(outcome.now) : Date.now();
    const today = getTodayDateStr(now);
    const nextDaily = normalizeDailyRecord(daily, today);
    const fsrsMod = root?.YTListeningFSRS || null;

    const explicitRating =
      outcome?.rating >= 1 && outcome?.rating <= 4 ? Math.floor(Number(outcome.rating)) : null;
    const choiceOk = outcome?.choiceCorrect !== false;
    const clozeOk = outcome?.clozeCorrect !== false;
    const rating =
      explicitRating ||
      (fsrsMod ? fsrsMod.suggestRating(choiceOk, clozeOk) : choiceOk && clozeOk ? 3 : 1);
    const passed = explicitRating ? rating >= 2 : choiceOk && clozeOk;

    let nextCard = null;
    let nextIntervalText = '';

    const nextList = (vocabList || []).map((item) => {
      if (item.id !== itemId) return item;
      const prevReview = item.review || {
        count: 0,
        correct: 0,
        lastReviewedAt: null,
        lastRating: null,
        userSentences: []
      };
      const prevSentences = Array.isArray(prevReview.userSentences)
        ? prevReview.userSentences.slice()
        : [];
      const userSentence = String(outcome?.userSentence || '').trim();
      if (userSentence) {
        prevSentences.unshift({
          text: userSentence,
          createdAt: now
        });
      }

      const nextReview = {
        count: (Number(prevReview.count) || 0) + 1,
        correct: (Number(prevReview.correct) || 0) + (passed ? 1 : 0),
        lastReviewedAt: now,
        lastRating: rating,
        userSentences: prevSentences
      };

      if (fsrsMod) {
        const scheduled = fsrsMod.schedule(prevReview.fsrs, rating, now);
        nextCard = scheduled.card;
        nextIntervalText = scheduled.intervalText;
        nextReview.fsrs = scheduled.card;
      }

      return {
        ...item,
        review: nextReview
      };
    });

    if (!nextDaily.reviewedIds.includes(itemId)) {
      nextDaily.reviewedIds = [...nextDaily.reviewedIds, itemId];
    }
    nextDaily.totalAnswered += 1;
    if (passed) {
      nextDaily.correctCount += 1;
    }

    return { vocabList: nextList, daily: nextDaily, rating, nextCard, nextIntervalText };
  }

  const api = {
    STORAGE_DAILY_KEY,
    getTodayDateStr,
    normalizeAnswer,
    createEmptyDaily,
    normalizeDailyRecord,
    loadDailyProgress,
    saveDailyProgress,
    buildMultipleChoiceOptions,
    createClozeChallenge,
    checkClozeAnswer,
    buildReviewQueue,
    recordItemReview
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.YTListeningReview = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
