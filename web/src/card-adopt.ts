import { escapeHtmlText } from './text-range.js';

/**
 * Decide what "采纳到正文" should do with a card's suggested rewrite.
 *
 * Kept separate from the component because the decision is easy to get subtly
 * wrong and impossible to see: the editor replaces the *first* occurrence of the
 * target string, so a target that appears twice silently rewrites the wrong
 * paragraph, and a target that only exists across a tag boundary (or differs
 * only by an HTML entity) gets inserted as a duplicate paragraph instead.
 */

export interface SuggestionSource {
  suggestion?: string | null;
  suggestionTarget?: string | null;
}

export type AdoptionPlan =
  | { kind: 'none'; reason: string }
  | { kind: 'insert'; html: string }
  | { kind: 'replace'; target: string; replacement: string; occurrences: number };

/**
 * Flatten editor HTML to the plain text the reader sees.
 *
 * Entities collapse to a space rather than being decoded on purpose: matching
 * against the rendered text is done in the editor, which already compares plain
 * text, and decoding here would produce offsets that do not line up with what
 * `locateTextRange` searches.
 */
export function htmlToPlainText(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/&[a-z]+;/gi, ' ');
}

/** Number of non-overlapping occurrences of `needle` in `haystack`. */
export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

export function planAdoption(card: SuggestionSource, plainDraft: string): AdoptionPlan {
  const replacement = (card.suggestion ?? '').trim();
  if (!replacement) return { kind: 'none', reason: '该卡片没有可采纳的修改建议' };

  const target = (card.suggestionTarget ?? '').trim();
  if (!target) return { kind: 'none', reason: '该卡片没有可采纳的修改建议' };

  // A claim typed into "核验选中句" often does not exist verbatim in the draft.
  // Replacing would silently fail, so offer it as an inserted paragraph instead.
  const occurrences = countOccurrences(plainDraft, target);
  if (occurrences === 0) {
    return { kind: 'insert', html: `<p>${escapeHtmlText(replacement)}</p>` };
  }
  return { kind: 'replace', target, replacement, occurrences };
}
