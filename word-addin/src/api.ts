import type {
  AskMessage, AskResponse, ConflictAction, ConflictGroup, ContinueResponse, CowriteResponse, DocumentVerifyResponse, DraftResponse,
  PolishResponse, ProofKind, ProofreadResponse, StatusResponse, TieredResult, VerifyResponse, WebSearchStatus,
} from './types';

const DEFAULT_BASE = 'http://127.0.0.1:5173';
const KEY = 'evidence-writer.apiBase';

export function getApiBase(): string {
  return localStorage.getItem(KEY) || DEFAULT_BASE;
}

export function setApiBase(value: string): void {
  localStorage.setItem(KEY, value.replace(/\/$/, ''));
}

export interface HealthResponse {
  ok: boolean;
  service?: string;
  version?: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  try {
    const response = await fetch(`${getApiBase()}${path}`, {
      ...init,
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
    const data = await response.json() as T & { ok?: boolean; error?: string };
    if (!response.ok || data.ok === false) {
      throw new Error(data.error || `服务返回 ${response.status}`);
    }
    return data;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error('请求超时，请确认 Evidence Writer 服务正在运行');
    }
    if (error instanceof TypeError) {
      throw new Error(`无法连接 ${getApiBase()}，请先运行 npm run web`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function checkHealth(): Promise<HealthResponse> {
  return request<HealthResponse>('/api/health');
}

export function getStatus(): Promise<StatusResponse> {
  return request<StatusResponse>('/api/status');
}

export interface VerifyOptions {
  includeWeb?: boolean;
  tiers?: string[];
  draftId?: number;
  docType?: string;
}

export function verifyClaim(claim: string, options: VerifyOptions = {}): Promise<VerifyResponse> {
  return request<VerifyResponse>('/api/verify', {
    method: 'POST',
    body: JSON.stringify({ claim, ...options }),
  });
}

/**
 * Verify the whole document, paragraph by paragraph.
 *
 * Separate from verifyClaim because the unit of work is the manuscript, not a
 * selection: the result carries a distribution and a problem list across paragraphs.
 */
export function verifyDocument(
  text: string,
  options: { tiers?: string[]; draftId?: number; maxParagraphs?: number } = {},
): Promise<DocumentVerifyResponse> {
  return request<DocumentVerifyResponse>('/api/verify-document', {
    method: 'POST',
    body: JSON.stringify({ text, ...options }),
  });
}

/**
 * Proofread the selection.
 *
 * Not a verification: there is no retrieval and no citation. The result is a
 * list of defects, each with the exact span and a replacement, which is why the
 * caller can apply one without asking the model again.
 */
export function proofreadText(
  text: string,
  options: { contextBefore?: string; contextAfter?: string; kinds?: ProofKind[]; includeWeb?: boolean; draftId?: number; docType?: string } = {},
): Promise<ProofreadResponse> {
  return request<ProofreadResponse>('/api/proofread', {
    method: 'POST',
    body: JSON.stringify({ text, ...options }),
  });
}

/** Proofread every paragraph of the manuscript in one call. */
export function proofreadDocument(
  text: string,
  options: { kinds?: ProofKind[]; maxParagraphs?: number; includeWeb?: boolean; draftId?: number; docType?: string } = {},
): Promise<ProofreadResponse> {
  return request<ProofreadResponse>('/api/proofread-document', {
    method: 'POST',
    body: JSON.stringify({ text, ...options }),
  });
}

/**
 * Conflicts for a draft's evidence set.
 *
 * Read-only: a group means the same claim was judged support and contradict at
 * different times, usually because the evidence was widened between runs. Resolving
 * requires a draftId, so a document not yet bound to a project can surface conflicts
 * but not rule on them.
 */
export function getConflicts(draftId?: number): Promise<{ conflicts: ConflictGroup[] }> {
  return request<{ conflicts: ConflictGroup[] }>(
    `/api/conflicts${draftId ? `?draftId=${draftId}` : ''}`,
  );
}

export function resolveConflict(options: {
  draftId: number;
  key: string;
  action: ConflictAction;
  note?: string;
}): Promise<{ ok: boolean; error?: string }> {
  return request<{ ok: boolean; error?: string }>('/api/conflicts/resolve', {
    method: 'POST',
    body: JSON.stringify(options),
  });
}

/** Local, model-free retrieval. Used when the selection changes so cards fill in immediately. */
export function searchTiered(query: string, options: { tiers?: string[]; limit?: number; draftId?: number } = {}): Promise<TieredResult> {
  const params = new URLSearchParams({ q: query, limit: String(options.limit ?? 8) });
  if (options.tiers?.length) params.set('tiers', options.tiers.join(','));
  if (options.draftId) params.set('draftId', String(options.draftId));
  return request<TieredResult>(`/api/search/tiered?${params.toString()}`);
}

export function polishText(text: string, options: { instruction?: string; draftId?: number; docType?: string } = {}): Promise<PolishResponse> {
  return request<PolishResponse>('/api/polish', {
    method: 'POST',
    body: JSON.stringify({ text, ...options }),
  });
}

export function continueText(contextBefore: string, contextAfter: string, options: { draftId?: number; docType?: string } = {}): Promise<ContinueResponse> {
  return request<ContinueResponse>('/api/continue', {
    method: 'POST',
    body: JSON.stringify({ contextBefore, contextAfter, ...options }),
  });
}

export interface CowriteOptions {
  instruction: string;
  selection: string;
  contextBefore?: string;
  contextAfter?: string;
  mode?: 'replace' | 'insert_after' | 'insert_before' | 'append';
  draftId?: number;
  docType?: string;
}

export function cowrite(options: CowriteOptions): Promise<CowriteResponse> {
  return request<CowriteResponse>('/api/cowrite', {
    method: 'POST',
    body: JSON.stringify(options),
  });
}

export function askQuestion(question: string, options: { selectionText?: string; messages?: AskMessage[]; draftId?: number; tiers?: string[]; includeWeb?: boolean; docType?: string } = {}): Promise<AskResponse> {
  return request<AskResponse>('/api/ask', {
    method: 'POST',
    body: JSON.stringify({ question, ...options }),
  });
}

export function generateDraft(topic: string, options: { instruction?: string; draftId?: number; docType?: string } = {}): Promise<DraftResponse> {
  return request<DraftResponse>('/api/draft', {
    method: 'POST',
    body: JSON.stringify({
      topic,
      instruction: options.instruction ?? '中文学术写作，简洁严谨，不超出所给证据',
      ...(options.draftId ? { draftId: options.draftId } : {}),
    }),
  });
}

export function getWebSearchStatus(): Promise<WebSearchStatus> {
  return request<WebSearchStatus>('/api/web-search');
}

export function testWebSearch(query: string): Promise<{ hits: Array<{ title: string; url: string; snippet: string }>; warning: string }> {
  return request('/api/web-search/test', {
    method: 'POST',
    body: JSON.stringify({ query, enabled: true }),
  });
}

export function setSuggestionStatus(cardId: number, status: 'accepted' | 'dismissed' | 'pending'): Promise<unknown> {
  return request(`/api/cards/${cardId}/suggestion`, {
    method: 'POST',
    body: JSON.stringify({ status }),
  });
}

export interface ProjectView {
  id: number;
  title: string;
  libraryId: number;
  libraryName: string;
  documentCount: number;
  passageCount: number;
  sourcePath: string;
}

export interface ResolveProjectResponse {
  ok: boolean;
  project: ProjectView | null;
  created: boolean;
  error?: string;
}

/**
 * Look up (or create) the project bound to the open document.
 *
 * `create: false` is a pure lookup: opening Word should never silently create
 * empty projects. Only an explicit "纳入项目库" press passes `create: true`.
 */
export function resolveProject(
  input: { sourcePath?: string; title?: string; create?: boolean },
): Promise<ResolveProjectResponse> {
  return request<ResolveProjectResponse>('/api/projects/resolve', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function detachProject(draftId: number): Promise<{ ok: boolean; project: ProjectView }> {
  return request('/api/projects/detach', {
    method: 'POST',
    body: JSON.stringify({ draftId }),
  });
}

/* ---- Document version snapshots ---------------------------------------- */

export type SnapshotOrigin = 'ai' | 'human' | 'pre-ai';

export interface DiffSegment {
  op: 'equal' | 'insert' | 'delete';
  text: string;
}

export interface DiffStats {
  added: number;
  removed: number;
}

export interface SnapshotMeta {
  id: number;
  hash: string;
  origin: SnapshotOrigin;
  reason: string;
  title: string;
  created_at: string;
  chars: number;
}

export interface TimelineChange {
  fromId: number;
  toId: number | null;
  by: 'ai' | 'human';
  reason: string;
  created_at: string;
  segments: DiffSegment[];
  stats: DiffStats;
}

export interface SnapshotTimeline {
  ok: boolean;
  changes: TimelineChange[];
  baselineId: number | null;
  snapshotCount: number;
}

export function recordSnapshot(input: {
  docKey: string;
  title?: string;
  content: string;
  origin: SnapshotOrigin;
  reason?: string;
  draftId?: number | null;
}): Promise<{ ok: boolean; recorded: boolean; snapshot: SnapshotMeta | null }> {
  return request('/api/snapshots', { method: 'POST', body: JSON.stringify(input) });
}

export function listSnapshots(docKey: string, limit = 80): Promise<{ ok: boolean; snapshots: SnapshotMeta[] }> {
  return request(`/api/snapshots?docKey=${encodeURIComponent(docKey)}&limit=${limit}`);
}

export function snapshotTimeline(docKey: string, currentText?: string): Promise<SnapshotTimeline> {
  return request('/api/snapshots/timeline', {
    method: 'POST',
    body: JSON.stringify({ docKey, ...(currentText != null ? { currentText } : {}) }),
  });
}

// ── Style memory (web-side) ─────────────────────────────────────────────────
// The add-in owns no style data. It only names a document type; the web service
// keeps the memory and injects the advisory brief into every writing tool.

export interface StyleMemoryEntry {
  id: number;
  doc_type: string;
  category: 'term' | 'banned' | 'sentence' | 'example';
  surface: string;
  value: string;
  source: 'manual' | 'draft' | 'diff';
  source_label: string;
  weight: number;
  created_at: string;
}

export interface StyleMemoriesResponse {
  ok: boolean;
  types: Array<{ doc_type: string; entries: number; updated_at: string }>;
  entries: StyleMemoryEntry[];
}

export function listStyleMemories(docType?: string): Promise<StyleMemoriesResponse> {
  const q = docType ? `?docType=${encodeURIComponent(docType)}` : '';
  return request(`/api/style-memories${q}`);
}

export function learnStyleFromDraft(
  docType: string,
  text: string,
  label = '',
): Promise<{ ok: boolean; learned: number; written: number; sample: StyleMemoryEntry[] }> {
  return request('/api/style-memories/learn', {
    method: 'POST',
    body: JSON.stringify({ docType, text, label }),
  });
}

export function learnStyleFromEdits(
  docType: string,
  changes: Array<{ by: string; segments: Array<{ op: string; text: string }> }>,
  label = '',
): Promise<{ ok: boolean; learned: number; written: number; sample: StyleMemoryEntry[] }> {
  return request('/api/style-memories/learn-edits', {
    method: 'POST',
    body: JSON.stringify({ docType, changes, label }),
  });
}

export function addStyleMemory(input: {
  docType: string;
  category: StyleMemoryEntry['category'];
  surface: string;
  value?: string;
  label?: string;
}): Promise<{ ok: boolean; entry: StyleMemoryEntry }> {
  return request('/api/style-memories', { method: 'POST', body: JSON.stringify(input) });
}

export function deleteStyleMemory(id: number): Promise<{ ok: boolean; deleted: boolean }> {
  return request(`/api/style-memories/${id}`, { method: 'DELETE' });
}

export function styleBrief(docType: string): Promise<{
  ok: boolean;
  docType: string;
  brief: { text: string; empty: boolean; terms: Array<{ from: string; to: string }>; banned: string[] };
}> {
  return request('/api/style-memories/brief', {
    method: 'POST',
    body: JSON.stringify({ docType }),
  });
}
