/**
 * One additional external source that returned the same passage.
 *
 * Declared structurally (no import) so this module stays dependency-free; the
 * store produces a compatible shape.
 */
export interface ExternalSighting {
  name: string;
  path: string;
  locator?: string;
  seenAt?: string;
}

export interface EvidencePointer {
  passageId: number;  documentId: number;
  path: string;
  fileHash: string;
  title: string;
  heading: string;
  page: number;
  offsetStart: number;
  offsetEnd: number;
  lineStart: number;
  lineEnd: number;
  text: string;
  sourceKind: 'local' | 'sag' | 'mcp' | 'web';
  /** Evidence comes from the draft's own imported source: cannot independently support a claim. */
  selfReference?: boolean;
  /** Short OCR preview: readable but too little text to support a citable claim without review. */
  previewOnly?: boolean;
  url?: string;
  fetchedAt?: string;
  /** Other external sources that returned the same text (corroboration, never citation). */
  alsoSeenIn?: ExternalSighting[];
}

/**
 * Human-readable source name from a passage path. External MCP/SAG hits carry
 * the tool name (e.g. "SAG Wiki") as their title/heading, while the real
 * document name lives in `path`. Cards must cite the document (《三国演义》),
 * never the software that indexed it. Returns '' for synthetic `mcp://` paths
 * that have no real file name, so callers can fall back safely.
 */
export function sourceDisplayName(path: string): string {
  const value = (path ?? '').trim();
  if (!value || /^mcp:\/\//i.test(value) || /^https?:\/\//i.test(value)) return '';
  const base = value.split(/[\\/]/).pop() ?? value;
  return base.replace(/\.(pdf|md|markdown|docx?|txt|epub)$/i, '').trim();
}

/** Verdicts a single evidence item may express about the claim. */
export type Stance = 'support' | 'contradict' | 'qualify' | 'unclear';

/**
 * How strongly a card is anchored in verifiable evidence.
 *
 * Deliberately derived ONLY from objective signals — never from the model's
 * self-reported `confidence`, which has no calibration rule and was observed
 * to stamp "90%" on passages that did not even mention the claimed event.
 */
export type EvidenceStrengthLevel = 'strong' | 'moderate' | 'weak' | 'invalid';

export interface EvidenceStrength {
  level: EvidenceStrengthLevel;
  label: string;
  /** Human-readable, objective basis for the level — shown to the author. */
  reasons: string[];
}

export interface EvidenceStrengthInput {
  stale?: boolean;
  citationInvalid?: boolean;
  selfReference?: boolean;
  lowRelevance?: boolean;
  relevance?: number;
  /** Count of independent sources that returned the same passage. */
  sightings?: number;
  sourceKind?: string;
}

const STRENGTH_LABELS: Record<EvidenceStrengthLevel, string> = {
  strong: '强',
  moderate: '中',
  weak: '弱',
  invalid: '失效',
};

const STRENGTH_RANK: Record<EvidenceStrengthLevel, number> = {
  invalid: 0, weak: 1, moderate: 2, strong: 3,
};

/**
 * Objective evidence strength. Returns a level plus the exact reasons behind
 * it so the author can audit the rating instead of trusting an opaque number.
 */
export function evidenceStrength(input: EvidenceStrengthInput): EvidenceStrength {
  const reasons: string[] = [];
  const rel = typeof input.relevance === 'number' && Number.isFinite(input.relevance)
    ? Math.max(0, Math.min(1, input.relevance)) : 0;

  if (input.stale) {
    reasons.push('来源文件已变更或不存在，需重新导入');
  }
  if (input.citationInvalid) {
    reasons.push('引文未能在来源中逐字定位');
  }
  if (input.stale || input.citationInvalid) {
    return { level: 'invalid', label: STRENGTH_LABELS.invalid, reasons };
  }

  // Base level from lexical relevance to the claim.
  let level: EvidenceStrengthLevel = rel >= 0.6 ? 'strong' : rel >= 0.3 ? 'moderate' : 'weak';
  if (rel > 0) {
    reasons.push(`引文与论断措辞相关性 ${Math.round(rel * 100)}%`);
  } else {
    reasons.push('未获得可量化的措辞相关性');
  }

  // Multi-source corroboration lifts a level, but never above strong.
  const sightings = Math.max(0, input.sightings ?? 0);
  if (sightings > 0) {
    reasons.push(`${sightings + 1} 个来源返回同一段落`);
    if (level !== 'strong') {
      level = (['weak', 'moderate', 'strong'] as const)[Math.min(2, STRENGTH_RANK[level])];
    }
  }

  // Caps — each is an independent, objective limitation that must not be
  // overwritten by a corroboration boost.
  if (input.lowRelevance) {
    reasons.push('引文虽逐字存在，但与论断措辞重叠弱');
    if (STRENGTH_RANK[level] > STRENGTH_RANK.weak) level = 'weak';
  }
  if (input.selfReference) {
    reasons.push('证据来自本稿自身，不能独立佐证');
    if (STRENGTH_RANK[level] > STRENGTH_RANK.weak) level = 'weak';
  }
  const kind = (input.sourceKind ?? '').toLowerCase();
  if (kind === 'mcp' || kind === 'sag' || kind === 'web') {
    reasons.push('外部索引片段，无本地页码可回验');
    if (STRENGTH_RANK[level] > STRENGTH_RANK.moderate) level = 'moderate';
  }

  return { level, label: STRENGTH_LABELS[level], reasons };
}

export interface RawCitation {
  passageId: number;
  quote?: string;
  /** This passage's own position on the claim (may differ from the overall verdict). */
  stance?: string;
  /** Short Chinese explanation of why this passage takes that position. */
  note?: string;
}

export interface ValidatedCitation {
  passageId: number;
  pointer: EvidencePointer;
  quote: string;
  quoteExact: boolean;
  relevance?: number;
  lowRelevance?: boolean;
  /** Card-level position, validated against the Stance allowlist. */
  stance?: Stance;
  stanceNote?: string;
}

const STANCE_VALUES: ReadonlySet<string> = new Set<Stance>(['support', 'contradict', 'qualify', 'unclear']);

function normalizeStance(value: unknown): Stance | undefined {
  return typeof value === 'string' && STANCE_VALUES.has(value) ? value as Stance : undefined;
}

/**
 * Card-level position: use this passage's own stance when the model supplied
 * one, otherwise fall back to the overall verdict. A self-referential or OCR
 * preview passage can never independently support a claim, so its "support"
 * is downgraded to "qualify" (mirrors downgradeSelfReference at claim level).
 */
export function cardStance(citation: ValidatedCitation, overall: Stance): Stance {
  const stance = citation.stance ?? overall;
  if (stance === 'support' && (citation.pointer.selfReference || citation.pointer.previewOnly)) {
    return 'qualify';
  }
  return stance;
}

export interface RejectedCitation {
  passageId: unknown;
  quote: string;
  reason: string;
}

export interface CitationValidation {
  accepted: ValidatedCitation[];
  rejected: RejectedCitation[];
}

export function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[.,;:!?，。；：！？、""''「」『』()（）\[\]【】—\-_]/g, '');
}

