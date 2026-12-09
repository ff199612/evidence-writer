// Trim a retrieved passage down to the sentences that actually answer the query.
//
// A statute library returns whole articles — 300 to 430 characters, often several
// paragraphs joined by blank lines (one sample opened with 第十六条 and 第十九条
// glued together). Rendered in a candidate card that reads as a wall of text: the
// author cannot tell which clause is the one that matched, so the list looks
// irrelevant even when the right provision is in it.
//
// Keeping the best-scoring sentences preserves the evidence verbatim (no paraphrase,
// no ellipsis in the middle of a clause) while cutting the card to a readable size.

import { claimQuoteRelevance } from './evidence.js';

/** Sentences are split on Chinese and Latin terminators, keeping the punctuation. */
function splitSentences(text: string): string[] {
  const parts = text
    .replace(/\r\n?/g, '\n')
    .split(/(?<=[。；！？!?;])|\n+/g)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts;
}

/**
 * Return at most `maxChars` of the most query-relevant sentences, in original order.
 *
 * Order is preserved deliberately: a legal provision read out of sequence changes
 * meaning, so a trimmed excerpt must remain a contiguous, ordered run.
 */
export function trimToRelevantExcerpt(
  query: string,
  text: string,
  maxChars = 160,
  maxSentences = 2,
): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;

  const sentences = splitSentences(clean);
  if (sentences.length <= 1) {
    // A single long clause: cut at a punctuation mark near the budget when possible.
    return clipAtBoundary(clean, maxChars);
  }

  const scored = sentences.map((sentence, index) => ({
    sentence,
    index,
    score: claimQuoteRelevance(query, sentence) ?? 0,
  }));

  // Take the single best sentence first. A neighbour is added only when it scores
  // nearly as well — provisions often split a rule from its condition across two
  // sentences, but a merely adjacent clause is usually a different article and
  // including it dilutes the excerpt (第十六条 next to the 第十七条 that actually
  // matched).
  const best = [...scored].sort((a, b) => b.score - a.score || a.index - b.index)[0];
  const chosen = [best];
  if (maxSentences > 1) {
    const neighbour = scored
      .filter((item) => (item.index === best.index - 1 || item.index === best.index + 1))
      .sort((a, b) => b.score - a.score)[0];
    if (neighbour && neighbour.score >= best.score * 0.75) chosen.push(neighbour);
  }

  const ordered = chosen.sort((a, b) => a.index - b.index).map((item) => item.sentence);
  let excerpt = ordered.join('');
  while (excerpt.length > maxChars && ordered.length > 1) {
    // Drop the lower scoring end first so the strongest sentence survives.
    ordered.splice(ordered[ordered.length - 1].length < ordered[0].length ? ordered.length - 1 : 0, 1);
    excerpt = ordered.join('');
  }
  return excerpt.length > maxChars ? clipAtBoundary(excerpt, maxChars) : excerpt;
}

/** Cut at the last sentence terminator before the budget, else hard-clip with an ellipsis. */
function clipAtBoundary(text: string, maxChars: number): string {
  const window = text.slice(0, maxChars);
  const lastStop = Math.max(
    window.lastIndexOf('。'), window.lastIndexOf('；'),
    window.lastIndexOf('！'), window.lastIndexOf('？'), window.lastIndexOf('.'),
  );
  if (lastStop >= maxChars * 0.5) return window.slice(0, lastStop + 1);
  return `${window.trimEnd()}…`;
}
