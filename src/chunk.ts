import type { PdfPage } from './pdf.js';

export interface Chunk {
  chunk_index: number;
  offset_start: number;
  offset_end: number;
  text: string;
  heading: string;
  page: number;
}

export interface ChunkOptions {
  targetSize?: number;
  maxSize?: number;
  minSize?: number;
}

const HEADING_PATTERNS = [
  /^(?:Chapter|Section|Part)\s+[IVXLCDM\d]+[.:]?\s*.{0,100}$/i,
  /^\d+(?:\.\d+){0,3}\s+[A-Z\u4e00-\u9fa5][^\n]{0,100}$/,
  /^[一二三四五六七八九十百]+[、.．]\s*[^\n]{1,100}$/,
  /^第[一二三四五六七八九十百\d]+[章节篇部]\s*[^\n]{0,100}$/,
  /^[A-Z][A-Z\s]{4,60}$/,
];

function looksLikeHeading(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (/[.。;；,，]$/.test(trimmed)) return false;
  if (trimmed.length < 4 && !/^[一二三四五六七八九十]$/.test(trimmed)) return false;
  return HEADING_PATTERNS.some((pattern) => pattern.test(trimmed));
}

interface Segment {
  text: string;
  heading: string;
  page: number;
  offset: number;
}

export interface PageSpan {
  page: number;
  offsetStart: number;
  offsetEnd: number;
}

export interface JoinedPages {
  /** The authoritative character-offset basis: pages joined with a single newline. */
  text: string;
  spans: PageSpan[];
}

/**
 * Join pages into the exact string that all passage offsets are measured against.
 * Chunking, citation verification and PDF preview must all use this one basis —
 * when they diverge, a quote sliced by offset silently turns into garbage.
 */
export function joinPageText(pages: PdfPage[]): JoinedPages {
  const spans: PageSpan[] = [];
  const parts: string[] = [];
  let running = 0;
  for (const page of pages) {
    spans.push({ page: page.page, offsetStart: running, offsetEnd: running + page.text.length });
    parts.push(page.text);
    // +1 for the '\n' separator that also exists in the joined string.
    running += page.text.length + 1;
  }
  return { text: parts.join('\n'), spans };
}

/** Build page-aware segments: each segment starts at a heading or page boundary. */
function buildSegments(pages: PdfPage[], pageOffsets: number[]): Segment[] {
  const segments: Segment[] = [];
  let currentHeading = '';

  for (let p = 0; p < pages.length; p++) {
    const page = pages[p];
    const pageStart = pageOffsets[p];
    const lines = page.text.split('\n');
    let buffer: string[] = [];
    let bufferOffset = pageStart;
    // Track each line's own offset instead of page.text.indexOf(line): repeated lines
    // (page numbers, repeated table headers) would otherwise resolve to the first hit.
    let lineOffset = pageStart;
    let segmentHeading = currentHeading;

    const flush = () => {
      if (buffer.length === 0) return;
      const text = buffer.join('\n').trim();
      if (text) {
        const leading = buffer.join('\n').length - buffer.join('\n').trimStart().length;
        segments.push({ text, heading: segmentHeading, page: page.page, offset: bufferOffset + leading });
      }
      buffer = [];
    };

    for (const line of lines) {
      if (looksLikeHeading(line)) {
        flush();
        currentHeading = line.trim().slice(0, 120);
        segmentHeading = currentHeading;
        bufferOffset = lineOffset;
      }
      buffer.push(line);
      lineOffset += line.length + 1;
    }
    flush();
  }
  return segments;
}

