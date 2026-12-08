// Evidence retrieval ladder: local FTS + multihop recall, live MCP, opt-in web, and
// the fusion/rerank stage that decides which passages reach the model.

import { sagSearch } from '../sag.js';
import { EXTERNAL_ID_BASE, SAG_ID_BASE } from '../db.js';
import { checkModelConfig } from '../model.js';
import { searchWeb } from '../web-search.js';
import { DEFAULT_TIER_ORDER, type EvidenceTier as OrderedTier } from '../retrieval.js';
import { rewriteQueries, isComplexQuery } from '../query-rewrite.js';
import { semanticSearch } from '../embedding.js';
import { reciprocalRankFusion, type RankedList } from '../fusion.js';
import { rerankCandidates } from '../rerank.js';
import { extractKeywords, expandKeywords, extractProperNouns, splitClaimClauses, bridgeTerms, type EvidencePointer } from '../evidence.js';
import { queryMcpSource } from '../mcp-bridge.js';
import { webConfig } from './context.js';
import type { ToolContext } from './context.js';
import type { EvidenceScopeInput, EvidenceTier } from './schema.js';
import { escapeFtsQuery } from './chunking.js';

export function defaultTiers(input: EvidenceScopeInput): EvidenceTier[] {
  if (input.tiers && input.tiers.length > 0) return input.tiers;
  if (input.source === 'local') return ['project', 'general'];
  if (input.source === 'sag') return ['sag'];
  // Web is opt-in: never silently send a claim to an external search engine.
  return ['project', 'general', 'mcp', 'sag'];
}

export async function collectLiveMcp(query: string, limit: number, ctx: ToolContext): Promise<number[]> {
  const ids: number[] = [];
  for (const source of ctx.store.listMcpSources(true)) {
    try {
      const hits = await queryMcpSource(source, query, Math.min(limit, 6));
      for (const hit of hits) {
        const text = hit.text.trim();
        if (!text) continue;
        const snippet = ctx.store.addExternalSnippet({
          kind: 'mcp',
          sourcePath: hit.path || `mcp://${source.name}`,
          title: hit.title,
          url: hit.url,
          text,
          fetchedAt: new Date().toISOString(),
        });
        if (snippet) ids.push(EXTERNAL_ID_BASE + snippet.id);
      }
    } catch {
      // One failing MCP source must not break the whole verification.
    }
  }
  return ids;
}

export async function collectLiveWeb(query: string, limit: number, ctx: ToolContext): Promise<number[]> {
  const result = await searchWeb(webConfig(ctx), query, limit);
  const ids: number[] = [];
  for (const hit of result.hits) {
    const text = hit.snippet.trim() || hit.title.trim();
    if (!text) continue;
    const snippet = ctx.store.addExternalSnippet({
      kind: 'web',
      sourcePath: hit.url,
      title: hit.title,
      url: hit.url,
      text,
      fetchedAt: hit.fetchedAt,
    });
    if (snippet) ids.push(EXTERNAL_ID_BASE + snippet.id);
  }
  return ids;
}

export function resolveLocalLibraryIds(input: EvidenceScopeInput, ctx: ToolContext, tiers: EvidenceTier[]): number[] {
  if (input.libraryIds && input.libraryIds.length > 0) {
    return input.libraryIds.filter((id) => Boolean(ctx.store.getLibrary(id)));
  }
  const ids: number[] = [];
  if (tiers.includes('project') && input.draftId) {
    const library = ctx.store.listLibraries('project').find((item) => item.draft_id === input.draftId);
    if (library) ids.push(library.id);
  }
  if (tiers.includes('general')) {
    ids.push(...ctx.store.listLibraries('general').map((library) => library.id));
  }
  return ids;
}

/**
 * Collect evidence in strict priority order. Higher tiers are tried first; each lower tier
 * is consulted only when the tiers above it did not produce enough passages.
 *
 *   project library > general library > external MCP (live) > web (live, opt-in)
 *   SAG Wiki is an independent local tier and is collected alongside the ladder.
 */

/**
 * Collect evidence in strict priority order. Higher tiers are tried first; each lower tier
 * is consulted only when the tiers above it did not produce enough passages.
 *
 *   project library > general library > external MCP (live) > web (live, opt-in)
 *   SAG Wiki is an independent local tier and is collected alongside the ladder.
 */
