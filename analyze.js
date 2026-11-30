// Content analysis for submissions: similarity, writing-style signals, citations, and an explainable risk score.
// Every result is a signal for a human reviewer, never proof of misconduct.

const K = 5; // words per shingle
const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);

export function tokenize(text) {
  return [...text.matchAll(/[\p{L}\p{N}']+/gu)].map((m) => ({ word: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length }));
}

const shingles = (words) => {
  const set = new Set();
  for (let i = 0; i + K <= words.length; i++) set.add(words.slice(i, i + K).join(' '));
  return set;
};

// ---------- 1. Similarity against known sources ----------
export function similarity(text, sources) {
  const toks = tokenize(text);
  const words = toks.map((t) => t.word);
  const mine = shingles(words);
  const union = new Array(words.length).fill(false);
  const matches = [];

  for (const src of sources) {
    const theirs = shingles(tokenize(src.text).map((t) => t.word));
    let shared = 0;
    for (const sh of mine) if (theirs.has(sh)) shared++;
    if (!shared) continue;

    const covered = new Array(words.length).fill(false);
    for (let i = 0; i + K <= words.length; i++) {
      if (theirs.has(words.slice(i, i + K).join(' '))) for (let j = i; j < i + K; j++) covered[j] = union[j] = true;
    }
    const passages = [];
    for (let i = 0; i < words.length;) {
      if (!covered[i]) { i++; continue; }
      let j = i;
      while (j < words.length && covered[j]) j++;
      if (j - i >= 8) passages.push(text.slice(toks[i].start, toks[j - 1].end));
      i = j;
    }
    matches.push({
      source: { id: src.id, label: src.label, kind: src.kind },
      containment: shared / mine.size,
      jaccard: shared / (mine.size + theirs.size - shared),
      passages: passages.slice(0, 3),
    });
  }
  matches.sort((a, b) => b.containment - a.containment);
  return { overall: words.length ? union.filter(Boolean).length / words.length : 0, matches: matches.slice(0, 5) };
}

// ---------- 2. Writing-style signals ----------
const STOCK_PHRASES = [
  'moreover', 'furthermore', 'in conclusion', 'it is important to note', 'it is worth noting', 'delve', 'tapestry',
  'multifaceted', 'plays a crucial role', "in today's", 'landscape', 'underscores', 'a testament to',
  'navigate the complexities', 'in the realm of', 'ever-evolving', 'shed light on', 'pivotal', 'holistic',
  'leverage', 'fostering', 'comprehensive understanding', 'in summary',
];

export function stylometry(text) {
  const words = tokenize(text).map((t) => t.word);
  const sentences = text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => tokenize(s).length > 2);
  if (words.length < 120 || sentences.length < 5) {
    return { enough: false, aiScore: 0, signals: [], note: 'Too short for a style check (needs about 120 words).' };
  }

  const lens = sentences.map((s) => tokenize(s).length);
  const mean = avg(lens);
  const sd = Math.sqrt(avg(lens.map((l) => (l - mean) ** 2)));
  const burstiness = mean ? sd / mean : 0;

  const lower = text.toLowerCase();
  const phraseHits = STOCK_PHRASES.reduce((n, p) => n + (lower.split(p).length - 1), 0);
  const phraseDensity = (phraseHits / words.length) * 100;

  const tri = new Map();
  for (let i = 0; i + 3 <= words.length; i++) {
    const key = words.slice(i, i + 3).join(' ');
    tri.set(key, (tri.get(key) || 0) + 1);
  }
  let repeats = 0;
  for (const c of tri.values()) if (c > 1) repeats += c - 1;
  const repeatRatio = repeats / Math.max(1, words.length - 2);

  const starts = sentences.map((s) => tokenize(s)[0].word);
  const startRepeat = 1 - new Set(starts).size / starts.length;

  const parts = [
    { id: 'burstiness', label: 'Sentence length variety', value: +burstiness.toFixed(2), points: clamp((0.55 - burstiness) / 0.35) * 40,
      detail: burstiness < 0.4 ? 'Sentences are unusually uniform in length.' : 'Sentence lengths vary naturally.' },
    { id: 'phrases', label: 'Stock transition phrases', value: +phraseDensity.toFixed(2), points: clamp(phraseDensity / 1.5) * 35,
      detail: phraseHits ? `${phraseHits} stock phrase${phraseHits > 1 ? 's' : ''} found (for example "moreover" or "delve").` : 'No stock phrases found.' },
    { id: 'repetition', label: 'Repeated word patterns', value: +repeatRatio.toFixed(3), points: clamp(repeatRatio / 0.08) * 15,
      detail: repeatRatio > 0.04 ? 'Many three-word patterns repeat.' : 'Little repeated phrasing.' },
    { id: 'starts', label: 'Repeated sentence openings', value: +startRepeat.toFixed(2), points: clamp((startRepeat - 0.5) / 0.3) * 10,
      detail: startRepeat > 0.6 ? 'Many sentences open with the same words.' : 'Sentence openings are varied.' },
  ];
  return { enough: true, aiScore: Math.round(parts.reduce((s, p) => s + p.points, 0)), signals: parts.map(({ points, ...rest }) => rest) };
}

// ---------- 3. Citation checks ----------
const tokenSet = (s) => new Set(tokenize(s).map((t) => t.word).filter((w) => w.length > 3));

export async function checkCitations(text, { fetchDoi = null, year = new Date().getFullYear() } = {}) {
  const heading = /^\s*(references|bibliography|works cited|reference list)\s*:?\s*$/im.exec(text);
  if (!heading) return { found: false, total: 0, suspect: 0, verified: 0, entries: [] };

  const lines = text.slice(heading.index + heading[0].length).split('\n').map((l) => l.replace(/\s+/g, ' ').trim());
  const entries = [];
  for (const line of lines) {
    if (!line) continue;
    if (entries.length && line.length < 20) { entries[entries.length - 1] += ' ' + line; continue; }
    entries.push(line);
  }

  const results = [];
  for (const raw of entries.slice(0, 60)) {
    const doi = /\b10\.\d{4,9}\/[^\s"<>]+/.exec(raw)?.[0].replace(/[.,;)\]]+$/, '');
    const years = [...raw.matchAll(/\b(19|20)\d{2}\b/g)].map((m) => +m[0]);
    const entry = { text: raw.slice(0, 220), doi: doi || null, status: 'unchecked', note: 'No DOI to verify against.' };

    if (!years.length) { entry.status = 'suspect'; entry.note = 'No publication year.'; }
    else if (Math.max(...years) > year) { entry.status = 'suspect'; entry.note = 'Publication year is in the future.'; }
    else if (doi && fetchDoi) {
      const found = await fetchDoi(doi);
      if (found.status === 'notfound') { entry.status = 'suspect'; entry.note = 'This DOI does not exist in Crossref.'; }
      else if (found.status === 'ok') {
        const want = tokenSet(found.title || '');
        const have = tokenSet(raw);
        const overlap = want.size ? [...want].filter((w) => have.has(w)).length / want.size : 1;
        if (overlap < 0.5) { entry.status = 'suspect'; entry.note = `The DOI belongs to a different work: "${(found.title || '').slice(0, 90)}".`; }
        else { entry.status = 'verified'; entry.note = 'DOI exists and the title matches.'; }
      } else entry.note = 'Could not reach Crossref to check this DOI.';
    } else if (doi) entry.note = 'DOI found but not checked online.';
    results.push(entry);
  }
  return {
    found: true,
    total: results.length,
    suspect: results.filter((r) => r.status === 'suspect').length,
    verified: results.filter((r) => r.status === 'verified').length,
    entries: results,
  };
}

export function crossrefLookup(timeoutMs = 4000) {
  return async (doi) => {
    try {
      const res = await fetch(`https://api.crossref.org/works/${encodeURI(doi)}`, {
        headers: { 'User-Agent': 'AuthenticityValidator/1.0 (academic project)' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 404) return { status: 'notfound' };
      if (!res.ok) return { status: 'error' };
      const data = await res.json();
      return { status: 'ok', title: data.message?.title?.[0] || '' };
    } catch {
      return { status: 'error' };
    }
  };
}

// ---------- 4. Combine into one explainable risk score ----------
export async function analyzeSubmission(text, { sources = [], fetchDoi = null, duplicateOf = null } = {}) {
  const words = tokenize(text).length;
  const sim = similarity(text, sources);
  const style = stylometry(text);
  const cites = await checkCitations(text, { fetchDoi });

  const simPoints = Math.round(clamp(sim.overall / 0.4) * 50);
  const aiPoints = Math.round(style.aiScore * 0.25);
  let citePoints = 0;
  if (cites.total && cites.suspect) citePoints = Math.round(Math.max(8, clamp(cites.suspect / cites.total) * 25));

  const factors = [
    { id: 'similarity', label: 'Overlap with existing work', points: simPoints, max: 50,
      detail: sim.matches.length ? `${Math.round(sim.overall * 100)}% of the wording appears in other sources.` : 'No overlap found with the sources on file.' },
    { id: 'style', label: 'Writing-style signals', points: aiPoints, max: 25,
      detail: style.enough ? `Style score ${style.aiScore}/100. This is a weak signal and can be wrong.` : style.note },
    { id: 'citations', label: 'Reference problems', points: citePoints, max: 25,
      detail: cites.found ? `${cites.suspect} of ${cites.total} references look suspect, ${cites.verified} verified.` : 'No reference list found.' },
  ];

  let score = factors.reduce((s, f) => s + f.points, 0);
  if (duplicateOf) {
    score = Math.max(score, 90);
    factors.unshift({ id: 'duplicate', label: 'Identical to another submission', points: 90, max: 90, detail: 'The text is identical to a submission already on file.' });
  }
  score = Math.min(100, score);
  const level = score >= 55 ? 'high' : score >= 25 ? 'medium' : 'low';
  const headline = level === 'high' ? 'High risk. A reviewer should look at this.'
    : level === 'medium' ? 'Some signals need a reviewer’s attention.' : 'No strong signals found.';

  return { words, score, level, headline, factors, similarity: sim, style, citations: cites, duplicateOf };
}
