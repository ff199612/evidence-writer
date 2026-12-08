/**
 * Cross-encoder reranking — the single biggest precision lever after recall.
 *
 * Bi-encoder embeddings (see embedding.ts) score query and passage independently,
 * so a 500-character passage about the right topic can outrank the one sentence
 * that actually answers the claim. A cross-encoder reads the pair together and
 * scores relevance directly; running it over the fused candidate pool fixes the
 * ordering before the model ever sees the evidence.
 *
 * Two providers, both optional and both failure-isolated:
 * - remote: a TEI-compatible `POST /rerank` service (query + texts → scored indexes)
 * - local:  transformers.js cross-encoder (bge-reranker) inside this process
 *
 * SAFETY CONTRACT: reranking only reorders candidates that retrieval already
 * found. It never invents evidence, never changes a quote, and any failure
 * returns the original order unchanged.
 */
import { join } from 'node:path';
import type { AppConfig } from './config.js';
import { DEFAULT_HF_ENDPOINT } from './embedding.js';

export const DEFAULT_RERANK_MODEL = 'Xenova/bge-reranker-base';
/** Bound per-candidate text so a huge chunk cannot blow up cross-encoder cost. */
const MAX_RERANK_CHARS = 1200;
const REMOTE_TIMEOUT_MS = 60_000;

export interface RerankCandidate {
  id: number;
  text: string;
}

export interface RerankOutcome {
  /** Candidate ids, best first, capped at `limit`. */
  ids: number[];
  applied: boolean;
  provider: 'remote' | 'local' | 'none';
  message?: string;
}

type PairClassifier = (
  input: Array<{ text: string; text_pair: string }>,
  options?: Record<string, unknown>,
) => Promise<unknown>;

let rerankPromise: Promise<PairClassifier> | undefined;
let loadedRerankId = '';

function modelPath(config: AppConfig): string {
  return join(config.dataDir, 'models');
}

async function getLocalReranker(config: AppConfig): Promise<PairClassifier> {
  const modelId = config.semantic?.rerank?.model?.trim() || DEFAULT_RERANK_MODEL;
  if (rerankPromise && loadedRerankId === modelId) return rerankPromise;
  loadedRerankId = modelId;
  rerankPromise = (async () => {
    const endpoint = process.env.HF_ENDPOINT?.trim() || DEFAULT_HF_ENDPOINT;
    process.env.HF_ENDPOINT = endpoint;
    const { pipeline, env } = await import('@huggingface/transformers');
    env.remoteHost = endpoint;
    env.localModelPath = modelPath(config);
    env.cacheDir = modelPath(config);
    env.allowRemoteModels = true;
    env.allowLocalModels = true;
    const pipe = await pipeline('text-classification', modelId, { dtype: 'q8' });
    return pipe as unknown as PairClassifier;
  })();
  try {
    return await rerankPromise;
  } catch (error) {
    rerankPromise = undefined;
    loadedRerankId = '';
    throw error;
  }
}

/** Pull a scalar relevance score out of the several shapes pipelines return. */
function scoreFrom(raw: unknown): number | undefined {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first === 'number') return first;
  if (first && typeof first === 'object') {
    const record = first as Record<string, unknown>;
    if (typeof record.score === 'number') return record.score;
  }
  return undefined;
}

