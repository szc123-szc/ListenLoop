/**
 * Lazy-Loaded Offline Dictionary (Words + Phrases) & Lemmatization / Collocation Matcher
 *
 * - Strict lazy loading: neither data/dict.json nor data/phrases.json is fetched until first needed.
 * - Single-word lookup: exact lowercase -> irregular form -> suffix rule lemma (dict.json).
 * - Multi-word phrase lookup (phrases.json):
 *   1. Exact lowercase match
 *   2. Normalized match (I'm/I am/was/were/is/are -> be, pronoun stripping, first-verb lemmatization)
 *   3. Core-part inclusion match (e.g. "excited to" -> "be excited to", "forward to" -> "look forward to")
 * - Exposes window.YTListeningDict (and module.exports for Node.js unit tests).
 */
(function (root) {
  // Comprehensive table of 210+ common English irregular verbs (past tense, past participle,
  // and irregular 3rd-person/gerund forms -> base verb) for accurate word & phrase lemmatization.
  const IRREGULAR_VERB_MAP = {
    // A
    abode: 'abide', abided: 'abide',
    arose: 'arise', arisen: 'arise',
    awoke: 'awake', awoken: 'awake',
    // B
    backslid: 'backslide', backslidden: 'backslide',
    am: 'be', is: 'be', are: 'be', was: 'be', were: 'be', been: 'be', being: 'be',
    bore: 'bear', borne: 'bear', born: 'bear',
    beaten: 'beat',
    became: 'become',
    befell: 'befall', befallen: 'befall',
    begot: 'beget', begotten: 'beget',
    began: 'begin', begun: 'begin',
    beheld: 'behold',
    bent: 'bend',
    bereft: 'bereave',
    besought: 'beseech',
    beset: 'beset',
    bespoke: 'bespeak', bespoken: 'bespeak',
    bestrode: 'bestride', bestridden: 'bestride',
    bet: 'bet',
    betook: 'betake', betaken: 'betake',
    bade: 'bid', bidden: 'bid',
    bound: 'bind',
    bit: 'bite', bitten: 'bite',
    bled: 'bleed',
    blew: 'blow', blown: 'blow',
    broke: 'break', broken: 'break',
    bred: 'breed',
    brought: 'bring',
    broadcast: 'broadcast',
    browbeat: 'browbeat', browbeaten: 'browbeat',
    built: 'build',
    burnt: 'burn',
    burst: 'burst',
    bought: 'buy',
    // C
    cast: 'cast',
    caught: 'catch',
    chid: 'chide', chidden: 'chide',
    chose: 'choose', chosen: 'choose',
    cleft: 'cleave', cloven: 'cleave',
    clung: 'cling',
    clad: 'clothe',
    came: 'come',
    cost: 'cost',
    countersank: 'countersink', countersunk: 'countersink',
    crept: 'creep',
    crossbred: 'crossbreed',
    cut: 'cut',
    // D
    daydreamt: 'daydream',
    dealt: 'deal',
    dug: 'dig',
    disproven: 'disprove',
    dove: 'dive',
    does: 'do', did: 'do', done: 'do',
    drew: 'draw', drawn: 'draw',
    dreamt: 'dream',
    drank: 'drink', drunk: 'drink',
    drove: 'drive', driven: 'drive',
    dwelt: 'dwell',
    // E-F
    ate: 'eat', eaten: 'eat',
    fell: 'fall', fallen: 'fall',
    fed: 'feed',
    felt: 'feel',
    fought: 'fight',
    found: 'find',
    fled: 'flee',
    flung: 'fling',
    floodlit: 'floodlight',
    flew: 'fly', flown: 'fly',
    forbore: 'forbear', forborne: 'forbear',
    forbade: 'forbid', forbad: 'forbid', forbidden: 'forbid',
    forecast: 'forecast',
    foreknew: 'foreknow', foreknown: 'foreknow',
    foresaw: 'foresee', foreseen: 'foresee',
    foretold: 'foretell',
    forgot: 'forget', forgotten: 'forget',
    forgave: 'forgive', forgiven: 'forgive',
    forsook: 'forsake', forsaken: 'forsake',
    forswore: 'forswear', forsworn: 'forswear',
    froze: 'freeze', frozen: 'freeze',
    // G
    gainsaid: 'gainsay',
    got: 'get', gotten: 'get',
    ghostwrote: 'ghostwrite', ghostwritten: 'ghostwrite',
    gilt: 'gild',
    girt: 'gird',
    gave: 'give', given: 'give',
    went: 'go', gone: 'go', goes: 'go',
    ground: 'grind',
    grew: 'grow', grown: 'grow',
    // H
    hamstrung: 'hamstring',
    handfed: 'handfeed',
    handwoven: 'handweave',
    hung: 'hang',
    has: 'have', had: 'have', having: 'have',
    heard: 'hear',
    hove: 'heave',
    hewn: 'hew',
    hid: 'hide', hidden: 'hide',
    hit: 'hit',
    held: 'hold',
    housesat: 'housesit',
    hurt: 'hurt',
    // I-K
    inbred: 'inbreed',
    inlaid: 'inlay',
    input: 'input',
    interbred: 'interbreed',
    interwove: 'interweave', interwoven: 'interweave',
    kept: 'keep',
    knelt: 'kneel',
    knit: 'knit',
    knew: 'know', known: 'know',
    // L
    laden: 'lade',
    laid: 'lay',
    led: 'lead',
    leant: 'lean',
    leapt: 'leap',
    learnt: 'learn',
    left: 'leave',
    lent: 'lend',
    let: 'let',
    lay: 'lie', lain: 'lie',
    lit: 'light',
    lost: 'lose',
    // M
    made: 'make',
    meant: 'mean',
    met: 'meet',
    miscast: 'miscast',
    misdealt: 'misdeal',
    misdid: 'misdo', misdone: 'misdo',
    misheard: 'mishear',
    mislaid: 'mislay',
    misled: 'mislead',
    misread: 'misread',
    misspelt: 'misspell',
    misspent: 'misspend',
    mistook: 'mistake', mistaken: 'mistake',
    misunderstood: 'misunderstand',
    moonlit: 'moonlight',
    mown: 'mow',
    // O
    offset: 'offset',
    outbid: 'outbid',
    outdid: 'outdo', outdone: 'outdo',
    outfought: 'outfight',
    outflew: 'outfly', outflown: 'outfly',
    outgrew: 'outgrow', outgrown: 'outgrow',
    output: 'output',
    outran: 'outrun',
    outrode: 'outride', outridden: 'outride',
    outsold: 'outsell',
    outshone: 'outshine',
    outspent: 'outspend',
    outswam: 'outswim', outswum: 'outswim',
    outthought: 'outthink',
    outwore: 'outwear', outworn: 'outwear',
    overate: 'overeat', overeaten: 'overeat',
    overbore: 'overbear', overborne: 'overbear',
    overblew: 'overblow', overblown: 'overblow',
    overbuilt: 'overbuild',
    overcame: 'overcome',
    overdid: 'overdo', overdone: 'overdo',
    overdrew: 'overdraw', overdrawn: 'overdraw',
    overdrove: 'overdrive', overdriven: 'overdrive',
    overfed: 'overfeed',
    overflew: 'overfly', overflown: 'overfly',
    overgrew: 'overgrow', overgrown: 'overgrow',
    overhung: 'overhang',
    overheard: 'overhear',
    overlaid: 'overlay',
    overlit: 'overlight',
    overpaid: 'overpay',
    overrode: 'override', overridden: 'override',
    overran: 'overrun',
    oversaw: 'oversee', overseen: 'oversee',
    oversold: 'oversell',
    overshot: 'overshoot',
    overslept: 'oversleep',
    overspent: 'overspend',
    overtook: 'overtake', overtaken: 'overtake',
    overthrew: 'overthrow', overthrown: 'overthrow',
    overwound: 'overwind',
    overwrote: 'overwrite', overwritten: 'overwrite',
    // P-Q
    paid: 'pay',
    partook: 'partake', partaken: 'partake',
    pled: 'plead',
    prepaid: 'prepay',
    preset: 'preset',
    proofread: 'proofread',
    proven: 'prove',
    put: 'put',
    quit: 'quit',
    // R
    read: 'read',
    rebound: 'rebind',
    rebuilt: 'rebuild',
    recast: 'recast',
    redid: 'redo', redone: 'redo',
    redrew: 'redraw', redrawn: 'redraw',
    regrew: 'regrow', regrown: 'regrow',
    reheard: 'rehear',
    relaid: 'relay',
    remade: 'remake',
    rent: 'rend',
    repaid: 'repay',
    reread: 'reread',
    reran: 'rerun',
    resold: 'resell',
    reset: 'reset',
    resat: 'resit',
    resown: 'resow',
    resprung: 'respring',
    retook: 'retake', retaken: 'retake',
    retold: 'retell',
    rethought: 'rethink',
    rewoke: 'rewake', rewoken: 'rewake',
    rewove: 'reweave', rewoven: 'reweave',
    rewon: 'rewin',
    rewound: 'rewind',
    rewrote: 'rewrite', rewritten: 'rewrite',
    rid: 'rid',
    rode: 'ride', ridden: 'ride',
    rang: 'ring', rung: 'ring',
    rose: 'rise', risen: 'rise',
    ran: 'run',
    // S
    sawn: 'saw',
    said: 'say',
    saw: 'see', seen: 'see',
    sought: 'seek',
    sold: 'sell',
    sent: 'send',
    set: 'set',
    sewn: 'sew',
    shook: 'shake', shaken: 'shake',
    shaven: 'shave',
    shorn: 'shear',
    shed: 'shed',
    shone: 'shine',
    shod: 'shoe',
    shot: 'shoot',
    shown: 'show',
    shrank: 'shrink', shrunk: 'shrink', shrunken: 'shrink',
    shrove: 'shrive', shriven: 'shrive',
    shut: 'shut',
    sang: 'sing', sung: 'sing',
    sank: 'sink', sunk: 'sink', sunken: 'sink',
    sat: 'sit',
    slew: 'slay', slain: 'slay',
    slept: 'sleep',
    slid: 'slide',
    slung: 'sling',
    slunk: 'slink',
    slit: 'slit',
    smelt: 'smell',
    smote: 'smite', smitten: 'smite',
    sown: 'sow',
    spoke: 'speak', spoken: 'speak',
    sped: 'speed',
    spelt: 'spell',
    spent: 'spend',
    spilt: 'spill',
    spun: 'spin',
    spat: 'spit',
    split: 'split',
    spoilt: 'spoil',
    spoonfed: 'spoonfeed',
    spread: 'spread',
    sprang: 'spring', sprung: 'spring',
    stood: 'stand',
    stole: 'steal', stolen: 'steal',
    stuck: 'stick',
    stung: 'sting',
    stank: 'stink', stunk: 'stink',
    strewn: 'strew',
    strode: 'stride', stridden: 'stride',
    struck: 'strike', stricken: 'strike',
    strung: 'string',
    strove: 'strive', striven: 'strive',
    sublet: 'sublet',
    sunburnt: 'sunburn',
    swore: 'swear', sworn: 'swear',
    swept: 'sweep',
    swollen: 'swell',
    swam: 'swim', swum: 'swim',
    swung: 'swing',
    // T
    took: 'take', taken: 'take',
    taught: 'teach',
    tore: 'tear', torn: 'tear',
    telecast: 'telecast',
    told: 'tell',
    thought: 'think',
    throve: 'thrive', thriven: 'thrive',
    threw: 'throw', thrown: 'throw',
    thrust: 'thrust',
    trod: 'tread', trodden: 'tread',
    typeset: 'typeset',
    typewrote: 'typewrite', typewritten: 'typewrite',
    // U
    unbent: 'unbend',
    unbound: 'unbind',
    unbuilt: 'unbuild',
    undercut: 'undercut',
    underfed: 'underfeed',
    underwent: 'undergo', undergone: 'undergo',
    underlaid: 'underlay',
    underlay: 'underlie', underlain: 'underlie',
    underpaid: 'underpay',
    undersold: 'undersell',
    understood: 'understand',
    undertook: 'undertake', undertaken: 'undertake',
    underwrote: 'underwrite', underwritten: 'underwrite',
    undid: 'undo', undone: 'undo',
    unfroze: 'unfreeze', unfrozen: 'unfreeze',
    unhung: 'unhang',
    unlearnt: 'unlearn',
    unmade: 'unmake',
    unsaid: 'unsay',
    unsold: 'unsell',
    unslung: 'unsling',
    unspun: 'unspin',
    unstrung: 'unstring',
    untaught: 'unteach',
    unwove: 'unweave', unwoven: 'unweave',
    unwound: 'unwind',
    upbuilt: 'upbuild',
    upheld: 'uphold',
    uprose: 'uprise', uprisen: 'uprise',
    upset: 'upset',
    // W
    woke: 'wake', woken: 'wake',
    waylaid: 'waylay',
    wore: 'wear', worn: 'wear',
    wove: 'weave', woven: 'weave',
    wed: 'wed',
    wept: 'weep',
    wet: 'wet',
    won: 'win',
    wound: 'wind',
    withdrew: 'withdraw', withdrawn: 'withdraw',
    withheld: 'withhold',
    withstood: 'withstand',
    wrung: 'wring',
    wrote: 'write', written: 'write'
  };

  // Non-verb irregular adjectives & plurals for single-word dict lookup
  const IRREGULAR_OTHER_MAP = {
    better: 'good', best: 'good',
    worse: 'bad', worst: 'bad',
    farther: 'far', further: 'far', farthest: 'far', furthest: 'far',
    less: 'little', least: 'little',
    more: 'much', most: 'much',
    children: 'child', men: 'man', women: 'woman', people: 'person',
    mice: 'mouse', teeth: 'tooth', feet: 'foot', geese: 'goose', oxen: 'ox',
    criteria: 'criterion', phenomena: 'phenomenon',
    analyses: 'analysis', crises: 'crisis', theses: 'thesis', bases: 'basis',
    indices: 'index', matrices: 'matrix', appendices: 'appendix',
    lives: 'life', knives: 'knife', wives: 'wife', leaves: 'leaf',
    wolves: 'wolf', shelves: 'shelf', halves: 'half', thieves: 'thief',
    loaves: 'loaf', calves: 'calf', selves: 'self'
  };

  const IRREGULAR_MAP = Object.assign({}, IRREGULAR_OTHER_MAP, IRREGULAR_VERB_MAP);

  // Pure function words that alone cannot qualify as a "core part" for inclusion matching
  const PURE_STOPWORDS = new Set([
    'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'from',
    'as', 'be', 'am', 'is', 'are', 'was', 'were', 'been', 'being',
    'i', 'you', 'he', 'she', 'it', 'we', 'they', 'me', 'him', 'her', 'us', 'them',
    'my', 'your', 'his', 'its', 'our', 'their', 'this', 'that', 'these', 'those',
    'and', 'or', 'but', 'if', 'so', 'not', 'no', 'do', 'does', 'did', 'have', 'has', 'had'
  ]);

  let dictMap = null;
  let dictLoadPromise = null;
  let dictLoadCount = 0;

  let phrasesMap = null;
  let phrasesKeys = null;
  let phrasesLoadPromise = null;
  let phrasesLoadCount = 0;

  function cleanLookupText(raw) {
    if (!raw) return '';
    let w = String(raw)
      .replace(/[’‘]/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
    w = w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
    return w.toLowerCase();
  }

  function cleanLookupWord(raw) {
    let w = cleanLookupText(raw);
    w = w.replace(/'s$/i, '');
    return w;
  }

  function isDoubleConsonantEnding(stem) {
    if (stem.length < 3) return false;
    const last = stem[stem.length - 1];
    const prev = stem[stem.length - 2];
    if (last !== prev) return false;
    return /[bcdfghjklmnpqrstvwxz]/.test(last);
  }

  function getCandidateLemmas(rawWord) {
    const w = cleanLookupWord(rawWord);
    if (!w) return [];

    const seen = new Set();
    const out = [];
    function add(cand) {
      if (cand && cand.length >= 2 && !seen.has(cand)) {
        seen.add(cand);
        out.push(cand);
      }
    }

    if (IRREGULAR_MAP[w]) {
      add(IRREGULAR_MAP[w]);
    }

    if (!/^[a-z]+$/.test(w)) {
      return out;
    }

    if (w.endsWith('ies') && w.length > 4) {
      add(w.slice(0, -3) + 'y');
    }
    if (w.endsWith('ves') && w.length > 4) {
      add(w.slice(0, -3) + 'f');
      add(w.slice(0, -3) + 'fe');
    }
    if (w.endsWith('es') && w.length > 3) {
      add(w.slice(0, -2));
      add(w.slice(0, -1));
    }
    if (w.endsWith('s') && w.length > 2 && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) {
      add(w.slice(0, -1));
    }

    if (w.endsWith('ying') && w.length > 4) {
      add(w.slice(0, -3));
      add(w.slice(0, -4) + 'ie');
    }
    if (w.endsWith('ing') && w.length > 4) {
      const stem = w.slice(0, -3);
      add(stem);
      if (isDoubleConsonantEnding(stem)) {
        add(stem.slice(0, -1));
      }
      add(stem + 'e');
    }
    if (w.endsWith('cking') && w.length > 5) {
      add(w.slice(0, -4));
    }

    if (w.endsWith('ied') && w.length > 4) {
      add(w.slice(0, -3) + 'y');
    }
    if (w.endsWith('ed') && w.length > 3) {
      const stem = w.slice(0, -2);
      add(stem);
      add(w.slice(0, -1));
      if (isDoubleConsonantEnding(stem)) {
        add(stem.slice(0, -1));
      }
    }
    if (w.endsWith('cked') && w.length > 5) {
      add(w.slice(0, -3));
    }

    if (w.endsWith('ier') && w.length > 4) {
      add(w.slice(0, -3) + 'y');
    }
    if (w.endsWith('iest') && w.length > 5) {
      add(w.slice(0, -4) + 'y');
    }
    if (w.endsWith('er') && w.length > 4) {
      const stem = w.slice(0, -2);
      add(stem);
      add(w.slice(0, -1));
      if (isDoubleConsonantEnding(stem)) {
        add(stem.slice(0, -1));
      }
    }
    if (w.endsWith('est') && w.length > 5) {
      const stem = w.slice(0, -3);
      add(stem);
      add(w.slice(0, -2));
      if (isDoubleConsonantEnding(stem)) {
        add(stem.slice(0, -1));
      }
    }

    if (w.endsWith('ily') && w.length > 4) {
      add(w.slice(0, -3) + 'y');
    }
    if (w.endsWith('ly') && w.length > 4) {
      const stem = w.slice(0, -2);
      add(stem);
      add(stem + 'e');
    }

    return out;
  }

  /**
   * Generate normalized variants of a phrase for matching against phrases.json:
   * - Expands contractions: I'm / you're / we're / they're / he's / she's / it's -> be
   * - Normalizes pronoun + be verb (I am / she was / they were -> be)
   * - Normalizes leading be verb (am/is/are/was/were/been/being -> be)
   * - Strips leading subject pronoun (I look forward to -> look forward to)
   * - Lemmatizes first verb (looking forward to -> look forward to, winging it -> wing it)
   */
  function generateNormalizedPhraseVariants(rawPhrase) {
    const cleaned = cleanLookupText(rawPhrase);
    if (!cleaned) return [];

    const seen = new Set();
    const out = [];
    function add(cand) {
      const s = String(cand || '').replace(/\s+/g, ' ').trim();
      if (s && !seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    }

    add(cleaned);

    // 1. Expand common English contractions at start of phrase
    const expanded = cleaned
      .replace(/^i'm\b/, 'i am')
      .replace(/^(you|we|they)'re\b/, '$1 are')
      .replace(/^(he|she|it|that|there|what|who)'s\b/, '$1 is')
      .replace(/^(i|you|we|they)'ve\b/, '$1 have')
      .replace(/^(i|you|he|she|it|we|they)'ll\b/, '$1 will')
      .replace(/^(i|you|he|she|it|we|they)'d\b/, '$1 would');
    add(expanded);

    // 2. Pronoun + be-verb -> "be <rest>" AND bare "<rest>"
    const baseCandidates = out.slice();
    for (const c of baseCandidates) {
      const pronBe = c.match(
        /^(?:i|you|he|she|it|we|they|that|this|these|those|there|who)\s+(?:am|is|are|was|were|been|being)\s+(.+)$/
      );
      if (pronBe) {
        add('be ' + pronBe[1]);
        add(pronBe[1]);
      }

      // Leading be-verb -> "be <rest>"
      const leadBe = c.match(/^(?:am|is|are|was|were|been|being)\s+(.+)$/);
      if (leadBe) {
        add('be ' + leadBe[1]);
        add(leadBe[1]);
      }

      // Leading subject pronoun + optional modal/aux (e.g. "i'll look forward to", "we really look forward to")
      const leadPronAux = c.match(
        /^(?:i|you|he|she|it|we|they)\s+(?:(?:will|would|can|could|should|must|might|may|do|does|did|have|has|had|just|really|actually|also)\s+)?(.+)$/
      );
      if (leadPronAux && leadPronAux[1].includes(' ')) {
        add(leadPronAux[1]);
      }

      // Leading filler adverb (e.g. "just winging it" -> "winging it", "so excited to" -> "excited to")
      const leadAdv = c.match(
        /^(?:just|really|actually|very|so|pretty|quite|totally|super|still|always|already|also)\s+(.+)$/
      );
      if (leadAdv && leadAdv[1].includes(' ')) {
        add(leadAdv[1]);
      }

      // Adverb right after "be" (e.g. "be so excited to" -> "be excited to", "be really proud of" -> "be proud of")
      const beAdv = c.match(
        /^be\s+(?:just|really|actually|very|so|pretty|quite|totally|super|still|always|already|also)\s+(.+)$/
      );
      if (beAdv) {
        add('be ' + beAdv[1]);
      }
    }

    // 2b. Apply adverb cleanup on newly generated variants too (e.g. "he was just winging it" -> "just winging it" -> "winging it")
    const beSnapshot = out.slice();
    for (const c of beSnapshot) {
      const beAdv = c.match(
        /^be\s+(?:just|really|actually|very|so|pretty|quite|totally|super|still|always|already|also)\s+(.+)$/
      );
      if (beAdv) {
        add('be ' + beAdv[1]);
      }
      const leadAdv = c.match(
        /^(?:just|really|actually|very|so|pretty|quite|totally|super|still|always|already|also)\s+(.+)$/
      );
      if (leadAdv && leadAdv[1].includes(' ')) {
        add(leadAdv[1]);
      }
    }

    // 3. Verb lemmatization across all collected multi-word variants (first word + inner verb positions)
    const snapshot = out.slice();
    for (const c of snapshot) {
      const words = c.split(' ');
      if (words.length < 2) continue;

      // 3a. Lemmatize leading verb (e.g. "forgot to" -> "forget to", "went out" -> "go out", "checking in" -> "check in")
      const firstLemmas = getCandidateLemmas(words[0]);
      for (const lemma of firstLemmas) {
        if (lemma !== words[0]) {
          add(lemma + ' ' + words.slice(1).join(' '));
        }
      }

      // 3b. Lemmatize any non-first inflected verb inside the phrase (e.g. "be taken aback", "never forgot to")
      const allReduced = words.slice();
      let anyChanged = false;
      for (let wi = 0; wi < words.length; wi++) {
        const w = words[wi];
        if (PURE_STOPWORDS.has(w) && !Object.prototype.hasOwnProperty.call(IRREGULAR_VERB_MAP, w)) {
          continue;
        }
        const lemmas = getCandidateLemmas(w);
        if (lemmas.length > 0 && lemmas[0] !== w) {
          allReduced[wi] = lemmas[0];
          anyChanged = true;
          if (wi > 0) {
            for (let li = 0; li < Math.min(2, lemmas.length); li++) {
              if (lemmas[li] !== w) {
                const copy = words.slice();
                copy[wi] = lemmas[li];
                add(copy.join(' '));
              }
            }
          }
        }
      }
      if (anyChanged) {
        add(allReduced.join(' '));
      }
    }

    return out;
  }

  function hasCoreContentWord(phrase) {
    const words = String(phrase || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (words.length < 2) return false;
    return words.some((w) => w.length >= 2 && !PURE_STOPWORDS.has(w));
  }

  /**
   * Core-part inclusion match against phrases.json:
   * - Priority 1: Query is a core contiguous word-boundary part of a dictionary phrase
   *   (e.g. "excited to" -> "be excited to", "forward to" -> "look forward to").
   * - Priority 2: Query wraps a full multi-word dictionary phrase
   *   (e.g. "just wing it" -> "wing it").
   */
  function findPhraseByInclusion(variants, map, keys) {
    // Priority 1: dictKey contains query at whole-word boundaries
    let bestContaining = null;
    let bestScore = Infinity;

    for (let vIdx = 0; vIdx < variants.length; vIdx++) {
      const q = variants[vIdx];
      if (!hasCoreContentWord(q)) continue;
      const needle = ` ${q} `;

      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (key === q || key.length <= q.length) continue;
        const haystack = ` ${key} `;
        if (!haystack.includes(needle)) continue;

        const keyWords = key.split(' ').length;
        const qWords = q.split(' ').length;
        const extraWords = keyWords - qWords;
        const endsWithQuery = key.endsWith(' ' + q);
        // Prefer suffix matches (e.g. "be excited to" for "excited to", "look forward to" for "forward to")
        // and tightest phrase length
        const score = extraWords * 10 + (endsWithQuery ? 0 : 4) + key.length * 0.05 + vIdx * 0.5;

        if (score < bestScore) {
          bestScore = score;
          bestContaining = key;
        }
      }
    }

    if (bestContaining) {
      return {
        matchedPhrase: bestContaining,
        meaning: map[bestContaining]
      };
    }

    // Priority 2: query wraps a known multi-word dictionary phrase (pick longest matching phrase)
    let bestWrapped = null;
    let bestWrappedLen = 0;

    for (let vIdx = 0; vIdx < variants.length; vIdx++) {
      const q = variants[vIdx];
      if (q.split(' ').length < 3) continue;
      const haystack = ` ${q} `;

      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (key.length >= q.length) continue;
        if (haystack.includes(` ${key} `) && hasCoreContentWord(key)) {
          if (key.length > bestWrappedLen) {
            bestWrappedLen = key.length;
            bestWrapped = key;
          }
        }
      }
    }

    if (bestWrapped) {
      return {
        matchedPhrase: bestWrapped,
        meaning: map[bestWrapped]
      };
    }

    return null;
  }

  async function ensureLoaded() {
    if (dictMap) return dictMap;
    if (dictLoadPromise) return dictLoadPromise;

    dictLoadPromise = (async () => {
      try {
        if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function') {
          const url = chrome.runtime.getURL('data/dict.json');
          const res = await fetch(url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          dictMap = await res.json();
          dictLoadCount += 1;
          return dictMap;
        }
        dictMap = {};
        return dictMap;
      } catch (err) {
        console.warn('[YouTube英语精听] 离线词库 dict.json 加载失败:', err);
        dictLoadPromise = null;
        return {};
      }
    })();

    return dictLoadPromise;
  }

  async function ensurePhrasesLoaded() {
    if (phrasesMap) return phrasesMap;
    if (phrasesLoadPromise) return phrasesLoadPromise;

    phrasesLoadPromise = (async () => {
      try {
        if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function') {
          const url = chrome.runtime.getURL('data/phrases.json');
          const res = await fetch(url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          phrasesMap = await res.json();
          phrasesKeys = Object.keys(phrasesMap);
          phrasesLoadCount += 1;
          return phrasesMap;
        }
        phrasesMap = {};
        phrasesKeys = [];
        return phrasesMap;
      } catch (err) {
        console.warn('[YouTube英语精听] 离线短语库 phrases.json 加载失败:', err);
        phrasesLoadPromise = null;
        return {};
      }
    })();

    return phrasesLoadPromise;
  }

  /**
   * Look up a multi-word phrase in the lazy-loaded phrases.json.
   */
  async function lookupPhrase(rawPhrase) {
    const cleaned = cleanLookupText(rawPhrase);
    if (!cleaned || !cleaned.includes(' ')) {
      return {
        found: false,
        source: 'phrase',
        matchType: 'none',
        isPhrase: true,
        query: cleaned,
        matchedPhrase: '',
        matchedWord: '',
        meaning: '',
        isLemma: false
      };
    }

    const map = await ensurePhrasesLoaded();
    const keys = phrasesKeys || Object.keys(map);

    // Tier 1: Exact lowercase match
    if (Object.prototype.hasOwnProperty.call(map, cleaned)) {
      return {
        found: true,
        source: 'phrase',
        matchType: 'exact',
        isPhrase: true,
        query: cleaned,
        matchedPhrase: cleaned,
        matchedWord: '',
        meaning: map[cleaned],
        isLemma: false
      };
    }

    // Tier 2: Normalized match (I'm/I am/be conjugation, pronoun strip, first-verb lemmatization)
    const variants = generateNormalizedPhraseVariants(cleaned);
    for (let i = 0; i < variants.length; i++) {
      const cand = variants[i];
      if (Object.prototype.hasOwnProperty.call(map, cand)) {
        return {
          found: true,
          source: 'phrase',
          matchType: 'normalized',
          isPhrase: true,
          query: cleaned,
          matchedPhrase: cand,
          matchedWord: '',
          meaning: map[cand],
          isLemma: cand !== cleaned
        };
      }
    }

    // Tier 3: Core-part inclusion match (e.g. "excited to" -> "be excited to", "forward to" -> "look forward to")
    const included = findPhraseByInclusion(variants, map, keys);
    if (included) {
      return {
        found: true,
        source: 'phrase',
        matchType: 'contains',
        isPhrase: true,
        query: cleaned,
        matchedPhrase: included.matchedPhrase,
        matchedWord: '',
        meaning: included.meaning,
        isLemma: included.matchedPhrase !== cleaned
      };
    }

    return {
      found: false,
      source: 'phrase',
      matchType: 'none',
      isPhrase: true,
      query: cleaned,
      matchedPhrase: '',
      matchedWord: '',
      meaning: '',
      isLemma: false
    };
  }

  /**
   * Unified lookup: multi-word -> phrases.json; single-word -> dict.json.
   */
  async function lookup(rawTerm) {
    const cleaned = cleanLookupText(rawTerm);
    if (!cleaned) {
      return {
        found: false,
        source: 'word',
        matchType: 'none',
        isPhrase: false,
        query: '',
        matchedPhrase: '',
        matchedWord: '',
        meaning: '',
        isLemma: false
      };
    }

    // Multi-word selection -> query offline phrases.json first
    if (cleaned.includes(' ')) {
      return lookupPhrase(cleaned);
    }

    // Single-word selection -> query offline dict.json
    const wordQuery = cleanLookupWord(cleaned);
    const map = await ensureLoaded();

    if (Object.prototype.hasOwnProperty.call(map, wordQuery)) {
      return {
        found: true,
        source: 'word',
        matchType: 'exact',
        isPhrase: false,
        query: wordQuery,
        matchedPhrase: '',
        matchedWord: wordQuery,
        meaning: map[wordQuery],
        isLemma: false
      };
    }

    const candidates = getCandidateLemmas(wordQuery);
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      if (Object.prototype.hasOwnProperty.call(map, cand)) {
        return {
          found: true,
          source: 'word',
          matchType: 'lemma',
          isPhrase: false,
          query: wordQuery,
          matchedPhrase: '',
          matchedWord: cand,
          meaning: map[cand],
          isLemma: cand !== wordQuery
        };
      }
    }

    return {
      found: false,
      source: 'word',
      matchType: 'none',
      isPhrase: false,
      query: wordQuery,
      matchedPhrase: '',
      matchedWord: '',
      meaning: '',
      isLemma: false
    };
  }

  /**
   * Tight normalization for a sliding window inside a full sentence so underlines
   * stay accurate without swallowing unrelated leading words.
   * Performs verb lemmatization (irregular 200+ verbs + regular -s/-es/-ed/-ing rules)
   * on leading and inner verb tokens before matching phrases.json.
   */
  function generateTightWindowVariants(surfaceText, phrasesDict) {
    const cleaned = cleanLookupText(surfaceText);
    if (!cleaned || !cleaned.includes(' ')) return [];

    const seen = new Set();
    const out = [];
    function add(cand, tier) {
      const s = String(cand || '').replace(/\s+/g, ' ').trim();
      if (s && s.includes(' ') && !seen.has(s)) {
        seen.add(s);
        out.push({ phrase: s, tier });
      }
    }

    add(cleaned, 0);

    const ADV_OPT = '(?:(?:just|really|actually|very|so|pretty|quite|totally|super|still|always|already|also)\\s+)?';

    function maybeAddBeRest(restText) {
      const rest = String(restText || '').trim();
      if (!rest) return;
      // If rest is a progressive "<verb>-ing to" standalone phrase (e.g. "going to") that
      // already exists verbatim in phrases.json, prefer matching "going to" directly on its
      // own 2-token span instead of absorbing "I'm" into "be going to".
      if (
        phrasesDict &&
        /^[a-z]+ing to$/.test(rest) &&
        Object.prototype.hasOwnProperty.call(phrasesDict, rest)
      ) {
        return;
      }
      add('be ' + rest, 1);
    }

    // Contraction -> be + rest (e.g. "I'm excited to" / "I'm really excited to" -> "be excited to")
    const contrBe = cleaned.match(
      new RegExp(`^(?:i'm|(?:you|we|they)'re|(?:he|she|it|that|there|who)'s)\\s+${ADV_OPT}(.+)$`)
    );
    if (contrBe) {
      maybeAddBeRest(contrBe[1]);
    }

    // Pronoun + be-verb -> be + rest (e.g. "I am excited to", "they were supposed to")
    const pronBe = cleaned.match(
      new RegExp(
        `^(?:i|you|he|she|it|we|they|that|this|these|those|there|who)\\s+(?:am|is|are|was|were|been|being)\\s+${ADV_OPT}(.+)$`
      )
    );
    if (pronBe) {
      maybeAddBeRest(pronBe[1]);
    }

    // Bare be-verb -> be + rest (e.g. "was excited to", "is likely to")
    const leadBe = cleaned.match(
      new RegExp(`^(?:am|is|are|was|were|been|being)\\s+${ADV_OPT}(.+)$`)
    );
    if (leadBe) {
      maybeAddBeRest(leadBe[1]);
    }

    // Verb lemmatization across the window:
    // 1) First-word verb lemmatization (e.g. "forgot to" -> "forget to", "went out" -> "go out",
    //    "checking in" -> "check in", "looking forward to" -> "look forward to")
    const words = cleaned.split(' ');
    const firstWord = words[0];
    const restStr = words.slice(1).join(' ');
    if (restStr) {
      const lemmas = getCandidateLemmas(firstWord);
      for (let i = 0; i < lemmas.length; i++) {
        if (lemmas[i] !== firstWord) {
          add(lemmas[i] + ' ' + restStr, 1);
        }
      }
    }

    // 2) Inner-word verb lemmatization & combined verb lemmatization for multi-word windows
    //    (e.g. "never forgot to" -> "never forget to", "get caught up" -> "get catch up" if needed)
    if (words.length >= 2) {
      const reducedAll = words.slice();
      let anyChanged = false;
      for (let wi = 0; wi < words.length; wi++) {
        const w = words[wi];
        if (PURE_STOPWORDS.has(w) && !Object.prototype.hasOwnProperty.call(IRREGULAR_VERB_MAP, w)) {
          continue;
        }
        const lemmas = getCandidateLemmas(w);
        if (lemmas.length > 0 && lemmas[0] !== w) {
          reducedAll[wi] = lemmas[0];
          anyChanged = true;
          if (wi > 0) {
            for (let li = 0; li < Math.min(2, lemmas.length); li++) {
              if (lemmas[li] !== w) {
                const copy = words.slice();
                copy[wi] = lemmas[li];
                add(copy.join(' '), 1);
              }
            }
          }
        }
      }
      if (anyChanged) {
        add(reducedAll.join(' '), 1);
      }
    }

    return out;
  }

  /**
   * Scan a full sentence (or selected text) against lazy-loaded phrases.json using
   * longest-match, non-overlapping spans, supporting exact + normalized + core-part inclusion.
   */
  async function scanSentenceForPhrases(sentenceText) {
    const text = String(sentenceText || '');
    if (!text.trim()) {
      return { matches: [], items: [] };
    }

    const map = await ensurePhrasesLoaded();
    const keys = phrasesKeys || Object.keys(map);
    if (keys.length === 0) {
      return { matches: [], items: [] };
    }

    // 1. Tokenize sentence with exact character offsets
    const tokens = [];
    const tokenRe = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;
    let m;
    while ((m = tokenRe.exec(text)) !== null) {
      tokens.push({
        raw: m[0],
        lower: m[0].replace(/[’‘]/g, "'").toLowerCase(),
        start: m.index,
        end: m.index + m[0].length
      });
    }

    if (tokens.length < 2) {
      return { matches: [], items: [] };
    }

    // Precompute clause punctuation breaks between adjacent tokens
    const hasBreakAfter = new Array(tokens.length).fill(false);
    for (let i = 0; i < tokens.length - 1; i++) {
      const gapStr = text.slice(tokens[i].end, tokens[i + 1].start);
      if (/[.!?;,:\r\n]/.test(gapStr)) {
        hasBreakAfter[i] = true;
      }
    }

    function windowCrossesBreak(i, j) {
      for (let k = i; k < j; k++) {
        if (hasBreakAfter[k]) return true;
      }
      return false;
    }

    // Guard against high-false-positive 2-word "be + preposition/function word" idiom entries
    // (e.g. "Today, we are in a car park." falsely matching "be in => 到达；执政").
    // Keep them only when used standalone as a predicate at clause/sentence end (e.g. "It's over.", "The show is on."),
    // while freeing the preposition token so real phrases like "in trouble" / "on time" can match cleanly.
    const PREDICATE_ONLY_BE_PHRASES = new Set([
      'be in',
      'be on',
      'be about',
      'be with',
      'be over',
      'be off',
      'be up'
    ]);
    const CLAUSE_END_FOLLOWERS = new Set([
      'and', 'but', 'or', 'so', 'yet', 'now', 'too', 'again', 'already', 'anymore', 'though', 'because', 'when', 'if'
    ]);

    function shouldSuppressNoisyBePhrase(phrase, i, j) {
      if (phrase === 'be to') {
        return true;
      }
      if (phrase === 'be it') {
        // Only allow literal subjunctive "be it" (e.g. "so be it"), never interrogative "is it / was it"
        return tokens[i]?.lower !== 'be';
      }
      if (!PREDICATE_ONLY_BE_PHRASES.has(phrase)) {
        return false;
      }
      // Standalone at sentence end or before clause punctuation (.,!?;:) -> keep
      if (j >= tokens.length - 1 || hasBreakAfter[j]) {
        return false;
      }
      // Followed by a clause conjunction or sentence-final adverb (e.g. "it is over now", "I am off and...") -> keep
      const nextLower = tokens[j + 1]?.lower || '';
      if (CLAUSE_END_FOLLOWERS.has(nextLower)) {
        return false;
      }
      // Otherwise it's followed by a noun phrase / object (e.g. "are in a car park", "is on the table") -> suppress
      return true;
    }

    // 2. Phase A: Exact & Tight-Normalized matches (windows of 2..6 tokens)
    const phaseACandidates = [];
    const maxWin = Math.min(6, tokens.length);

    for (let len = maxWin; len >= 2; len--) {
      for (let i = 0; i <= tokens.length - len; i++) {
        const j = i + len - 1;
        if (windowCrossesBreak(i, j)) continue;

        const start = tokens[i].start;
        const end = tokens[j].end;
        const surfaceText = text.slice(start, end);
        const variants = generateTightWindowVariants(surfaceText, map);

        for (let v = 0; v < variants.length; v++) {
          const { phrase, tier } = variants[v];
          if (Object.prototype.hasOwnProperty.call(map, phrase)) {
            if (shouldSuppressNoisyBePhrase(phrase, i, j)) {
              continue;
            }
            phaseACandidates.push({
              start,
              end,
              tokenStart: i,
              tokenEnd: j,
              surfaceText,
              matchedPhrase: phrase,
              meaning: map[phrase],
              matchType: tier === 0 ? 'exact' : 'normalized',
              tier,
              phraseWordCount: phrase.split(' ').length,
              tokenSpan: len
            });
            break;
          }
        }
      }
    }

    // Longest-match greedy non-overlapping selection for Phase A
    phaseACandidates.sort((a, b) => {
      if (b.phraseWordCount !== a.phraseWordCount) return b.phraseWordCount - a.phraseWordCount;
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.tokenSpan !== b.tokenSpan) return a.tokenSpan - b.tokenSpan;
      return a.start - b.start;
    });

    const selected = [];
    const coveredTokens = new Set();

    function overlapsCovered(i, j) {
      for (let k = i; k <= j; k++) {
        if (coveredTokens.has(k)) return true;
      }
      return false;
    }

    function acceptCandidate(cand) {
      selected.push(cand);
      for (let k = cand.tokenStart; k <= cand.tokenEnd; k++) {
        coveredTokens.add(k);
      }
    }

    for (let i = 0; i < phaseACandidates.length; i++) {
      const cand = phaseACandidates[i];
      if (!overlapsCovered(cand.tokenStart, cand.tokenEnd)) {
        acceptCandidate(cand);
      }
    }

    // 3. Phase B: Core-part inclusion match ONLY on uncovered 2..4 word windows
    // (e.g. "excited to" -> "be excited to", "forward to" -> "look forward to")
    // Guard against matching ordinary "<article/determiner> <noun>" pairs like "the day" or "the team".
    const DETERMINERS = new Set([
      'the', 'a', 'an', 'this', 'that', 'these', 'those', 'my', 'your', 'his', 'her', 'its', 'our', 'their'
    ]);
    const COLLOCATION_TAILS = new Set([
      'to', 'of', 'for', 'with', 'in', 'on', 'at', 'from', 'about', 'up', 'down',
      'out', 'off', 'over', 'into', 'away', 'back', 'through', 'against', 'upon'
    ]);

    const phaseBCandidates = [];
    const maxIncWin = Math.min(4, tokens.length);

    for (let len = maxIncWin; len >= 2; len--) {
      for (let i = 0; i <= tokens.length - len; i++) {
        const j = i + len - 1;
        if (overlapsCovered(i, j) || windowCrossesBreak(i, j)) continue;

        const start = tokens[i].start;
        const end = tokens[j].end;
        const surfaceText = text.slice(start, end);
        const cleaned = cleanLookupText(surfaceText);
        if (!hasCoreContentWord(cleaned)) continue;

        const cleanWords = cleaned.split(' ');
        // For 2-word auto-inclusion inside full sentences, require non-determiner head + particle/prep tail
        // so "excited to" / "forward to" / "rid of" match, while "the team" / "the day" never false-trigger.
        if (len === 2) {
          if (DETERMINERS.has(cleanWords[0]) || !COLLOCATION_TAILS.has(cleanWords[1])) {
            continue;
          }
        } else if (DETERMINERS.has(cleanWords[0])) {
          continue;
        }

        const maxExtraWords = len >= 3 ? 2 : 1;
        let bestKey = null;
        let bestScore = Infinity;

        for (let k = 0; k < keys.length; k++) {
          const key = keys[k];
          if (key.length <= cleaned.length) continue;
          if (!key.endsWith(' ' + cleaned)) continue;

          const keyWords = key.split(' ').length;
          const extraWords = keyWords - len;
          if (extraWords < 1 || extraWords > maxExtraWords) continue;

          const score = extraWords * 10 + key.length * 0.05;
          if (score < bestScore) {
            bestScore = score;
            bestKey = key;
          }
        }

        if (bestKey) {
          phaseBCandidates.push({
            start,
            end,
            tokenStart: i,
            tokenEnd: j,
            surfaceText,
            matchedPhrase: bestKey,
            meaning: map[bestKey],
            matchType: 'contains',
            tier: 2,
            phraseWordCount: bestKey.split(' ').length,
            tokenSpan: len
          });
        }
      }
    }

    phaseBCandidates.sort((a, b) => {
      if (b.tokenSpan !== a.tokenSpan) return b.tokenSpan - a.tokenSpan;
      if (b.phraseWordCount !== a.phraseWordCount) return b.phraseWordCount - a.phraseWordCount;
      return a.start - b.start;
    });

    for (let i = 0; i < phaseBCandidates.length; i++) {
      const cand = phaseBCandidates[i];
      if (!overlapsCovered(cand.tokenStart, cand.tokenEnd)) {
        acceptCandidate(cand);
      }
    }

    // 4. Sort final matches left-to-right & build deduplicated display items
    selected.sort((a, b) => a.start - b.start);

    const items = [];
    const itemByPhrase = new Map();

    for (let i = 0; i < selected.length; i++) {
      const match = selected[i];
      if (!itemByPhrase.has(match.matchedPhrase)) {
        const item = {
          index: items.length,
          matchedPhrase: match.matchedPhrase,
          meaning: match.meaning,
          surfaceText: match.surfaceText,
          matchType: match.matchType,
          spans: [{ start: match.start, end: match.end }]
        };
        itemByPhrase.set(match.matchedPhrase, item);
        items.push(item);
        match.itemIndex = item.index;
      } else {
        const existing = itemByPhrase.get(match.matchedPhrase);
        existing.spans.push({ start: match.start, end: match.end });
        match.itemIndex = existing.index;
      }
    }

    return { matches: selected, items };
  }

  async function getRandomMeanings(excludeMeaningsSet, count) {
    const map = await ensureLoaded();
    const keys = Object.keys(map);
    if (keys.length === 0) return [];

    const results = [];
    const used = new Set(excludeMeaningsSet || []);
    let attempts = 0;
    const maxAttempts = Math.min(keys.length, count * 25);

    while (results.length < count && attempts < maxAttempts) {
      attempts += 1;
      const randKey = keys[Math.floor(Math.random() * keys.length)];
      const m = map[randKey];
      if (m && !used.has(m)) {
        used.add(m);
        results.push(m);
      }
    }
    return results;
  }

  /**
   * Pick random distinct Chinese meanings for multiple-choice distractors.
   * Phrases draw from phrases.json first, words draw from dict.json first.
   */
  async function getRandomDistractors(isPhrase, excludeMeaningsSet, count) {
    const used = new Set(excludeMeaningsSet || []);
    const results = [];

    async function drawFrom(loaderFn) {
      if (results.length >= count) return;
      const map = await loaderFn();
      const keys = Object.keys(map || {});
      if (keys.length === 0) return;

      let attempts = 0;
      const maxAttempts = Math.min(keys.length * 2, (count - results.length) * 40);
      while (results.length < count && attempts < maxAttempts) {
        attempts += 1;
        const k = keys[Math.floor(Math.random() * keys.length)];
        const m = map[k];
        if (m && !used.has(m)) {
          used.add(m);
          results.push(m);
        }
      }
    }

    if (isPhrase) {
      await drawFrom(ensurePhrasesLoaded);
      await drawFrom(ensureLoaded);
    } else {
      await drawFrom(ensureLoaded);
      await drawFrom(ensurePhrasesLoaded);
    }

    return results;
  }

  function isLoaded() {
    return dictMap !== null;
  }

  function isPhrasesLoaded() {
    return phrasesMap !== null;
  }

  function getLoadCount() {
    return dictLoadCount;
  }

  function getPhrasesLoadCount() {
    return phrasesLoadCount;
  }

  function setDictionaryForTest(mockMap) {
    dictMap = mockMap || {};
    dictLoadPromise = Promise.resolve(dictMap);
  }

  function setPhrasesForTest(mockMap) {
    phrasesMap = mockMap || {};
    phrasesKeys = Object.keys(phrasesMap);
    phrasesLoadPromise = Promise.resolve(phrasesMap);
  }

  function getIrregularVerbStats() {
    const forms = Object.keys(IRREGULAR_VERB_MAP);
    const baseVerbs = new Set(Object.values(IRREGULAR_VERB_MAP));
    return { formCount: forms.length, verbCount: baseVerbs.size };
  }

  const api = {
    cleanLookupText,
    cleanLookupWord,
    getCandidateLemmas,
    getIrregularVerbStats,
    generateNormalizedPhraseVariants,
    ensureLoaded,
    ensurePhrasesLoaded,
    lookupPhrase,
    scanSentenceForPhrases,
    lookup,
    getRandomMeanings,
    getRandomDistractors,
    isLoaded,
    isPhrasesLoaded,
    getLoadCount,
    getPhrasesLoadCount,
    setDictionaryForTest,
    setPhrasesForTest
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.YTListeningDict = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
