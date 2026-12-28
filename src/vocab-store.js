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
        userSentences: []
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
