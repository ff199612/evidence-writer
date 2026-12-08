// Query planning for external MCP knowledge bases.
//
// Every MCP search tool observed here is a keyword/BM25 recall engine (SAG fast
// mode, wiki search, vector stores with a text filter). They tokenise a whole
// Chinese sentence into single characters or one giant token, so sending a
// 40-character claim verbatim returns noise or nothing. The local ladder already
// solved this for FTS with proper-noun and clause-scoped queries; the external
// channel reused none of it and passed the raw claim through.

import { extractKeywords, extractProperNouns, splitClaimClauses } from '../evidence.js';

export interface McpQueryPlan {
  queries: string[];
  /** Why each query exists, in the same order as `queries`; surfaced in the trace. */
  labels: string[];
}

/** A single query longer than this is not a query, it is a paragraph. */
const MAX_QUERY_CHARS = 120;
/**
 * Below this length a claim is already a usable keyword query.
 *
 * Sixteen, not thirty-two: a 26-character Chinese sentence returns nothing from a
 * keyword engine, and the earlier threshold sent exactly those claims through as
 * literals — the case that produced "0 hits" for a perfectly ordinary assertion.
 */
const SHORT_CLAIM = 16;

function squeeze(text: string): string {
  return text
    .replace(/[#*`>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[。；;.,，、！？!?]+$/, '');
}

function joinTerms(terms: string[], max: number): string {
  const seen = new Set<string>();
  const picked: string[] = [];
  for (const term of terms) {
    const value = term.trim();
    if (value.length < 2) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(value);
    if (picked.length >= max) break;
  }
  return picked.join(' ').slice(0, MAX_QUERY_CHARS);
}

/**
 * Build 1..max queries from a claim.
 *
 * Order is deliberate: the proper-noun query is the precision shot (identities
 * only, no filler), clause queries recover evidence for the secondary half of a
 * long claim, and model-rewritten angles (when the caller already paid for them)
 * cover paraphrase. They are fused by rank afterwards, so order is only a
 * tie-breaker.
 */
export function planMcpQueries(
  claim: string,
  options: { max?: number; rewritten?: string[] } = {},
): McpQueryPlan {
  const max = Math.max(1, options.max ?? 3);
  const text = squeeze(claim);
  if (!text) return { queries: [], labels: [] };

  const queries: string[] = [];
  const labels: string[] = [];
  const seen = new Set<string>();
  const push = (query: string, label: string): void => {
    const value = squeeze(query);
    if (!value) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    queries.push(value);
    labels.push(label);
  };

  const clauses = splitClaimClauses(text);
  // A comma-separated list inside one sentence still names several things; it
  // reads as one clause to the splitter but as a failed query to the engine.
  const enumerated = /[，,、]/.test(text);
  if (text.length <= SHORT_CLAIM && clauses.length <= 1 && !enumerated) {
    push(text, 'literal');
  } else {
    // Narrow pairs beat one wide conjunction. Measured against the live keyword
    // engine: four terms returned 1 hit, three returned 2, two returned 4 — each
    // added term costs recall roughly linearly. Names are therefore split into
    // pairs, each sent as its own query, and their rankings are fused afterwards.
    const names = extractProperNouns(text, 6)
      .map((term) => term.trim())
      .filter((term) => term.length >= 2);
    for (let index = 0; index < names.length && queries.length < max; index += 2) {
      push(names.slice(index, index + 2).join(' '), 'entities');
    }
    if (queries.length === 0) {
      const keywords = extractKeywords(text, 4)
        .map((term) => term.trim())
        .filter((term) => term.length >= 2);
      if (keywords.length > 0) push(keywords.slice(0, 2).join(' '), 'keywords');
    }
    // A genuinely multi-clause claim needs one query per clause: the pairs above
    // are drawn from the whole claim, so a secondary clause can go unrepresented.
    for (const clause of clauses.length > 1 ? clauses.slice(0, 2) : []) {
      if (queries.length >= max) break;
      const terms = joinTerms([...extractProperNouns(clause, 4), ...extractKeywords(clause, 2)], 3);
      if (terms) push(terms, 'clause');
    }
    // Nothing identifying was extracted (a claim made only of common words).
    if (queries.length === 0) push(text.slice(0, MAX_QUERY_CHARS), 'literal');
  }

  for (const angle of options.rewritten ?? []) {
    if (queries.length >= max) break;
    push(angle, 'rewritten');
  }

  return { queries: queries.slice(0, max), labels: labels.slice(0, max) };
}

/**
 * Fallback chain for a plan that returned nothing.
 *
 * The planned queries are precision shots (name pairs). When they all miss — the
 * source spells the entity differently, or the claim names an episode by a title
 * the text never uses — a literal sentence query and a two-keyword query are the
 * only remaining options. Bounded to two extra calls so a dead source costs one
 * timeout, not three.
 */
export function fallbackQueries(claim: string, attempted: string[], max = 2): string[] {
  const text = squeeze(claim);
  if (!text) return [];
  const seen = new Set(attempted.map((query) => squeeze(query).toLowerCase()).filter(Boolean));
  const picked: string[] = [];
  const push = (query: string): void => {
    const value = squeeze(query);
    if (!value || picked.length >= max) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    picked.push(value.slice(0, MAX_QUERY_CHARS));
  };
  // Whole sentence first: a keyword engine often does match one long phrase when
  // the two-name query misses because the names are not adjacent in the text.
  push(text);
  const keywords = extractKeywords(text, 4).map((term) => term.trim()).filter((term) => term.length >= 2);
  if (keywords.length >= 2) push(keywords.slice(0, 2).join(' '));
  if (picked.length < max) {
    const clauses = splitClaimClauses(text).map((clause) => squeeze(clause)).filter(Boolean);
    if (clauses.length > 1) push(clauses[0]);
  }
  return picked;
}

/**
 * Total queries one verification may spend across all MCP sources.
 *
 * Per-source `max_queries` alone does not bound the fan-out: five enabled
 * sources × 3 queries = 15 round trips, each possibly spawning a stdio server.
 * The budget is spent in weight order, and every source keeps at least one
 * query so a low-weight source is never dropped from verification silently.
 */
export const MCP_TOTAL_QUERY_BUDGET = 8;

export function allocateQueryBudget(
  sources: Array<{ weight?: number | null; maxQueries?: number | null }>,
  total: number = MCP_TOTAL_QUERY_BUDGET,
): number[] {
  if (sources.length === 0) return [];
  // One query per source is the floor: a source that is never queried looks
  // exactly like a source that is broken.
  const budget = Math.max(sources.length, Math.floor(total));
  const want = sources.map((source) => Math.max(1, Math.min(3, Math.round(source.maxQueries ?? 3))));
  const weights = sources.map((source) => Math.max(0.1, source.weight ?? 1));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const allocation = want.map((cap, index) =>
    Math.min(cap, Math.max(1, Math.round((weights[index] / totalWeight) * budget))));
  let used = allocation.reduce((sum, value) => sum + value, 0);
  const lightestFirst = sources
    .map((_, index) => index)
    .sort((a, b) => weights[a] - weights[b] || b - a);
  for (const index of lightestFirst) {
    while (used > budget && allocation[index] > 1) {
      allocation[index] -= 1;
      used -= 1;
    }
  }
  // Any leftover goes to the heaviest source that still has room, so a high-weight
  // source is the one that gets the extra query rather than the last one indexed.
  for (const index of [...lightestFirst].reverse()) {
    while (used < budget && allocation[index] < want[index]) {
      allocation[index] += 1;
      used += 1;
    }
  }
  return allocation;
}
