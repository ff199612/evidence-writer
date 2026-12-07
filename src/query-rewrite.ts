/**
 * LLM-driven query rewriting for retrieval ONLY.
 *
 * A long narrative claim ("司马昭亦念及钟会少时尝至于太学，曾与嵇康...") packs
 * several sub-propositions into one literal string. Keyword FTS ranks by the
 * loudest names and drops the secondary clauses. We ask the configured model
 * to emit several paraphrased retrieval angles; each is searched separately,
 * then merged with the literal recall.
 *
 * SAFETY CONTRACT:
 * - Rewrites are SEARCH QUERIES only. They never enter a verdict, an evidence
 *   card, or a citation. Evidence still requires a verbatim passage quote.
 * - Any failure (no model, timeout, malformed JSON) silently returns [] and
 *   the literal path proceeds unchanged.
 * - Results are cached by (query, model) so repeated checks spend no tokens.
 */
import { fileHash } from './db.js';
import type { Store } from './db.js';
import type { AppConfig } from './config.js';
import { chatJson } from './model.js';
import { splitClaimClauses } from './evidence.js';

const CACHE_TOOL = 'query_rewrite';

const REWRITE_SYSTEM = `You are a retrieval-query assistant for a Chinese historical/literary evidence system.
Given one sentence, output 2-4 SEARCH QUERIES that would find background material about it.
Rules:
- Each query is 4-25 Chinese characters, a noun phrase or short factual assertion, NOT a full sentence.
- Cover DIFFERENT sub-topics/entities in the sentence; do not repeat the same names in every query.
- Include plausible paraphrases / alternative wordings (e.g. 废汉少帝 -> 董卓废立, 太学 -> 洛阳太学) and era/person aliases.
- Output STRICT JSON: {"queries":["...","..."]}. No prose, no markdown.`;

export interface RewriteResult {
  queries: string[];
  cached: boolean;
}

/** A claim is "complex" when it has multiple clauses or is a long sentence. */
export function isComplexQuery(query: string): boolean {
  return query.length > 40 || splitClaimClauses(query).length > 1;
}

function cacheKey(query: string, config: AppConfig): string {
  return fileHash(JSON.stringify({
    tool: CACHE_TOOL,
    query,
    model: config.model.model,
    baseUrl: config.model.baseUrl,
  }));
}

/** Sanitize a model-produced query: length-bounded, plain text, no control chars. */
function cleanQuery(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\x00-\x1f<>]/g, ' ').trim().slice(0, 40);
  return text.length >= 3 ? text : undefined;
}

/**
 * Produce retrieval angles for a complex claim. Never throws.
 * Returns the original query as a fallback angle when nothing usable comes back.
 */
export async function rewriteQueries(
  query: string,
  store: Store,
  config: AppConfig,
): Promise<RewriteResult> {
  if (!isComplexQuery(query)) return { queries: [], cached: false };

  const key = cacheKey(query, config);
  const cached = store.getVerificationCache(key);
  if (cached) {
    try {
      const parsed = JSON.parse(cached) as { queries?: unknown };
      const queries = (Array.isArray(parsed.queries) ? parsed.queries : [])
        .map(cleanQuery).filter((v): v is string => Boolean(v)).slice(0, 4);
      return { queries, cached: true };
    } catch {
      // fall through to a fresh call
    }
  }

  try {
    const { data } = await chatJson<{ queries?: unknown }>(config, [
      { role: 'system', content: REWRITE_SYSTEM },
      { role: 'user', content: query.slice(0, 2000) },
    ], { temperature: 0.2, maxTokens: 200, json: true });
    const queries = (Array.isArray(data?.queries) ? data.queries : [])
      .map(cleanQuery).filter((v): v is string => Boolean(v)).slice(0, 4);
    store.setVerificationCache(key, CACHE_TOOL, JSON.stringify({ queries }));
    return { queries, cached: false };
  } catch {
    // Model unavailable / bad output: the literal retrieval path is authoritative.
    return { queries: [], cached: false };
  }
}
