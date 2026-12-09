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
import { textFingerprint } from '../mcp/normalize.js';
import { allocateQueryBudget } from '../mcp/plan.js';
import { parseScopePaths } from '../mcp/scope.js';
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

/** One source's ranked contribution plus the trace entry describing what it did. */
export interface McpSourceOutcome {
  name: string;
  hits: number;
  queries: string[];
  /** Snippets folded into an earlier source's passage (same text, another server). */
  merged?: number;
  error?: string;
}

export interface McpChannel {
  /** One ranked list per source, best first; feeds RRF alongside the local channels. */
  lists: RankedList[];
  /** External ids in overall source order, for callers that need them directly. */
  ids: number[];
  sources: McpSourceOutcome[];
}

function parsePaths(raw: string | undefined): string[] {
  // Stored scopes may predate normalisation, so clean them on the way out too.
  return raw ? parseScopePaths(raw) : [];
}

/**
 * Collect the live MCP tier.
 *
 * Each source returns a *ranked list* rather than a bag of ids: the bridge scores
 * every snippet (provider score when present, query-term coverage otherwise) and
 * keeps the order, so the fusion stage can compare MCP hits against local ones
 * instead of appending them behind a 12-pointer cap. Per-source weight comes from
 * config; a source that returns nothing contributes no list at all.
 */