export function queryKeywords(query: string): string[] {
  // Literature-search Skill pattern: expand "大语言模型" -> "LLM / large language model".
  // Bilingual synonyms are static and local; cap the OR breadth so precision is not diluted.
  // Downstream BM25 coverage ranking and citation guards tolerate a few CJK n-gram fragments.
  //
  // Complex narrative claims (multiple clauses, or a long single sentence) carry their
  // identity in proper nouns — names, places, eras. Frequency-ranked n-grams bury these
  // inside long fragments and emit cross-word garbage like "马昭亦念", which retrieves
  // nothing. Lead with function-word-aware proper-noun extraction for those claims, then
  // fill with the generic terms. Short/simple queries keep the original behaviour.
  const complex = query.length > 40 || splitClaimClauses(query).length > 1;
  const proper = complex ? extractProperNouns(query, 8) : [];
  const seed = [...proper, ...extractKeywords(query, 6)].filter((term) => term.length >= 2);
  const seen = new Set<string>();
  const unique = seed.filter((term) => {
    const key = term.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return expandKeywords(unique, 10)
    .map((term) => term.trim())
    .filter((term) => term.length >= 2)
    .slice(0, 10);
}

/**
 * Build one FTS query per clause of a complex claim so each sub-proposition can
 * recall its own material. A single OR of all keywords lets the高频 proper nouns
 * dominate BM25 and pushes the evidence for secondary clauses (e.g. "望其网罗
 * 天下贤才") out of the top-N, which reads as "long sentences cannot be found".
 * Deterministic and local; no model or network call.
 */

/**
 * Build one FTS query per clause of a complex claim so each sub-proposition can
 * recall its own material. A single OR of all keywords lets the高频 proper nouns
 * dominate BM25 and pushes the evidence for secondary clauses (e.g. "望其网罗
 * 天下贤才") out of the top-N, which reads as "long sentences cannot be found".
 * Deterministic and local; no model or network call.
 */
export function clauseScopedFts(query: string): string[] {
  const clauses = splitClaimClauses(query);
  if (clauses.length < 2) return [];
  const seen = new Set<string>();
  const queries: string[] = [];
  for (const clause of clauses) {
    // Per-clause proper nouns keep identifying names; the generic terms cover
    // clauses made of common words. Cap breadth so a clause cannot dilute itself.
    const terms = [...extractProperNouns(clause, 5), ...extractKeywords(clause, 3)]
      .map((term) => term.trim())
      .filter((term) => term.length >= 2);
    const unique = terms.filter((term) => {
      const key = term.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (unique.length === 0) continue;
    queries.push(escapeFtsQuery(unique.join(' ')));
  }
  return queries;
}

export interface RetrievalTrace {
  usedKeywords: string[];
  /** Number of SAG2-style multi-hop expansion rounds actually executed. */
  hops: number;
  /** LLM-produced paraphrase search angles (retrieval only, never evidence). */
  rewritten?: string[];
  /** Semantic-vector recall actually contributed passage ids. */
  semanticHits?: number;
  /** A cross-encoder reordered the fused candidate pool. */
  reranked?: boolean;
}

/**
 * SAG2-style multi-hop expansion over the local index: from the passages already hit,
 * extract fresh keywords that were not in the original query and re-search. This walks
 * the dynamic keyword<->passage hyper-edge one or more hops, surfacing passages that use
 * different wording (e.g. "刘协" -> "汉献帝" via a hit that mentions both). It only widens
 * the local candidate pool; tier priority and later network tiers are unchanged.
 */

/**
 * SAG2-style multi-hop expansion over the local index: from the passages already hit,
 * extract fresh keywords that were not in the original query and re-search. This walks
 * the dynamic keyword<->passage hyper-edge one or more hops, surfacing passages that use
 * different wording (e.g. "刘协" -> "汉献帝" via a hit that mentions both). It only widens
 * the local candidate pool; tier priority and later network tiers are unchanged.
 */
export function multihopLocalRecall(
  seedIds: number[],
  query: string,
  ctx: ToolContext,
  trace: RetrievalTrace,
  localIdsFor: (scope: 'project' | 'general') => number[],
  needed: number,
): number[] {
  const MAX_HOPS = 2;
  const collected = new Set(seedIds);
  const known = new Set<string>([
    ...queryKeywords(query).map((term) => term.toLowerCase()),
    ...trace.usedKeywords.map((term) => term.toLowerCase()),
  ]);
  let frontier = [...seedIds];

  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    if (collected.size >= needed) break;
    const fresh = new Set<string>();
    for (const id of frontier) {
      const passage = ctx.store.readPassage(id);
      // OCR previews / cover pages are not reliable bridge material for a new hop.
      if (!passage || passage.preview_only) continue;
      for (const term of bridgeTerms(passage.text)) {
        const key = term.toLowerCase();
        if (key.length >= 2 && !known.has(key)) fresh.add(term);
      }
    }
    // Keep every fresh bridge term in one OR query: a one-off alias like 汉献帝 can sit
    // late in the passage and would be lost if we only took the first few n-grams.
    const hopTerms = [...fresh].slice(0, 40);
    if (hopTerms.length === 0) break; // no new lead: stop (the "when to stop" signal)
    for (const term of hopTerms) known.add(term.toLowerCase());
    trace.usedKeywords.push(...hopTerms.slice(0, 8));
    trace.hops = hop + 1;
    const hopFts = escapeFtsQuery(hopTerms.join(' '));
    const next: number[] = [];
    for (const scope of ['project', 'general'] as const) {
      const scopedIds = localIdsFor(scope);
      if (scopedIds.length === 0) continue;
      for (const row of ctx.store.searchPassages(hopFts, needed, { libraryIds: scopedIds })) {
        if (!collected.has(row.id)) {
          collected.add(row.id);
          next.push(row.id); // only genuinely new passages seed the next hop
        }
      }
    }
    frontier = next;
  }
  return [...collected];
}

export async function collectEvidence(
  input: EvidenceScopeInput,
  ctx: ToolContext,
  trace?: RetrievalTrace,
): Promise<EvidencePointer[]> {
  const explicitPassages = input.passageIds ?? [];
  if (explicitPassages.length > 0) return ctx.store.getEvidencePointers(explicitPassages).slice(0, POINTER_LIMIT);

  const query = input.query?.trim();
  if (!query) return [];
  const tiers = defaultTiers(input);
  if (input.includeWeb === true && !tiers.includes('web')) tiers.push('web');
  // Per-channel recall width. Wide recall + RRF fusion + cross-encoder rerank is
  // what makes the semantic channel usable; a narrow single list cannot.
  const pool = Math.min(30, Math.max(12, (input.limit ?? 6) * 3));
  // Still gates whether LOWER tiers (MCP / web) are consulted at all. Local
  // enhancement channels below are never gated by it.
  const enough = Math.min(Math.max(1, Math.min(input.limit, 6)), 3);
  // A long claim (up to 30k chars) is one giant FTS token with no whitespace and can
  // never match. Retrieve with extracted keywords first instead of probing the whole text.
  const longQuery = query.length > 2000;
  const leadingKeywords = longQuery ? queryKeywords(query) : [];
  if (longQuery && trace && leadingKeywords.length > 0) trace.usedKeywords = leadingKeywords;
  const fts = escapeFtsQuery(longQuery && leadingKeywords.length > 0
    ? leadingKeywords.join(' ')
    : query);
  const explicit = input.libraryIds?.filter((id) => Boolean(ctx.store.getLibrary(id)));

  const localIdsFor = (scope: 'project' | 'general'): number[] => {
    if (explicit) return explicit.filter((id) => ctx.store.getLibrary(id)?.scope === scope);
    if (!tiers.includes(scope)) return [];
    if (scope === 'project') {
      const library = input.draftId
        ? ctx.store.listLibraries('project').find((item) => item.draft_id === input.draftId)
        : undefined;
      return library ? [library.id] : [];
    }
    return ctx.store.listLibraries('general').map((library) => library.id);
  };

  // Tier ladder in the user-configured order (Settings > 核查顺序). A tier is
  // consulted only while the tiers above it did not produce enough passages;
  // once `enough` is reached, lower tiers are skipped. Default order is the
  // historical project > general > mcp > web, so behaviour is unchanged unless
  // the user customizes it. SAG is an independent local dimension, not in the ladder.
  const order: OrderedTier[] = ctx.config.retrieval?.tierOrder ?? DEFAULT_TIER_ORDER;
  const localTiersInOrder = order.filter((tier) => tier === 'project' || tier === 'general');

  /** Ranked local recall channels; fused with RRF after all of them have run. */
  const localLists: RankedList[] = [];
  /** Live external ids (MCP / web) and legacy SAG, kept in tier order. */
  const externalIds: number[] = [];
  let found = 0;

  for (const tier of order) {
    // Enough evidence already found: stop consulting lower-priority tiers.
    if (found >= enough) break;

    if (tier === 'project' || tier === 'general') {
      if (!tiers.includes(tier)) continue;
      const scopedIds = localIdsFor(tier);
      if (scopedIds.length > 0) {
        const rows = ctx.store.searchPassages(fts, pool, { libraryIds: scopedIds });
        if (rows.length > 0) localLists.push({ ids: rows.map((row) => row.id), weight: 1 });
        found += rows.length;
      }
    } else if (tier === 'mcp') {
      if (tiers.includes('mcp')) {
        const live = await collectLiveMcp(query, neededForExternal(input), ctx);
        externalIds.push(...live);
        found += live.length;
      }
    } else if (tier === 'web') {
      // Web stays opt-in no matter where it sits in the ladder.
      if (tiers.includes('web') && input.includeWeb !== false && webConfig(ctx).enabled) {
        // Full Chinese sentences retrieve poorly from web engines: they carry
        // no word boundaries and get tokenized into common single characters.
        // Search with identifying proper nouns/keywords for complex claims, and
        // record them in the trace so the UI can show what was actually queried.
        const complex = query.length > 40 || splitClaimClauses(query).length > 1;
        const keywords = complex ? queryKeywords(query) : [];
        const webQuery = keywords.length > 0 ? keywords.join(' ') : query;
        if (trace && keywords.length > 0) trace.usedKeywords = keywords;
        const live = await collectLiveWeb(webQuery, neededForExternal(input), ctx);
        externalIds.push(...live);
        found += live.length;
      }
    }
  }

  // Local enhancement channels. They used to live inside the tier loop and were
  // skipped whenever the first lexical pass already returned `enough` hits — which
  // is exactly why semantic recall looked broken on any library that answers
  // keyword queries. They now always run when a local tier is in scope.
  const localActive = localTiersInOrder.some((scope) => localIdsFor(scope).length > 0);
  if (localActive) {
    const pushList = (ids: number[], weight: number) => {
      const unique = [...new Set(ids)];
      if (unique.length > 0) localLists.push({ ids: unique, weight });
    };

    // A full sentence is one FTS token under unicode61, so retry with extracted
    // keywords when the literal probe matched nothing.
    if (found === 0 && query.length >= 8) {
      const keywords = queryKeywords(query);
      if (keywords.length > 0) {
        if (trace) trace.usedKeywords = keywords;
        const keywordFts = escapeFtsQuery(keywords.join(' '));
        for (const scope of localTiersInOrder) {
          const retryIds = localIdsFor(scope);
          if (retryIds.length === 0) continue;
          pushList(ctx.store.searchPassages(keywordFts, pool, { libraryIds: retryIds }).map((row) => row.id), 0.8);
        }
      }
    }

    // Multi-clause long claims: retrieve each sub-proposition separately. Without
    // this, one OR query is ranked by the loudest names and the evidence for
    // secondary clauses never enters the pool — the "long sentences cannot be
    // found" shape the user reported.
    const clauseFts = clauseScopedFts(query);
    if (clauseFts.length > 0) {
      const clauseIds: number[] = [];
      for (const scope of localTiersInOrder) {
        const scopedIds = localIdsFor(scope);
        if (scopedIds.length === 0) continue;
        for (const ftsQuery of clauseFts) {
          for (const row of ctx.store.searchPassages(ftsQuery, pool, { libraryIds: scopedIds })) {
            if (!clauseIds.includes(row.id)) clauseIds.push(row.id);
          }
        }
      }
      pushList(clauseIds, 0.9);
    }

    // LLM query rewriting: for complex claims, ask the model for several
    // paraphrased retrieval angles, then FTS each. These are SEARCH QUERIES only —
    // never evidence, never a citation. rewriteQueries silently returns [] on any
    // failure, so the literal path stays authoritative.
    if (input.enhanceRetrieval === true && isComplexQuery(query) && checkModelConfig(ctx.config).available) {
      const rewritten = await rewriteQueries(query, ctx.store, ctx.config);
      if (rewritten.queries.length > 0) {
        if (trace) trace.rewritten = rewritten.queries;
        const angleIds: number[] = [];
        for (const angle of rewritten.queries) {
          const angleFts = escapeFtsQuery(angle);
          for (const scope of localTiersInOrder) {
            const scopedIds = localIdsFor(scope);
            if (scopedIds.length === 0) continue;
            for (const row of ctx.store.searchPassages(angleFts, pool, { libraryIds: scopedIds })) {
              if (!angleIds.includes(row.id)) angleIds.push(row.id);
            }
          }
        }
        pushList(angleIds, 0.8);
      }
    }

    // Semantic-vector recall (opt-in in Settings). Ranks passages by embedding
    // cosine similarity so a paraphrased claim still finds its source. Fully
    // failure-isolated: no ids on error, main path unaffected.
    if (input.enhanceRetrieval === true && ctx.config.semantic?.enabled === true) {
      try {
        const scopes = localTiersInOrder.flatMap((scope) => localIdsFor(scope));
        const sem = await semanticSearch(query, ctx.store, ctx.config, {
          libraryIds: scopes.length ? scopes : undefined,
          limit: pool,
        });
        pushList(sem.ids, 1.2);
        if (trace) trace.semanticHits = sem.ids.length;
      } catch {
        // Semantic tier is an enhancement; never break verification.
      }
    }

    // Multi-hop bridging only widens a thin pool; skip it once recall is healthy.
    const seedIds = localLists.flatMap((list) => list.ids);
    if (trace && seedIds.length > 0 && seedIds.length < enough) {
      const expanded = multihopLocalRecall([...new Set(seedIds)], query, ctx, trace, localIdsFor, pool);
      pushList(expanded, 0.6);
    }
  }

  // Fuse every channel by rank, not by insertion order, so a semantic hit that
  // ranks 2nd in its own channel is not buried behind keyword hits.
  let localIds = reciprocalRankFusion(localLists).slice(0, pool);

  // Cross-encoder rerank over the fused pool: the biggest precision lever, and it
  // only reorders what retrieval already found. The rerank window is capped so a
  // CPU cross-encoder cannot dominate verification latency.
  if (localIds.length > 1 && ctx.config.semantic?.rerank?.enabled === true) {
    const head = localIds.slice(0, RERANK_WINDOW);
    const candidates = ctx.store.getEvidencePointers(head)
      .map((pointer) => ({ id: pointer.passageId, text: pointer.text }));
    const outcome = await rerankCandidates(query, candidates, ctx.config, POINTER_LIMIT);
    if (outcome.applied) {
      localIds = [...outcome.ids, ...localIds.slice(RERANK_WINDOW)];
      if (trace) trace.reranked = true;
    }
  }

  // Legacy standalone SAG CLI tier. Disabled by default now that SAG Wiki is
  // reached through its MCP source (config.sag.mcpOnly). Kept for rollback.
  if (!ctx.config.sag.mcpOnly && tiers.includes('sag') && input.includeSag !== false) {
    const sag = await sagSearch(ctx.config, query, Math.min(input.limit, 8));
    for (const hit of sag.hits) {
      const snippet = hit.content.trim()
        ? ctx.store.addSagSnippet({
            path: hit.path, heading: hit.heading, startLine: hit.startLine,
            endLine: hit.endLine, content: hit.content,
          })
        : undefined;
      if (snippet) externalIds.push(SAG_ID_BASE + snippet.id);
    }
  }

  return ctx.store.getEvidencePointers([...localIds, ...externalIds]).slice(0, POINTER_LIMIT);
}

/** How many fused candidates a cross-encoder may reorder, and how many pointers the model sees. */

/** How many fused candidates a cross-encoder may reorder, and how many pointers the model sees. */
export const RERANK_WINDOW = 16;

export const POINTER_LIMIT = 12;

/** External (MCP / web) channels keep their original narrow width: they cost money and latency. */

/** External (MCP / web) channels keep their original narrow width: they cost money and latency. */
export function neededForExternal(input: EvidenceScopeInput): number {
  return Math.max(1, Math.min(input.limit, 6));
}

/**
 * Bump this whenever the verification prompt, citation guards or retrieval logic
 * change. It invalidates stored results so an algorithm upgrade is actually visible
 * instead of being masked by a cached verdict from the old code.
 */
