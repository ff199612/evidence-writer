/**
 * Reciprocal Rank Fusion (RRF) — merges several ranked recall lists into one.
 *
 * WHY: each recall channel (FTS5 keywords, sub-clause FTS, LLM-rewritten angles,
 * semantic vectors, multi-hop bridging) only knows its own ranking. Appending
 * channels in insertion order silently buries the semantic hits behind whatever
 * the keyword channel happened to return first, and the 12-pointer cap then
 * drops them. RRF instead scores every candidate by the ranks it achieved in
 * every list, so a passage that is 2nd in one channel beats one that is 9th in
 * another — without needing comparable raw scores across channels.
 *
 * Score for a candidate: sum over lists of weight / (k + rank), rank starting at 1.
 */

export interface RankedList {
  /** Passage ids, best first. A repeated id inside one list counts only once. */
  ids: number[];
  /** Channel weight; 1 is neutral. Use >1 to favour a channel, <1 to dampen it. */
  weight?: number;
}

/** Standard RRF smoothing constant. Higher values flatten the rank differences. */
export const RRF_K = 60;

/** Accumulated RRF score per candidate id. */
export function rrfScores(lists: RankedList[], k: number = RRF_K): Map<number, number> {
  const scores = new Map<number, number>();
  for (const list of lists) {
    const weight = list.weight ?? 1;
    const seen = new Set<number>();
    for (let index = 0; index < list.ids.length; index += 1) {
      const id = list.ids[index];
      if (seen.has(id)) continue;
      seen.add(id);
      scores.set(id, (scores.get(id) ?? 0) + weight / (k + index + 1));
    }
  }
  return scores;
}

/** Fused ids, best first. Ties break on ascending id so results are deterministic. */
export function reciprocalRankFusion(lists: RankedList[], k: number = RRF_K): number[] {
  return [...rrfScores(lists, k).entries()]
    .sort((a, b) => (b[1] - a[1]) || (a[0] - b[0]))
    .map(([id]) => id);
}
