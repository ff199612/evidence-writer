/**
 * Semantic embeddings — local by default, optionally delegated to a local
 * vector service. No cloud, no claim text leaves the machine.
 *
 * Two providers:
 * - local:  transformers.js with a quantized Chinese model inside this process
 * - remote: an OpenAI-compatible embedding endpoint on this machine
 *           (Ollama / TEI / llama.cpp), which lets a much stronger model such as
 *           bge-m3 (1024-dim, 8192-token window) run without loading gigabytes
 *           into Node. If the service is down we silently fall back to local.
 *
 * Two asymmetries matter for recall quality and are handled here:
 * - BGE v1.5 models expect an instruction prefix on the QUERY side only.
 * - A passage vector is meaningless without its document/section context, so we
 *   embed "title · heading\nbody" instead of the bare chunk.
 */
import { join } from 'node:path';
import type { AppConfig } from './config.js';
import { normalizeIndexText, toSimplified } from './text-normalize.js';
import type { Store } from './db.js';

export const DEFAULT_EMBED_MODEL = 'Xenova/bge-small-zh-v1.5';
/** China mirror; users can override via HF_ENDPOINT env var. */
export const DEFAULT_HF_ENDPOINT = 'https://hf-mirror.com';
/** Bump when the embedded text format changes, so old vectors are re-built. */
/**
 * Bump when the embedded text changes shape. v2 = index-normalized text
 * (CJK spacing collapsed, traditional folded to simplified), which also lets
 * OCR-preview passages enter the index.
 */
export const EMBED_TEXT_VERSION = 'ctx2';
/** Legacy dimension of the default local model; real dim is read from the store. */
export const EMBEDDING_DIM = 512;
const REMOTE_BATCH = 32;
/** Cosine multiplier applied to OCR-preview passages so full chunks win ties. */
const PREVIEW_PENALTY = 0.85;
const REMOTE_TIMEOUT_MS = 60_000;

type FeatureExtractor = (text: string, options: { pooling: 'mean'; normalize: boolean }) => Promise<{ data: Float32Array | number[] }>;