async function rerankRemote(
  query: string,
  candidates: RerankCandidate[],
  config: AppConfig,
  limit: number,
): Promise<number[]> {
  const rerank = config.semantic?.rerank;
  const baseUrl = rerank?.baseUrl?.trim();
  if (!baseUrl) throw new Error('rerank baseUrl not configured');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (rerank?.apiKey?.trim()) headers.Authorization = `Bearer ${rerank.apiKey.trim()}`;
  const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/rerank`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      query,
      texts: candidates.map((candidate) => candidate.text.slice(0, MAX_RERANK_CHARS)),
      top_n: limit,
      model: rerank?.remoteModel?.trim() || undefined,
    }),
    signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`rerank HTTP ${response.status}`);
  const payload = await response.json() as unknown;
  const rows = Array.isArray(payload)
    ? payload
    : (payload && typeof payload === 'object' && Array.isArray((payload as { results?: unknown }).results)
        ? (payload as { results: unknown[] }).results
        : []);
  const scored: Array<{ id: number; score: number }> = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    const index = typeof record.index === 'number' ? record.index : -1;
    const score = typeof record.score === 'number'
      ? record.score
      : (typeof record.relevance_score === 'number' ? record.relevance_score : undefined);
    if (index < 0 || index >= candidates.length || score === undefined) continue;
    scored.push({ id: candidates[index].id, score });
  }
  if (scored.length === 0) throw new Error('rerank returned no usable rows');
  return scored.sort((a, b) => b.score - a.score).map((item) => item.id);
}

async function rerankLocal(
  query: string,
  candidates: RerankCandidate[],
  config: AppConfig,
): Promise<number[]> {
  const classify = await getLocalReranker(config);
  const pairs = candidates.map((candidate) => ({
    text: query.slice(0, MAX_RERANK_CHARS),
    text_pair: candidate.text.slice(0, MAX_RERANK_CHARS),
  }));
  const raw = await classify(pairs);
  const rows = Array.isArray(raw) ? raw : [raw];
  if (rows.length !== candidates.length) throw new Error('rerank output length mismatch');
  const scored = candidates.map((candidate, index) => {
    const score = scoreFrom(rows[index]);
    if (score === undefined) throw new Error('rerank output had no score');
    return { id: candidate.id, score };
  });
  return scored.sort((a, b) => b.score - a.score).map((item) => item.id);
}

/**
 * Reorder fused candidates by cross-encoder relevance. Never throws: on any
 * failure the caller gets the original order and `applied: false`.
 */
export async function rerankCandidates(
  query: string,
  candidates: RerankCandidate[],
  config: AppConfig,
  limit: number,
): Promise<RerankOutcome> {
  const fallback: RerankOutcome = {
    ids: candidates.slice(0, limit).map((candidate) => candidate.id),
    applied: false,
    provider: 'none',
  };
  const rerank = config.semantic?.rerank;
  if (rerank?.enabled !== true || candidates.length <= 1) return fallback;

  const provider = rerank.provider === 'remote' && rerank.baseUrl?.trim() ? 'remote' : 'local';
  try {
    const ordered = provider === 'remote'
      ? await rerankRemote(query, candidates, config, limit)
      : await rerankLocal(query, candidates, config);
    const ids = ordered.slice(0, limit);
    // Keep any candidate the service dropped so recall never shrinks silently.
    for (const candidate of candidates) {
      if (ids.length >= limit) break;
      if (!ids.includes(candidate.id)) ids.push(candidate.id);
    }
    return { ids, applied: true, provider };
  } catch (error) {
    return { ...fallback, message: String(error) };
  }
}

/** Human-readable rerank status for the settings UI. */
export function rerankStatus(config: AppConfig): {
  enabled: boolean;
  provider: 'remote' | 'local';
  model: string;
  baseUrl: string;
  loaded: boolean;
  message: string;
} {
  const rerank = config.semantic?.rerank;
  const provider = rerank?.provider === 'remote' && rerank.baseUrl?.trim() ? 'remote' : 'local';
  const model = provider === 'remote'
    ? (rerank?.remoteModel?.trim() || '(service default)')
    : (rerank?.model?.trim() || DEFAULT_RERANK_MODEL);
  const enabled = rerank?.enabled === true;
  return {
    enabled,
    provider,
    model,
    baseUrl: rerank?.baseUrl?.trim() ?? '',
    loaded: provider === 'local' && Boolean(rerankPromise),
    message: !enabled
      ? '重排未启用'
      : provider === 'remote'
        ? `重排走远端服务 ${rerank?.baseUrl?.trim()}`
        : (rerankPromise ? '重排已启用，模型已加载' : '重排已启用，模型将在首次使用时加载'),
  };
}
