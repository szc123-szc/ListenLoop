/**
 * Subtitle Parser & Natural Sentence Merger
 * Supports YouTube timedtext JSON3 and XML formats.
 * - Cleans ASR artifacts (>>, [music], [laughter], [applause], ♪, etc.) BEFORE merging.
 * - Detects punctuated vs. unpunctuated caption tracks to avoid chopping punctuated sentences mid-breath.
 * - Force-merges trailing commas, incomplete collocations (kind of, sort of, a lot of, ...),
 *   negative contractions (isn't, aren't, don't, ...), and dangling auxiliaries/function words.
 * Exposes window.YTListeningParser (and module.exports for Node.js unit tests).
 */
(function (root) {
  const ABBREVIATIONS = new Set([
    'mr.', 'mrs.', 'ms.', 'dr.', 'prof.', 'sr.', 'jr.', 'st.',
    'vs.', 'etc.', 'e.g.', 'i.e.', 'u.s.', 'u.k.', 'a.m.', 'p.m.',
    'no.', 'fig.', 'approx.', 'inc.', 'ltd.', 'co.'
  ]);

  // Known YouTube ASR non-speech bracket tags
  const ASR_TAG_WORDS =
    'music|laughter|laughing|applause|cheering|clapping|cough|coughing|sigh|sighing|' +
    'inaudible|foreign|screaming|gasp|chuckle|chuckling|snort|groan|singing|noise|' +
    'silence|beep|bleep|crosstalk|snicker|giggle|yawn|snore|panting|mumbling|' +
    'whispering|crying|sobbing|whistling|siren|horn|alarm|bell|thunder|static|' +
    'blank_audio|__+';

  const ASR_BRACKET_RE = new RegExp(`\\[(?:\\s*(?:${ASR_TAG_WORDS})\\s*|[^\\]A-Za-z0-9]*)\\]`, 'gi');
  const ASR_PAREN_RE = new RegExp(`\\(\\s*(?:${ASR_TAG_WORDS})\\s*\\)`, 'gi');

  // Unfinished multi-word endings that MUST force-merge with the following cue
  const UNFINISHED_MULTIWORD_ENDINGS = [
    'kind of', 'sort of', 'a lot of', 'lots of', 'a bit of', 'a couple of',
    'a bunch of', 'a little bit of', 'a piece of', 'a part of', 'part of',
    'one of', 'some of', 'most of', 'all of', 'none of', 'both of', 'each of',
    'plenty of', 'out of', 'in front of', 'instead of', 'because of',
    'in spite of', 'in terms of', 'as a result of', 'on top of', 'in charge of',
    'in case of', 'in favor of', 'in need of', 'at the end of', 'in the middle of',
    'going to', 'want to', 'wants to', 'wanted to', 'have to', 'has to', 'had to',
    'need to', 'needs to', 'needed to', 'used to', 'able to', 'supposed to',
    'about to', 'trying to', 'tend to', 'in order to', 'how to', 'what to',
    'where to', 'when to', 'as well as', 'such as', 'even though', 'even if',
    'as soon as', 'as long as', 'so that', 'rather than', 'more than',
    'less than', 'other than', 'no matter', 'whether or not', 'according to',
    'due to', 'thanks to', 'next to', 'close to', 'similar to', 'compared to',
    'looking forward to', 'look forward to', 'excited to', 'ready to',
    'willing to', 'likely to', 'unlikely to', 'based on', 'focus on',
    'depend on', 'depends on', 'work on', 'come up with', 'get rid of',
    'take care of', 'make sure', 'you know what', 'i mean',
    'there is', 'there are', 'there was', 'there were',
    "there's", "there isn't", "there aren't", "there wasn't", "there weren't"
  ];

  // Negative contractions (isn't, aren't, don't, etc.) & positive contractions / auxiliaries / function words
  const UNFINISHED_NEGATIVE_CONTRACTIONS = new Set([
    "isn't", "aren't", "wasn't", "weren't",
    "don't", "doesn't", "didn't",
    "won't", "wouldn't", "can't", "couldn't",
    "shouldn't", "mustn't", "shan't", "mightn't", "needn't",
    "haven't", "hasn't", "hadn't", "ain't"
  ]);

  const UNFINISHED_SINGLE_ENDINGS = new Set([
    // Articles, prepositions, conjunctions, determiners
    'the', 'a', 'an', 'of', 'to', 'for', 'with', 'in', 'on', 'at', 'from',
    'by', 'into', 'onto', 'about', 'between', 'through', 'during', 'without',
    'against', 'under', 'over', 'and', 'or', 'but', 'because', 'although',
    'though', 'unless', 'until', 'while', 'whereas', 'that', 'which', 'whose',
    'who', 'if', 'whether', 'my', 'your', 'his', 'her', 'its', 'our', 'their',
    'this', 'these', 'those', 'as', 'than', 'like',
    // Positive contractions & bare auxiliaries / modals / intensifiers
    "i'm", "you're", "we're", "they're", "he's", "she's", "it's",
    "that's", "there's", "here's", "what's", "who's", "where's", "how's", "let's",
    "i've", "you've", "we've", "they've",
    "i'll", "you'll", "he'll", "she'll", "it'll", "we'll", "they'll",
    "i'd", "you'd", "he'd", "she'd", "we'd", "they'd",
    'am', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
    'have', 'has', 'had', 'having',
    'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must',
    'not', 'no', 'very', 'really', 'quite', 'pretty', 'just', 'also', 'even',
    'still', 'already', 'almost', 'there'
  ]);

  function decodeHtmlEntities(str) {
    if (!str) return '';
    return String(str)
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
      .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }

  /**
   * Clean raw subtitle/ASR text: decode entities, remove >> speaker markers,
   * [music]/[laughter]/[applause]/etc. tags, music notes, and normalize spaces.
   */
  function cleanSubtitleText(text) {
    if (!text) return '';
    let s = decodeHtmlEntities(text);
    s = s.replace(/\r?\n+/g, ' ').replace(/\u200B|\uFEFF/g, '');
    s = s.replace(ASR_BRACKET_RE, ' ');
    s = s.replace(ASR_PAREN_RE, ' ');
    s = s.replace(/[♪♫♬]+/g, ' ');
    s = s.replace(/>>+/g, ' ');
    s = s.replace(/^\s*>\s*/g, ' ');
    s = s.replace(/\s+/g, ' ').trim();
    s = s.replace(/\s+([,.;:!?])/g, '$1');
    if (/^[-–—•·]+$/.test(s)) return '';
    return s;
  }

  function countWords(text) {
    if (!text) return 0;
    const trimmed = text.trim();
    if (!trimmed) return 0;
    return trimmed.split(/\s+/).length;
  }

  function endsWithSentencePunctuation(text) {
    const trimmed = (text || '').trim();
    if (!trimmed) return false;
    const stripped = trimmed.replace(/["'”’)\]]+$/, '');
    if (!/[.!?]$/.test(stripped)) return false;

    const lastWordMatch = stripped.match(/([A-Za-z.]+)$/);
    if (lastWordMatch) {
      const lastToken = lastWordMatch[1].toLowerCase();
      if (ABBREVIATIONS.has(lastToken)) return false;
      if (/^[a-z]\.$/.test(lastToken)) return false;
    }

    if (/\d\.$/.test(stripped) && stripped.length <= 3) return false;
    return true;
  }

  /**
   * Detect trailing comma/colon/semicolon/dash, unfinished collocations
   * (kind of, sort of, a lot of, ...), negative contractions (isn't, aren't, ...),
   * or dangling auxiliaries/function words.
   */
  function endsWithUnfinishedFragment(text) {
    const trimmed = (text || '').trim();
    if (!trimmed) return false;

    // 1. Ends with comma, semicolon, colon, or dash -> definitely unfinished
    if (/[,;:—–-]$/.test(trimmed)) {
      return true;
    }

    // Normalize curly apostrophes to straight ' so "isn’t" matches "isn't"
    const lower = trimmed
      .replace(/[’‘]/g, "'")
      .toLowerCase()
      .replace(/["'”)\]]+$/, '')
      .trim();
    if (!lower) return false;

    // 2. Ends with a known unfinished multi-word expression (kind of, sort of, a lot of, there isn't, ...)
    for (let i = 0; i < UNFINISHED_MULTIWORD_ENDINGS.length; i++) {
      const ending = UNFINISHED_MULTIWORD_ENDINGS[i];
      if (lower === ending || lower.endsWith(' ' + ending)) {
        return true;
      }
    }

    const words = lower.split(/\s+/);
    const lastWord = words[words.length - 1];

    // 3. Ends with negative contraction (isn't, aren't, don't, can't, ...) or any *n't contraction
    if (UNFINISHED_NEGATIVE_CONTRACTIONS.has(lastWord) || /^[a-z]+n't$/.test(lastWord)) {
      return true;
    }

    // 4. Ends with a dangling preposition / article / conjunction / auxiliary / modal
    if (UNFINISHED_SINGLE_ENDINGS.has(lastWord)) {
      return true;
    }

    return false;
  }

  function joinText(a, b) {
    if (!a) return b;
    if (!b) return a;
    if (/^[,.;:!?'"”’)\]]/.test(b)) {
      return a + b;
    }
    return a + ' ' + b;
  }

  /**
   * Parse YouTube fmt=json3 payload into ordered cleaned raw cues.
   */
  function parseJson3ToRawCues(bodyText) {
    let data;
    try {
      data = JSON.parse(bodyText);
    } catch (err) {
      throw new Error('JSON3 解析失败: ' + err.message);
    }

    const events = Array.isArray(data?.events) ? data.events : [];
    const rawCues = [];

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev || !Array.isArray(ev.segs) || ev.segs.length === 0) continue;
      if (typeof ev.tStartMs !== 'number') continue;

      const evStartMs = ev.tStartMs;
      const evDurMs = typeof ev.dDurationMs === 'number' && ev.dDurationMs > 0 ? ev.dDurationMs : 2500;
      const evEndMs = evStartMs + evDurMs;

      const hasOffsets = ev.segs.some((s) => typeof s?.tOffsetMs === 'number' && s.tOffsetMs > 0);

      if (!hasOffsets) {
        const text = cleanSubtitleText(ev.segs.map((s) => s?.utf8 || '').join(''));
        if (!text) continue;
        rawCues.push({
          start: evStartMs / 1000,
          end: evEndMs / 1000,
          text
        });
      } else {
        let chunkStartMs = null;
        let chunkText = '';

        for (let j = 0; j < ev.segs.length; j++) {
          const seg = ev.segs[j];
          const cleanedSeg = cleanSubtitleText(seg?.utf8 || '');
          if (!cleanedSeg) continue;

          const segOffsetMs = typeof seg.tOffsetMs === 'number' ? seg.tOffsetMs : 0;
          const segTimeMs = evStartMs + segOffsetMs;

          if (chunkStartMs === null) {
            chunkStartMs = segTimeMs;
          }
          chunkText = joinText(chunkText, cleanedSeg);

          if (endsWithSentencePunctuation(chunkText)) {
            let nextSegMs = evEndMs;
            for (let k = j + 1; k < ev.segs.length; k++) {
              if (cleanSubtitleText(ev.segs[k]?.utf8 || '')) {
                const nextOff = typeof ev.segs[k].tOffsetMs === 'number' ? ev.segs[k].tOffsetMs : segOffsetMs + 200;
                nextSegMs = evStartMs + nextOff;
                break;
              }
            }
            const finalChunk = cleanSubtitleText(chunkText);
            if (finalChunk) {
              rawCues.push({
                start: chunkStartMs / 1000,
                end: Math.max(nextSegMs, chunkStartMs + 250) / 1000,
                text: finalChunk
              });
            }
            chunkStartMs = null;
            chunkText = '';
          }
        }

        const leftover = cleanSubtitleText(chunkText);
        if (leftover && chunkStartMs !== null) {
          rawCues.push({
            start: chunkStartMs / 1000,
            end: Math.max(evEndMs, chunkStartMs + 300) / 1000,
            text: leftover
          });
        }
      }
    }

    return normalizeCueTimings(rawCues);
  }

  /**
   * Parse YouTube XML / SRV3 timedtext (<timedtext format="3"><p t=".." d=".."><s>..</s></p> or <text start=".." dur="..">).
   */
  function parseXmlToRawCues(bodyText) {
    const rawCues = [];

    // Helper: preserve spacing inside <s> word spans (YouTube srv3 puts spaces inside <s>)
    function stripTimedtextInner(inner) {
      return cleanSubtitleText(
        String(inner || '')
          .replace(/<\/?s\b[^>]*>/gi, '')
          .replace(/<br\s*\/?>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
      );
    }

    const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    let match;
    while ((match = pRegex.exec(bodyText)) !== null) {
      const attrs = match[1];
      const inner = match[2];
      const tMatch = attrs.match(/\bt=["']([\d.]+)["']/i);
      if (!tMatch) continue;
      const dMatch = attrs.match(/\bd=["']([\d.]+)["']/i);
      const startMs = Number(tMatch[1]);
      const durMs = dMatch ? Number(dMatch[1]) : 2500;
      const stripped = stripTimedtextInner(inner);
      if (!stripped) continue;
      rawCues.push({
        start: startMs / 1000,
        end: (startMs + Math.max(durMs, 300)) / 1000,
        text: stripped
      });
    }

    if (rawCues.length > 0) {
      return normalizeCueTimings(rawCues);
    }

    const textRegex = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    while ((match = textRegex.exec(bodyText)) !== null) {
      const attrs = match[1];
      const inner = match[2];
      const startMatch = attrs.match(/\bstart=["']([\d.]+)["']/i);
      if (!startMatch) continue;
      const durMatch = attrs.match(/\bdur=["']([\d.]+)["']/i);
      const start = parseFloat(startMatch[1]);
      const dur = durMatch ? parseFloat(durMatch[1]) : 2.5;
      const stripped = stripTimedtextInner(inner);
      if (!stripped) continue;
      rawCues.push({
        start,
        end: start + Math.max(dur, 0.3),
        text: stripped
      });
    }

    return normalizeCueTimings(rawCues);
  }

  /**
   * Parse WebVTT (fmt=vtt) timedtext payloads into ordered cleaned raw cues.
   */
  function parseVttToRawCues(bodyText) {
    const rawCues = [];
    const blocks = String(bodyText || '').replace(/\r\n?/g, '\n').split(/\n{2,}/);

    function parseVttTime(ts) {
      const parts = String(ts || '').trim().split(':');
      if (parts.length === 3) {
        return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + parseFloat(parts[2]);
      }
      if (parts.length === 2) {
        return Number(parts[0]) * 60 + parseFloat(parts[1]);
      }
      return NaN;
    }

    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i].split('\n').map((l) => l.trim()).filter(Boolean);
      if (lines.length === 0) continue;
      if (lines[0].startsWith('WEBVTT') || lines[0].startsWith('NOTE') || lines[0].startsWith('STYLE')) {
        continue;
      }
      const timeIdx = lines.findIndex((l) => l.includes('-->'));
      if (timeIdx < 0) continue;
      const m = lines[timeIdx].match(/([\d:.]+)\s*-->\s*([\d:.]+)/);
      if (!m) continue;
      const start = parseVttTime(m[1]);
      const end = parseVttTime(m[2]);
      if (!Number.isFinite(start)) continue;
      const textLines = lines.slice(timeIdx + 1).join(' ').replace(/<[^>]+>/g, '');
      const cleaned = cleanSubtitleText(textLines);
      if (!cleaned) continue;
      rawCues.push({
        start,
        end: Number.isFinite(end) && end > start ? end : start + 2.5,
        text: cleaned
      });
    }

    return normalizeCueTimings(rawCues);
  }

  function normalizeCueTimings(cues) {
    if (!cues || cues.length === 0) return [];
    const sorted = cues
      .filter((c) => c && c.text && Number.isFinite(c.start))
      .sort((a, b) => a.start - b.start);

    for (let i = 0; i < sorted.length; i++) {
      const cur = sorted[i];
      const next = sorted[i + 1];
      if (!Number.isFinite(cur.end) || cur.end <= cur.start) {
        cur.end = cur.start + Math.max(1.2, countWords(cur.text) * 0.35);
      }
      if (next && cur.end > next.start) {
        cur.end = Math.max(cur.start + 0.15, next.start);
      }
    }
    return sorted;
  }

  /**
   * Post-merge safety net: if any sentence still ends with an unfinished fragment
   * (comma, kind of / sort of / a lot of, isn't / aren't, etc.), merge it forward.
   */
  function mergeStrandedFragments(sentences) {
    if (!sentences || sentences.length <= 1) return sentences || [];
    const merged = [];

    for (let i = 0; i < sentences.length; i++) {
      const cur = sentences[i];
      if (merged.length > 0) {
        const prev = merged[merged.length - 1];
        const gap = cur.start - prev.end;
        const combinedWords = countWords(prev.text) + countWords(cur.text);
        if (
          !endsWithSentencePunctuation(prev.text) &&
          endsWithUnfinishedFragment(prev.text) &&
          gap < 4.5 &&
          combinedWords <= 75
        ) {
          prev.text = cleanSubtitleText(joinText(prev.text, cur.text));
          prev.end = Math.max(prev.end, cur.end);
          continue;
        }
      }
      merged.push({ ...cur });
    }

    for (let i = 0; i < merged.length; i++) {
      merged[i].index = i;
      if (i < merged.length - 1 && merged[i].end > merged[i + 1].start) {
        merged[i].end = Number(Math.max(merged[i].start + 0.2, merged[i + 1].start).toFixed(3));
      }
    }
    return merged;
  }

  /**
   * Merge cleaned raw cues into natural sentences with punctuated-track awareness
   * and unfinished-fragment force-merging.
   */
  function mergeCuesIntoSentences(rawCues) {
    if (!rawCues || rawCues.length === 0) return [];

    // Detect whether this caption track actually uses sentence-ending punctuation
    let punctCount = 0;
    for (let i = 0; i < rawCues.length; i++) {
      if (endsWithSentencePunctuation(rawCues[i].text)) punctCount++;
    }
    const isPunctuatedTrack = rawCues.length >= 4 && punctCount / rawCues.length >= 0.08;

    const sentences = [];
    let current = null;

    function flush() {
      if (!current) return;
      const text = cleanSubtitleText(current.text);
      if (text) {
        sentences.push({
          index: sentences.length,
          start: Number(current.start.toFixed(3)),
          end: Number(Math.max(current.end, current.start + 0.25).toFixed(3)),
          text
        });
      }
      current = null;
    }

    for (let i = 0; i < rawCues.length; i++) {
      const cue = rawCues[i];
      const next = rawCues[i + 1];

      if (!current) {
        current = {
          start: cue.start,
          end: cue.end,
          text: cue.text
        };
      } else {
        current.text = joinText(current.text, cue.text);
        current.end = Math.max(current.end, cue.end);
      }

      if (!next) {
        flush();
        break;
      }

      const gap = next.start - current.end;
      const words = countWords(current.text);
      const chars = current.text.length;
      const duration = current.end - current.start;

      // 1. Real sentence-ending punctuation (. ! ?) always splits
      if (endsWithSentencePunctuation(current.text)) {
        flush();
        continue;
      }

      // 2. Trailing comma, unfinished collocation (kind of / sort of / a lot of / ...),
      //    or negative contraction (isn't / aren't / don't / ...) -> FORCE MERGE
      if (endsWithUnfinishedFragment(current.text)) {
        const hitEmergencyCap = gap >= 4.5 || words >= 70 || duration >= 25;
        if (hitEmergencyCap) {
          flush();
        }
        continue;
      }

      // 3. On punctuated tracks, trust punctuation and avoid mid-breath chops
      if (isPunctuatedTrack) {
        const nextStartsLower = /^[a-z]/.test(next.text.trim());
        if (nextStartsLower && gap < 3.0 && words < 55) {
          continue;
        }
        const hitTrackCap = gap >= 2.8 || words >= 50 || duration >= 22;
        if (hitTrackCap) {
          flush();
        }
        continue;
      }

      // 4. Unpunctuated ASR fallback thresholds
      const hitLongPause = gap >= 1.0;
      const hitSoftLimit = (words >= 20 || chars >= 125) && gap >= 0.4;
      const hitHardLimit = words >= 30 || chars >= 180 || duration >= 13;

      if (hitLongPause || hitSoftLimit || hitHardLimit) {
        flush();
      }
    }

    return mergeStrandedFragments(sentences);
  }

  function detectSubtitleFormat(bodyText, fmt) {
    const trimmed = String(bodyText || '').trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json3';
    if (trimmed.startsWith('WEBVTT')) return 'vtt';
    if (trimmed.startsWith('<')) {
      if (/format=["']3["']|<p\b/i.test(trimmed)) return 'srv3';
      return 'xml';
    }
    const lower = String(fmt || '').toLowerCase();
    if (lower === 'json3' || lower === 'srv3' || lower === 'xml' || lower === 'vtt') return lower;
    return 'unknown';
  }

  function parseRawCues(bodyText, fmt) {
    if (!bodyText || !bodyText.trim()) return [];
    let trimmed = bodyText.trim();
    // Strip optional XSSI prefix if ever present
    if (trimmed.startsWith(")]}'")) {
      trimmed = trimmed.replace(/^\)\]\}'\s*/, '');
    }
    const detectedFmt = detectSubtitleFormat(trimmed, fmt);
    if (detectedFmt === 'json3') {
      return parseJson3ToRawCues(trimmed);
    }
    if (detectedFmt === 'vtt') {
      return parseVttToRawCues(trimmed);
    }
    return parseXmlToRawCues(trimmed);
  }

  function parseSubtitles(bodyText, fmt) {
    const rawCues = parseRawCues(bodyText, fmt);
    return mergeCuesIntoSentences(rawCues);
  }

  const CJK_CHAR_RE = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

  function joinBilingualText(a, b) {
    const left = String(a || '').trim();
    const right = String(b || '').trim();
    if (!left) return right;
    if (!right) return left;
    if (left === right || left.endsWith(right)) return left;
    const lastChar = left[left.length - 1];
    const firstChar = right[0];
    if (CJK_CHAR_RE.test(lastChar) || CJK_CHAR_RE.test(firstChar)) {
      return left + right;
    }
    return left + ' ' + right;
  }

  /**
   * Align fine-grained translation cues (e.g. Chinese) onto merged English sentences
   * by maximum time-interval overlap (each cue assigned to at most one sentence to
   * prevent duplication and time drift).
   */
  function alignBilingualSubtitles(enSentences, zhCues) {
    const sentences = Array.isArray(enSentences) ? enSentences : [];
    const cues = Array.isArray(zhCues) ? zhCues : [];
    const buckets = sentences.map(() => []);

    if (sentences.length === 0 || cues.length === 0) {
      return sentences.map(() => '');
    }

    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (!cue || !cue.text) continue;
      const cStart = Number(cue.start);
      const cEnd = Number.isFinite(Number(cue.end)) && Number(cue.end) > cStart ? Number(cue.end) : cStart + 1.5;
      const cMid = (cStart + cEnd) / 2;

      let bestIdx = -1;
      let bestOverlap = 0;

      for (let j = 0; j < sentences.length; j++) {
        const s = sentences[j];
        if (s.start > cEnd + 2.0) break;
        if (s.end < cStart - 2.0) continue;
        const ov = Math.min(cEnd, s.end) - Math.max(cStart, s.start);
        if (ov > bestOverlap) {
          bestOverlap = ov;
          bestIdx = j;
        }
      }

      // If cue falls in a brief pause gap between sentences, attach to nearest within 1.2s
      if (bestIdx < 0) {
        let bestDist = Infinity;
        for (let j = 0; j < sentences.length; j++) {
          const s = sentences[j];
          const dist = cMid < s.start ? s.start - cMid : cMid > s.end ? cMid - s.end : 0;
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = j;
          }
        }
        if (bestDist > 1.2) {
          bestIdx = -1;
        }
      }

      if (bestIdx >= 0) {
        const bucket = buckets[bestIdx];
        const prev = bucket.length > 0 ? bucket[bucket.length - 1] : '';
        if (prev !== cue.text) {
          bucket.push(cue.text);
        }
      }
    }

    return buckets.map((parts) => parts.reduce((acc, cur) => joinBilingualText(acc, cur), ''));
  }

  function formatTimestamp(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
    const total = Math.floor(seconds);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const mm = String(mins).padStart(2, '0');
    const ss = String(secs).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  const api = {
    cleanSubtitleText,
    endsWithUnfinishedFragment,
    detectSubtitleFormat,
    parseJson3ToRawCues,
    parseXmlToRawCues,
    parseVttToRawCues,
    parseRawCues,
    mergeCuesIntoSentences,
    parseSubtitles,
    joinBilingualText,
    alignBilingualSubtitles,
    formatTimestamp
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.YTListeningParser = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
