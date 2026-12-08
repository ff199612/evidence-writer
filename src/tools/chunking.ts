// Text chunking and passage-locating helpers: sentence-aware splitting, overlap
// stitching, page-range parsing and FTS query escaping.

import { type EvidencePointer, sourceDisplayName } from '../evidence.js';

/**
 * Strip Markdown markers from passage text while keeping source offsets intact.
 * Inline markers are removed too: a model quoting the rendered text must not be
 * rejected just because the stored passage still carries `**` or backticks.
 * Callers keep the ORIGINAL slice length separately, so offsets stay aligned.
 */
export function cleanChunkText(text: string): string {
  return text.split('\n')
    .map((line) => line
      .replace(/^\s{0,3}#{1,6}\s+/, '')
      .replace(/^\s*>\s?/, '')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/__([^_\n]+)__/g, '$1')
      .replace(/~~([^~\n]+)~~/g, '$1')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/\*([^*\n]+)\*/g, '$1'))
    .filter((line) => !/^\s*(?:---+|\*{3,}|_{3,})\s*$/.test(line))
    .join('\n')
    .trim();
}

/**
 * An evidence card must point at the clause the quote actually came from.
 * Long passages can span many 第X条 clauses; the passage heading only names the first one.
 */

/**
 * An evidence card must point at the clause the quote actually came from.
 * Long passages can span many 第X条 clauses; the passage heading only names the first one.
 */
export function headingFromQuote(quote: string): string | undefined {
  const match = /(第[一二三四五六七八九十百千零〇\d]+[章节条款篇部])/.exec(quote);
  return match?.[1];
}

/** Resolve a card's source heading from the cited text before falling back to the passage heading. */

/** Resolve a card's source heading from the cited text before falling back to the passage heading. */
export function headingForCitation(pointer: EvidencePointer | undefined, quote: string): string {
  // MCP/SAG hits carry the tool name (e.g. "SAG Wiki") as heading/title; the
  // real document name is in path. Cite the document, never the software.
  if (pointer && (pointer.sourceKind === 'mcp' || pointer.sourceKind === 'sag')) {
    const file = sourceDisplayName(pointer.path);
    if (file) return file;
  }
  return headingFromQuote(quote) || pointer?.heading || pointer?.title || '';
}

/** Find a chapter/article marker inside a long block so its chunks keep a real heading. */

/** Find a chapter/article marker inside a long block so its chunks keep a real heading. */
export function headingInText(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const heading = headingFromBlock(line);
    if (heading && /^(?:第[一二三四五六七八九十百\d]+[章节条款篇部]|[一二三四五六七八九十百]+[、.．]|\d+(?:\.\d+){0,3}\s|#{1,6}\s)/.test(heading)) {
      return heading;
    }
  }
  return undefined;
}

/** Recognise ATX headings and 第X条/第X章 clause markers as stable passage headings. */

/** Recognise ATX headings and 第X条/第X章 clause markers as stable passage headings. */
export function headingFromBlock(block: string): string | undefined {
  const value = cleanChunkText(block);
  const clause = /^(第[一二三四五六七八九十百\d]+[章节条款篇部])(.*)$/.exec(value);
  if (clause) return clause[2].trim().length <= 24 ? value : clause[1];
  if (value.length <= 24 && value.length >= 2 && !/[。；;！？!?]$/.test(value)) return value;
  return undefined;
}

/** Split text at paragraph/sentence boundaries, never in the middle of a short paragraph. */

/** Split text at paragraph/sentence boundaries, never in the middle of a short paragraph. */
export interface TextChunk {
  offset: number;
  /** Length of the ORIGINAL source slice, before Markdown markers are stripped. */
  rawLength: number;
  text: string;
  heading?: string;
}

