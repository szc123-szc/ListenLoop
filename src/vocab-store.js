/**
 * Local Vocabulary Storage & JSON/CSV Export Helpers (Stage 3, compatible with Stage 4)
 *
 * - Persists vocab items in chrome.storage.local under key `ytlh_vocab_list`.
 * - Deduplicates by normalized term (`term.trim().toLowerCase()`).
 * - Exports clean JSON and Excel-safe CSV (UTF-8 BOM \uFEFF + RFC 4180 escaping).
 * - Exposes window.YTListeningVocabStore (and module.exports for Node.js unit tests).
 */
(function (root) {
  const STORAGE_VOCAB_KEY = 'ytlh_vocab_list';

  function normalizeTerm(term) {
    return String(term || '')
      .trim()
      .replace(/\s+/g, ' ')
      .toLowerCase();
  }

  function createVocabId() {
    const rand = Math.random().toString(36).slice(2, 6);
    return `${Date.now()}_${rand}`;
  }

  function sanitizeSentence(sentence) {
    if (root?.YTListeningParser?.cleanSubtitleText) {
      return root.YTListeningParser.cleanSubtitleText(sentence);
    }
    return String(sentence || '')
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/>>+/g, ' ')
      .replace(/[♪♫♬]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function buildVocabItem(input) {
    const cleanTerm = String(input.term || '')
      .trim()
      .replace(/\s+/g, ' ');
    const cleanMeaning = String(input.meaning || '').trim();
    const cleanSentence = sanitizeSentence(input.sentence);
    const cleanVideoId = String(input.videoId || '').trim();
    const cleanVideoTitle = String(input.videoTitle || '').trim();
    const ts = Number.isFinite(Number(input.timestamp))
      ? Math.max(0, Math.floor(Number(input.timestamp)))
      : 0;

    const fsrsMod = root?.YTListeningFSRS || null;
    const emptyFsrs = fsrsMod ? fsrsMod.createEmptyCard() : null;

    return {
      id: createVocabId(),
      term: cleanTerm,
      meaning: cleanMeaning,
      sentence: cleanSentence,
      videoId: cleanVideoId,
      videoTitle: cleanVideoTitle,
      timestamp: ts,
      createdAt: Date.now(),
      review: {
        count: 0,
        correct: 0,
        lastReviewedAt: null,
        lastRating: null,
        userSentences: [],
        ...(emptyFsrs ? { fsrs: emptyFsrs } : {})
      }
    };
  }

  function buildVideoJumpUrl(videoId, timestamp) {
    if (!videoId) return '';
    const sec = Math.max(0, Math.floor(Number(timestamp) || 0));
    return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&t=${sec}s`;
  }

  function loadAll() {
    return new Promise((resolve) => {
      try {
        if (typeof chrome === 'undefined' || !chrome.storage?.local) {
          resolve([]);
          return;
        }
        chrome.storage.local.get([STORAGE_VOCAB_KEY], (res) => {
          if (chrome.runtime?.lastError) {
            resolve([]);
            return;
          }
          const list = res?.[STORAGE_VOCAB_KEY];
          resolve(Array.isArray(list) ? list : []);
        });
      } catch (_) {
        resolve([]);
      }
    });
  }

  function saveAll(list) {
    return new Promise((resolve) => {
      try {
        if (typeof chrome === 'undefined' || !chrome.storage?.local) {
          resolve(false);
          return;
        }
        chrome.storage.local.set({ [STORAGE_VOCAB_KEY]: list }, () => {
          resolve(!chrome.runtime?.lastError);
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  /**
   * Pure helper: add a new vocab item to list with case-insensitive deduplication.
   */
  function addToList(list, input) {
    const norm = normalizeTerm(input?.term);
    if (!norm) {
      return { ok: false, reason: 'EMPTY_TERM', list };
    }
    const duplicate = list.find((item) => normalizeTerm(item.term) === norm);
    if (duplicate) {
      return { ok: false, reason: 'DUPLICATE', existing: duplicate, list };
    }
    const item = buildVocabItem(input);
    const nextList = [item, ...list];
    return { ok: true, item, list: nextList };
  }

  /**
   * Pure helper: edit an existing item's term/meaning with duplicate check against other items.
   */
  function updateInList(list, id, patch) {
    const idx = list.findIndex((item) => item.id === id);
    if (idx < 0) {
      return { ok: false, reason: 'NOT_FOUND', list };
    }

    const nextTerm =
      patch.term !== undefined
        ? String(patch.term || '').trim().replace(/\s+/g, ' ')
        : list[idx].term;
    const norm = normalizeTerm(nextTerm);
    if (!norm) {
      return { ok: false, reason: 'EMPTY_TERM', list };
    }

    const duplicate = list.find((item) => item.id !== id && normalizeTerm(item.term) === norm);
    if (duplicate) {
      return { ok: false, reason: 'DUPLICATE', existing: duplicate, list };
    }

    const nextMeaning =
      patch.meaning !== undefined ? String(patch.meaning || '').trim() : list[idx].meaning;

    const updated = {
      ...list[idx],
      term: nextTerm,
      meaning: nextMeaning
    };
    const nextList = list.slice();
    nextList[idx] = updated;
    return { ok: true, item: updated, list: nextList };
  }

  function removeFromList(list, id) {
    return list.filter((item) => item.id !== id);
  }

  function escapeCsvCell(value) {
    const str = String(value ?? '').replace(/\r?\n/g, ' ');
    return `"${str.replace(/"/g, '""')}"`;
  }

  function formatDateYmd(ts) {
    const d = ts ? new Date(ts) : new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  function formatDateTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
  }

  function exportToJson(list) {
    return JSON.stringify(list || [], null, 2);
  }

  /**
   * Export to Excel-safe UTF-8 CSV with BOM (\uFEFF) and RFC 4180 quoting.
   */
  function exportToCsv(list) {
    const headers = [
      '词条',
      '中文释义',
      '原例句',
      '来源视频标题',
      '跳转链接',
      '时间戳(秒)',
      '收藏时间'
    ];
    const lines = [headers.map(escapeCsvCell).join(',')];

    for (const item of list || []) {
      const jumpUrl = buildVideoJumpUrl(item.videoId, item.timestamp);
      const row = [
        item.term,
        item.meaning,
        item.sentence,
        item.videoTitle,
        jumpUrl,
        item.timestamp,
        formatDateTime(item.createdAt)
      ];
      lines.push(row.map(escapeCsvCell).join(','));
    }

    // UTF-8 BOM + CRLF line endings for seamless Windows Excel double-click opening
    return '\uFEFF' + lines.join('\r\n');
  }

  function triggerDownload(content, filename, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function normalizeUserSentences(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const entry of raw) {
      const text = (typeof entry === 'string' ? entry : entry?.text || '').trim();
      if (!text) continue;
      const key = text.replace(/\s+/g, ' ').toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const createdAt =
        typeof entry === 'object' && entry && Number.isFinite(Number(entry.createdAt))
          ? Number(entry.createdAt)
          : Date.now();
      out.push({ text, createdAt });
    }
    return out;
  }

  function normalizeImportedReview(rawReview, fsrsMod) {
    const r = rawReview && typeof rawReview === 'object' ? rawReview : {};
    const count = Number.isFinite(Number(r.count)) ? Math.max(0, Math.floor(Number(r.count))) : 0;
    const correct = Number.isFinite(Number(r.correct)) ? Math.max(0, Math.floor(Number(r.correct))) : 0;
    const lastReviewedAt =
      r.lastReviewedAt !== null && r.lastReviewedAt !== undefined && Number.isFinite(Number(r.lastReviewedAt))
        ? Number(r.lastReviewedAt)
        : null;
    const lastRating =
      r.lastRating >= 1 && r.lastRating <= 4 ? Math.floor(Number(r.lastRating)) : null;
    const userSentences = normalizeUserSentences(r.userSentences);

    const review = {
      count,
      correct,
      lastReviewedAt,
      lastRating,
      userSentences
    };

    if (fsrsMod) {
      review.fsrs = fsrsMod.normalizeCard(r.fsrs);
    } else if (r.fsrs && typeof r.fsrs === 'object') {
      review.fsrs = { ...r.fsrs };
    }
    return review;
  }

  /**
   * Pure helper: parse & merge an imported JSON string/array/object into existing vocab list.
   * Deduplicates by normalized term, merges userSentences & non-empty fields, and retains
   * whichever FSRS scheduling state is newer without losing local review history.
   */
  function mergeImportedList(existingList, rawInput) {
    let parsed = rawInput;
    if (typeof rawInput === 'string') {
      try {
        parsed = JSON.parse(rawInput);
      } catch (err) {
        return {
          ok: false,
          reason: 'INVALID_JSON',
          message: `JSON 格式解析失败：${err.message}`
        };
      }
    }

    let items = null;
    if (Array.isArray(parsed)) {
      items = parsed;
    } else if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.items)) items = parsed.items;
      else if (Array.isArray(parsed.vocabList)) items = parsed.vocabList;
      else if (Array.isArray(parsed.data)) items = parsed.data;
    }

    if (!items) {
      return {
        ok: false,
        reason: 'INVALID_FORMAT',
        message: '未识别到有效的生词数组（请导入由 ListenLoop 导出的 JSON 文件）。'
      };
    }

    const fsrsMod = root?.YTListeningFSRS || null;
    const nextList = Array.isArray(existingList) ? existingList.map((it) => ({ ...it })) : [];
    const byTerm = new Map();
    const usedIds = new Set();

    for (let i = 0; i < nextList.length; i++) {
      const it = nextList[i];
      if (!it || typeof it !== 'object') continue;
      if (it.id) usedIds.add(it.id);
      const norm = normalizeTerm(it.term);
      if (norm && !byTerm.has(norm)) {
        byTerm.set(norm, i);
      }
    }

    let added = 0;
    let merged = 0;
    let skipped = 0;
    const addedItems = [];

    for (let i = 0; i < items.length; i++) {
      const raw = items[i];
      if (!raw || typeof raw !== 'object') {
        skipped++;
        continue;
      }
      const cleanTerm = String(raw.term || '').trim().replace(/\s+/g, ' ');
      const norm = normalizeTerm(cleanTerm);
      if (!norm) {
        skipped++;
        continue;
      }

      const cleanMeaning = String(raw.meaning || '').trim();
      const cleanSentence = sanitizeSentence(raw.sentence);
      const cleanVideoId = String(raw.videoId || '').trim();
      const cleanVideoTitle = String(raw.videoTitle || '').trim();
      const ts = Number.isFinite(Number(raw.timestamp))
        ? Math.max(0, Math.floor(Number(raw.timestamp)))
        : 0;
      const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now();
      const importedReview = normalizeImportedReview(raw.review, fsrsMod);

      if (!byTerm.has(norm)) {
        let newId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
        if (!newId || usedIds.has(newId)) {
          newId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${i}`;
        }
        usedIds.add(newId);

        const newItem = {
          id: newId,
          term: cleanTerm,
          meaning: cleanMeaning,
          sentence: cleanSentence,
          videoId: cleanVideoId,
          videoTitle: cleanVideoTitle,
          timestamp: ts,
          createdAt,
          review: importedReview
        };
        addedItems.push(newItem);
        byTerm.set(norm, -1 - (addedItems.length - 1));
        added++;
      } else {
        const slot = byTerm.get(norm);
        const target = slot >= 0 ? nextList[slot] : addedItems[-1 - slot];
        let changed = false;

        if (!target.meaning && cleanMeaning) {
          target.meaning = cleanMeaning;
          changed = true;
        }
        if (!target.sentence && cleanSentence) {
          target.sentence = cleanSentence;
          changed = true;
        }
        if (!target.videoId && cleanVideoId) {
          target.videoId = cleanVideoId;
          target.videoTitle = cleanVideoTitle || target.videoTitle;
          target.timestamp = ts;
          changed = true;
        }

        const existingRev = normalizeImportedReview(target.review, fsrsMod);
        const mergedSentences = normalizeUserSentences([
          ...existingRev.userSentences,
          ...importedReview.userSentences
        ]);
        if (mergedSentences.length > existingRev.userSentences.length) {
          changed = true;
        }

        let nextFsrs = existingRev.fsrs;
        let nextLastReviewedAt = existingRev.lastReviewedAt;
        let nextLastRating = existingRev.lastRating;
        const existTs = Number(existingRev.fsrs?.lastReview || existingRev.lastReviewedAt || 0);
        const impTs = Number(importedReview.fsrs?.lastReview || importedReview.lastReviewedAt || 0);

        if (impTs > existTs && importedReview.fsrs) {
          nextFsrs = importedReview.fsrs;
          nextLastReviewedAt = importedReview.lastReviewedAt || impTs;
          nextLastRating = importedReview.lastRating ?? nextLastRating;
          changed = true;
        }

        const nextCount = Math.max(existingRev.count, importedReview.count);
        const nextCorrect = Math.max(existingRev.correct, importedReview.correct);
        if (nextCount > existingRev.count || nextCorrect > existingRev.correct) {
          changed = true;
        }

        target.review = {
          count: nextCount,
          correct: nextCorrect,
          lastReviewedAt: nextLastReviewedAt,
          lastRating: nextLastRating,
          userSentences: mergedSentences,
          ...(nextFsrs ? { fsrs: nextFsrs } : {})
        };

        if (changed) {
          merged++;
        } else {
          skipped++;
        }
      }
    }

    const finalList = [...addedItems, ...nextList];
    return {
      ok: true,
      list: finalList,
      stats: {
        added,
        merged,
        skipped,
        total: finalList.length
      }
    };
  }

  const api = {
    STORAGE_VOCAB_KEY,
    normalizeTerm,
    buildVocabItem,
    buildVideoJumpUrl,
    loadAll,
    saveAll,
    addToList,
    updateInList,
    removeFromList,
    mergeImportedList,
    escapeCsvCell,
    formatDateYmd,
    exportToJson,
    exportToCsv,
    triggerDownload
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.YTListeningVocabStore = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
