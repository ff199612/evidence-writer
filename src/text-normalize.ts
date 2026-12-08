/**
 * Text normalization for indexing and recall.
 *
 * Tesseract (and some PDF text layers) emit CJK text with a space between every
 * character, e.g. "小 米 集 團 2025 年 度 報 告". That form is invisible to both
 * retrieval paths: FTS5 unicode61 tokenizes on whitespace so "小米" never matches
 * "小 米", and an embedding of spaced-out characters drifts far from the same
 * sentence written normally. Collapsing the spacing restores both.
 *
 * Only whitespace *between* CJK characters is removed; spacing between Latin
 * words and digits is meaningful and preserved.
 */
import { createRequire } from 'node:module';

const CJK_CHAR = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/;

let simplifiedConverter: ((text: string) => string) | null | undefined;

/**
 * Traditional → simplified converter, loaded lazily and optional: when opencc-js is
 * not installed the text is returned unchanged, so the module never hard-fails.
 */
function converter(): ((text: string) => string) | null {
  if (simplifiedConverter !== undefined) return simplifiedConverter;
  try {
    const require = createRequire(import.meta.url);
    const OpenCC = require('opencc-js') as { Converter: (opts: { from: string; to: string }) => (text: string) => string };
    simplifiedConverter = OpenCC.Converter({ from: 'tw', to: 'cn' });
  } catch {
    simplifiedConverter = null;
  }
  return simplifiedConverter;
}

/**
 * Convert traditional characters to simplified. Scanned annual reports are often
 * recognised with chi_tra, which makes them invisible to simplified queries; both
 * sides of retrieval are normalized instead of translating the stored document.
 */
export function toSimplified(text: string): string {
  if (!text || !CJK_CHAR.test(text)) return text;
  const convert = converter();
  if (!convert) return text;
  try {
    return convert(text);
  } catch {
    return text;
  }
}

/** Remove whitespace that sits between two CJK characters. */
export function collapseCjkSpacing(text: string): string {
  if (!text) return '';
  if (!CJK_CHAR.test(text)) return text;
  let out = '';
  let pendingSpace = '';
  const chars = [...text];
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i];
    if (/\s/.test(char) && char !== '\n') {
      pendingSpace += char;
      continue;
    }
    const prev = out[out.length - 1] ?? '';
    if (pendingSpace) {
      // Keep the gap when either side is non-CJK (Latin words, numbers, punctuation).
      if (prev && CJK_CHAR.test(prev) && CJK_CHAR.test(char)) {
        // drop
      } else if (char === '\n' || prev === '\n') {
        // newline already emitted as a character below
      } else {
        out += ' ';
      }
      pendingSpace = '';
    }
    out += char;
  }
  return out.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n');
}

const OCR_NOISE_LINE = /^(?:\[PAGE\s*\d+\]|\d{1,4}|[.．·…\s]{3,})$/;

/**
 * Clean raw OCR output before chunking: drop page-number / dotted-leader noise
 * lines, collapse CJK spacing and squeeze blank lines.
 */
export function normalizeOcrText(raw: string): string {
  if (!raw) return '';
  const lines = raw.replace(/\r/g, '').split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !OCR_NOISE_LINE.test(line));
  return collapseCjkSpacing(lines.join('\n'))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Text as it should be indexed and queried: CJK spacing collapsed and traditional
 * characters folded to simplified. Both sides of retrieval run through this, so a
 * spaced-out traditional OCR page matches an ordinary simplified query.
 */
export function normalizeIndexText(text: string): string {
  return toSimplified(collapseCjkSpacing(text ?? ''));
}

/**
 * Canonicalize line endings and non-breaking spaces in a stored text basis.
 *
 * Word/DOCX extraction yields CRLF while model-generated quotes carry LF, so a quote
 * would never be found by exact search even though the words match. Normalizing the
 * basis at the moment it is written keeps offsets, quotes and the viewer on one form.
 */
export function normalizeTextBasis(text: string): string {
  if (!text) return '';
  return text.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/\ufeff/g, '');
}

/**
 * True when a passage looks like spaced-out OCR output that should be
 * normalized before indexing (used by the one-off migration).
 */
export function looksCjkSpaced(text: string): boolean {
  if (!text) return false;
  // Lookbehind/lookahead so adjacent gaps are all counted (a plain global match
  // consumes the shared character and misses every other gap).
  const spaced = (text.match(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g) ?? []).length;
  return spaced >= 3;
}