export interface EmbeddingStatus {
  enabled: boolean;
  model: string;
  provider: 'local' | 'remote';
  baseUrl: string;
  remoteModel: string;
  key: string;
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

/** Which provider a config resolves to; remote needs an actual base URL. */
export function semanticProvider(config: AppConfig): { provider: 'local' | 'remote'; name: string; baseUrl: string } {
  const semantic = config.semantic;
  const baseUrl = semantic?.baseUrl?.trim() ?? '';
  if (semantic?.provider === 'remote' && baseUrl) {
    return { provider: 'remote', name: semantic.remoteModel?.trim() || 'bge-m3', baseUrl };
  }
  return { provider: 'local', name: semantic?.model?.trim() || DEFAULT_EMBED_MODEL, baseUrl: '' };
}

/**
 * Storage key for vectors. It encodes provider + model + text format, so
 * switching model or changing the embedded text forces a clean re-index
 * instead of silently comparing incompatible vectors.
 */
export function embeddingModelKey(config: AppConfig): string {
  const { provider, name } = semanticProvider(config);
  return keyFor(provider, name);
}

function keyFor(provider: 'local' | 'remote', name: string): string {
  return `${provider}:${name}#${EMBED_TEXT_VERSION}`;
}

export interface EmbeddingRuntime {
  provider: 'local' | 'remote';
  name: string;
  key: string;
}

/** Remote outages are remembered briefly so we do not re-probe on every query. */
let remoteDownUntil = 0;
const REMOTE_PROBE_TTL_MS = 30_000;

/**
 * Which provider will actually serve this call. A configured remote service that
 * is down degrades to the in-process model — and crucially the vector key degrades
 * with it, because a 512-dim local vector must never be compared against a
 * 1024-dim remote index.
 *
 * On memory-constrained intranet hosts the fallback is disabled
 * (`semantic.allowLocalFallback === false`): loading a second model into Node
 * costs 300–500 MB and needs HuggingFace access. We then report the outage
 * instead of silently degrading, and callers skip the semantic channel.
 */
export async function resolveEmbeddingRuntime(config: AppConfig): Promise<EmbeddingRuntime | null> {
  const { provider, name } = semanticProvider(config);
  const localName = config.semantic?.model?.trim() || DEFAULT_EMBED_MODEL;
  const local: EmbeddingRuntime = { provider: 'local', name: localName, key: keyFor('local', localName) };
  if (provider === 'local') return local;
  const allowFallback = config.semantic?.allowLocalFallback !== false;
  if (!allowFallback && Date.now() < remoteDownUntil) return null;
  try {
    await embedRemote(['语义检索连通性探测'], config);
    return { provider: 'remote', name, key: keyFor('remote', name) };
  } catch {
    remoteDownUntil = Date.now() + REMOTE_PROBE_TTL_MS;
    return allowFallback ? local : null;
  }
}

/** BGE v1.5 retrieval models want an instruction on the query side; m3 does not. */
export function queryPrefixFor(model: string): string {
  const name = model.toLowerCase();
  if (name.includes('m3')) return '';
  if (name.includes('bge')) return '为这个句子生成表示以用于检索相关文章：';
  return '';
}

/** Passage text as it should be embedded: document/section context first. */
export function passageEmbedText(title: string, heading: string, text: string): string {
  const head = [title?.trim(), heading?.trim()].filter(Boolean).join(' · ');
  // Legacy OCR passages may still be stored in "小 米 集 團" spaced form; embedding the
  // normalized text keeps them comparable with freshly imported ones.
  const body = normalizeIndexText(text ?? '').trim();
  return head ? `${head}\n${body}` : body;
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

function normalize(vector: number[]): number[] {
  let norm = 0;
  for (const value of vector) norm += value * value;
  const scale = Math.sqrt(norm);
  if (scale === 0) return vector;
  return vector.map((value) => value / scale);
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

async function embedLocal(texts: string[], config: AppConfig): Promise<Array<number[] | undefined>> {
  const extractor = await getExtractor(config);
  const results: Array<number[] | undefined> = [];
  for (const text of texts) {
    try {
      const out = await extractor(text, { pooling: 'mean', normalize: true });
      results.push(normalize(Array.from(out.data)));
    } catch {
      results.push(undefined);
    }
  }
  return results;
}

/** OpenAI-compatible `/v1/embeddings`, with Ollama's native `/api/embed` as fallback. */
async function embedRemote(texts: string[], config: AppConfig): Promise<number[][]> {
  const { name, baseUrl } = semanticProvider(config);
  const root = baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.semantic?.apiKey?.trim()) headers.Authorization = `Bearer ${config.semantic.apiKey.trim()}`;

  const openai = await fetch(`${root}/v1/embeddings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: name, input: texts }),
    signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
  });
  if (openai.ok) {
    const payload = await openai.json() as { data?: Array<{ embedding?: number[] }> };
    const rows = payload.data ?? [];
    const usable = rows.length === texts.length
      && rows.every((row) => Array.isArray(row.embedding) && row.embedding.length > 0);
    if (usable) return rows.map((row) => normalize(row.embedding!));
  }

  const native = await fetch(`${root}/api/embed`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: name, input: texts }),
    signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
  });
  if (!native.ok) throw new Error(`embedding service HTTP ${native.status}`);
  const payload = await native.json() as { embeddings?: number[][] };
  const rows = payload.embeddings ?? [];
  if (rows.length !== texts.length) throw new Error('embedding service returned a different row count');
  return rows.map((row) => normalize(row));
}

/**
 * Embed a batch. Remote first when configured, local otherwise; a dead service
 * degrades to the in-process model instead of losing semantic recall. Pass a
 * resolved runtime so the caller and the vector store agree on which model ran.
 */
export async function embedTexts(
  texts: string[],
  config: AppConfig,
  kind: 'query' | 'passage' = 'passage',
  runtime?: EmbeddingRuntime | null,
): Promise<Array<number[] | undefined>> {
  if (texts.length === 0) return [];
  const active = runtime ?? await resolveEmbeddingRuntime(config);
  // Null runtime = vector service is down and the in-process fallback is disabled.
  // Return "no vector" for every item; callers already treat that as no recall.
  if (!active) return texts.map(() => undefined);
  const prefix = kind === 'query' ? queryPrefixFor(active.name) : '';
  const prepared = prefix ? texts.map((text) => `${prefix}${text}`) : texts;

  if (active.provider === 'remote') {
    try {
      const out: Array<number[] | undefined> = [];
      for (let i = 0; i < prepared.length; i += REMOTE_BATCH) {
        const vectors = await embedRemote(prepared.slice(i, i + REMOTE_BATCH), config);
        out.push(...vectors);
      }
      return out;
    } catch {
      // Service died mid-call: degrade for the next window and use the local model.
      remoteDownUntil = Date.now() + REMOTE_PROBE_TTL_MS;
    }
  }
  return embedLocal(prepared, config);
}

/** Embed a single text into a normalized vector. */
export async function embedText(text: string, config: AppConfig): Promise<number[]> {
  const [vector] = await embedTexts([text], config, 'query');
  if (!vector) throw new Error('embedding failed');
  return vector;
}

/** Embed a batch sequentially; isolates per-item failures so one bad chunk does not abort all. */
export async function embedBatch(texts: string[], config: AppConfig): Promise<Array<number[] | undefined>> {
  return embedTexts(texts, config, 'passage');
}

export function embeddingStatus(config: AppConfig): EmbeddingStatus {
  const enabled = config.semantic?.enabled === true;
  const { provider, name, baseUrl } = semanticProvider(config);
  const model = config.semantic?.model?.trim() || DEFAULT_EMBED_MODEL;
  return {
    enabled,
    model,
    provider,
    baseUrl,
    remoteModel: config.semantic?.remoteModel?.trim() ?? '',
    key: embeddingModelKey(config),
    loaded: provider === 'local' && Boolean(extractorPromise) && loadedModelId === model,
    modelPath: modelPath(config),
    endpoint: process.env.HF_ENDPOINT?.trim() || DEFAULT_HF_ENDPOINT,
    message: !enabled
      ? '语义检索未启用'
      : provider === 'remote'
        ? `语义检索已启用，向量由本机服务 ${baseUrl}（${name}）计算；服务不可用时回退到本地 ${model}`
        : (extractorPromise ? '语义检索已启用，模型已加载' : '语义检索已启用，模型将在首次使用时加载'),
  };
}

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
 * Decoded-vector cache.
 *
 * Every semantic query used to read and decode the whole vector table from SQLite:
 * 425 passages is 1.7 MB per query today, and 100k passages would be 400 MB per query.
 * The cache keeps decoded Float32Arrays for the active key and is invalidated by a
 * generation counter that the store bumps on any write, so it can never serve a stale
 * vector. It is skipped entirely once the corpus is too large to hold in memory —
 * at that point the honest fix is an ANN index (sqlite-vec), not a bigger cache.
 */
const VECTOR_CACHE_MAX_FLOATS = 4_000_000; // ~16 MB

interface VectorCacheEntry {
  generation: number;
  vectors: Map<number, Float32Array>;
  floats: number;
}

const vectorCache = new WeakMap<Store, Map<string, VectorCacheEntry>>();

function loadVectors(
  store: Store,
  key: string,
  ids: number[],
  dim: number,
): Map<number, Float32Array> {
  let perStore = vectorCache.get(store);
  if (!perStore) {
    perStore = new Map();
    vectorCache.set(store, perStore);
  }
  const generation = store.embeddingGeneration();
  let entry = perStore.get(key);
  if (!entry || entry.generation !== generation) {
    entry = { generation, vectors: new Map(), floats: 0 };
    perStore.set(key, entry);
  }

  const missing = ids.filter((id) => !entry!.vectors.has(id));
  if (missing.length > 0 && entry.floats < VECTOR_CACHE_MAX_FLOATS) {
    const loaded = store.readEmbeddings(missing, key, dim);
    for (const [id, vector] of loaded) {
      const typed = Float32Array.from(vector);
      entry.vectors.set(id, typed);
      entry.floats += typed.length;
    }
  }
  return entry.vectors;
}

/** Dot product of two equally sized vectors. */
function dotProduct(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return Number.NaN;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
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
  const runtime = await resolveEmbeddingRuntime(config);
  const limit = Math.max(1, options.limit);
  // No vector service and no fallback allowed (intranet profile): skip the channel
  // instead of loading a second model into an 8 GB host.
  if (!runtime) {
    return { ids: [], scores: [], indexed: 0, total: 0 };
  }
  const key = runtime.key;

  // Gather candidate passage IDs from the requested libraries, with the document
  // and section context needed to build a meaningful embedding.
  let candidates: Array<{ id: number; title: string; heading: string; text: string; preview: number }> = [];
  const select = `
    SELECT p.id, d.title, p.heading, p.text, p.preview_only AS preview
    FROM passages p JOIN documents d ON d.id = p.document_id
  `;
  if (options.libraryIds && options.libraryIds.length > 0) {
    const placeholders = options.libraryIds.map(() => '?').join(',');
    candidates = store.db.prepare(`${select} WHERE d.library_id IN (${placeholders})`)
      .all(...options.libraryIds) as typeof candidates;
  } else {
    candidates = store.db.prepare(select).all() as typeof candidates;
  }
  // OCR previews are short and unreliable, but excluding them outright makes whole
  // scanned documents invisible to semantic recall. Keep them as demoted candidates:
  // downstream verification still refuses to treat them as citable evidence.
  candidates = candidates.filter((row) => row.text && row.text.trim().length >= 8);
  const previewIds = new Set(candidates.filter((row) => row.preview).map((row) => row.id));

  // Backfill missing embeddings, in bounded batches to bound first-run time.
  if (options.backfill !== false) {
    const indexed = new Set(store.indexedEmbeddingIds(key, options.libraryIds));
    const missing = candidates.filter((row) => !indexed.has(row.id));
    for (let i = 0; i < missing.length; i += REMOTE_BATCH) {
      const chunk = missing.slice(i, i + REMOTE_BATCH);
      const vectors = await embedTexts(
        chunk.map((row) => passageEmbedText(row.title, row.heading, row.text)),
        config,
        'passage',
        runtime,
      );
      for (let j = 0; j < chunk.length; j += 1) {
        if (vectors[j]) store.writeEmbedding(chunk[j].id, key, vectors[j]!);
      }
    }
  }

  const [queryVector] = await embedTexts([toSimplified(query)], config, 'query', runtime);
  if (!queryVector) return { ids: [], scores: [], indexed: 0, total: candidates.length };

  const vectors = loadVectors(store, key, candidates.map((row) => row.id), queryVector.length);
  const scored: Array<{ id: number; score: number }> = [];
  for (const row of candidates) {
    const vector = vectors.get(row.id);
    if (!vector || vector.length !== queryVector.length) continue;
    const raw = cosineSimilarity(queryVector, vector);
    // A preview sample is a weaker anchor than a real chunk; keep it reachable but
    // always below an equally similar full passage.
    scored.push({ id: row.id, score: previewIds.has(row.id) ? raw * PREVIEW_PENALTY : raw });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, limit);
  const after = store.embeddingStats(key);
  return {
    ids: top.map((item) => item.id),
    scores: top.map((item) => Number(item.score.toFixed(4))),
    indexed: after.indexed,
    total: after.total,
  };
}
