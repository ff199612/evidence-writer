/**
 * Style-memory extraction.
 *
 * Turns a finished manuscript (or the author's own edits) into reusable rules
 * that can be injected into proofreading / asking as ADVICE. No model call is
 * made here: extraction is deterministic, cheap and auditable, so a learned
 * rule can always be traced back to the text that produced it.
 *
 * Three sources, one output shape (LearnedEntry):
 *   draft — a whole approved manuscript: recurring collocations become terms,
 *           stock AI/公文 filler the author never uses becomes banned.
 *   diff  — the author's own edits: deletions are banned, insertions are the
 *           preferred wording. This is the highest-signal source.
 *   manual — supplied verbatim by the API caller.
 *
 * Deliberate conservatism: a rule is only learned above a frequency floor, and
 * banned terms come from a fixed candidate list rather than arbitrary words, so
 * a single idiosyncratic phrase can never become a house rule.
 */

import type { DiffSegment } from './snapshot-diff.js';

export type StyleCategory = 'term' | 'banned' | 'sentence' | 'example';

export interface LearnedEntry {
  category: StyleCategory;
  surface: string;
  value: string;
  source: 'manual' | 'draft' | 'diff';
  sourceLabel: string;
  weight: number;
}

/** Stock phrases typical of generated drafts. Only these can become `banned` from a draft. */
const STOCK_PHRASES = [
  '综上所述', '总而言之', '众所周知', '不难看出', '显而易见',
  '在当前形势之下', '在当前背景下', '随着……的不断发展', '近年来',
  '赋能', '抓手', '底层逻辑', '闭环', '生态位', '颗粒度', '打法',
  '进一步', '切实', '扎实推进', '全面发力', '多点突破', '系统谋划',
  '为……提供了有力支撑', '起到了积极作用', '具有十分重要的意义',
  '让我们', '值得注意的是', '需要指出的是', '首先其次最后',
];

/** Connectives the author leans on; recorded as a preference, never banned. */
const CONNECTIVES = [
  '因此', '所以', '然而', '但是', '同时', '此外', '另一方面', '换言之',
  '也就是说', '对此', '为此', '由此可见', '基于此', '总体来看',
];

const CJK = /[\u4e00-\u9fff]/g;
const STOP_CHARS = /[，。；：、！？（）()《》“”‘’\s\d]+/;

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    count++;
    from = at + needle.length;
  }
  return count;
}

/** Split into sentences on Chinese/ASCII sentence terminators. */
function sentences(text: string): string[] {
  return text.split(/[。！？!?\n]+/).map((s) => s.trim()).filter((s) => s.length >= 4);
}

/**
 * Extract recurring 2–6-char Chinese collocations that look like deliberate
 * terminology. A bigram-only approach creates too much noise (every "我们"
 * would win), so we require >= 3 characters and >= 2 occurrences.
 */