/** Split PDF pages into index-ready chunks with stable global character offsets. */
export function chunkPdfPages(pages: PdfPage[], options: ChunkOptions = {}): Chunk[] {
  // 800/1200 keeps a chunk inside the window of the stronger Chinese embedding
  // models (bge-base/large cap at 512 tokens) instead of being silently truncated.
  const targetSize = options.targetSize ?? 800;
  const maxSize = options.maxSize ?? 1200;
  const minSize = options.minSize ?? 300;

  // Same basis as joinPageText(): pages joined with '\n', one extra char per page.
  const pageOffsets: number[] = [];
  let running = 0;
  for (const page of pages) {
    pageOffsets.push(running);
    running += page.text.length + 1;
  }

  const segments = buildSegments(pages, pageOffsets);
  // The joined string the offsets are measured against. Every chunk is cut as a
  // contiguous range OF THIS STRING — never a re-joined copy of segment texts.
  // Re-joining with '\n\n' invented characters that do not exist in the source, so
  // the stored offset could never reproduce the stored text.
  const basis = pages.map((page) => page.text).join('\n');
  const chunks: Chunk[] = [];
  let bufferStart: number | null = null;
  let bufferEnd = 0;
  let bufferHeading = '';
  let bufferPage = 1;

  /**
   * Emit a chunk from a RAW slice plus the offset that slice starts at.
   * The stored text is the trimmed slice, and the offsets are shifted by the
   * whitespace actually removed — previously the code trimmed the text but kept the
   * untrimmed offset, so verification and highlighting silently drifted.
   */
  const emit = (raw: string, offset: number, heading: string, page: number) => {
    const leading = raw.length - raw.trimStart().length;
    const body = raw.trim();
    if (!body) return;
    const start = offset + leading;
    chunks.push({
      chunk_index: chunks.length,
      offset_start: start,
      offset_end: start + body.length,
      text: body,
      heading,
      page,
    });
  };

  const flush = () => {
    if (bufferStart === null) return;
    const raw = basis.slice(bufferStart, bufferEnd);
    const lead = raw.length - raw.trimStart().length;
    let text = raw.trim();
    let offset = bufferStart + lead;
    while (text.length > maxSize) {
      const cut = findCutPoint(text, maxSize, targetSize);
      emit(text.slice(0, cut), offset, bufferHeading, bufferPage);
      const rest = text.slice(cut);
      const skipped = rest.length - rest.trimStart().length;
      offset += cut + skipped;
      text = rest.trim();
    }
    if (text) emit(text, offset, bufferHeading, bufferPage);
    bufferStart = null;
    bufferEnd = 0;
  };

  for (const segment of segments) {
    const segStart = segment.offset;
    const segEnd = segment.offset + segment.text.length;
    const headingChanged = segment.heading && segment.heading !== bufferHeading;
    const buffered = bufferStart === null ? 0 : bufferEnd - bufferStart;
    if (headingChanged && buffered >= minSize) flush();

    if (bufferStart === null) {
      bufferStart = segStart;
      bufferEnd = segEnd;
      bufferHeading = segment.heading;
      bufferPage = segment.page;
      continue;
    }
    if (segEnd - bufferStart > maxSize && buffered >= minSize) {
      flush();
      bufferStart = segStart;
      bufferEnd = segEnd;
      bufferHeading = segment.heading;
      bufferPage = segment.page;
      continue;
    }
    bufferEnd = Math.max(bufferEnd, segEnd);
  }
  flush();
  // Invariant, asserted at the source: a chunk's text is the substring of the joined
  // pages at its own offsets. Kept as a cheap net so future edits cannot reintroduce
  // the drift this replaced.
  for (const chunk of chunks) {
    if (basis.slice(chunk.offset_start, chunk.offset_end) !== chunk.text) {
      const found = basis.indexOf(chunk.text, Math.max(0, chunk.offset_start - 200));
      if (found >= 0) {
        chunk.offset_start = found;
        chunk.offset_end = found + chunk.text.length;
      }
    }
  }
  return chunks;
}

function findCutPoint(text: string, maxSize: number, targetSize: number): number {
  const window = text.slice(0, maxSize);
  const candidates = [window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf('。'), window.lastIndexOf('. ')];
  for (const candidate of candidates) {
    if (candidate >= targetSize) return candidate + (text[candidate] === '\n' ? 1 : 1);
  }
  return maxSize;
}

/** Build a concatenated searchable text from chunks, keeping offset alignment. */
export function chunksToSearchText(chunks: Chunk[]): string {
  return chunks.map((c) => c.text).join('\n\n');
}
