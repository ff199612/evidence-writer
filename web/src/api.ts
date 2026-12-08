export type LibraryScope = 'project' | 'general' | 'mcp';

export interface LibraryView {
  id: number;
  name: string;
  description?: string;
  scope: LibraryScope;
  derived?: number | boolean;
  draftId: number | null;
  documentCount?: number;
  passageCount?: number;
}

export interface McpSourceView {
  id: number;
  name: string;
  transport: 'stdio' | 'http';
  command: string;
  args: string[];
  url: string;
  headers: Record<string, string>;
  toolName: string;
  defaultArgs?: Record<string, unknown>;
  /** Folders/collections this source may search; empty = whole corpus. */
  paths?: string[];
  /** Fusion weight; 1 is neutral. */
  weight?: number;
  /** Query shapes sent per retrieval (1..3). */
  maxQueries?: number;
  /** Relevance floor; snippets scoring lower are dropped. */
  minCoverage?: number;
  /** Last capability probe read from the tool's own inputSchema. */
  capabilities?: {
    toolName?: string;
    queryArg?: string;
    limitArg?: string;
    scopeArg?: string;
    origin?: 'schema' | 'fallback';
    probedAt?: string;
  } | null;
  enabled: boolean;
  description: string;
}

/** Per-source call counts and latency, from the live process. */
export interface McpSourceHealth {
  sourceId: number;
  name: string;
  calls: number;
  errors: number;
  empty: number;
  filtered: number;
  hits: number;
  lastMs: number;
  p50Ms: number;
  p95Ms: number;
  lastError: string;
  lastAt: string;
  /** Daily rollup persisted in SQLite; survives restarts. */
  trend?: Array<{
    day: string; calls: number; errors: number; empty: number; filtered: number;
    hits: number; avgMs: number; maxMs: number; lastError: string;
  }>;
}

export type TierKey = 'project' | 'general' | 'mcp' | 'sag' | 'web';

/** Tiers the user can toggle for recall/verification. MCP and web are external, lower confidence. */
export type EvidenceTier = 'project' | 'general' | 'mcp' | 'sag' | 'web';

export interface WebSearchConfigView {
  enabled: boolean;
  provider: 'auto' | 'zhihu' | 'baidu' | 'bing' | 'duckduckgo' | 'tavily' | 'serper' | 'brave';
  apiKeySet: boolean;
  configuredInUi: boolean;
  timeoutMs: number;
  maxResults: number;
}

export interface TieredResult {
  query: string;
  count: number;
  counts: Record<TierKey, number> & { derived?: number };
  tiers: Record<TierKey, SearchHit[]>;
  /** Replayed bundle copies, listed separately so they are never mistaken for independent evidence. */
  derived?: { count: number; hits: SearchHit[]; note?: string };
  warnings: string[];
  citationNote?: string;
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
  fileHash?: string;
  offsetStart?: number;
  offsetEnd?: number;
  heading?: string;
  page?: number;
  startLine?: number;
  endLine?: number;
  lineStart?: number;
  lineEnd?: number;
  sourceKind?: 'local' | 'sag' | 'mcp' | 'web';
  fetchedAt?: string;
  text: string;
  rank?: number;
  warning?: string;
}

export type Verdict = 'support' | 'contradict' | 'qualify' | 'unclear';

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
  /** Raw model self-report, kept for audit only — not a reliability score. */
  confidenceModel?: number;
  /** Objective, auditable evidence strength derived from verifiable signals. */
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
  /** Other external sources that returned the same passage (corroboration). */
  alsoSeenIn?: Array<{ name: string; path: string; locator?: string; seenAt?: string }>;
  /** Lexical relevance to the claim (0..1); cards are ordered strongest first. */
  relevance?: number;
  /** Located verbatim but weak wording overlap — shown last for the author to judge. */
  lowRelevance?: boolean;
  /** This passage's own position on the claim (卡片自身立场，可与整句结论不同). */
  stanceNote?: string;
}

/** One-click adoption request passed from a card to the editor. */
export interface CardAdoptionRequest {
  cardId: number;
  target: string;
  replacement: string;
  token: number;
}

export type ConflictAction = 'accept_support' | 'accept_contradict' | 'accept_qualify' | 'keep_both' | 'dismiss';

export interface ConflictDecision {
  id: number;
  draft_id: number;
  claim_key: string;
  claim: string;
  action: ConflictAction;
  note: string;
  card_ids: string;
  created_at: string;
  updated_at: string;
}

export interface ConflictGroup {
  key: string;
  claim: string;
  verdicts: string[];
  counts: Record<string, number>;
  cards: Array<{
    id: number; verdict: string; claim?: string; quote?: string; path?: string;
    page?: number; lineStart?: number; lineEnd?: number;
    reviewStatus?: string; decisionId?: number | null;
  }>;
  severity: 'high' | 'medium';
  reason: string;
}

export interface BatchProblem {
  index: number;
  text: string;
  verdict: Verdict;
  reason: string;
}

export interface BatchResult {
  ok: boolean;
  total: number;
  distribution: Record<Verdict, number>;
  paragraphs: Array<{
    index: number;
    text: string;
    verdict: Verdict;
    reason: string;
    confidence?: number;
    evidenceCards: EvidenceCardView[];
    rejected: unknown[];
    skipped: boolean;
  }>;
  problemParagraphs: BatchProblem[];
  conflicts: ConflictGroup[];
  error?: string;
}

export interface Draft {
  id: number;
  title: string;
  content: string;
  updated_at: string;
}

