// Formulation checking: do 文件名称、会议名称、领导人论断 and technical terms
// match how the authoritative sources actually write them?
//
// This is the one class of error a language model cannot be trusted with. It
// will happily accept 谋篇定策 as idiomatic or reject a correct formulation as
// odd, because both are grammatical. The only way to settle it is to compare
// against a source that has standing, which is why this module is built around
// retrieval rather than around prompting.
//
// Two rules keep it from becoming a false-positive machine:
//   1. Only spans that ASSERT an authoritative formulation are checked — a
//      《》 title, an XX届X中全会, a leading-cadre quote. Ordinary prose is not.
//   2. A finding is only reported as wrong when a source of grade official or
//      regulator contradicts it. Media and unknown sources are attached as
//      context and never move a verdict, because "some article wrote it
//      differently" is not evidence about the authoritative wording.

import { webConfig } from '../tools/context.js';
import type { ToolContext } from '../tools/context.js';
import { searchWeb } from '../web-search.js';
import { gradeSource, isAuthoritative, type SourceGrade } from '../source-grade.js';

export type FormulationKind = 'document_title' | 'meeting' | 'quotation' | 'term';

export const FORMULATION_LABEL: Record<FormulationKind, string> = {
  document_title: '文件名称',
  meeting: '会议名称',
  quotation: '重要论断',
  term: '专业表述',
};

/**
 * Four-character idiom-shaped phrases that look like fixed expressions.
 *
 * This is the 谋篇定策 case. The phrase is grammatical and rhythmically correct,
 * so a language model reads it as idiomatic; but 「谋篇定策」 is not a standard
 * formulation — the genre says 谋篇布局 or 作出战略部署. There is no rule that can
 * tell a real idiom from an invented one without consulting a corpus, so the
 * client sends such candidates to the web and asks whether the authoritative
 * sources use them. Only a hit on an official page counts as confirmation; no
 * hit means "worth a human look", never "wrong".
 */
const FOUR_CHAR = /[\u4e00-\u9fa5]{4}/g;

/**
 * Words that make a four-character run part of ordinary prose rather than a
 * fixed expression. Filtering these keeps the candidate list small: a 300-word
 * paragraph produces dozens of character runs, and only a few are idiom-shaped.
 */
const PROSE_MARKERS = /[的了是在和与及或对为以从被把向着过也就都还很更最不没有这那]/;

function looksIdiomatic(phrase: string): boolean {
  if (PROSE_MARKERS.test(phrase)) return false;
  // Reject runs that are obviously one word plus a particle, e.g. 党的二十.
  if (/^[一二三四五六七八九十百千]/.test(phrase)) return false;
  return true;
}

/** A span whose wording must match an authoritative source. */
export interface Formulation {
  kind: FormulationKind;
  /** The span as the author wrote it. */
  text: string;
  /** Offset within the scanned text. */
  offset: number;
}

/** What a source of standing says the span should be, when it differs. */
export interface FormulationSource {
  title: string;
  url: string;
  grade: SourceGrade;
  /** Publisher as shown by the search result, for the card's footnote. */
  gradeLabel: string;
}

export interface FormulationFinding extends Formulation {
  /** How the authoritative source writes it, when it differs from `text`. */
  corrected?: string;
  /** True only when an official/regulator source disagrees. */
  contradicted: boolean;
  /** Short Chinese explanation for the card. */
  reason: string;
  sources: FormulationSource[];
}

const DOC_TITLE = /《([^》]{2,80})》/g;
const MEETING = /(?:党的)?([一二三四五六七八九十百]+届[一二三四五六七八九十]+中全会)/g;
/** 习近平总书记指出/强调/要求 … — the quoted assertion follows, not the name. */
const LEADER = /(习近平(?:总书记)?(?:深刻)?(?:指出|强调|要求|提出|在讲话中)(?:，|：|,)?)([^。；\n]{4,120})/g;

/**
 * Find the spans that assert an authoritative formulation.
 *
 * Deliberately conservative. A 《》 pair is checked because a wrong document
 * title is a factual error. Meeting names are checked because 二十届五中全会 and
 * 二十届四中全会 differ by one character and by a year. Leader quotes are checked
 * because misquoting them is the most serious error in the genre. Everything
 * else — ordinary nouns, ordinary sentences — is left to the proofreader.
 */
