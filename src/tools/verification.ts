// Verification bookkeeping: cache keys, self-reference marking, epistemic
// classification and citation-marker extraction.

import { fileHash } from '../db.js';
import type { Verdict, EpistemicStatus } from '../db.js';
import { DEFAULT_TIER_ORDER } from '../retrieval.js';
import { type EvidencePointer, type ValidatedCitation } from '../evidence.js';
import { webConfig } from './context.js';
import type { ToolContext } from './context.js';

/**
 * Bump this whenever the verification prompt, citation guards or retrieval logic
 * change. It invalidates stored results so an algorithm upgrade is actually visible
 * instead of being masked by a cached verdict from the old code.
 */
/**
 * Bump this whenever the verification prompt, citation guards or retrieval logic
 * change. It invalidates stored results so an algorithm upgrade is actually visible
 * instead of being masked by a cached verdict from the old code.
 *
 * rrf-rerank-v4: the external tier now takes part in rank fusion, the coverage gate
 * counts only corroborating local rows, and MCP hits are scored/deduplicated.
 */
export const VERIFICATION_ALGO_VERSION = '2026-12-08-rrf-rerank-v4';

export function verificationCacheKey(
  tool: 'verify_claim' | 'verify_document',
  input: Record<string, unknown>,
  pointers: EvidencePointer[],
  ctx: ToolContext
): string {
  const modelFingerprint = fileHash(JSON.stringify({
    baseUrl: ctx.config.model.baseUrl,
    model: ctx.config.model.model,
    apiKey: ctx.config.model.apiKey,
  }));
  const passageFingerprint = pointers.map((pointer) => ({
    passageId: pointer.passageId,
    fileHash: pointer.fileHash,
    offsetStart: pointer.offsetStart,
    offsetEnd: pointer.offsetEnd,
    page: pointer.page,
    lineStart: pointer.lineStart,
    lineEnd: pointer.lineEnd,
    textHash: fileHash(pointer.text),
  }));
  return fileHash(JSON.stringify({
    tool,
    algoVersion: VERIFICATION_ALGO_VERSION,
    target: tool === 'verify_document' ? input.text : input.claim,
    scope: {
      draftId: input.draftId ?? null,
      tiers: input.tiers ?? null,
      tierOrder: ctx.config.retrieval?.tierOrder ?? DEFAULT_TIER_ORDER,
      libraryIds: input.libraryIds ?? null,
      includeSag: input.includeSag ?? null,
      includeWeb: input.includeWeb ?? null,
      webFingerprint: fileHash(JSON.stringify({
        enabled: webConfig(ctx).enabled,
        provider: webConfig(ctx).provider,
        apiKey: webConfig(ctx).apiKey,
      })),
      maxParagraphs: input.maxParagraphs ?? null,
    },
    passages: passageFingerprint,
    modelFingerprint,
  }));
}

export function readVerificationCache<T extends Record<string, unknown>>(ctx: ToolContext, key: string): T | null {
  const raw = ctx.store.getVerificationCache(key);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as T;
    const record = value as Record<string, unknown>;
    const refresh = (card: Record<string, unknown>): Record<string, unknown> | null => {
      const current = typeof card.id === 'number' ? ctx.store.getEvidenceCard(card.id) : undefined;
      if (!current) return null; // deleted since caching: a ghost card must not resurface
      return {
        ...card,
        reviewStatus: current.review_status,
        decisionId: current.decision_id,
        suggestionStatus: current.suggestion_status,
      };
    };
    if (Array.isArray(record.evidenceCards)) {
      record.evidenceCards = (record.evidenceCards as Array<Record<string, unknown>>)
        .map(refresh)
        .filter((card): card is Record<string, unknown> => Boolean(card));
    }
    if (Array.isArray(record.paragraphs)) {
      record.paragraphs = (record.paragraphs as Array<Record<string, unknown>>).map((paragraph) => ({
        ...paragraph,
        evidenceCards: Array.isArray(paragraph.evidenceCards)
          ? (paragraph.evidenceCards as Array<Record<string, unknown>>)
            .map(refresh)
            .filter((card): card is Record<string, unknown> => Boolean(card))
          : paragraph.evidenceCards,
      }));
    }
    return { ...record, cache: { hit: true } } as unknown as T;
  } catch {
    return null;
  }
}