/** Editable project document plus its bound project-scoped evidence library. */
export interface ProjectView extends Draft {
  libraryId: number;
  libraryName: string;
  documentCount: number;
  passageCount: number;
  cardCount: number;
  verifiedCount: number;
  contentLength: number;
  exportedAt: string;
}

export interface Status {
  dataDir: string;
  model: {
    available: boolean;
    message: string;
    endpoint: string;
    model: string;
    apiKeySet: boolean;
    configuredInUi: boolean;
  };
  modelProbe: { ok: boolean; models: string[]; message: string } | null;
  sag: { available: boolean; message: string };
  pdf: { available: boolean; message: string };
  web?: WebSearchConfigView;
  retrieval?: { tierOrder: RetrievalTier[]; configuredInUi: boolean };
  semantic?: {
    enabled: boolean;
    model: string;
    configuredInUi: boolean;
    loaded: boolean;
    modelPath: string;
    endpoint: string;
    message: string;
    dim: number;
    stats?: { indexed: number; total: number };
  };
  exportLayout?: { layout: ExportLayoutView; configuredInUi: boolean };
}

export interface ExportLayoutView {
  preset: 'gov' | 'standard' | 'custom';
  titleFont: string;
  titleSize: number;
  bodyFont: string;
  bodySize: number;
  lineSpacing: number;
  firstLineIndent: number;
  marginTop: number;
  marginBottom: number;
  marginLeft: number;
  marginRight: number;
  pageSize: 'A4' | 'Letter';
}

export type RetrievalTier = 'project' | 'general' | 'mcp' | 'web';

export interface AskMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface BibliographyEntry {
  key: string;
  label: string;
  raw: string;
  authors?: string;
  year?: string;
  title?: string;
}

export interface UsageBucket {
  name: string;
  calls: number;
  totalTokens: number;
}

export interface CacheStats {
  entries: number;
  hits: number;
  byTool: Array<{ tool: string; entries: number; hits: number }>;
}

export interface UsageData {
  ok: boolean;
  account: {
    mode: string;
    plan: string;
    deviceBound: boolean;
    billing: string;
    quota: number;
    since: string;
    remaining: number | null;
  };
  summary: {
    calls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    byTool: UsageBucket[];
    byModel: UsageBucket[];
  };
}

export interface Suggestion {
  text: string;
  evidenceBacked: boolean;
  warning?: string;
}

export interface EditorInsertion {
  html: string;
  mode: 'insert' | 'replace';
  from?: number;
  to?: number;
  token: number;
}

export interface EditorRange {
  from: number;
  to: number;
}

export type CowriteMode = 'replace' | 'insert_after' | 'insert_before' | 'append';
export type EpistemicStatus = 'verified_fact' | 'working_hypothesis' | 'contested' | 'rejected';

export interface CowriteRequest {
  instruction: string;
  selection?: string;
  contextBefore?: string;
  contextAfter?: string;
  mode: CowriteMode;
  draftId?: number;
  tiers?: TierKey[];
  libraryIds?: number[];
  includeSag?: boolean;
  includeWeb?: boolean;
}

export interface CowriteResult {
  ok: boolean;
  applied?: boolean;
  error?: string;
  text?: string;
  mode?: CowriteMode;
  verdict?: Verdict;
  epistemicStatus?: EpistemicStatus;
  conditions?: string;
  note?: string;
  warning?: string;
  evidenceCards?: EvidenceCardView[];
  rejected?: Array<Record<string, unknown>>;
  auditId?: number;
  selfReference?: boolean;
  model?: Record<string, unknown>;
}

export interface CowriteLogView {
  id: number;
  draft_id: number | null;
  instruction: string;
  mode: string;
  selection: string;
  result: string;
  epistemic_status: EpistemicStatus;
  verdict: Verdict;
  evidence_count: number;
  model: string;
  warning: string;
  created_at: string;
}

/**
 * Default request budget. Verification and indexing can legitimately take a minute or
 * two on a large corpus; without any ceiling a hung model or MCP source leaves the UI
 * spinning forever with no way to retry.
 */
export const REQUEST_TIMEOUT_MS = 180_000;

/**
 * A failed request that kept its status code.
 *
 * Callers used to get a bare `Error` and could only match on the message text,
 * which meant a "this needs your confirmation" response (409) was indistinguishable
 * from "the server is down" (500) without string sniffing.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly payload: Record<string, unknown>;

  constructor(status: number, message: string, payload: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = String(payload.code ?? '');
    this.payload = payload;
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const timeout = init?.signal ? undefined : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(path, {
    ...init,
    signal: init?.signal ?? timeout,
    headers: init?.body ? { 'Content-Type': 'application/json', ...(init.headers ?? {}) } : init?.headers,
  });
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok || (payload.ok === false && payload.error)) {
    throw new ApiError(
      response.status,
      String(payload.error ?? `HTTP ${response.status}`),
      payload
    );
  }
  return payload as T;
}

export function post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return api<T>(path, { method: 'POST', body: JSON.stringify(body), signal });
}

export function put<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return api<T>(path, { method: 'PUT', body: JSON.stringify(body), signal });
}

export function patch<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
}

export function del<T>(path: string): Promise<T> {
  return api<T>(path, { method: 'DELETE' });
}

export async function download(path: string, body: unknown, filename: string): Promise<void> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? `HTTP ${response.status}`);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/** Download and return selected response headers (used for export mode reports). */
export async function downloadWithMeta(
  path: string,
  body: unknown,
  filename: string,
  headerNames: string[] = [],
): Promise<Record<string, string>> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? `HTTP ${response.status}`);
  }
  const meta: Record<string, string> = {};
  for (const name of headerNames) {
    const value = response.headers.get(name);
    if (value) meta[name] = value;
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
  return meta;
}