function quoteMatches(quote: string, passageText: string): boolean {
  const normalizedQuote = normalizeText(quote);
  const normalizedPassage = normalizeText(passageText);
  if (!normalizedQuote) return false;
  if (normalizedPassage.includes(normalizedQuote)) return true;
  // Model sometimes quotes a slightly longer span; accept a substantial prefix.
  const prefix = normalizedQuote.slice(0, 60);
  return prefix.length >= 12 && normalizedPassage.includes(prefix);
}

/** CJK-dominant text is compared by character bigrams; mixed/English text is left to the model. */
function isCjkDominant(value: string): boolean {
  const cjk = (value.match(/[\u4e00-\u9fff]/g) ?? []).length;
  // The floor used to be 6 characters, so a short query like "北京银行" fell through
  // to the Latin path and scored nothing at all — the candidate showed no percentage
  // and sank to the bottom of a relevance-ordered list. 4 still guarantees two
  // bigrams, which is the minimum this measure needs to say anything.
  return cjk >= 4 && cjk / Math.max(1, value.length) >= 0.45;
}

function cjkBigrams(value: string): Set<string> {
  const runs = normalizeText(value).match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const grams = new Set<string>();
  for (const run of runs) {
    for (let i = 0; i + 1 < run.length; i += 1) grams.add(run.slice(i, i + 2));
  }
  return grams;
}

/**
 * Cheap lexical overlap between a claim and its quoted support. Returns undefined when
 * the pair is not suitable for an automatic check (short / mixed-language text), so
 * it never becomes a false negative for legitimate cross-language citations.
 */
export function claimQuoteRelevance(claim: string, quote: string): number | undefined {
  if (isCjkDominant(claim) && isCjkDominant(quote)) {
    const a = cjkBigrams(claim);
    const b = cjkBigrams(quote);
    if (a.size >= 2 && b.size >= 2) {
      let shared = 0;
      for (const gram of a) if (b.has(gram)) shared += 1;
      return shared / Math.min(a.size, b.size);
    }
  }
  // Non-Chinese pairs still need a score.
  //
  // Returning undefined left an English candidate with no number at all, so the
  // list showed rows both with and without a percentage and the sort had nothing to
  // order them by — they sank to the bottom by accident rather than on merit.
  return latinWordRelevance(claim, quote);
}

/**
 * Content-word overlap for Latin text.
 *
 * Stopwords are dropped first: without that, two unrelated English passages share
 * "the/of/and" and score as related. Jaccard over the remaining terms is deliberately
 * conservative — this feeds a display rank, not a retrieval decision.
 */
const LATIN_STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'on', 'at', 'by', 'for', 'with',
  'is', 'are', 'was', 'were', 'be', 'been', 'as', 'that', 'this', 'these', 'those',
  'it', 'its', 'from', 'has', 'have', 'had', 'not', 'but', 'which', 'who', 'whom',
]);