export async function collectLiveMcp(
  query: string,
  limit: number,
  ctx: ToolContext,
  options: { rewritten?: string[] } = {},
): Promise<McpChannel> {
  const sources = ctx.store.listMcpSources(true);
  // Total fan-out is budgeted, not just per source: see allocateQueryBudget.
  const budgets = allocateQueryBudget(
    sources.map((source) => ({ weight: source.weight, maxQueries: source.max_queries })),
  );
  const settled = await Promise.allSettled(sources.map(async (source, sourceIndex) => {
    const plans: string[] = [];
    const hits = await queryMcpSource(source, query, Math.min(limit, 8), 4000, {
      rewritten: options.rewritten,
      scopePaths: parsePaths(source.paths),
      maxQueries: budgets[sourceIndex] ?? 1,
      ...(source.min_coverage !== undefined && source.min_coverage !== null
        ? { minCoverage: source.min_coverage } : {}),
      onProbed: (caps) => {
        try {
          ctx.store.setMcpCapabilities(source.id, JSON.stringify(caps));
        } catch {
          // Persisting the probe is an optimization; never fail a search over it.
        }
      },
      onPlan: (plan) => plans.push(...plan.queries),
      onCall: (outcome) => {
        // Daily rollup survives restarts; the in-memory metrics do not.
        try {
          ctx.store.recordMcpSourceStat(outcome);
        } catch {
          // Statistics are never allowed to fail a verification.
        }
      },
    });
    return { hits, plans };
  }));

  const channel: McpChannel = { lists: [], ids: [], sources: [] };
  // Sources are consumed in configured order (which is also preference order), so
  // when two servers index the same book the earlier one owns the snippet — but
  // the later one is recorded on it, because "how many sources agree" is exactly
  // what a writer needs to judge independence.
  const claimed = new Map<string, { id: number; name: string }>();
  settled.forEach((result, index) => {
    if (result.status !== 'fulfilled') {
      // One failing MCP source must not break the whole verification, but it must
      // not vanish silently either: the trace keeps the reason.
      channel.sources.push({
        name: sources[index].name,
        hits: 0,
        queries: [],
        error: (result.reason as Error).message.slice(0, 200),
      });
      return;
    }
    const ids: number[] = [];
    let merged = 0;
    for (const hit of result.value.hits) {
      const text = hit.text.trim();
      if (!text) continue;
      // Same paragraph, different server: content fingerprint, not path.
      const fingerprint = textFingerprint(text);
      const owner = claimed.get(fingerprint);
      if (owner) {
        ctx.store.addExternalSnippetSeen(owner.id, {
          name: sources[index].name,
          path: hit.path || `mcp://${sources[index].name}`,
          ...(hit.locator ? { locator: hit.locator } : {}),
        });
        merged += 1;
        continue;
      }
      const snippet = ctx.store.addExternalSnippet({
        kind: 'mcp',
        sourcePath: hit.path || `mcp://${sources[index].name}`,
        title: hit.title,
        url: hit.url,
        heading: hit.heading,
        lineStart: hit.lineStart,
        lineEnd: hit.lineEnd,
        text,
        fetchedAt: new Date().toISOString(),
      });
      if (!snippet) continue;
      claimed.set(fingerprint, { id: snippet.id, name: sources[index].name });
      ids.push(EXTERNAL_ID_BASE + snippet.id);
    }
    const unique = [...new Set(ids)];
    if (unique.length > 0) {
      channel.lists.push({ ids: unique, weight: sources[index].weight ?? 1 } as RankedList);
    }
    channel.ids.push(...unique);
    channel.sources.push({
      name: sources[index].name,
      hits: unique.length,
      queries: result.value.plans,
      ...(merged > 0 ? { merged } : {}),
    });
  });
  return channel;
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
/**
 * Alternate spellings of the quantities a query mentions.
 *
 * Chinese writes percentages as 百分之四 while statutes and tables write 4%. The two
 * are the same number and no lexical matcher connects them, so a claim quoting a
 * provision in the formal register could not find the provision written in digits.
 * Only unambiguous forms are converted: the result must parse back to the same value.
 */
export function numericVariants(query: string): string[] {
  const out: string[] = [];
  const DIGIT: Record<string, number> = {
    零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  };
  const toNumber = (text: string): number | undefined => {
    if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
    // Handles 四 / 十四 / 二十四 / 一百 — the range percentages actually use.
    let total = 0;
    let section = 0;
    let current = 0;
    for (const ch of text) {
      if (ch in DIGIT) { current = DIGIT[ch]; continue; }
      if (ch === '十') { section += (current || 1) * 10; current = 0; continue; }
      if (ch === '百') { section += (current || 1) * 100; current = 0; continue; }
      return undefined;
    }
    total = section + current;
    return total > 0 ? total : undefined;
  };

  // 百分之四 -> 4%, 百分之二点五 -> 2.5%
  //
  // Decimals must round-trip or the variant is worse than no variant: 百分之二点五
  // converted to 2% would match a passage stating a different requirement and drop
  // the one that agrees.
  const toPointNumber = (text: string): number | undefined => {
    const parts = text.split('点');
    if (parts.length === 1) return toNumber(text);
    if (parts.length !== 2) return undefined;
    const whole = toNumber(parts[0]);
    const decimals = [...parts[1]].map((ch) => DIGIT[ch]);
    if (whole === undefined || decimals.some((digit) => digit === undefined)) return undefined;
    return Number(`${whole}.${decimals.join('')}`);
  };
  for (const match of query.matchAll(/百分之([零一二两三四五六七八九十百点\d]+)/g)) {
    const value = toPointNumber(match[1]);
    if (value !== undefined) out.push(`${value}%`, `${value}％`);
  }
  // 4% -> 百分之四 (only for whole numbers, where the reverse form is unambiguous)
  const CN = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  const toChinese = (value: number): string | undefined => {
    if (!Number.isInteger(value) || value < 0 || value > 100) return undefined;
    if (value < 10) return CN[value];
    if (value === 10) return '十';
    if (value < 20) return `十${CN[value % 10]}`;
    if (value < 100) return `${CN[Math.floor(value / 10)]}十${value % 10 ? CN[value % 10] : ''}`;
    return value === 100 ? '一百' : undefined;
  };
  for (const match of query.matchAll(/(\d+(?:\.\d+)?)\s*[%％]/g)) {
    const chinese = toChinese(Number(match[1]));
    if (chinese) out.push(`百分之${chinese}`);
  }
  return [...new Set(out)];
}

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
  const expanded = expandKeywords(unique, 10)
    .map((term) => term.trim())
    .filter((term) => term.length >= 2)
    .slice(0, 10);

  // Numeric forms of the same quantity.
  //
  // A statute writes 杠杆率不得低于4%; a manuscript citing it writes 百分之四. Neither
  // FTS nor the model reconciles them, so verifying "商业银行的杠杆率不得低于百分之四"
  // against the passage that says exactly that returned unclear with "未载明百分之四".
  // Both spellings are added so either form in the corpus can match.
  for (const variant of numericVariants(query)) {
    if (!expanded.includes(variant)) expanded.push(variant);
  }

  // A short query whose only "keyword" is itself will be quoted as one FTS phrase,
  // and a phrase matches only text containing it verbatim. Measured on the statute
  // library: "资本充足率要求" matched 0 rows while "资本充足率" matched 2 and
  // "资本充足率" OR "要求" matched 4. Chinese has no spaces, so a compound query like
  // this can never appear literally in prose — asking "资本充足率要求" returned
  // "no evidence" over a library that answers it in several places.
  //
  // Only fires when nothing was split off, so a well-tokenised query is untouched.
  if (expanded.length === 1 && expanded[0].length > 4 && /[\u4e00-\u9fff]/.test(expanded[0])) {
    const parts = splitCompoundTerm(expanded[0]);
    return [...new Set([...expanded, ...parts])].slice(0, 10);
  }
  return expanded;
}