export function saveVerificationCache(ctx: ToolContext, key: string, tool: string, value: Record<string, unknown>): void {
  try {
    ctx.store.setVerificationCache(key, tool, JSON.stringify(value));
  } catch {
    // Cache is an optimization; a full cache must never fail verification.
  }
}

/**
 * Mark passages that come from the draft's own imported source. Such evidence is
 * self-certification: it can restate the manuscript but cannot independently support it.
 */

/**
 * Mark passages that come from the draft's own imported source. Such evidence is
 * self-certification: it can restate the manuscript but cannot independently support it.
 */
export function markSelfReference(pointers: EvidencePointer[], draftId: number | undefined, ctx: ToolContext): boolean {
  if (!draftId) return false;
  const draft = ctx.store.getDraft(draftId);
  if (!draft?.source_path) return false;
  const path = draft.source_path.replace(/\\/g, '/').toLowerCase();
  let any = false;
  for (const pointer of pointers) {
    if (pointer.sourceKind !== 'local') continue;
    const samePath = pointer.path.replace(/\\/g, '/').toLowerCase() === path;
    const sameHash = Boolean(draft.source_hash && pointer.fileHash === draft.source_hash);
    if (samePath || sameHash) {
      pointer.selfReference = true;
      any = true;
    }
  }
  return any;
}

/**
 * Whether a pointer can independently corroborate a claim. Material that is the
 * claim's own source (self-reference), an OCR preview, a SAG snippet that merely
 * restates local notes, or a verification-bundle replay cannot count as independent
 * support. Used to decide whether to widen the ladder into the live web tier: a
 * ladder that stopped early on self-referential local hits must still consult the
 * web, otherwise the user sees only their own words echoed back as "evidence".
 */

/**
 * Whether a pointer can independently corroborate a claim. Material that is the
 * claim's own source (self-reference), an OCR preview, a SAG snippet that merely
 * restates local notes, or a verification-bundle replay cannot count as independent
 * support. Used to decide whether to widen the ladder into the live web tier: a
 * ladder that stopped early on self-referential local hits must still consult the
 * web, otherwise the user sees only their own words echoed back as "evidence".
 */
export function isIndependentEvidence(p: EvidencePointer): boolean {
  if (p.selfReference || p.previewOnly) return false;
  if (p.sourceKind === 'sag') return false;
  if (p.path.startsWith('bundle://')) return false;
  return true;
}

/** A support verdict built only from weak sources (own manuscript or OCR preview) must not count as green. */

/** A support verdict built only from weak sources (own manuscript or OCR preview) must not count as green. */
export function downgradeSelfReference(verdict: Verdict, accepted: ValidatedCitation[], reason: string): {
  verdict: Verdict; reason: string; selfReference: boolean;
} {
  if (accepted.length === 0) return { verdict, reason, selfReference: false };
  const self = accepted.every((citation) => citation.pointer.selfReference);
  const previewOnly = accepted.every((citation) => citation.pointer.previewOnly);
  if (!self && !previewOnly) return { verdict, reason, selfReference: false };
  const notes: string[] = [];
  if (self) notes.push('同源自证：证据来自当前稿件导入的原文，不能独立佐证该论断，需外部证据复核');
  if (previewOnly) notes.push('OCR 预览样本过短：仅可查看，不得作为可引用证据，需人工复核');
  return {
    verdict: verdict === 'support' ? 'qualify' : verdict,
    reason: `${reason}【${notes.join('；')}】`.trim(),
    selfReference: self,
  };
}

/** Offline metadata extraction from a bibliography entry; no network involved. */