function latinWords(value: string): Set<string> {
  const words = (value.toLowerCase().match(/[a-z][a-z0-9'-]{1,}/g) ?? [])
    .filter((word) => word.length >= 3 && !LATIN_STOPWORDS.has(word));
  return new Set(words);
}

function latinWordRelevance(claim: string, quote: string): number | undefined {
  const a = latinWords(claim);
  const b = latinWords(quote);
  if (a.size === 0 || b.size === 0) return undefined;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / Math.min(a.size, b.size);
}

/** A quote with little lexical tie to the claim is a misalignment, not support. */
export const LOW_RELEVANCE_THRESHOLD = 0.18;

export interface ClaimQuoteAlignment {
  aligned: boolean;
  relevance?: number;
  reason?: string;
}

function tailBigrams(value: string): Set<string> {
  const runs = normalizeText(value).match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  if (runs.length === 0) return new Set();
  const tail = runs[runs.length - 1].slice(-4);
  const grams = new Set<string>();
  for (let i = 0; i + 1 < tail.length; i += 1) grams.add(tail.slice(i, i + 2));
  return grams;
}

/**
 * Stronger guard than raw bigram overlap: a quote must carry the claim's decisive
 * numbers and its closing assertion (usually the predicate / object of the claim).
 * This rejects quotes taken from the opening of the right passage that never
 * actually state the claim, while leaving non-Chinese text to the model.
 */
export function claimQuoteAlignment(
  claim: string,
  quote: string,
  relaxed = false,
): ClaimQuoteAlignment {
  const normalizedClaim = normalizeText(claim);
  const normalizedQuote = normalizeText(quote);
  const digits = normalizedClaim.match(/\d{3,}/g) ?? [];
  for (const digit of digits) {
    if (!normalizedQuote.includes(digit)) {
      return { aligned: false, reason: `论断中的数字 ${digit} 未出现在引文` };
    }
  }

  // A complex claim often bundles several sub-propositions; a single evidence
  // excerpt (especially a web snippet) can corroborate only one of them. Score
  // the whole claim first, then each clause, and accept the best-aligned unit.
  // This prevents a long, multi-fact claim from diluting a genuine partial hit
  // below the relevance floor.
  const best = singleAlignment(claim, quote, relaxed);
  if (best.aligned) return best;
  const clauses = splitClaimClauses(claim);
  if (clauses.length <= 1) return best;
  let winner: ClaimQuoteAlignment = best;
  for (const clause of clauses) {
    const candidate = singleAlignment(clause, quote, relaxed);
    // A clause hit must carry real lexical overlap; otherwise a long claim could
    // be "rescued" by a tiny common clause (e.g. "自为相国") and admit noise.
    if (candidate.aligned && (candidate.relevance ?? 0) > (winner.relevance ?? 0)) {
      winner = candidate;
    }
  }
  return winner;
}

/**
 * A web snippet can verbatim name two or more of a claim's key entities while
 * sharing few bigrams with the (much longer) claim — e.g. a snippet about 钟会
 * visiting 嵇康 corroborates the "与嵇康…同游" clause of a 60-char sentence.
 * Raw bigram overlap misses this. Require TWO distinct identifying entities
 * (2-4 chars) plus a substantive excerpt, which keeps unrelated snippets out.
 * Only used for external tiers, which stay qualify-only downstream.
 */
function properNounAnchor(claim: string, quote: string): boolean {
  const cjkChars = (quote.match(/[\u4e00-\u9fff]/g) ?? []).length;
  if (cjkChars < 8) return false;
  const entities = extractProperNouns(claim, 10).filter((term) => term.length >= 2 && term.length <= 4);
  const hits = entities.filter((term) => quote.includes(term));
  return hits.length >= 2;
}

function singleAlignment(claim: string, quote: string, relaxed: boolean): ClaimQuoteAlignment {
  const relevance = claimQuoteRelevance(claim, quote);
  // External tiers (web/MCP) may corroborate only PART of a claim: their
  // excerpts are search snippets, so requiring the claim's closing assertion
  // to appear would reject every partial corroboration. They remain
  // qualify-only downstream, so relaxation here cannot promote a verdict.
  const tail = relaxed ? new Set<string>() : tailBigrams(claim);
  if (tail.size > 0 && (quote.match(/[\u4e00-\u9fff]/g) ?? []).length >= 4) {
    const quoteGrams = cjkBigrams(quote);
    let sharedTail = 0;
    for (const gram of tail) if (quoteGrams.has(gram)) sharedTail += 1;
    if (sharedTail === 0) {
      return { aligned: false, relevance, reason: '论断结论词未出现在引文' };
    }
  }
  const floor = relaxed ? LOW_RELEVANCE_THRESHOLD * 0.5 : LOW_RELEVANCE_THRESHOLD;
  if (relevance !== undefined && relevance < floor) {
    // Two+ shared identifying entities in a substantive external snippet are a
    // genuine partial hit even when bigram overlap is structurally tiny.
    if (relaxed && properNounAnchor(claim, quote)) {
      return { aligned: true, relevance, reason: '外部引文命中多个关键实体，部分印证' };
    }
    return { aligned: false, relevance, reason: `字关联过弱 (${relevance.toFixed(3)})` };
  }
  return { aligned: true, relevance };
}

/**
 * Validate every model-produced citation against real stored passages.
 * A citation that cannot be traced back to a real passage is dropped, never written.
 */
export interface CitationValidationOptions {
  /**
   * Keep a verbatim, correctly-located quote even when its lexical overlap with
   * the claim is weak, marking it `lowRelevance` instead of dropping it.
   * Verification cards use this: the model already judged the passage relevant
   * (often as a *counter*-example, e.g. "only hints at the deposition" vs a claim
   * that asserts the deposition happened). Dropping it erases exactly the
   * doubt/refutation the author asked to see. Callers that need strict support
   * (drafting/cowriting) leave this off.
   */
  keepLowRelevance?: boolean;
}

export function validateCitations(
  raw: unknown,
  pointers: EvidencePointer[],
  claim?: string,
  options: CitationValidationOptions = {},
): CitationValidation {
  const accepted: ValidatedCitation[] = [];
  const rejected: RejectedCitation[] = [];
  if (!Array.isArray(raw)) return { accepted, rejected: [{ passageId: null, quote: '', reason: 'citations is not an array' }] };

  const byId = new Map(pointers.map((p) => [p.passageId, p]));
  const seen = new Set<number>();

  for (const item of raw) {
    const candidate = (item ?? {}) as Partial<RawCitation>;
    const id = candidate.passageId;
    const quote = typeof candidate.quote === 'string' ? candidate.quote.trim() : '';
    const stance = normalizeStance(candidate.stance);
    const stanceNote = typeof candidate.note === 'string' ? candidate.note.trim().slice(0, 200) : undefined;
    if (!Number.isInteger(id)) {
      rejected.push({ passageId: id ?? null, quote, reason: 'passageId is not an integer' });
      continue;
    }
    const pointer = byId.get(id as number);
    if (!pointer) {
      rejected.push({ passageId: id, quote, reason: 'passageId not in the supplied evidence set' });
      continue;
    }
    if (seen.has(id as number)) {
      rejected.push({ passageId: id, quote, reason: 'duplicate passageId' });
      continue;
    }
    seen.add(id as number);

    let relevance: number | undefined;
    let lowRelevance = false;
    let alignment: ClaimQuoteAlignment | undefined;
    if (claim) {
      // External tiers return short snippets that corroborate part of a claim;
      // hold them to a looser relevance bar while keeping them qualify-only.
      const external = pointer.sourceKind === 'web' || pointer.sourceKind === 'mcp'
        || pointer.sourceKind === 'sag';
      if (quote) {
        alignment = claimQuoteAlignment(claim, quote, external);
        relevance = alignment.relevance;
        lowRelevance = !alignment.aligned;
      } else {
        relevance = claimQuoteRelevance(claim, pointer.text.slice(0, 240));
        lowRelevance = relevance !== undefined
          && relevance < (external ? LOW_RELEVANCE_THRESHOLD * 0.5 : LOW_RELEVANCE_THRESHOLD);
      }
    }

    if (!quote) {
      if (lowRelevance && !options.keepLowRelevance) {
        rejected.push({
          passageId: id, quote: '', reason: `quote is not related to the claim (relevance ${relevance?.toFixed(3)})`,
        });
        continue;
      }
      accepted.push({
        passageId: id as number,
        pointer,
        quote: pointer.text.slice(0, 240),
        quoteExact: false,
        relevance,
        lowRelevance,
        stance,
        stanceNote,
      });
      continue;
    }
    if (!quoteMatches(quote, pointer.text)) {
      rejected.push({ passageId: id, quote, reason: 'quote does not appear in the source passage' });
      continue;
    }
    if (lowRelevance && !options.keepLowRelevance) {
      rejected.push({
        passageId: id, quote,
        reason: `quote is not related to the claim (${alignment?.reason ?? `relevance ${relevance?.toFixed(3)}`})`,
      });
      continue;
    }
    accepted.push({ passageId: id as number, pointer, quote, quoteExact: true, relevance, lowRelevance, stance, stanceNote });
  }

  return { accepted, rejected };
}

export interface RawParagraph {
  text?: string;
  evidence?: unknown;
}

export interface ValidatedParagraph {
  label: string;
  text: string;
  citations: ValidatedCitation[];
  markers: string;
}

export interface ParagraphValidation {
  paragraphs: ValidatedParagraph[];
  dropped: Array<{ text: string; reason: string }>;
  rejected: RejectedCitation[];
}

/**
 * Drop any paragraph without at least one verifiable citation.
 * Citation markers are regenerated server-side so the model cannot invent labels.
 */
export function validateParagraphs(raw: unknown, pointers: EvidencePointer[]): ParagraphValidation {
  const paragraphs: ValidatedParagraph[] = [];
  const dropped: Array<{ text: string; reason: string }> = [];
  const rejected: RejectedCitation[] = [];
  if (!Array.isArray(raw)) return { paragraphs, dropped, rejected: [{ passageId: null, quote: '', reason: 'paragraphs is not an array' }] };

  // Paper-style sequential numbering: the same passage keeps its number across
  // paragraphs, so the in-text marker maps one-to-one to the reference list.
  const markerByPassage = new Map<number, string>();
  let nextNumber = 1;

  raw.forEach((item, index) => {
    const paragraph = (item ?? {}) as RawParagraph;
    const text = typeof paragraph.text === 'string' ? paragraph.text.trim() : '';
    if (!text) {
      dropped.push({ text: '', reason: `paragraph ${index + 1} is empty` });
      return;
    }
    const validation = validateCitations(paragraph.evidence, pointers);
    rejected.push(...validation.rejected);
    if (validation.accepted.length === 0) {
      dropped.push({ text, reason: `paragraph ${index + 1} has no verifiable evidence` });
      return;
    }
    const label = `P${index + 1}`;
    const labels = validation.accepted.map((citation) => {
      const existing = markerByPassage.get(citation.pointer.passageId);
      if (existing) return existing;
      const marker = `[${nextNumber++}]`;
      markerByPassage.set(citation.pointer.passageId, marker);
      return marker;
    }).join('');
    paragraphs.push({
      label,
      text,
      citations: validation.accepted,
      markers: labels,
    });
  });

  return { paragraphs, dropped, rejected };
}

/**
 * Unique numbered citations across all paragraphs, in first-appearance order.
 * Kept as the single source for the reference list and the UI marker map so
 * an in-text [n] always resolves to the same entry at the end of the draft.
 */
export function numberedCitations(paragraphs: ValidatedParagraph[]): Array<{ marker: string; citation: ValidatedCitation }> {
  const seen = new Set<string>();
  const out: Array<{ marker: string; citation: ValidatedCitation }> = [];
  for (const paragraph of paragraphs) {
    const markers = paragraph.markers.match(/\[\d+\]/g) ?? [];
    paragraph.citations.forEach((citation, i) => {
      const marker = markers[i];
      if (!marker || seen.has(marker)) return;
      seen.add(marker);
      out.push({ marker, citation });
    });
  }
  return out;
}

export interface CardSuggestion {
  /** Short rewrite shown on the evidence card; never treated as verified fact. */
  text: string;
  source: '' | 'model' | 'rule';
  /** Exact manuscript substring the rewrite is meant to replace, markers removed. */
  target: string;
}

const SUGGESTION_MAX = 180;

function clip(value: string, max: number): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max)}…`;
}

/** Remove citation markers and fences so a suggestion cannot smuggle fake pointers. */
export function sanitizeSuggestion(value: unknown, claim: string): string {
  if (typeof value !== 'string') return '';
  let text = value.trim()
    .replace(/^```(?:json|text)?\s*/i, '')
    .replace(/```\s*$/, '')
    .replace(/\[E[^\]]*\]|\[\d+\]/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^\s*(?:建议|修改建议|改写建议|suggestion)\s*[:：]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || normalizeText(text) === normalizeText(claim)) return '';
  if (text.length < 4) return '';
  if (text.length > SUGGESTION_MAX) {
    text = text.slice(0, SUGGESTION_MAX).replace(/[，,；;：:]$/, '');
  }
  return text;
}

function ruleSuggestion(claim: string, verdict: string, quote: string): string {
  const subject = clip(claim, 56);
  const evidence = quote ? `“${clip(quote, 72)}”` : '';
  if (verdict === 'contradict') {
    return evidence
      ? `现有证据与「${subject}」不一致；建议改为：${evidence}`
      : `现有证据与「${subject}」不一致；建议暂不作定论，补充可回验证据。`;
  }
  if (verdict === 'qualify') {
    return evidence
      ? `建议收窄表述范围：${subject}；限定条件见${evidence}。`
      : `建议收窄表述范围，注明该论断仅在证据覆盖的条件下成立。`;
  }
  if (verdict === 'unclear') {
    return `证据不足，建议将「${subject}」标为待证，暂不写成定论。`;
  }
  return evidence
    ? `论断可保留；建议在「${subject}」后补注可回验证据${evidence}。`
    : `论断可保留；建议补注可回验证据片段后再定稿。`;
}

/**
 * Build a short rewrite for an evidence card. A model suggestion is preferred,
 * but only after sanitising; otherwise a deterministic rule-based note is used.
 * The card's claim is stripped of trailing citation markers to become the
 * exact replacement target in the manuscript.
 */
export function buildCardSuggestion(input: {
  claim: string;
  verdict: string;
  quote?: string;
  modelSuggestion?: unknown;
  /**
   * Verification cards set this to false: a generic rule-of-thumb rewrite ("建议
   * 收窄表述范围…") is not a useful answer to "how should THIS sentence read in
   * THIS manuscript". When the model has no concrete, context-aware rewrite, the
   * card simply shows no suggestion. Drafting helpers may keep the rule fallback.
   */
  allowRuleFallback?: boolean;
}): CardSuggestion {
  const target = input.claim.replace(/\s*(?:\[E[^\]]+\]|\[\d+\])+\s*$/, '').trim();
  const fromModel = sanitizeSuggestion(input.modelSuggestion, target);
  if (fromModel) return { text: clip(fromModel, SUGGESTION_MAX), source: 'model', target };
  if (input.allowRuleFallback === false) return { text: '', source: '', target };
  return { text: clip(ruleSuggestion(target, input.verdict, input.quote ?? ''), SUGGESTION_MAX), source: 'rule', target };
}

export function renderDraft(paragraphs: ValidatedParagraph[]): string {
  const body = paragraphs.map((p) => `${p.text}${p.markers}`).join('\n\n');
  if (!body) return '';
  const references = numberedCitations(paragraphs).map(({ marker, citation }) => {
    const location = citation.pointer.sourceKind === 'sag'
      ? `lines ${citation.pointer.lineStart}-${citation.pointer.lineEnd}`
      : citation.pointer.sourceKind === 'web'
        ? `联网核查 · ${citation.pointer.fetchedAt ?? '抓取时间未知'} · 需人工复核`
        : citation.pointer.sourceKind === 'mcp'
          ? '外部 MCP · 仅供比对 · 需人工复核'
          : `${citation.pointer.page > 1 ? `p.${citation.pointer.page} · ` : ''}offset ${citation.pointer.offsetStart}-${citation.pointer.offsetEnd}`;
    const name = sourceDisplayName(citation.pointer.path) || citation.pointer.path;
    return `${marker} ${name} · ${location} · “${citation.quote}”`;
  });
  return `${body}\n\n参考文献\n${references.join('\n')}`;
}

export interface ConflictInput {
  id: number;
  claim: string;
  verdict: string;
  quote?: string;
  path?: string;
  page?: number;
  lineStart?: number;
  lineEnd?: number;
  reviewStatus?: string;
  decisionId?: number | null;
}

export interface ConflictGroup {
  key: string;
  claim: string;
  verdicts: string[];
  counts: Record<string, number>;
  cards: ConflictInput[];
  severity: 'high' | 'medium';
  reason: string;
}

/**
 * Group cards by normalized claim and surface groups whose verdicts disagree.
 * A support/contradict split is high severity; any other disagreement is medium.
 */
/**
 * Longest claim still eligible for conflict detection, in characters.
 *
 * A conflict means "the same sentence was judged differently twice", which is only
 * meaningful for a sentence. Selecting a whole document (Ctrl+A, or a paragraph used
 * as a test fixture) produced a claim spanning every line of the draft; truncating to
 * 300 characters then grouped unrelated verifications under one key and reported 16
 * conflicts, none of them real. Anything longer is skipped rather than truncated,
 * because a truncated key matches different text that happens to share a prefix.
 */
export const CONFLICT_CLAIM_MAX = 200;

export function detectConflicts(cards: ConflictInput[], resolvedKeys?: Set<string>): ConflictGroup[] {
  const groups = new Map<string, ConflictInput[]>();
  for (const card of cards) {
    const normalized = normalizeText(card.claim);
    if (normalized.length > CONFLICT_CLAIM_MAX) continue;
    const key = normalized.slice(0, 300);
    if (!key) continue;
    const group = groups.get(key) ?? [];
    group.push(card);
    groups.set(key, group);
  }

  const conflicts: ConflictGroup[] = [];
  for (const [key, group] of groups) {
    if (resolvedKeys?.has(key)) continue;
    const counts: Record<string, number> = {};
    for (const card of group) counts[card.verdict] = (counts[card.verdict] ?? 0) + 1;
    const verdicts = Object.keys(counts);
    if (verdicts.length < 2) continue;
    const high = Boolean(counts.support && counts.contradict);
    conflicts.push({
      key,
      claim: group[0].claim,
      verdicts,
      counts,
      cards: group,
      severity: high ? 'high' : 'medium',
      reason: high
        ? '同一论断同时获得支持与矛盾判定，需人工复核'
        : '同一论断存在多种判定，建议复核证据范围',
    });
  }
  return conflicts.sort((a, b) => (a.severity === b.severity ? b.cards.length - a.cards.length : a.severity === 'high' ? -1 : 1));
}

const KEYWORD_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'have', 'has', 'our', 'their',
  '证据', '写作', '研究', '文献', '本文', '我们', '可以', '进行', '通过', '需要', '一个', '没有', '这些', '那些',
]);

/**
 * Function words / particles that carry no retrieval signal. In prose (especially
 * historical or classical-flavoured narrative) they sit between proper nouns, so
 * using them as boundaries surfaces the names that actually identify a claim:
 *   "司马昭亦念及钟会少时尝至于太学" -> 司马昭 / 钟会 / 太学
 * Without this, n-gram extraction emits cross-word fragments like "马昭亦念".
 */
const FUNCTION_WORD_PARTS = [
  // Modern regulatory / officialese. These are the boundaries that matter when a
  // claim is quoted from a statute: without them "商业银行应当按照资本管理办法计算
  // 资本充足率" is windowed into "业银行应 / 银行应当 / 行应当按", all of which
  // match any text containing 银行 and drag unrelated articles into the result set.
  '应当按照', '应当', '应该', '按照', '依据', '根据', '及其', '以及', '并应', '应',
  '不得', '可以', '必须', '需要', '予以', '加以', '进行', '对于', '关于', '其中',
  '属于', '作为', '成为', '实行', '开展', '提供', '实现', '确保', '符合', '满足',
  // Generic verbs that glue two terms together when stripped. They carry no
  // retrieval signal on their own and leave straddling fragments like "办法计算".
  '计算', '确定', '规定', '制定', '执行', '适用', '采取', '建立', '完善', '加强', '负责',
  '较上年', '比上年', '同比', '环比', '分为', '包括', '分别', '以及', '增长', '下降', '上升',
  '个百分点', '已', '将', '拟', '正', '逐步', '持续', '进一步', '同时', '此外', '因此',
  // Comparison and quantity words. Without these, "杠杆率不得低于百分之四" splits
  // only at 不得 and leaves "低于百分之四", which matches nothing — the statute says
  // 百分之四 nowhere, it says 4%. Keeping these as boundaries leaves 杠杆率 intact and
  // lets the coverage ranker find it.
  '不得低于', '不得高于', '不低于', '不高于', '低于', '高于', '超过', '达到', '保持',
  '百分之', '水平', '程度', '以上', '以下', '之间', '其中', '左右', '约', '较',
  // First-person references carry no retrieval signal and would match every page.
  '本行', '我行', '该行', '本集团', '本公司', '本机构',
  '念及', '少时', '尝至', '至于', '曾与', '望其', '以备', '日后', '共谋',
  '亦', '尝', '曾', '望', '以', '其', '之', '乎', '者', '也', '矣', '焉', '哉',
  '而', '且', '夫', '盖', '故', '乃', '遂', '即', '则', '于', '为', '所', '此',
  '彼', '以', '与', '及', '若', '如', '虽', '然', '但', '却', '又', '未',
  '皆', '咸', '悉', '方', '才', '刚', '已', '把', '被', '从', '向', '对', '将',
  '这', '那', '的', '了', '和', '在', '有', '等',
];
const BOUNDARY_RE = new RegExp(FUNCTION_WORD_PARTS.join('|'), 'g');

/** Split a long claim into independent sub-propositions at sentence-final punctuation. */
export function splitClaimClauses(text: string): string[] {
  return text.split(/[；;。！？!?]/g).map((s) => s.trim()).filter((s) => s.length >= 4);
}

/**
 * Proper-noun-first keyword extraction for complex/long sentences.
 *
 * Unlike extractKeywords (frequency-ranked n-grams, which buries a one-off name
 * inside a long clause and emits fragments such as "马昭亦念"), this treats
 * function words and punctuation as boundaries and keeps short CJK runs whole.
 * It is intentionally deterministic and local: no model call, no network.
 */
export function extractProperNouns(text: string, max = 8): string[] {
  const scores = new Map<string, number>();
  const add = (term: string, weight: number): void => {
    const value = term.trim();
    if (value.length < 2) return;
    if (!/[\u4e00-\u9fff]/.test(value) && value.length < 3) return;
    scores.set(value, (scores.get(value) ?? 0) + weight);
  };
  for (const clause of splitClaimClauses(text)) {
    const lower = clause.toLowerCase();
    for (const token of lower.match(/[a-z][a-z0-9-]{2,}/g) ?? []) add(token, 4);
    // 逗号/顿号/冒号 separate coordinated names (嵇康、山涛、阮籍).
    for (const block of clause.split(/[，,、：:]/g).filter(Boolean)) {
      const segments = block.replace(BOUNDARY_RE, ' ').split(/\s+/).filter(Boolean);
      for (const segment of segments) {
        for (const run of segment.match(/[\u4e00-\u9fff]+/g) ?? []) {
          if (run.length < 2) continue;
          if (run.length <= 4) {
            add(run, 5);
            continue;
          }
          // A long run often starts with a person/place name (董卓率兵进入洛阳)
          // or ends with one. Boost its leading/trailing 2-char windows so the
          // short proper noun outranks the spanning n-gram during de-duplication.
          add(run.slice(0, 2), 3);
          add(run.slice(-2), 3);
          for (const size of [4, 3, 2]) {
            for (let i = 0; i + size <= run.length; i += 1) {
              add(run.slice(i, i + size), size === 2 ? 1 : 1.5);
            }
          }
        }
      }
    }
  }
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  const selected: string[] = [];
  for (const [term] of ranked) {
    if (selected.some((current) => current.includes(term) || term.includes(current))) continue;
    selected.push(term);
    if (selected.length >= max) break;
  }
  return selected;
}

/** Deterministic keyword extraction for context-aware recall; no model call and no network. */
export function extractKeywords(text: string, max = 8): string[] {
  const cleaned = text.replace(/[#*`>\[\]{}()（）"'"'「」『』]/g, ' ');
  const counts = new Map<string, number>();
  const add = (term: string, weight: number): void => {
    const value = term.trim().toLowerCase();
    if (!value || KEYWORD_STOPWORDS.has(value)) return;
    counts.set(value, (counts.get(value) ?? 0) + weight);
  };

  for (const token of cleaned.match(/[A-Za-z][A-Za-z0-9-]{2,}/g) ?? []) add(token, 2);
  for (const run of cleaned.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    if (run.length <= 8) {
      add(run, 3);
      continue;
    }
    // Split on function words before windowing. A sliding window over a whole
    // Chinese sentence manufactures fragments that straddle word boundaries
    // ("业银行应", "行应当按"); OR-ing those into an FTS query matches anything
    // containing 银行, so an unrelated statute ranks alongside the real provision.
    // Function words are the free word boundaries Chinese gives us.
    // Re-attach a trailing single character to the phrase before it. Chinese terms
    // routinely end in one: 资本充足率, 杠杆率, 集中度, 净额, 加权数, 处置权 all split
    // to "…term…" + one char, and dropping that char loses the term entirely.
    const raw = run.split(BOUNDARY_RE).map((part) => part.trim()).filter(Boolean);
    const phrases: string[] = [];
    for (const part of raw) {
      if (part.length === 1 && phrases.length > 0 && phrases[phrases.length - 1].length >= 2) {
        // Re-attach a trailing single character, but keep the bare term too.
        //
        // Chinese terms routinely end in one character (资本充足率, 杠杆率), so the
        // character is often part of the term. It is not always: after 不得低于,
        // "百分之四" leaves a bare 四 that has nothing to do with 杠杆率, and gluing it
        // produced 杠杆率四 — a term that matches nothing. Emitting both lets the
        // coverage ranker pick whichever the passage actually contains.
        const previous = phrases[phrases.length - 1];
        if (!phrases.includes(previous + part)) phrases.push(previous + part);
      } else if (part.length >= 2) {
        phrases.push(part);
      }
    }
    for (const phrase of phrases) {
      // A phrase delimited by function words IS the term. Do not window it further:
      // these splits are exact ("商业银行 / 资本管理办法 / 资本充足率"), and windowing a
      // correct term only reintroduces fragments that then outrank the real one.
      add(phrase, 6);
    }
  }

  const ranked = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].length - b[0].length,
  );
  const selected: string[] = [];
  const covered = (term: string): boolean =>
    selected.some((current) => current.includes(term) || term.includes(current));
  for (const [term] of ranked) {
    if (covered(term)) continue;
    selected.push(term);
    if (selected.length >= max) break;
  }
  // A kept long phrase can shadow the shorter terms inside it, which are the ones a
  // corpus actually matches on. Decompose each long phrase into the maximal
  // substrings that start at a word boundary, and drop everything else.
  //
  // Windowed candidates like "理办法计" straddle two terms ("资本管理办法" + "计算"):
  // they are not wrong about being present, but they are not terms, and OR-ing them
  // into an FTS query makes any article containing 办法 rank as relevant.
  const kept: string[] = [];
  const push = (term: string): void => {
    if (term.length < 2 || KEYWORD_STOPWORDS.has(term)) return;
    if (kept.some((item) => item.includes(term) || term.includes(item))) return;
    kept.push(term);
  };
  for (const term of selected) {
    const parts = [...counts.keys()]
      .filter((other) => other !== term && term.includes(other) && other.length >= 3)
      .filter((other) => !KEYWORD_STOPWORDS.has(other))
      .sort((a, b) => b.length - a.length);
    if (parts.length === 0) { push(term); continue; }
    // Walk the phrase from the left, always taking the longest part that begins at
    // the current offset. Anything not produced by this walk is a fragment.
    let offset = 0;
    while (offset < term.length) {
      const matched = parts.find((part) => term.startsWith(part, offset));
      if (matched) {
        push(matched);
        offset += matched.length;
      } else {
        offset += 1;
      }
    }
  }
  return kept.slice(0, max);
}