function extractCollocations(text: string, topN = 24): Array<{ term: string; count: number }> {
  const runs = text.split(STOP_CHARS).filter((run) => (run.match(CJK) ?? []).length >= 2);
  const counts = new Map<string, number>();
  for (const run of runs) {
    // Within a run, slide a 2–6 char window; count each n-gram once per run.
    const seen = new Set<string>();
    for (let n = 3; n <= 6; n++) {
      for (let i = 0; i + n <= run.length; i++) {
        const gram = run.slice(i, i + n);
        if ((gram.match(CJK) ?? []).length < n - 1) continue;
        seen.add(gram);
      }
    }
    for (const gram of seen) counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  const ranked = [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);

  // Greedy de-overlap: keep a term only if it isn't a substring of an already
  // kept (longer or more frequent) term. Prevents "数字经济" + "数字经济发展".
  const kept: Array<{ term: string; count: number }> = [];
  for (const [term, count] of ranked) {
    if (kept.length >= topN) break;
    if (kept.some((k) => k.term.includes(term) || term.includes(k.term))) continue;
    kept.push({ term, count });
  }
  return kept;
}

/**
 * Learn from an approved manuscript.
 *
 * `banned` entries are stock phrases the author did NOT use — absence is only
 * meaningful when the manuscript is long enough to have had opportunities.
 */
export function learnFromDraft(text: string, sourceLabel = ''): LearnedEntry[] {
  const body = String(text ?? '');
  if (body.length < 120) return [];
  const out: LearnedEntry[] = [];

  for (const { term, count } of extractCollocations(body)) {
    out.push({
      category: 'term',
      surface: term,
      value: `成稿中出现 ${count} 次`,
      source: 'draft',
      sourceLabel,
      weight: Math.min(3, 1 + count * 0.2),
    });
  }

  const sents = sentences(body);
  if (sents.length >= 5) {
    const lengths = sents.map((s) => (s.match(CJK) ?? []).length);
    const avg = lengths.reduce((a, b) => a + b, 0) / lengths.length;
    out.push({
      category: 'sentence',
      surface: '平均句长',
      value: `${Math.round(avg)} 字（${sents.length} 句样本）`,
      source: 'draft', sourceLabel, weight: 1,
    });
    for (const c of CONNECTIVES) {
      const count = countOccurrences(body, c);
      if (count >= 2) {
        out.push({
          category: 'sentence', surface: c, value: `成稿中使用 ${count} 次`,
          source: 'draft', sourceLabel, weight: 1.2,
        });
      }
    }
  }

  if (body.length >= 500) {
    for (const phrase of STOCK_PHRASES) {
      if (countOccurrences(body, phrase) === 0) {
        out.push({
          category: 'banned', surface: phrase, value: '成稿中未使用',
          source: 'draft', sourceLabel, weight: 0.8,
        });
      }
    }
  }

  // Representative lines: longest sentences within a sane band, capped.
  const examples = sents
    .filter((s) => s.length >= 20 && s.length <= 120)
    .sort((a, b) => b.length - a.length)
    .slice(0, 5);
  for (const ex of examples) {
    out.push({ category: 'example', surface: ex, value: '', source: 'draft', sourceLabel, weight: 1 });
  }
  return out;
}

/**
 * Learn from the author's own edits. Each human-authored timeline hop yields
 * diff segments: `delete` is what the AI wrote and the author rejected;
 * `insert` is what the author wrote instead. A short, adjacent delete/insert
 * pair is a replacement rule (from → to); leftovers are standalone signals.
 */
export function learnFromDiffs(changes: Array<{ by: string; segments: DiffSegment[] }>, sourceLabel = ''): LearnedEntry[] {
  const out: LearnedEntry[] = [];
  const human = changes.filter((c) => c.by === 'human');
  for (const change of human) {
    const deletes = change.segments.filter((s) => s.op === 'delete').map((s) => s.text.trim()).filter(Boolean);
    const inserts = change.segments.filter((s) => s.op === 'insert').map((s) => s.text.trim()).filter(Boolean);
    // Pair replacements only when both sides are short spans: a whole-paragraph
    // rewrite is too coarse to be a wording rule.
    const pairs = Math.min(deletes.length, inserts.length);
    for (let i = 0; i < pairs; i++) {
      const from = deletes[i];
      const to = inserts[i];
      if (from.length > 40 || to.length > 40) continue;
      out.push({
        category: 'term', surface: from, value: to,
        source: 'diff', sourceLabel, weight: 2.5,
      });
    }
    for (let i = pairs; i < deletes.length; i++) {
      const from = deletes[i];
      if (from.length <= 40) {
        out.push({ category: 'banned', surface: from, value: '作者删去', source: 'diff', sourceLabel, weight: 2 });
      }
    }
    for (let i = pairs; i < inserts.length; i++) {
      const to = inserts[i];
      if (to.length >= 4 && to.length <= 60) {
        out.push({ category: 'example', surface: to, value: '', source: 'diff', sourceLabel, weight: 1.5 });
      }
    }
  }
  return out;
}

/**
 * Build the compact brief injected into tools. Rules are advisory by contract;
 * the prompt that consumes this must say so (see prompting.ts).
 */
export function buildStyleBrief(entries: Array<{
  category: StyleCategory; surface: string; value: string; weight: number;
}>, limits: { terms?: number; banned?: number; examples?: number } = {}): {
  terms: Array<{ from: string; to: string }>;
  banned: string[];
  sentenceNotes: string[];
  examples: string[];
  text: string;
  empty: boolean;
} {
  const cap = (n: number | undefined, d: number) => Math.max(0, Math.min(50, n ?? d));
  const pick = (cat: StyleCategory, n: number) => entries
    .filter((e) => e.category === cat)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, n);

  const terms = pick('term', cap(limits.terms, 20)).map((e) => ({
    from: e.surface, to: e.value.replace(/^成稿中出现 \d+ 次$/, ''),
  }));
  const banned = pick('banned', cap(limits.banned, 20)).map((e) => e.surface);
  const sentenceNotes = pick('sentence', 8).map((e) => `${e.surface}：${e.value}`);
  const examples = pick('example', cap(limits.examples, 5)).map((e) => e.surface);

  const lines: string[] = [];
  // A term learned from a finished draft has no "from→to" pair — the surface
  // IS the preferred wording. Only diff/manual rules carry an explicit target.
  if (terms.length) lines.push(`作者惯用的表述：${terms.map((t) => (t.to ? `${t.from}（宜作「${t.to}」）` : t.from)).join('、')}`);
  if (banned.length) lines.push(`作者不使用的套话：${banned.join('、')}`);
  if (sentenceNotes.length) lines.push(`句法习惯：${sentenceNotes.join('；')}`);
  if (examples.length) lines.push(`代表句例：${examples.map((e) => `「${e}」`).join(' ')}`);
  return { terms, banned, sentenceNotes, examples, text: lines.join('\n'), empty: lines.length === 0 };
}