/**
 * Split a compound Chinese term into retrievable pieces, longest first.
 *
 * Deliberately not a plain bigram sweep: sliding a 2-character window over
 * "资本充足率要求" yields "充足率", which matches nothing because it straddles a word
 * boundary. Candidates are therefore whole suffixes/prefixes of length >= 2, and the
 * trailing segment after a known 2-3 character function word — 要求, 规定, 标准 and
 * friends are common query tails that do not belong to the term itself.
 */
// Interrogative tails matter as much as noun ones: a typed question ("…是多少",
// "…有哪些") ends in words that are never part of the term being asked about.
const QUERY_TAIL_RE = /(是多少|有多少|是什么|有哪些|怎么样|为什么|是什么|如何|多少|哪些|什么|要求|规定|标准|情况|问题|内容|条件|方法|措施|范围|方式|口径|数据|信息|政策)$/;

function splitCompoundTerm(term: string): string[] {
  const out: string[] = [];
  const tail = term.match(QUERY_TAIL_RE);
  const head = tail ? term.slice(0, term.length - tail[1].length) : term;
  if (head.length >= 2 && head !== term) out.push(head);
  if (tail && tail[1].length >= 2) out.push(tail[1]);

  // Matchable substrings, longest first.
  //
  // A tail rule alone is not enough. "最低资本要求" splits into head 最低资本 (which
  // matches nothing — the statutes say 资本要求) plus 要求. Measured on the statute
  // library, the substrings that actually exist are 资本要求 and 要求, so the useful
  // piece sits in the middle. Sliding windows over the head recover it, ordered long
  // to short so a compound noun is preferred over its fragments.
  const seed = head.length >= 4 ? head : term;
  for (let len = Math.min(4, seed.length - 1); len >= 3; len -= 1) {
    for (let start = 0; start + len <= seed.length; start += 1) {
      const piece = seed.slice(start, start + len);
      if (!out.includes(piece)) out.push(piece);
    }
  }
  return out.filter((part) => part.length >= 2);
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
  /** Why the live external tier was or was not consulted. */
  externalGate?: { consulted: boolean; reason: string; independentLocal: number };
  /** Per-source outcome of the live MCP tier (queries actually sent, hits, errors). */
  mcp?: Array<{ name: string; hits: number; queries: string[]; merged?: number; error?: string }>;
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
  const recallWidth = Number.isFinite(input.limit) ? Math.max(1, input.limit) : 6;
  const pool = Math.min(30, Math.max(12, recallWidth * 3));
  // Gates whether LOWER tiers (MCP / web) are consulted at all. Local enhancement
  // channels below are never gated by it.
  //
  // `input.limit` is optional at this layer: the tool schemas default it, but
  // collectEvidence is also called directly (SAG bridge, tests, callers that pass
  // only a claim). An undefined limit used to make this `NaN`, and every
  // comparison against NaN is false — so `consultExternal` became false and MCP
  // and web were silently skipped even with zero local evidence.
  const enough = Math.min(Math.max(1, Math.min(recallWidth, 6)), 3);
  // A long claim (up to 30k chars) is one giant FTS token with no whitespace and can
  // never match. Retrieve with extracted keywords first instead of probing the whole text.
  const longQuery = query.length > 2000;
  const leadingKeywords = longQuery ? queryKeywords(query) : [];
  if (longQuery && trace && leadingKeywords.length > 0) trace.usedKeywords = leadingKeywords;

  // A whole Chinese sentence is quoted as one FTS phrase, which only matches a
  // document containing it verbatim — "商业银行应当按照资本管理办法计算资本充足率"
  // returned zero local rows while "资本充足率" returned ten. That zero made the
  // coverage gate conclude "no independent evidence" on a library full of it.
  //
  // CJK text has no word delimiters, so the phrase match only works for short
  // queries. Anything beyond a handful of characters is retrieved by keyword.
  const isCjk = /[\u4e00-\u9fff]/.test(query);
  // The cutoff was > 8 characters, so a 7-character compound query was quoted whole
  // and matched nothing: "资本充足率要求" returned 0 pointers while the same words as
  // separate FTS terms returned 4 passages. Chinese compounds of 5-8 characters are
  // ordinary (资本充足率, 不良贷款率, 拨备覆盖率) and none of them appear verbatim in
  // prose next to their qualifier. Anything longer than a single term is now
  // tokenised; `queryKeywords` returns the whole term first, so precision for a real
  // single term is unaffected.
  const cjkSentence = isCjk && query.length > 4 && queryKeywords(query).length > 0;
  const keywordForFts = cjkSentence || longQuery ? queryKeywords(query) : [];
  if (trace && keywordForFts.length > 0 && trace.usedKeywords.length === 0) {
    trace.usedKeywords = keywordForFts;
  }
  const fts = escapeFtsQuery(keywordForFts.length > 0
    ? keywordForFts.join(' ')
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

  // Recall order in the user-configured sequence (Settings > 核查顺序). Local
  // tiers run first because they are free; external tiers are consulted in the
  // same configured relative order, but only when the coverage gate opens.
  // SAG is an independent local dimension, not in the ladder.
  const order: OrderedTier[] = ctx.config.retrieval?.tierOrder ?? DEFAULT_TIER_ORDER;
  const localTiersInOrder = order.filter((tier) => tier === 'project' || tier === 'general');
  const externalTiersInOrder = order.filter((tier) => tier === 'mcp' || tier === 'web');

  /** Ranked local recall channels; fused with RRF after all of them have run. */
  const localLists: RankedList[] = [];
  /** Ranked external lists (MCP per source, web as one list). */
  const externalLists: RankedList[] = [];
  /** Paraphrased angles the local rewrite stage produced; reusable by the MCP planner. */
  const rewrittenAngles: string[] = [];
  /** Ids that must stay behind the fused list: legacy SAG snippets. */
  const externalIds: number[] = [];
  /** All local rows returned, including self-referential ones. */
  let found = 0;
  /**
   * Local rows that may corroborate the claim. Self-referential (the draft's own
   * imported source) and preview-only rows do not count: three echoes of the
   * manuscript's own text used to satisfy the gate, which is why the external
   * tier was never consulted on a project that already held the source document.
   */
  let independent = 0;
  const draft = input.draftId ? ctx.store.getDraft(input.draftId) : undefined;
  const ownPath = draft?.source_path ? draft.source_path.replace(/\\/g, '/').toLowerCase() : '';
  const ownHash = draft?.source_hash ?? '';
  const isOwnSource = (row: { document_path?: string; file_hash?: string; preview_only?: number }): boolean => {
    if (row.preview_only) return true;
    if (ownHash && row.file_hash === ownHash) return true;
    return Boolean(ownPath && (row.document_path ?? '').replace(/\\/g, '/').toLowerCase() === ownPath);
  };

  for (const tier of localTiersInOrder) {
    if (!tiers.includes(tier)) continue;
    const scopedIds = localIdsFor(tier);
    if (scopedIds.length === 0) continue;
    const rows = ctx.store.searchPassages(fts, pool, { libraryIds: scopedIds });
    if (rows.length > 0) {
      // The configured order is a priority, not an absolute wall: a slightly
      // higher weight keeps the first tier's rank-1 hit ahead of the second
      // tier's rank-1 hit, while a much stronger hit from the lower tier can
      // still surface. The ladder used to stop at the first sufficient tier,
      // which meant the lower tier was never read at all.
      const rank = localTiersInOrder.indexOf(tier);
      localLists.push({ ids: rows.map((row) => row.id), weight: 1 - 0.02 * Math.max(0, rank) });
    }
    found += rows.length;
    independent += rows.filter((row) => !isOwnSource(row)).length;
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
        rewrittenAngles.push(...rewritten.queries);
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

  // ---- External tiers -------------------------------------------------------
  //
  // Coverage gate. The old rule stopped as soon as three local rows came back,
  // which on a project that had already imported its own source document meant
  // three echoes of the manuscript satisfied the gate and no external corpus was
  // ever asked. Coverage now counts only rows that can corroborate, and a long
  // claim always asks: that is exactly where independent material changes the
  // verdict.
  const complexClaim = query.length > 40 || splitClaimClauses(query).length > 1;
  const mcpWanted = tiers.includes('mcp') && externalTiersInOrder.includes('mcp');
  const webWanted = tiers.includes('web') && input.includeWeb !== false
    && webConfig(ctx).enabled && externalTiersInOrder.includes('web');
  // A source the caller deliberately selected is consulted regardless of how much
  // local material matched.
  //
  // The gate exists to avoid an external round trip when the local corpus already
  // answers the question. That reasoning does not apply to a tier the caller asked
  // for: choosing "MCP" or "联网" in the UI is a request to consult it, and letting
  // the gate veto it made those switches look broken — the pane showed only 通用库
  // hits because 18 local rows had already cleared a threshold of 3.
  //
  // Only an explicit `tiers` list counts as a request. The default ladder keeps the
  // coverage gate, otherwise every plain query would pay for an external call.
  const explicitTiers = Array.isArray(input.tiers) && input.tiers.length > 0;
  const explicitlyRequested = explicitTiers && (mcpWanted || webWanted);
  const consultExternal = independent < enough || complexClaim || explicitlyRequested;
  if (trace) {
    trace.externalGate = {
      consulted: consultExternal && (mcpWanted || webWanted),
      reason: explicitlyRequested && independent >= enough && !complexClaim
        ? `已勾选外部来源，强制执行（本地独立命中 ${independent} 条）`
        : !consultExternal
          ? `本地独立命中 ${independent} 条，已达 ${enough} 条门槛`
          : independent < enough
            ? `本地独立命中仅 ${independent} 条，不足 ${enough} 条`
            : '长断言：即使本地命中充足也需外部独立印证',
      independentLocal: independent,
    };
  }

  if (consultExternal) {
    for (const tier of externalTiersInOrder) {
      if (tier === 'mcp' && mcpWanted) {
        const channel = await collectLiveMcp(query, neededForExternal(input), ctx, {
          rewritten: rewrittenAngles,
        });
        externalLists.push(...channel.lists);
        if (trace) trace.mcp = channel.sources;
      } else if (tier === 'web' && webWanted) {
        // Full Chinese sentences retrieve poorly from web engines: they carry
        // no word boundaries and get tokenized into common single characters.
        // Search with identifying proper nouns/keywords for complex claims, and
        // record them in the trace so the UI can show what was actually queried.
        const keywords = complexClaim ? queryKeywords(query) : [];
        const webQuery = keywords.length > 0 ? keywords.join(' ') : query;
        if (trace && keywords.length > 0) trace.usedKeywords = keywords;
        const live = await collectLiveWeb(webQuery, neededForExternal(input), ctx);
        if (live.length > 0) externalLists.push({ ids: [...new Set(live)], weight: 0.8 });
      }
    }
  }

  // Fuse every channel by rank, not by insertion order: an external snippet that
  // ranks 2nd in its own list now competes with a local passage that ranks 2nd in
  // its, instead of being appended behind the 12-pointer cap.
  let fusedIds = reciprocalRankFusion([...localLists, ...externalLists]).slice(0, pool);

  // Cross-encoder rerank over the fused pool: the biggest precision lever, and it
  // only reorders what retrieval already found. The rerank window is capped so a
  // CPU cross-encoder cannot dominate verification latency.
  if (fusedIds.length > 1 && ctx.config.semantic?.rerank?.enabled === true) {
    const head = fusedIds.slice(0, RERANK_WINDOW);
    const candidates = ctx.store.getEvidencePointers(head)
      .map((pointer) => ({ id: pointer.passageId, text: pointer.text }));
    const outcome = await rerankCandidates(query, candidates, ctx.config, POINTER_LIMIT);
    if (outcome.applied) {
      fusedIds = [...outcome.ids, ...fusedIds.slice(RERANK_WINDOW)];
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

  // Rank fusion alone cannot surface external evidence when the local channel is
  // full of the draft's own text: a passage that appears in four local lists
  // accumulates four RRF contributions, while an external snippet appears in one
  // and loses every tie to the smaller local ids. With a 12-pointer window that
  // meant zero external passages reached the model even though the gate had just
  // decided they were necessary. When local coverage is entirely self-referential,
  // reserve room for the independent material instead of trusting the ranks.
  const externalCandidates = externalLists.flatMap((list) => list.ids);
  let finalIds = fusedIds;
  if (independent === 0 && externalCandidates.length > 0) {
    const reserved = Math.min(RESERVED_EXTERNAL_POINTERS, externalCandidates.length);
    const externalSet = new Set(externalCandidates);
    const localHead = fusedIds.filter((id) => !externalSet.has(id));
    const keep = Math.max(0, POINTER_LIMIT - reserved);
    finalIds = [
      ...localHead.slice(0, keep),
      ...externalCandidates.slice(0, reserved),
      ...localHead.slice(keep),
    ];
  }

  // Honour the caller's limit. This used to slice to POINTER_LIMIT (12) regardless,
  // so a `limit: 6` request returned twelve passages — six of them pure noise. The
  // verifier then fed all twelve to the model, which mis-attributed quotes across the
  // extras and cited passage ids that were not even in the set. The hard cap stays as
  // an upper bound, but recall width now decides.
  const take = Math.min(recallWidth, POINTER_LIMIT);
  return ctx.store.getEvidencePointers([...finalIds, ...externalIds]).slice(0, take);
}

/** How many fused candidates a cross-encoder may reorder, and how many pointers the model sees. */

/** How many fused candidates a cross-encoder may reorder, and how many pointers the model sees. */
export const RERANK_WINDOW = 16;

export const POINTER_LIMIT = 12;

/**
 * Slots kept for live external evidence when every local hit is self-referential.
 * Four is enough for the model to see corroboration or contradiction without
 * pushing the draft's own wording out of the request.
 */
export const RESERVED_EXTERNAL_POINTERS = 4;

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
