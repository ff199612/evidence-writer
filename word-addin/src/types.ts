export type Verdict = 'support' | 'contradict' | 'qualify' | 'unclear';
export type TierKey = 'project' | 'general' | 'mcp' | 'sag' | 'web';
export type EvidenceStrengthLevel = 'strong' | 'moderate' | 'weak' | 'invalid';

export interface EvidenceStrength {
  level: EvidenceStrengthLevel;
  label: string;
  reasons: string[];
}

export interface EvidenceCardView {
  id: number;
  passageId?: number;
  draftId: number | null;
  documentId: number | null;
  claim: string;
  verdict: Verdict;
  path: string;
  fileHash: string;
  offsetStart: number;
  offsetEnd: number;
  page: number;
  sourceKind?: 'local' | 'sag' | 'mcp' | 'web';
  selfReference?: boolean;
  sourceHeading?: string;
  epistemicStatus?: 'verified_fact' | 'working_hypothesis' | 'contested' | 'rejected';
  conditions?: string;
  tier?: TierKey;
  url?: string;
  libraryId?: number | null;
  libraryName?: string;
  lineStart?: number;
  lineEnd?: number;
  quote: string;
  quoteExact: boolean;
  /** Raw model self-report, audit only — never shown as a reliability score. */
  confidenceModel?: number;
  /** Objective strength derived from verifiable signals. */
  strength?: EvidenceStrength;
  confidence?: number;
  stale?: boolean;
  staleReason?: string;
  reviewStatus?: 'pending' | 'accepted' | 'superseded' | 'reviewed';
  decisionId?: number | null;
  suggestion?: string;
  suggestionSource?: '' | 'model' | 'rule';
  suggestionTarget?: string;
  suggestionStatus?: 'pending' | 'accepted' | 'dismissed';
  alsoSeenIn?: Array<{ name: string; path: string; locator?: string; seenAt?: string }>;
  relevance?: number;
  lowRelevance?: boolean;
  stanceNote?: string;
}

export interface CardSuggestion {
  text: string;
  source: '' | 'model' | 'rule';
  target: string;
}

export interface VerifyResponse {
  ok: boolean;
  error?: string;
  hint?: string;
  claim?: string;
  verdict?: Verdict;
  reason?: string;
  /** Conditions under which the verdict holds; surfaced so a "support" is not over-read. */
  conditions?: string;
  /** Trust marker computed server-side: fact vs. inference. */
  epistemicStatus?: string;
  confidence?: number;
  suggestion?: CardSuggestion;
  evidenceCards?: EvidenceCardView[];
  rejected?: unknown[];
  cache?: { hit: boolean };
  passagesConsidered?: Array<{ sourceKind?: string; path?: string; url?: string; selfReference?: boolean }>;
  /** How retrieval was performed. The web panel has shown this all along; without it
   *  a "0 cards" result is indistinguishable from "never searched", so the author
   *  cannot tell a genuine absence of evidence from a query that found nothing. */
  search?: {
    query: string;
    keywords: string[];
    hops?: number;
    rewritten?: string[];
    semanticHits?: number;
    externalGate?: { consulted: boolean; reason: string; independentLocal: number };
    mcp?: Array<{ name: string; hits: number; queries: number; merged?: number; error?: string }>;
  };
}

export interface SearchHit {
  source: 'local' | 'sag' | 'mcp' | 'web';
  tier?: TierKey;
  derived?: boolean;
  tierLabel?: string;
  libraryId?: number;
  libraryName?: string;
  mcpSourceId?: number;
  mcpSourceName?: string;
  url?: string;
  score?: number;
  passageId?: number;
  documentId?: number | null;
  title?: string;
  path: string;
  heading?: string;
  page?: number;
  lineStart?: number;
  lineEnd?: number;
  sourceKind?: 'local' | 'sag' | 'mcp' | 'web';
  text: string;
  rank?: number;
  warning?: string;
  /** Lexical overlap with the query, same measure the verifier uses. */
  relevance?: number;
}

export interface TieredResult {
  query: string;
  count: number;
  counts: Record<string, number>;
  tiers: Record<string, SearchHit[]>;
  derived?: { count: number; hits: SearchHit[]; note?: string };
  warnings: string[];
  citationNote?: string;
}

export interface PolishResponse {
  ok: boolean;
  error?: string;
  text?: string;
  evidenceCards?: EvidenceCardView[];
  markerMap?: Record<string, number>;
  warning?: string;
}

export interface ContinueResponse {
  ok: boolean;
  applied: boolean;
  error?: string;
  text?: string;
  markerMap?: Record<string, number>;
  evidenceCards?: EvidenceCardView[];
  warning?: string;
}

export interface CowriteResponse {
  ok: boolean;
  applied?: boolean;
  error?: string;
  text?: string;
  mode?: 'replace' | 'insert_after' | 'insert_before' | 'append';
  markerMap?: Record<string, number>;
  evidenceCards?: EvidenceCardView[];
  refusal?: string;
  warning?: string;
}

export interface AskResponse {
  ok: boolean;
  answer?: string;
  evidenceCards?: EvidenceCardView[];
  warning?: string;
  rejected?: unknown[];
  /** Optional advisory note comparing the answer's wording with the author's style memory. */
  styleNote?: string;
  styleDocType?: string;
}