export function extractFormulations(text: string): Formulation[] {
  const found: Formulation[] = [];
  const seen = new Set<string>();
  const push = (kind: FormulationKind, value: string, offset: number) => {
    const key = `${kind}:${offset}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ kind, text: value, offset });
  };

  for (const m of text.matchAll(DOC_TITLE)) {
    const value = m[1].trim();
    // Short titles are usually internal section names (《总则》), not documents.
    if (value.length < 6) continue;
    push('document_title', value, (m.index ?? 0) + 1);
  }

  for (const m of text.matchAll(MEETING)) {
    push('meeting', m[1], (m.index ?? text.indexOf(m[1])));
  }

  for (const m of text.matchAll(LEADER)) {
    const assertion = m[2].trim();
    // The assertion is what gets checked, not the attribution.
    if (assertion.length < 6) continue;
    const at = (m.index ?? 0) + m[1].length;
    push('quotation', assertion, at);
  }

  return found.sort((a, b) => a.offset - b.offset);
}

/** Strip characters that only confuse a search engine, keep the words. */
function queryFor(formulation: Formulation): string {
  const core = formulation.text
    .replace(/[，。；：、"'“”‘’（）()【】\[\]…—－-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (formulation.kind === 'document_title') return `"${core}"`;
  if (formulation.kind === 'meeting') return `${core} 公报 决定`;
  if (formulation.kind === 'quotation') return `习近平 ${core}`;
  if (formulation.kind === 'term') {
    // The question is whether the phrase exists in official usage at all, so the
    // query is the bare phrase — adding words would let a page that merely
    // discusses the topic count as an instance of the term.
    return `"${core}"`;
  }
  return core;
}

/**
 * Does an authoritative page use this formulation as the author wrote it?
 *
 * Whitespace-insensitive, because search results come back with tabs and
 * line breaks inside titles that the page itself does not have. A title match
 * is enough: 《》 pages are titled by the document they contain.
 */
function confirms(sourceText: string, formulation: Formulation): boolean {
  const flat = (value: string) => value.replace(/[\s\u3000]+/g, '');
  const haystack = flat(sourceText);
  const needle = flat(formulation.text);
  if (!needle) return false;
  return haystack.includes(needle);
}

/**
 * Decide whether a source contradicts the author's wording.
 *
 * Deliberately narrow. A contradiction means the source says something
 * DIFFERENT, not that it says something less. When a gov.cn page lists
 * "二十届中央委员会全体会议" it does not contradict "二十届五中全会" — it is a
 * category page that omits the ordinal. Calling that a contradiction put a
 * warning on a correct meeting name, which is the worst failure this feature can
 * have: it teaches the author to ignore the one check meant to catch real errors.
 *
 * So a contradiction requires evidence of a DIFFERENT specific: the source must
 * contain the same scaffolding with a different qualifier (五 vs 四, 三次 vs 四次,
 * 2025 vs 2024). Missing information is not disagreement.
 */
export function disagreesWith(sourceText: string, formulation: Formulation): boolean {
  const value = formulation.text;
  if (!value) return false;
  const flat = (s: string) => s.replace(/[\s\u3000]+/g, '');
  const haystack = flat(sourceText);
  const needle = flat(value);
  if (haystack.includes(needle)) return false;
  if (formulation.kind === 'document_title' && haystack.includes(`《${needle}》`)) return false;

  // Compare the ordinal-bearing phrases directly. A meeting name's specificity
  // lives in "二十届五中全会" -> numeral, 届, numeral, 中全会; a source saying
  // "二十届四中全会" has the same shape with a different numeral, which is the
  // only thing that counts as a contradiction. Category pages ("二十届中央委员会
  // 全体会议") have a different shape and are not conflicts.
  const CN = '[一二三四五六七八九十]+';
  const shapes: Array<{ re: RegExp; build: (m: RegExpMatchArray) => string }> = [
    // 二十届五中全会 / 二十届四中全会
    { re: new RegExp(`(${CN})届(${CN})中全会`), build: (m) => `${m[2]}中全会` },
    // 第十四个五年规划 / 十五五
    { re: new RegExp(`(${CN})五`), build: (m) => m[1] },
  ];
  for (const { re, build } of shapes) {
    const mine = needle.match(re);
    if (!mine) continue;
    const theirMatches = [...haystack.matchAll(new RegExp(re.source, 'g'))];
    if (!theirMatches.length) continue;
    const myKey = build(mine);
    // A source with the same shape but a different key is a real conflict.
    if (theirMatches.some((m) => build(m) !== myKey)) return true;
    return false;
  }
  return false;
}

/**
 * Check every formulation in the text against the web.
 *
 * Mirrors verify_claim's rules rather than inventing new ones: nothing runs
 * unless web is enabled, and `includeWeb` is the switch. When web is off the
 * function returns nothing at all — it does not downgrade to guessing, because a
 * guessed formulation check is worse than no check.
 */
export async function checkFormulations(
  text: string,
  ctx: ToolContext,
  options: { includeWeb?: boolean; limit?: number; suspectTerms?: Array<{ term: string; suggest?: string }> } = {},
): Promise<{ findings: FormulationFinding[]; checked: number; skipped: string }> {
  const config = webConfig(ctx);
  if (!config.enabled || options.includeWeb === false) {
    return { findings: [], checked: 0, skipped: '联网核查未启用，表述未核对' };
  }

  // Force multi-engine aggregation for this check.
  //
  // The user's configured provider may be a single engine (the default is
  // 百度), and that engine answers a `site:` query mostly with redirect URLs:
  // `baidu.com/link?url=…` wraps the destination, so the host grades as `other`
  // even when the destination is gov.cn, and in a three-result list the real
  // official hit gets crowded out entirely. Formulation checking is the one place
  // where finding an official source is the whole point, so it does not inherit
  // a single-engine setting that cannot deliver one.
  const searchConfig = { ...config, provider: 'auto' as const };

  const formulations = extractFormulations(text);
  // Terms the model suspects are not standard formulations join the queue. They
  // are checked, never asserted: a suspect term with no authoritative backing
  // comes back as "worth a human look", and one that authoritative sources use
  // verbatim is dropped entirely.
  //
  // The model's proposed alternative is carried separately rather than trusted
  // as the answer. It is useful — it turns a warning into something actionable —
  // but it is still a guess, so the card shows it as a suggestion and the verdict
  // comes from the sources.
  const proposed = new Map<string, string>();
  for (const item of options.suspectTerms ?? []) {
    const value = (item?.term ?? '').trim();
    if (value.length < 2 || value.length > 20) continue;
    const at = text.indexOf(value);
    if (at < 0) continue;
    const suggest = (item?.suggest ?? '').trim();
    // A meeting name is never "improved" by a model. It proposed changing
    // 二十届五中全会 to 二十届四中全会 — a different plenum, a different year, and
    // wrong. The model may raise a suspect term, but only for wording; anything
    // naming a 全会/届 is settled by the sources or by a human, never by a guess.
    const namesASession = /[一二三四五六七八九十]+届|[一二三四五六七八九十]+中全会/.test(value)
      || /[一二三四五六七八九十]+中全会/.test(suggest);
    if (suggest && suggest !== value && !namesASession) proposed.set(`${value}@${at}`, suggest);
    if (formulations.some((f) => f.offset === at && f.text === value)) continue;
    formulations.push({ kind: 'term', text: value, offset: at });
  }
  formulations.sort((a, b) => a.offset - b.offset);
  if (!formulations.length) return { findings: [], checked: 0, skipped: '' };

  const cap = Math.max(1, Math.min(options.limit ?? 6, 8));
  const selected = formulations.slice(0, cap);
  const findings: FormulationFinding[] = [];

  for (const formulation of selected) {
    // Two passes, official first.
    //
    // A general `auto` search returns 知乎 near the top for anything about Party
    // documents — it outranks official sites on the aggregator's own weighting.
    // That is fine for "what do people say about X" and useless for "how does the
    // authoritative source write X": a 知乎 answer is somebody's retelling, so its
    // presence proves nothing and its absence proves nothing.
    //
    // The scoped queries run one domain at a time. A combined
    // `site:a OR site:b` query is an AND-style expression that most Chinese
    // engines read literally, returning nothing at all — which is why the first
    // version came back with 知乎 only.
    const scoped = await Promise.all(
      ['gov.cn', 'qstheory.cn', 'people.com.cn'].map((domain) =>
        searchWeb(searchConfig, `${queryFor(formulation)} site:${domain}`, 3)
          .then((r) => r.hits)
          .catch(() => []),
      ),
    );
    const general = await searchWeb(searchConfig, queryFor(formulation), 4).catch(() => ({ hits: [] }));
    // Search engines wrap results in redirect URLs (baidu.com/link?url=…). Those
    // are useless here twice over: the host grades as `other` even when the
    // destination is gov.cn, and they crowd out the real hits in a 3-result list.
    // A source only belongs on the card if it actually talks about this span.
    // The 内蒙古农村养老 page came back for 谋篇定策 and would have been shown as
    // 依据权威来源 — an unrelated official page is not evidence about the wording,
    // and attaching it made the card look researched when it was not.
    const relevant = (hit: { title: string; snippet: string }) => {
      const text = `${hit.title} ${hit.snippet}`.replace(/[\s\u3000]+/g, '');
      const core = [...formulation.text].filter((c) => !/[\s，。；：、"'“”‘’（）()《》·]/.test(c));
      if (core.length < 2) return true;
      const hitCount = core.filter((c) => text.includes(c)).length;
      return hitCount / core.length >= 0.6;
    };
    const usable = (url: string) => Boolean(url) && !/baidu\.com\/link|google\.[a-z.]+\/url|bing\.com\/ck\/a/i.test(url);
    const merged = [...scoped.flat(), ...general.hits]
      .filter((hit) => usable(hit.url) && relevant(hit));
    const hitByUrl = new Map<string, { title: string; snippet: string }>();
    for (const hit of merged) {
      // A scoped hit is kept over a general duplicate: same URL, but the scoped
      // query is the one whose snippet actually contains the official wording.
      if (!hitByUrl.has(hit.url)) hitByUrl.set(hit.url, { title: hit.title, snippet: hit.snippet });
    }
    const sources: FormulationSource[] = merged
      .map((hit) => ({
        title: hit.title,
        url: hit.url,
        grade: gradeSource(hit.url),
        gradeLabel: '',
      }))
      .filter((s, index, all) => s.url && all.findIndex((x) => x.url === s.url) === index);

    // Only authoritative sources can move the verdict.
    const authoritative = sources.filter((s) => isAuthoritative(s.grade));
    let contradicted = false;
    let confirmed = false;
    for (const source of authoritative) {
      const hit = hitByUrl.get(source.url);
      const haystack = `${hit?.title ?? ''} ${hit?.snippet ?? ''}`;
      // Confirmation is checked FIRST. A gov.cn page titled "…二十届五中全会…"
      // both contains the span and mentions many other things; testing
      // disagreement first let an incidental mismatch elsewhere on the page
      // mark a perfectly correct meeting name as wrong. Agreement is decisive;
      // only when no source agrees do we ask whether one contradicts.
      if (formulation.kind === 'term') {
        // For a suspect term the only question is whether official sources ever
        // write it this way. One occurrence settles it as real usage.
        if (confirms(haystack, formulation)) { confirmed = true; break; }
        continue;
      }
      if (confirms(haystack, formulation)) { confirmed = true; break; }
      if (disagreesWith(haystack, formulation)) { contradicted = true; }
    }

    // A formulation the authoritative sources already use verbatim is correct.
    if (confirmed && !contradicted) continue;

    // For named things — a document title, a meeting — silence is not a finding.
    //
    // Search snippets are 20-60 characters and truncate long titles mid-phrase,
    // so `confirms` fails on almost every real title even when the page is
    // exactly right. Reporting "未找到完全一致的表述" on every correct 文件名称
    // turned the panel into noise the author would scroll past, which is worse
    // than not checking at all. Only a source that visibly disagrees is worth a
    // card here; a term is different and keeps the softer path below, because
    // "no official page uses this coinage" is itself the evidence.
    const isNamed = formulation.kind === 'document_title' || formulation.kind === 'meeting' || formulation.kind === 'quotation';
    if (isNamed && !contradicted) continue;

    const top = authoritative[0] ?? sources[0];
    if (!top) continue;  // nothing found at all: not a finding

    // The reason must not claim authority it does not have. When only media or
    // unknown pages were found, saying "未在权威来源中找到" would read as "the
    // official sources were checked and came up empty" — they were not found at
    // all, which is a different and much weaker statement.
    const hadAuthoritative = authoritative.length > 0;
    const suggestion = proposed.get(`${formulation.text}@${formulation.offset}`);
    // Only sources that carry weight are shown, and only those. Slicing the full
    // list filled the card with 知乎 links under a heading that says 依据权威来源 —
    // the links contradicted the label.
    const shown = [...authoritative, ...sources.filter((s) => !isAuthoritative(s.grade) && s.grade === 'media')].slice(0, 3);
    findings.push({
      ...formulation,
      contradicted,
      ...(suggestion ? { corrected: suggestion } : {}),
      reason: contradicted
        ? `权威来源的表述与原文不一致，原文可能不准确（${FORMULATION_LABEL[formulation.kind]}）`
        : formulation.kind === 'term'
          ? (hadAuthoritative
            ? `未在权威来源中找到这一表述，可能不是规范用语，建议核实（专业表述）`
            : `未检索到权威来源，无法判断该表述是否规范，建议人工核实（专业表述）`)
          : (hadAuthoritative
            ? `未在权威来源中找到完全一致的表述，建议人工核对（${FORMULATION_LABEL[formulation.kind]}）`
            : `未检索到权威来源，建议人工核对（${FORMULATION_LABEL[formulation.kind]}）`),
      sources: shown,
    });
  }

  return { findings, checked: selected.length, skipped: '' };
}