/**
 * Static bilingual / synonym expansion table, inspired by the literature-search Skill
 * that rewrites "大语言模型" into "LLM / large language model". Purely local and
 * deterministic: no model call, no network. Keys are matched as substrings so a keyword
 * like "大语言模型合规" still expands via "大语言模型".
 */
export const QUERY_SYNONYMS: Array<{ match: RegExp; expand: string[] }> = [
  { match: /大语言模型|大模型|llm|large language model/i, expand: ['大语言模型', 'LLM', 'large language model'] },
  { match: /检索增强|rag|retrieval.augmented/i, expand: ['检索增强生成', 'RAG', 'retrieval augmented'] },
  { match: /知识库|knowledge base/i, expand: ['知识库', 'knowledge base'] },
  { match: /向量|embedding|向量化/i, expand: ['向量', 'embedding', '向量化'] },
  { match: /多跳|multi.hop|多跳检索/i, expand: ['多跳检索', 'multi-hop'] },
  { match: /证据|evidence/i, expand: ['证据', 'evidence'] },
  { match: /数字经济|数字经济|digital econom/i, expand: ['数字经济', 'digital economy'] },
  { match: /碳中和|carbon neutral/i, expand: ['碳中和', 'carbon neutrality'] },
  { match: /就业|employment|employ/i, expand: ['就业', 'employment'] },
  { match: /合规|compliance/i, expand: ['合规', 'compliance'] },
  { match: /金融|finance|financial/i, expand: ['金融', 'finance'] },
  { match: /风险|risk/i, expand: ['风险', 'risk'] },
  { match: /银行|bank/i, expand: ['银行', 'bank'] },
  { match: /核心期刊|北大核心|cssci|sci|ei/i, expand: ['核心期刊', '北大核心', 'CSSCI', 'SCI'] },
];

