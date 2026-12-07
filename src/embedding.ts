/**
 * Local semantic embeddings — no cloud, no claim text leaves the machine.
 *
 * Uses transformers.js with a quantized Chinese embedding model. The model is
 * downloaded ONCE from a mirror (HuggingFace proper is unreachable from some
 * networks) and cached under the data directory, then runs entirely offline.
 *
 * This module is deliberately lazy: importing it has zero cost, and the model
 * is loaded only when semantic retrieval is explicitly enabled and used.
 */
import { join } from 'node:path';
import type { AppConfig } from './config.js';
import type { Store } from './db.js';

export const DEFAULT_EMBED_MODEL = 'Xenova/bge-small-zh-v1.5';
/** China mirror; users can override via HF_ENDPOINT env var. */
export const DEFAULT_HF_ENDPOINT = 'https://hf-mirror.com';

type FeatureExtractor = (text: string, options: { pooling: 'mean'; normalize: boolean }) => Promise<{ data: Float32Array | number[] }>;

export interface EmbeddingStatus {
  enabled: boolean;
  model: string;
  loaded: boolean;
  modelPath: string;
  endpoint: string;
  message: string;
}

let extractorPromise: Promise<FeatureExtractor> | undefined;
let loadedModelId = '';

function modelPath(config: AppConfig): string {
  return join(config.dataDir, 'models');
}

/** Cosine similarity for two normalized vectors. Clamps to [-1, 1]. */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return Math.max(-1, Math.min(1, dot / denom));
}

/** Resolve the feature-extraction pipeline, loading the model at most once. */
async function getExtractor(config: AppConfig): Promise<FeatureExtractor> {
  const modelId = config.semantic?.model?.trim() || DEFAULT_EMBED_MODEL;
  if (extractorPromise && loadedModelId === modelId) return extractorPromise;
  loadedModelId = modelId;

  extractorPromise = (async () => {
    // The transformers.js hub reads these at load time. Set before importing.
    const endpoint = process.env.HF_ENDPOINT?.trim() || DEFAULT_HF_ENDPOINT;
    process.env.HF_ENDPOINT = endpoint;
    const { pipeline, env } = await import('@huggingface/transformers');
    env.remoteHost = endpoint;
    env.localModelPath = modelPath(config);
    // Persist the downloaded model under the data dir, not node_modules/.cache,
    // so `npm install` cannot wipe it and the setup stays fully local.
    env.cacheDir = modelPath(config);
    env.allowRemoteModels = true;
    env.allowLocalModels = true;
    const pipe = await pipeline('feature-extraction', modelId, { dtype: 'q8' }) as unknown as FeatureExtractor;
    return pipe;
  })();

  try {
    return await extractorPromise;
  } catch (error) {
    // Allow a later retry after a transient network failure.
    extractorPromise = undefined;
    loadedModelId = '';
    throw error;
  }
}

/** Embed a single text into a normalized vector. */
export async function embedText(text: string, config: AppConfig): Promise<number[]> {
  const extractor = await getExtractor(config);
  const out = await extractor(text, { pooling: 'mean', normalize: true });
  return Array.from(out.data);
}

/** Embed a batch sequentially; isolates per-item failures so one bad chunk does not abort all. */
export async function embedBatch(texts: string[], config: AppConfig): Promise<Array<number[] | undefined>> {
  const extractor = await getExtractor(config);
  const results: Array<number[] | undefined> = [];
  for (const text of texts) {
    try {
      const out = await extractor(text, { pooling: 'mean', normalize: true });
      results.push(Array.from(out.data));
    } catch {
      results.push(undefined);
    }
  }
  return results;
}

export function embeddingStatus(config: AppConfig): EmbeddingStatus {
  const enabled = config.semantic?.enabled === true;
  const model = config.semantic?.model?.trim() || DEFAULT_EMBED_MODEL;
  return {
    enabled,
    model,
    loaded: Boolean(extractorPromise) && loadedModelId === model,
    modelPath: modelPath(config),
    endpoint: process.env.HF_ENDPOINT?.trim() || DEFAULT_HF_ENDPOINT,
    message: enabled
      ? (extractorPromise ? '语义检索已启用，模型已加载' : '语义检索已启用，模型将在首次使用时加载')
      : '语义检索未启用',
  };
}

/** Vector dimension for the configured model (bge-small-zh is 512). */
export const EMBEDDING_DIM = 512;

export interface SemanticSearchOptions {
  /** Restrict candidate passages to these libraries. */
  libraryIds?: number[];
  /** How many passages to return. */
  limit: number;
  /** Backfill embeddings for not-yet-indexed passages on first use (default true). */
  backfill?: boolean;
}

export interface SemanticSearchResult {
  ids: number[];
  /** Cosine score for each returned id, aligned with `ids`. */
  scores: number[];
  indexed: number;
  total: number;
}

/**
 * Semantic passage recall: embed the query, then rank passages by cosine
 * similarity. Passages are embedded on first use and cached in SQLite, so
 * repeated queries never recompute. Isolated from the literal FTS path: any
 * failure here returns no ids and must never break verification.
 */
export async function semanticSearch(
  query: string,
  store: Store,
  config: AppConfig,
  options: SemanticSearchOptions,
): Promise<SemanticSearchResult> {
  const model = config.semantic?.model?.trim() || DEFAULT_EMBED_MODEL;
  const limit = Math.max(1, options.limit);
  const stats = store.embeddingStats(model);

  // Gather candidate passage IDs from the requested libraries.
  let candidates: Array<{ id: number; text: string; preview: number }> = [];
  if (options.libraryIds && options.libraryIds.length > 0) {
    const placeholders = options.libraryIds.map(() => '?').join(',');
    candidates = store.db.prepare(`
      SELECT p.id, p.text, p.preview_only AS preview
      FROM passages p JOIN documents d ON d.id = p.document_id
      WHERE d.library_id IN (${placeholders})
    `).all(...options.libraryIds) as Array<{ id: number; text: string; preview: number }>;
  } else {
    candidates = store.db.prepare('SELECT id, text, preview_only AS preview FROM passages').all() as Array<{ id: number; text: string; preview: number }>;
  }
  // OCR previews are too short/unreliable to be semantic anchors.
  candidates = candidates.filter((row) => !row.preview && row.text && row.text.trim().length >= 8);

  // Backfill missing embeddings, in bounded batches to bound first-run time.
  if (options.backfill !== false) {
    const missing = candidates.filter((row) => !store.readEmbedding(row.id, model));
    const BATCH = 32;
    for (let i = 0; i < missing.length; i += BATCH) {
      const chunk = missing.slice(i, i + BATCH);
      const vectors = await embedBatch(chunk.map((row) => row.text), config);
      for (let j = 0; j < chunk.length; j += 1) {
        if (vectors[j]) store.writeEmbedding(chunk[j].id, model, vectors[j]!);
      }
    }
  }

  const queryVector = await embedText(query, config);
  const scored: Array<{ id: number; score: number }> = [];
  for (const row of candidates) {
    const vector = store.readEmbedding(row.id, model);
    if (!vector) continue;
    scored.push({ id: row.id, score: cosineSimilarity(queryVector, vector) });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, limit);
  const after = store.embeddingStats(model);
  return {
    ids: top.map((item) => item.id),
    scores: top.map((item) => Number(item.score.toFixed(4))),
    indexed: after.indexed,
    total: after.total,
  };
}
