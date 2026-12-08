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
    let segmentHeading = currentHeading;

    const flush = () => {
      if (buffer.length === 0) return;
      const text = buffer.join('\n').trim();
      if (text) {
        segments.push({ text, heading: segmentHeading, page: page.page, offset: bufferOffset });
      }
      buffer = [];
    };

    for (const line of lines) {
      if (looksLikeHeading(line)) {
        flush();
        currentHeading = line.trim().slice(0, 120);
        segmentHeading = currentHeading;
        bufferOffset = pageStart + page.text.indexOf(line);
        if (bufferOffset < pageStart) bufferOffset = pageStart;
      }
      buffer.push(line);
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

  const pageOffsets: number[] = [];
  let running = 0;
  for (const page of pages) {
    pageOffsets.push(running);
    running += page.text.length + 1;
  }

  const segments = buildSegments(pages, pageOffsets);
  const chunks: Chunk[] = [];
  let bufferText = '';
  let bufferHeading = '';
  let bufferPage = 1;
  let bufferOffset = 0;

  const emit = (text: string, offset: number, heading: string, page: number) => {
    chunks.push({
      chunk_index: chunks.length,
      offset_start: offset,
      offset_end: offset + text.length,
      text: text.trim(),
      heading,
      page,
    });
  };

  const flush = () => {
    let text = bufferText.trim();
    if (!text) return;
    let offset = bufferOffset;
    while (text.length > maxSize) {
      const cut = findCutPoint(text, maxSize, targetSize);
      emit(text.slice(0, cut), offset, bufferHeading, bufferPage);
      offset += cut;
      text = text.slice(cut).trim();
    }
    if (text) emit(text, offset, bufferHeading, bufferPage);
    bufferText = '';
  };

  for (const segment of segments) {
    const headingChanged = segment.heading && segment.heading !== bufferHeading;
    if (headingChanged && bufferText.trim().length >= minSize) flush();

    const candidate = bufferText + (bufferText ? '\n\n' : '') + segment.text;
    if (candidate.length > maxSize && bufferText.trim().length >= minSize) {
      flush();
      let rest = segment.text;
      while (rest.length > maxSize) {
        const cut = findCutPoint(rest, maxSize, targetSize);
        emit(rest.slice(0, cut), segment.offset + (segment.text.length - rest.length), segment.heading, segment.page);
        rest = rest.slice(cut);
      }
      bufferText = rest;
      bufferHeading = segment.heading;
      bufferPage = segment.page;
      bufferOffset = segment.offset + (segment.text.length - rest.length);
    } else {
      if (!bufferText) {
        bufferOffset = segment.offset;
        bufferHeading = segment.heading;
        bufferPage = segment.page;
      }
      bufferText = candidate;
    }
  }
  flush();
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