/** Expand extracted keywords with their bilingual / synonym equivalents. */
export function expandKeywords(keywords: string[], max = 12): string[] {
  const result: string[] = [];
  const push = (term: string): void => {
    const value = term.trim();
    if (value && !result.some((current) => current.toLowerCase() === value.toLowerCase())) {
      result.push(value);
    }
  };
  for (const keyword of keywords) {
    push(keyword);
    for (const rule of QUERY_SYNONYMS) {
      if (rule.match.test(keyword)) {
        for (const term of rule.expand) push(term);
      }
    }
  }
  return result.slice(0, max);
}

/**
 * SAG2 multi-hop bridge terms: every 3-character CJK window plus English words from a
 * passage. Unlike extractKeywords (which keeps only high-scoring n-grams and can bury a
 * one-off proper noun like 汉献帝 inside 废汉少帝), this favours recall so a shared name
 * or alias can link one passage to the next. Callers cap the number of terms per hop.
 */
export function bridgeTerms(text: string): string[] {
  const cleaned = text.replace(/[#*`>\[\]{}()（）"'"'「」『』，。、；：！？\s]/g, ' ');
  const terms = new Set<string>();
  for (const token of cleaned.match(/[A-Za-z][A-Za-z0-9-]{2,}/g) ?? []) terms.add(token.toLowerCase());
  for (const run of cleaned.match(/[\u4e00-\u9fff]{3,}/g) ?? []) {
    for (let i = 0; i + 3 <= run.length; i += 1) {
      const gram = run.slice(i, i + 3);
      if (!KEYWORD_STOPWORDS.has(gram)) terms.add(gram);
    }
  }
  return [...terms];
}

export interface BibliographyEntry {
  key: string;
  label: string;
  raw: string;
  authors?: string;
  year?: string;
  title?: string;
}

/** Parse the first References/Bibliography/Works Cited block into sidebar cards. */
export function parseBibliography(text: string): BibliographyEntry[] {
  const lines = text.split(/\r?\n/);
  const headingIndex = lines.findIndex((line) => /^(references|bibliography|works cited|参考文献|引用文献)\b\s*[:：]?\s*$/i.test(line.trim()));
  const candidates = headingIndex >= 0 ? lines.slice(headingIndex + 1) : lines;
  const entries: BibliographyEntry[] = [];

  const push = (key: string, raw: string, authors?: string, year?: string): void => {
    const cleaned = raw.trim().replace(/\s+/g, ' ');
    if (!cleaned) return;
    entries.push({
      key,
      label: String(entries.length + 1),
      raw: cleaned,
      authors: authors?.trim() || undefined,
      year: year || cleaned.match(/(?:19|20)\d{2}[a-z]?/)?.[0] || undefined,
      title: cleaned.slice(0, 180),
    });
  };

  for (const sourceLine of candidates) {
    const line = sourceLine.trim();
    if (!line) continue;
    if (headingIndex >= 0 && /^#{1,6}\s/.test(line)) break;

    const bibitem = line.match(/^\\bibitem\{([^}]+)\}\s*(.*)$/i);
    if (bibitem) {
      push(bibitem[1], bibitem[2]);
      continue;
    }
    const numbered = line.match(/^\[?(\d+)[\].)、]\s*(.+)$/);
    if (numbered) {
      push(numbered[1], numbered[2]);
      continue;
    }
    const authorYear = line.match(/^(.+?)\s*\((\d{4}[a-z]?)\)\s*(.+)$/);
    if (authorYear) {
      push(`R${entries.length + 1}`, `${authorYear[1]} (${authorYear[2]}) ${authorYear[3]}`, authorYear[1], authorYear[2]);
      continue;
    }
    if (headingIndex >= 0 && line.length >= 4) {
      push(`R${entries.length + 1}`, line);
    }
  }

  return entries;
}