export function chunkText(text: string, size: number, overlap: number = DEFAULT_CHUNK_OVERLAP): TextChunk[] {
  const blocks: Array<{ offset: number; text: string }> = [];
  const paragraphPattern = /[^\n]+(?:\n(?!\s*\n)[^\n]+)*/g;
  let match: RegExpExecArray | null;
  while ((match = paragraphPattern.exec(text)) !== null) {
    const value = match[0].trim();
    if (value) {
      const leading = match[0].length - match[0].trimStart().length;
      blocks.push({ offset: match.index + leading, text: value });
    }
  }
  if (blocks.length === 0) return [];

  const chunks: TextChunk[] = [];
  let buffer = '';
  let bufferStart = blocks[0].offset;
  let bufferEnd = blocks[0].offset;
  let currentHeading = '';

  const push = (offset: number, rawLength: number, rawText: string) => {
    const cleaned = cleanChunkText(rawText);
    if (!cleaned) return;
    const local = headingInText(cleaned);
    if (local) currentHeading = local;
    chunks.push({ offset, rawLength, text: cleaned, heading: currentHeading || undefined });
  };

  const flush = () => {
    if (!buffer.trim()) return;
    push(bufferStart, bufferEnd - bufferStart, buffer);
    buffer = '';
  };

  for (const block of blocks) {
    const heading = headingFromBlock(block.text);
    const isHeading = Boolean(heading);
    if (isHeading && buffer.length >= Math.min(size, 320)) flush();

    // A single block can be longer than the requested size (PDF/OCR extractions often
    // contain no blank lines at all). Split it on its own, independently of the buffer.
    if (block.text.length > size) {
      flush();
      let rest = block.text;
      let cursor = block.offset;
      while (rest.length > size) {
        const cut = findSentenceCut(rest, size);
        const rawPiece = rest.slice(0, cut);
        const leading = rawPiece.length - rawPiece.trimStart().length;
        const trailing = rawPiece.length - rawPiece.trimEnd().length;
        push(cursor + leading, rawPiece.length - leading - trailing, rawPiece);
        cursor += cut;
        rest = rest.slice(cut);
      }
      const leading = rest.length - rest.trimStart().length;
      const trailing = rest.length - rest.trimEnd().length;
      buffer = rest.trim();
      bufferStart = cursor + leading;
      bufferEnd = cursor + rest.length - trailing;
    } else {
      const candidate = buffer ? `${buffer}\n\n${block.text}` : block.text;
      if (candidate.length > size && buffer.length >= Math.min(size, 320)) {
        flush();
        buffer = block.text;
        bufferStart = block.offset;
        bufferEnd = block.offset + block.text.length;
      } else {
        if (!buffer) bufferStart = block.offset;
        buffer = candidate;
        bufferEnd = block.offset + block.text.length;
      }
    }
    if (heading) currentHeading = heading;
  }
  flush();
  return applyOverlap(text, chunks, overlap);
}

/**
 * Characters each chunk borrows from the one before it. A sentence that straddles
 * a chunk boundary is otherwise only half-present in each neighbour, so neither
 * chunk can match a claim about it. Offsets stay valid because we re-slice the
 * ORIGINAL source text.
 */

/**
 * Characters each chunk borrows from the one before it. A sentence that straddles
 * a chunk boundary is otherwise only half-present in each neighbour, so neither
 * chunk can match a claim about it. Offsets stay valid because we re-slice the
 * ORIGINAL source text.
 */
export const DEFAULT_CHUNK_OVERLAP = 80;

export function applyOverlap(source: string, chunks: TextChunk[], overlap: number): TextChunk[] {
  if (overlap <= 0 || chunks.length < 2) return chunks;
  return chunks.map((chunk, index) => {
    if (index === 0) return chunk;
    const previous = chunks[index - 1];
    const end = chunk.offset + chunk.rawLength;
    const floor = previous.offset + 1;
    const wanted = Math.max(floor, chunk.offset - overlap);
    if (wanted >= chunk.offset) return chunk;
    // Snap forward to the FIRST sentence/line boundary in the window: snapping to
    // the last one would land back on the chunk's own start and overlap nothing.
    const window = source.slice(wanted, chunk.offset);
    const boundaries = [window.indexOf('。'), window.indexOf('\n'), window.indexOf('. ')]
      .filter((at) => at >= 0);
    const cut = boundaries.length > 0 ? Math.min(...boundaries) : -1;
    const start = cut >= 0 ? wanted + cut + 1 : wanted;
    if (start >= chunk.offset) return chunk;
    const cleaned = cleanChunkText(source.slice(start, end));
    if (!cleaned) return chunk;
    return { ...chunk, offset: start, rawLength: end - start, text: cleaned };
  });
}

export function findSentenceCut(text: string, size: number): number {
  const window = text.slice(0, size);
  for (const marker of ['。', '！', '？', '；', '. ', '\n']) {
    const at = window.lastIndexOf(marker);
    if (at >= Math.max(20, Math.floor(size * 0.5))) return at + marker.length;
  }
  return size;
}

/** Parse a compact 1-based page selection such as "1-5,9,12". */

/** Parse a compact 1-based page selection such as "1-5,9,12". */
export function parsePageRangeSpec(spec: string | undefined): number[] {
  if (!spec?.trim()) return [];
  const pages = new Set<number>();
  for (const part of spec.split(',')) {
    const value = part.trim();
    if (!value) continue;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(value);
    if (range) {
      const start = Math.max(1, Number(range[1]));
      const end = Math.max(start, Number(range[2]));
      for (let page = start; page <= Math.min(end, start + 500); page += 1) pages.add(page);
    } else if (/^\d+$/.test(value)) {
      const page = Number(value);
      if (page > 0) pages.add(page);
    }
  }
  return [...pages].sort((a, b) => a - b);
}

export function escapeFtsQuery(query: string): string {
  const tokens = query.trim().split(/\s+/).filter(Boolean)
    .map((token) => token.replace(/["*():]/g, ' ').trim())
    .filter(Boolean);
  return tokens.map((token) => `"${token}"`).join(' OR ') || '""';
}