export interface DraftResponse {
  ok: boolean;
  draftId?: number;
  content?: string;
  cards?: EvidenceCardView[];
  markerMap?: Record<string, number>;
  dropped?: unknown[];
  error?: string;
}

export interface AskMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface WebSearchStatus {
  ok: boolean;
  enabled: boolean;
  provider: string;
  apiKeySet: boolean;
  configuredInUi: boolean;
  timeoutMs: number;
  maxResults: number;
}

export interface StatusResponse {
  ok: boolean;
  model?: { available: boolean; message?: string };
  web?: { enabled: boolean };
  dataDir?: string;
}

/** One verified paragraph from `verify_document`. */
export interface DocumentParagraphResult {
  index: number;
  text: string;
  verdict: Verdict;
  epistemicStatus?: string;
  conditions?: string;
  reason?: string;
  selfReference?: boolean;
  evidenceCards: EvidenceCardView[];
  rejected?: unknown[];
  passagesConsidered?: number;
  skipped?: boolean;
}

export interface DocumentVerifyResponse {
  ok: boolean;
  error?: string;
  total?: number;
  distribution?: { support: number; contradict: number; qualify: number; unclear: number };
  paragraphs?: DocumentParagraphResult[];
  problemParagraphs?: Array<{ index: number; text: string; verdict: Verdict; reason: string }>;
  conflicts?: unknown[];
}

/** A group of cards about the same claim that carry incompatible verdicts. */
export interface ConflictGroup {
  key: string;
  claim: string;
  verdicts: string[];
  counts: Record<string, number>;
  cards: Array<{
    id: number;
    verdict: string;
    claim?: string;
    quote?: string;
    path?: string;
  }>;
  severity: 'high' | 'medium';
  reason: string;
}

export type ConflictAction =
  | 'accept_support' | 'accept_contradict' | 'accept_qualify' | 'keep_both' | 'dismiss';

/* ── Proofreading ─────────────────────────────────────────────────────────── */

/** Defect classes, mirroring PROOFREAD_KINDS on the server. */
export type ProofKind =
  | 'typo' | 'grammar' | 'punct' | 'wording' | 'number' | 'quote' | 'consistency'
  | 'filler' | 'redundancy' | 'style';

/** Kinds that are advisory, shown in a separate folded column. Style is advice about the author's habitual wording, not a defect. */
export const SOFT_PROOF_KINDS: ProofKind[] = ['filler', 'redundancy', 'style'];

export function isSoftProofKind(kind: ProofKind): boolean {
  return SOFT_PROOF_KINDS.includes(kind);
}

/** Paragraph-level advice. Read-only by design: there is no replacement span. */
export type StructureKind = 'reorder' | 'merge' | 'split' | 'move' | 'cut';

export interface StructureSuggestion {
  kind: StructureKind;
  severity: 'high' | 'medium' | 'low';
  anchor: string;
  suggestion: string;
  reason: string;
  paragraph: number;
  offset: number;
}

/**
 * One defect with its replacement.
 *
 * `original` is copied verbatim from the manuscript and `offset` locates it, so
 * applying `suggestion` in place is safe. An issue whose span could not be found
 * is never sent: replacing the wrong characters would corrupt the draft.
 */
export interface ProofIssue {
  kind: ProofKind;
  severity: 'high' | 'medium' | 'low';
  original: string;
  suggestion: string;
  reason: string;
  offset: number;
  paragraph: number;
}

export interface ProofreadResponse {
  ok: boolean;
  error?: string;
  issues?: ProofIssue[];
  /** Whole-document only. Advisory, never auto-applied. */
  structures?: StructureSuggestion[];
  /**
   * Formulation findings, kept separate from `issues` on purpose.
   *
   * An issue is a defect the proofreader is confident about, fixable in place.
   * A finding is a span whose wording only a source can settle, and it comes
   * with the source. Merging the two would let "未检索到权威来源" read as a defect,
   * which it is not.
   */
  formulations?: FormulationFinding[];
  formulationsChecked?: number;
  /** Set when web verification was off, so the UI can say so instead of implying "all clear". */
  formulationNote?: string;
  /** Issues the model produced that could not be anchored to the text. */
  dropped?: number;
  paragraphs?: number;
  scanned?: number;
}

/* ── Formulation check ────────────────────────────────────────────────────── */

export type FormulationKind = 'document_title' | 'meeting' | 'quotation' | 'term';

export type SourceGrade = 'official' | 'regulator' | 'media' | 'other';

/**
 * A span whose wording is settled by authoritative sources rather than by
 * grammar: a 文件名称, a 会议名称, a 领导人论断, or a professional term that may not
 * be standard usage.
 *
 * `contradicted` is true only when an official or regulator source uses a
 * different wording. Everything else is "worth a human look" — the check could
 * not settle it, which is not the same as saying it is wrong.
 */
export interface FormulationFinding {
  kind: FormulationKind;
  text: string;
  offset: number;
  corrected?: string;
  contradicted: boolean;
  reason: string;
  sources: Array<{ title: string; url: string; grade: SourceGrade; gradeLabel?: string }>;
}
