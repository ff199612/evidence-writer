/**
 * Configurable evidence-tier priority ("核查顺序").
 *
 * The four orderable tiers are the fallback ladder the user sees in settings:
 *   project library > general library > external MCP (live) > web (live, opt-in)
 * SAG Wiki is an independent local dimension and is deliberately not part of
 * this order — it is always queried when its chip is on.
 *
 * Web stays opt-in regardless of where it is placed: a user can put it first
 * in the ladder, but no claim is sent out unless web check is explicitly
 * enabled and the web tier is selected for that call.
 */

export const ORDERABLE_TIERS = ['project', 'general', 'mcp', 'web'] as const;
export type RetrievalTier = typeof ORDERABLE_TIERS[number];
/** All tiers known to the retrieval engine, including the independent SAG dimension. */
export const ALL_TIERS = ['project', 'general', 'mcp', 'sag', 'web'] as const;
export type EvidenceTier = typeof ALL_TIERS[number];

export const DEFAULT_TIER_ORDER: RetrievalTier[] = ['project', 'general', 'mcp', 'web'];

/** Normalize a persisted/UI-supplied order: keep first occurrence of valid tiers, append any missing ones. */
export function normalizeTierOrder(value: unknown): RetrievalTier[] {
  const valid = new Set<string>(ORDERABLE_TIERS);
  const seen = new Set<RetrievalTier>();
  const result: RetrievalTier[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && valid.has(item) && !seen.has(item as RetrievalTier)) {
        seen.add(item as RetrievalTier);
        result.push(item as RetrievalTier);
      }
    }
  }
  for (const tier of DEFAULT_TIER_ORDER) {
    if (!seen.has(tier)) result.push(tier);
  }
  return result;
}

export function tierOrderDescription(order: RetrievalTier[]): string {
  const labels: Record<RetrievalTier, string> = {
    project: '项目知识库', general: '通用知识库', mcp: '外部 MCP 知识库', web: '联网核查',
  };
  return normalizeTierOrder(order).map((tier) => labels[tier]).join(' ＞ ');
}