/** Offline metadata extraction from a bibliography entry; no network involved. */
export function extractReferenceMetadata(raw: string): {
  doi?: string; journal?: string; volume?: string; issue?: string; pages?: string;
} {
  const doi = raw.match(/10\.\d{4,9}\/[^\s;，,）)]+/i)?.[0]?.replace(/[.,;]$/, '');
  const journal = raw.match(/《([^》]{2,80})》/)?.[1];
  const volumeIssue = raw.match(/(?:第\s*)?(\d{1,3})\s*卷\s*(?:第\s*)?(\d{1,2})\s*期/)
    ?? raw.match(/(\d{1,3})\s*[（(]\s*(\d{1,2})\s*[）)]/);
  const pages = raw.match(/(?:pp?\.?|页码?|：|:)\s*(\d+)\s*[-–—]\s*(\d+)/i)?.[0]
    ?? raw.match(/\b(\d{2,4})\s*[-–—]\s*(\d{2,4})\b/)?.[0];
  return {
    doi,
    journal,
    volume: volumeIssue?.[1],
    issue: volumeIssue?.[2],
    pages: pages?.replace(/^(?:pp?\.?|页码?|：|:)\s*/i, '').trim(),
  };
}

export interface CitationMarker {
  raw: string;
  key: string;
  kind: 'numeric' | 'citeKey' | 'authorYear';
  author?: string;
  year?: string;
}

/** Best-effort in-text citation markers; heuristic by design and always surfaced for review. */

/** Best-effort in-text citation markers; heuristic by design and always surfaced for review. */
export function extractCitationMarkers(body: string): CitationMarker[] {
  const markers: CitationMarker[] = [];
  const seen = new Set<string>();
  const pattern = /\\cite\{([^}]+)\}|\[(R?\d+)\]|[（(]([^（）()"',，]{2,30})\s*[,，]\s*((?:19|20)\d{2}[a-z]?)\s*[）)]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const marker: CitationMarker = match[1]
      ? { raw: match[0], key: match[1], kind: 'citeKey' }
      : match[2]
        ? { raw: match[0], key: match[2], kind: 'numeric' }
        : { raw: match[0], key: `${match[3]}-${match[4]}`, kind: 'authorYear', author: match[3].trim(), year: match[4] };
    if (seen.has(marker.key)) continue;
    seen.add(marker.key);
    markers.push(marker);
  }
  return markers;
}

/**
 * Verdict measures how strongly a passage supports a claim; epistemic status decides
 * whether the claim may be treated as fact. Model output alone is never a fact.
 * A verified fact additionally requires an independent, first-hand local passage.
 */

/**
 * Verdict measures how strongly a passage supports a claim; epistemic status decides
 * whether the claim may be treated as fact. Model output alone is never a fact.
 * A verified fact additionally requires an independent, first-hand local passage.
 */
export function classifyEpistemicStatus(
  verdict: Verdict,
  accepted: ValidatedCitation[],
  rejected: Array<{ reason: string }>,
  contested = false
): EpistemicStatus {
  if (contested) return 'contested';
  const independent = accepted.filter((citation) => !citation.pointer.selfReference
    && !citation.pointer.previewOnly && !citation.lowRelevance);
  if (verdict === 'contradict') return 'rejected';
  if (accepted.length === 0 && rejected.length > 0) return 'rejected';
  if (verdict === 'support' && independent.length > 0) {
    return independent.some((citation) => citation.pointer.sourceKind === 'local')
      ? 'verified_fact'
      : 'working_hypothesis';
  }
  return 'working_hypothesis';
}

/** Applicability boundary / open evidence needs, drawn from the model plus deterministic rules. */

/** Applicability boundary / open evidence needs, drawn from the model plus deterministic rules. */
export function extractConditions(raw: unknown, verdict: Verdict, selfReference: boolean): string {
  const parts: string[] = [];
  if (typeof raw === 'string' && raw.trim()) parts.push(raw.trim().slice(0, 300));
  if (verdict === 'qualify') parts.push('证据仅部分支持，适用边界需人工确认');
  if (verdict === 'unclear') parts.push('证据不足，暂不得作为结论引用');
  if (selfReference) parts.push('需补充独立于本稿件的外部证据');
  return parts.join('；').slice(0, 500);
}

/**
 * Model context window as a character budget.
 *
 * The block used to be unbounded: 12 pointers × 3500 characters ≈ 40k characters,
 * which overflows an 8k/16k local model and comes back as a hard 400 that cannot be
 * retried. Budget is derived from the configured model when it is recognisable, and
 * allocated across passages so ranking (the order pointers arrive in) decides what
 * survives rather than the accidental shape of the corpus.
 */
