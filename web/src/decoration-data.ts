import type { BatchResult, Verdict } from './api';

/** One paragraph gutter marker, keyed to verify_document's 1-based paragraph index. */
export interface ParagraphMark {
  index: number;
  verdict: Verdict;
  count: number;
}

export interface KeywordRange {
  start: number;
  end: number;
  keyword: string;
}

/** Derive gutter markers from an existing full-text verification result. No model call. */
export function paragraphMarksFromBatch(batch: BatchResult | null): ParagraphMark[] {
  if (!batch) return [];
  return (batch.paragraphs ?? [])
    .filter((paragraph) => paragraph.index > 0)
    .map((paragraph) => ({
      index: paragraph.index,
      verdict: paragraph.verdict,
      count: paragraph.evidenceCards?.length ?? 0,
    }));
}

/**
 * Deterministic keyword offsets for inline highlighting.
 * Overlapping hits are resolved in favour of the longer keyword so short
 * substrings never paint over a more specific term.
 */
export function findKeywordRanges(text: string, keywords: string[]): KeywordRange[] {
  const clean = [...new Set(keywords.map((keyword) => keyword.trim()).filter((keyword) => keyword.length >= 2))].slice(0, 12);
  if (!text || clean.length === 0) return [];
  const lower = text.toLowerCase();
  const found: KeywordRange[] = [];
  for (const keyword of clean) {
    const needle = keyword.toLowerCase();
    let start = lower.indexOf(needle);
    while (start >= 0) {
      found.push({ start, end: start + needle.length, keyword });
      start = lower.indexOf(needle, start + needle.length);
    }
  }
  const longestFirst = [...found].sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const kept: KeywordRange[] = [];
  for (const range of longestFirst) {
    if (kept.some((other) => range.start >= other.start && range.end <= other.end)) continue;
    kept.push(range);
  }
  return kept.sort((a, b) => a.start - b.start);
}
