// Query-term coverage scoring for external snippets.
//
// MCP sources are heterogeneous: some return a relevance score, many (SAG's fast
// keyword mode among them) return none at all. RRF fuses by rank, so a channel
// with no usable ordering is indistinguishable from a random one — it lands at
// the tail of the fused list and the pointer cap truncates it. This module
// derives a comparable ordering from the only signal every source provides:
// how much of the query the snippet actually contains.

import { extractKeywords, extractProperNouns } from '../evidence.js';

/**
 * Terms worth scoring against: proper nouns first (they carry the identity of a
 * claim), then frequency-ranked keywords. Duplicates are dropped so a name that
 * is also a frequent word does not count twice.
 */
export function queryTerms(text: string, max = 12): string[] {
  const terms = [...extractProperNouns(text, 8), ...extractKeywords(text, 8)]
    .map((term) => term.trim())
    .filter((term) => term.length >= 2);
  const whole = text.trim().toLowerCase();
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const term of terms) {
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    // The extractor sometimes returns the entire claim as one "proper noun".
    // Keeping it would load an eight-character weight that no snippet can match
    // unless it repeats the claim verbatim, which drags every partial match down
    // through the relevance floor. A term that *is* the whole query is only
    // dropped when it is not the sole candidate (otherwise a two-character query
    // would lose its only signal).
    if (key === whole && terms.length > 1) continue;
    seen.add(key);
    unique.push(term);
    if (unique.length >= max) break;
  }
  return unique;
}

/**
 * Weighted share of the query terms found in `text`, in [0, 1].
 *
 * Weight is capped term length: a two-character token matches almost any Chinese
 * passage ("皇帝", "天下"), so letting it weigh as much as "征西大将军" would
 * rank unrelated material above the real hit. No terms -> 0.5, a neutral value:
 * a source must not be penalised just because the query yielded nothing scorable.
 */
export function coverageScore(terms: string[], text: string): number {
  if (terms.length === 0) return 0.5;
  const haystack = text.toLowerCase();
  let total = 0;
  let hit = 0;
  for (const term of terms) {
    const weight = Math.min(term.length, 8);
    total += weight;
    if (haystack.includes(term.toLowerCase())) hit += weight;
  }
  if (total === 0) return 0.5;
  return Math.round((hit / total) * 1000) / 1000;
}

/**
 * Default relevance floor for a normalized snippet.
 *
 * Chosen to drop the observed failure mode (an unrelated corpus answering a
 * query about 嵇康/广陵散 with a government-work-report compilation: coverage 0)
 * while keeping partial support alive — a snippet that carries one of three
 * identifying terms is still worth showing to the model as partial evidence.
 */
export const DEFAULT_MIN_COVERAGE = 0.2;
