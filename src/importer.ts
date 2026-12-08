import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import type { AppConfig } from './config.js';
import { fileHash, type Store } from './db.js';
import { extractPdf } from './pdf.js';
import { assessTextQuality, normalizePdfPageText } from './pdf-text.js';

/** Batch import of existing documents and manuscripts. No model calls are made here. */

export const IMPORT_EXTENSIONS = ['.pdf', '.docx', '.md', '.markdown', '.txt'] as const;

export type ImportFileType = 'pdf' | 'docx' | 'text' | 'unsupported' | 'missing';

/** Optional heading level: 1 = H1, 2 = H2, 3 = H3. Plain headings default to 2. */
export interface ParagraphInput {
  text: string;
  heading?: boolean;
  level?: number;
  /** Pre-rendered trusted HTML for block structures such as tables and code fences. */
  html?: string;
  block?: 'paragraph' | 'heading' | 'table' | 'code' | 'list' | 'quote';
  /** Character offset in the source file; kept for audit even when the HTML is pre-rendered. */
  offset?: number;
}

export interface PlannedImport {
  path: string;
  name: string;
  type: ImportFileType;
  size: number;
  reason?: string;
}

export interface ParsedDocument {
  path: string;
  title: string;
  kind: 'pdf' | 'docx' | 'text';
  text: string;
  paragraphs: ParagraphInput[];
  bodyHtml: string;
  references: string;
  pageCount: number;
}

export interface ImportOneResult {
  documentId: number;
  chunks: number;
  pageCount?: number;
}

export type ImportOne = (
  libraryId: number,
  kind: 'pdf' | 'text',
  path: string,
  title: string,
  text?: string,
) => Promise<ImportOneResult>;

export interface ImportJobItem {
  path: string;
  title: string;
  status: 'ok' | 'error' | 'skipped';
  error?: string;
  documentId?: number;
  draftId?: number;
  chunks?: number;
  pageCount?: number;
}

export interface ImportJob {
  id: string;
  mode: 'evidence' | 'draft';
  status: 'running' | 'done' | 'failed';
  total: number;
  done: number;
  current: string;
  items: ImportJobItem[];
  createdAt: string;
  finishedAt?: string;
}

const MAX_FILES = 500;
const MAX_FILE_BYTES = 60 * 1024 * 1024;
const MAX_DEPTH = 6;
const SKIP_DIRS = new Set(['node_modules', '.git', '.trash', '.workbuddy', '__pycache__']);

function typeOf(path: string): ImportFileType {
  const ext = extname(path).toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx') return 'docx';
  if (ext === '.md' || ext === '.markdown' || ext === '.txt') return 'text';
  return 'unsupported';
}

/** Expand files and directories into a stable, de-duplicated import plan. */
export function planImport(paths: string[], recursive = true): PlannedImport[] {
  const seen = new Set<string>();
  const planned: PlannedImport[] = [];
  const push = (path: string) => {
    const normalized = path.replace(/\\/g, '/');
    if (seen.has(normalized) || planned.length >= MAX_FILES) return;
    seen.add(normalized);
    const type = typeOf(path);
    let size = 0;
    let reason: string | undefined;
    try {
      size = statSync(path).size;
      if (size > MAX_FILE_BYTES) reason = `文件超过 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB`;
    } catch {
      reason = '文件不存在或无法读取';
    }
    planned.push({ path, name: basename(path), type, size, reason });
  };

  const walk = (dir: string, depth: number) => {
    if (depth > MAX_DEPTH || planned.length >= MAX_FILES) return;
    let entries: string[];
    try {
      entries = readdirSync(dir, { withFileTypes: true })
        .filter((entry) => !entry.name.startsWith('.') && !entry.name.startsWith('~$'))
        .filter((entry) => !(entry.isDirectory() && SKIP_DIRS.has(entry.name)))
        .map((entry) => join(dir, entry.name))
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    } catch {
      push(dir);
      return;
    }
    for (const entry of entries) {
      if (planned.length >= MAX_FILES) break;
      try {
        if (statSync(entry).isDirectory()) {
          if (recursive) walk(entry, depth + 1);
        } else {
          push(entry);
        }
      } catch {
        push(entry);
      }
    }
  };

  for (const input of paths) {
    const path = String(input ?? '').trim().replace(/^["']|["']$/g, '');
    if (!path) continue;
    if (!existsSync(path)) {
      planned.push({ path, name: basename(path), type: 'missing', size: 0, reason: '路径不存在' });
      continue;
    }
    try {
      if (statSync(path).isDirectory()) walk(path, 0);
      else push(path);
    } catch {
      push(path);
    }
  }
  return planned;
}

function decodeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Read word/document.xml from a DOCX zip using the already-installed fflate. */
export function parseDocxParagraphs(buffer: Buffer): ParagraphInput[] {
  // Refuse to inflate bombs: a 60 MB zip can expand to gigabytes. The filter runs
  // before decompression, so oversized entries are never materialized in memory.
  if (buffer.length > 256 * 1024 * 1024) throw new Error('DOCX 文件超过 256MB，已拒绝解析');
  const MAX_ENTRY = 64 * 1024 * 1024;
  let total = 0;
  const archive = unzipSync(new Uint8Array(buffer), {
    filter: (file) => {
      if (!file.name.startsWith('word/')) return false;
      total += file.originalSize;
      return total <= MAX_ENTRY;
    },
  });
  if (total > MAX_ENTRY) throw new Error('DOCX 解压后体积过大（超过 64MB），已拒绝解析');
  const xmlEntry = archive['word/document.xml'];
  if (!xmlEntry) throw new Error('DOCX 缺少 word/document.xml（文件可能损坏或为旧版 .doc）');
  const xml = strFromU8(xmlEntry);
  const paragraphs: ParagraphInput[] = [];
  const pattern = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    const raw = match[1]
      .replace(/<w:tab\s*\/?>/g, '\t')
      .replace(/<w:br\s*\/?>/g, '\n');
    const texts: string[] = [];
    const textPattern = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
    let textMatch: RegExpExecArray | null;
    while ((textMatch = textPattern.exec(raw)) !== null) texts.push(decodeXml(textMatch[1]));
    const text = texts.join('').replace(/\u00a0/g, ' ').trim();
    if (!text) continue;
    const styleMatch = raw.match(/<w:pStyle[^>]*w:val="([^"]+)"/i);
    const outlineMatch = raw.match(/<w:outlineLvl[^>]*w:val="(\d+)"/i);
    const styleName = styleMatch?.[1] ?? '';
    const heading = /Heading|Title|标题/i.test(styleName) || outlineMatch !== null;
    let level: number | undefined;
    if (heading) {
      const fromStyle = styleName.match(/Heading\s*(\d)|标题\s*(\d)/i);
      const fromOutline = outlineMatch ? Number(outlineMatch[1]) + 1 : 0;
      level = fromStyle ? Math.min(4, Math.max(1, Number(fromStyle[1] ?? fromStyle[2]))) : Math.min(4, Math.max(1, fromOutline || 2));
    }
    paragraphs.push({ text, heading, level });
  }
  if (paragraphs.length === 0) throw new Error('DOCX 中没有可提取的文字段落（可能是扫描件）');
  return paragraphs;
}

/** Split long blocks at sentence boundaries so manuscripts remain editable paragraph by paragraph. */
const REFERENCE_HEADING = /^\s*(?:参考文献|参考资料|引用文献|参考文献目录|References?|Bibliography)\s*[:：]?\s*$/i;
const REFERENCE_ITEM = /^\s*[\[【〔(]\s*\d+\s*[\]】〕)]/;

/** Keep bibliography lines separate so they can be stripped from the manuscript body. */
function expandBlock(block: string): ParagraphInput[] {
  const lines = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return [];
  if (lines.length === 1) return [{ text: lines[0] }];
  const result: ParagraphInput[] = [];
  let rest = lines;
  if (REFERENCE_HEADING.test(lines[0])) {
    result.push({ text: lines[0] });
    rest = lines.slice(1);
  }
  if (rest.length > 1 && rest.every((line) => REFERENCE_ITEM.test(line))) {
    result.push(...rest.map((text) => ({ text })));
  } else if (rest.length) {
    result.push({ text: rest.join(' ') });
  }
  return result;
}

export function paragraphize(text: string): ParagraphInput[] {
  const paragraphs: ParagraphInput[] = [];
  for (const block of text.split(/\n\s*\n/).filter(Boolean)) {
    for (const entry of expandBlock(block)) {
      if (entry.text.length <= 900) {
        paragraphs.push(entry);
        continue;
      }
      const sentences = entry.text.match(/[^。！？!?；;]+[。！？!?；;]?/g) ?? [entry.text];
      let buffer = '';
      for (const sentence of sentences) {
        if (buffer && (buffer + sentence).length > 800) {
          paragraphs.push({ text: buffer.trim() });
          buffer = '';
        }
        buffer += sentence;
      }
      if (buffer.trim()) paragraphs.push({ text: buffer.trim() });
    }
  }
  return paragraphs;
}

/** PDF-extracted "Markdown" files often have no real Markdown blocks at all. */
export function looksLikeMarkdown(text: string): boolean {
  const atx = (text.match(/(?:^|\n)\s{0,3}#{1,6}\s+\S/g) ?? []).length;
  const fences = (text.match(/(?:^|\n)\s*`{3}/g) ?? []).length;
  const tables = (text.match(/(?:^|\n)\s*\|.*\|\s*(?:\n|$)/g) ?? []).length;
  const lists = (text.match(/(?:^|\n)\s*(?:[-*+]\s+|\d+\.\s+)\S/g) ?? []).length;
  // A PDF-extracted charter may contain a stray "#" or four numbered TOC lines;
  // require enough real Markdown blocks before routing to the structured parser.
  return atx >= 2 || fences >= 1 || tables >= 1 || lists >= 8;
}

/**
 * Split clause-style plain text (articles, chapters) into editable paragraphs.
 * Without this, a 45k-character charter with only a few blank lines becomes four
 * giant <p> blocks in the editor and loses every 第X条 boundary.
 */
export function paragraphizePlainText(text: string): ParagraphInput[] {
  const source = text.replace(/\r/g, '');
  const result: ParagraphInput[] = [];
  let buffer: string[] = [];
  const flush = () => {
    const joined = buffer.join('').trim();
    buffer = [];
    if (!joined) return;
    result.push(...paragraphize(joined));
  };
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (/^第[一二三四五六七八九十百\d]+[章节篇部]\s*[^\d.]{0,24}$/.test(line)) {
      flush();
      result.push({ text: line, heading: true, level: 3 });
      continue;
    }
    if (/^第[一二三四五六七八九十百\d]+条/.test(line)) flush();
    buffer.push(line);
  }
  flush();
  return result;
}

const TABLE_DELIMITER = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

/**
 * Markdown-aware block parser. Headings, tables, code fences, lists and quotes
 * become real HTML blocks; each entry keeps the original source offset so a
 * downstream citation can still be traced back to the file.
 */
export function paragraphizeMarkdown(text: string): ParagraphInput[] {
  const source = text.replace(/\r/g, '');
  const lines = source.split('\n');
  const offsets: number[] = [];
  let running = 0;
  for (const line of lines) {
    offsets.push(running);
    running += line.length + 1;
  }
  const output: ParagraphInput[] = [];
  const isBlockStart = (line: string, index: number): boolean => {
    const value = line.trim();
    if (!value) return false;
    if (/^(#{1,6})\s+/.test(value) || /^```/.test(value) || /^>\s?/.test(value)) return true;
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) return true;
    return Boolean(lines[index + 1] && TABLE_DELIMITER.test(lines[index + 1]));
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const offset = offsets[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = /^```\s*([\w+-]*)/.exec(line.trim());
    if (fence) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !/^```/.test(lines[index].trim())) {
        code.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      const language = fence[1] ? ` class="language-${escapeHtml(fence[1])}"` : '';
      output.push({
        text: code.join('\n'), offset,
        html: `<pre><code${language}>${escapeHtml(code.join('\n'))}</code></pre>`,
        block: 'code',
      });
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const level = Math.min(4, Math.max(1, heading[1].length));
      const value = heading[2].trim();
      output.push({ text: value, heading: true, level, offset, block: 'heading' });
      index += 1;
      continue;
    }

    if (lines[index + 1] && TABLE_DELIMITER.test(lines[index + 1]) && line.includes('|')) {
      const headers = splitTableRow(line);
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length && lines[index].includes('|') && lines[index].trim()) {
        rows.push(splitTableRow(lines[index]));
        index += 1;
      }
      const head = headers.map((cell) => `<th>${renderInlineMarkdown(cell)}</th>`).join('');
      const body = rows.map((row) => `<tr>${headers.map((_, column) => `<td>${renderInlineMarkdown(row[column] ?? '')}</td>`).join('')}</tr>`).join('');
      const tableText = [headers.join(' | '), ...rows.map((row) => row.join(' | '))].join('\n');
      output.push({
        text: tableText, offset, block: 'table',
        html: `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`,
      });
      continue;
    }

    if (/^>\s?/.test(line.trim())) {
      const quoted: string[] = [];
      while (index < lines.length && /^>\s?/.test(lines[index].trim())) {
        quoted.push(lines[index].trim().replace(/^>\s?/, ''));
        index += 1;
      }
      output.push({
        text: quoted.join('\n'), offset, block: 'quote',
        html: `<blockquote>${quoted.map((item) => renderInlineMarkdown(item)).join('<br>')}</blockquote>`,
      });
      continue;
    }

    const listMatch = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (listMatch) {
      const ordered = /\d+\./.test(listMatch[2]);
      const items: string[] = [];
      while (index < lines.length) {
        const item = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(lines[index]);
        if (!item || (/\d+\./.test(item[2]) !== ordered)) break;
        items.push(item[3]);
        index += 1;
      }
      const tag = ordered ? 'ol' : 'ul';
      output.push({
        text: items.join('\n'), offset, block: 'list',
        html: `<${tag}>${items.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join('')}</${tag}>`,
      });
      continue;
    }

    const paragraphLines: string[] = [];
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines[index], index)) {
      paragraphLines.push(lines[index].trim());
      index += 1;
    }
    if (paragraphLines.length > 0) {
      for (const entry of expandBlock(paragraphLines.join('\n'))) {
        output.push({ ...entry, offset });
      }
      continue;
    }
    index += 1;
  }
  return output;
}

/** Separate a trailing bibliography from the manuscript body. */
export function splitReferences(paragraphs: ParagraphInput[]): {
  body: ParagraphInput[]; references: string[];
} {
  const headingIndex = paragraphs.findIndex((paragraph) => REFERENCE_HEADING.test(paragraph.text));
  if (headingIndex >= 0) {
    return {
      body: paragraphs.slice(0, headingIndex),
      references: paragraphs.slice(headingIndex + 1).map((paragraph) => paragraph.text),
    };
  }
  let start = paragraphs.length;
  while (start > 0 && REFERENCE_ITEM.test(paragraphs[start - 1].text)) start -= 1;
  if (start < paragraphs.length && paragraphs.length - start >= 2) {
    return {
      body: paragraphs.slice(0, start),
      references: paragraphs.slice(start).map((paragraph) => paragraph.text),
    };
  }
  return { body: paragraphs, references: [] };
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch] ?? ch);
}

/** Convert a limited set of inline Markdown markers into HTML after escaping. */
export function renderInlineMarkdown(value: string): string {
  return escapeHtml(value)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

/**
 * Word manuscripts sometimes contain literal Markdown markers, including a
 * `**` pair split across several paragraphs. Balance those markers per
 * paragraph so no raw asterisks leak into the editor or DOCX export.
 */
function balanceStrongMarkers(paragraphs: ParagraphInput[]): ParagraphInput[] {
  let open = false;
  return paragraphs.map((paragraph) => {
    if (paragraph.html) return paragraph;
    let text = paragraph.text;
    const count = (text.match(/\*\*/g) ?? []).length;
    if (!open) {
      if (count % 2 === 0) return paragraph;
      const index = text.lastIndexOf('**');
      text = `${text.slice(0, index)}${text.slice(index + 2)}`;
      open = true;
      return { ...paragraph, text: `**${text}**` };
    }
    if (count === 0) return { ...paragraph, text: `**${text}**` };
    const index = text.indexOf('**');
    text = `${text.slice(0, index)}${text.slice(index + 2)}`;
    open = false;
    return { ...paragraph, text: `**${text}**` };
  });
}

export function paragraphsToHtml(paragraphs: ParagraphInput[]): string {
  return balanceStrongMarkers(paragraphs).map((paragraph) => {
    if (paragraph.html) return paragraph.html;
    const html = renderInlineMarkdown(paragraph.text);
    if (!paragraph.heading) return `<p>${html}</p>`;
    const level = Math.min(4, Math.max(1, paragraph.level ?? 2));
    return `<h${level}>${html}</h${level}>`;
  }).join('');
}

function titleFromFile(path: string): string {
  return basename(path).replace(/\.(pdf|docx|md|markdown|txt)$/i, '');
}

/**
 * Extract editable manuscript text from a supported local document.
 * `indexOnly` skips building the editor HTML for long reference documents.
 */
export async function parseDocument(
  config: AppConfig,
  path: string,
  options: { indexOnly?: boolean } = {},
): Promise<ParsedDocument> {
  const type = typeOf(path);
  if (type === 'missing' || type === 'unsupported') {
    throw new Error(type === 'missing' ? `路径不存在：${path}` : `不支持的文件类型：${path}`);
  }
  const title = titleFromFile(path);
  if (type === 'pdf') {
    const extraction = await extractPdf(config, path);
    if (!extraction.ok) throw new Error(extraction.error ?? 'PDF 提取失败');
    const quality = extraction.quality ?? assessTextQuality(extraction.text);
    if (!quality.readable) {
      throw new Error(
        `此 PDF 文本层不可读（常用字符占比 ${quality.readableRatio}，乱码占比 ${quality.garbledRatio}），未载入正文。` +
        '请在证据库导入时指定 OCR 页范围，或先转换为可读文本。'
      );
    }
    const normalized = extraction.pages
      .map((page) => normalizePdfPageText(page.text))
      .filter(Boolean)
      .join('\n\n');
    const paragraphs = paragraphize(normalized);
    const split = splitReferences(paragraphs);
    return {
      path, title, kind: 'pdf', text: normalized, paragraphs,
      bodyHtml: options.indexOnly ? '' : paragraphsToHtml(split.body),
      references: split.references.join('\n\n'),
      pageCount: extraction.pageCount,
    };
  }
  if (type === 'docx') {
    const paragraphs = parseDocxParagraphs(readFileSync(path));
    const split = splitReferences(paragraphs);
    return {
      path, title, kind: 'docx', text: paragraphs.map((p) => p.text).join('\n\n'), paragraphs,
      bodyHtml: paragraphsToHtml(split.body), references: split.references.join('\n\n'),
      pageCount: 0,
    };
  }
  const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  const markdown = /\.md$/i.test(extname(path)) || /\.markdown$/i.test(extname(path));
  const paragraphs = markdown && looksLikeMarkdown(text)
    ? paragraphizeMarkdown(text)
    : paragraphizePlainText(text);
  const split = splitReferences(paragraphs);
  return {
    path, title, kind: 'text', text, paragraphs,
    bodyHtml: options.indexOnly ? '' : paragraphsToHtml(split.body),
    references: split.references.join('\n\n'),
    pageCount: 0,
  };
}

const jobs = new Map<string, ImportJob>();
let jobCounter = 0;

/** Job history is unbounded in a long-running server; keep only recent finished runs. */
const MAX_FINISHED_JOBS = 30;

function pruneFinishedJobs(): void {
  const finished = [...jobs.values()]
    .filter((job) => job.status !== 'running')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const job of finished.slice(MAX_FINISHED_JOBS)) jobs.delete(job.id);
}

export function getImportJob(id: string): ImportJob | undefined {
  return jobs.get(id);
}

export function listImportJobs(): ImportJob[] {
  return [...jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20);
}

export interface StartImportOptions {
  paths: string[];
  mode: 'evidence' | 'draft';
  recursive: boolean;
  alsoImport: boolean;
  /** Long reference documents: index as evidence only, never load into the editor. */
  indexOnly?: boolean;
  libraryId?: number;
  store: Store;
  config: AppConfig;
  importOne: ImportOne;
}

/** Start a background job; progress is polled by the UI and each file failure is isolated. */
export function startImportJob(options: StartImportOptions): ImportJob {
  const id = `imp-${Date.now().toString(36)}-${++jobCounter}`;
  const planned = planImport(options.paths, options.recursive);
  const job: ImportJob = {
    id,
    mode: options.mode,
    status: 'running',
    total: planned.length,
    done: 0,
    current: '',
    items: [],
    createdAt: new Date().toISOString(),
  };
  jobs.set(id, job);
  pruneFinishedJobs();

  setImmediate(async () => {
    try {
      for (const file of planned) {
        job.current = file.name;
        if (file.type === 'missing' || file.type === 'unsupported' || file.reason) {
          job.items.push({
            path: file.path, title: file.name, status: 'skipped',
            error: file.reason ?? (file.type === 'unsupported' ? '不支持的文件类型' : '路径不存在'),
          });
          job.done += 1;
          continue;
        }
        try {
          // indexOnly in evidence mode avoids parsing hundreds of pages into editor HTML.
          const parsed = options.indexOnly && options.mode === 'evidence'
            ? undefined
            : await parseDocument(options.config, file.path, { indexOnly: options.indexOnly });
          const item: ImportJobItem = { path: file.path, title: parsed?.title ?? file.name, status: 'ok' };
          if (options.indexOnly && options.mode === 'evidence') {
            if (!options.libraryId) throw new Error('未指定证据库');
            const imported = file.type === 'pdf'
              ? await options.importOne(options.libraryId!, 'pdf', file.path, file.name)
              : await options.importOne(options.libraryId!, 'text', file.path, file.name, readFileSync(file.path, 'utf8').replace(/^\uFEFF/, ''));
            item.documentId = imported.documentId;
            item.chunks = imported.chunks;
            item.pageCount = imported.pageCount;
            job.items.push(item);
            job.done += 1;
            continue;
          }
          if (!parsed) throw new Error('文档解析失败');
          if (options.mode === 'draft') {
            const draft = options.store.createDraft(parsed.title, parsed.bodyHtml, {
              path: parsed.path, hash: fileHash(parsed.text),
            });
            item.draftId = draft.id;
            if (options.alsoImport && options.libraryId) {
              const imported = parsed.kind === 'pdf'
                ? await options.importOne(options.libraryId!, 'pdf', parsed.path, parsed.title)
                : await options.importOne(options.libraryId!, 'text', parsed.path, parsed.title, parsed.references || parsed.text);
              item.documentId = imported.documentId;
              item.chunks = imported.chunks;
            }
          } else {
            if (!options.libraryId) throw new Error('未指定证据库');
            const imported = parsed.kind === 'pdf'
              ? await options.importOne(options.libraryId!, 'pdf', parsed.path, parsed.title)
              : await options.importOne(options.libraryId!, 'text', parsed.path, parsed.title, parsed.text);
            item.documentId = imported.documentId;
            item.chunks = imported.chunks;
            item.pageCount = imported.pageCount ?? parsed.pageCount;
          }
          job.items.push(item);
        } catch (error) {
          job.items.push({
            path: file.path, title: file.name, status: 'error',
            error: error instanceof Error ? error.message : String(error),
          });
        }
        job.done += 1;
      }
      job.current = '';
      job.status = job.items.some((item) => item.status === 'ok') ? 'done' : 'failed';
    } catch (error) {
      job.status = 'failed';
      job.current = '';
      job.items.push({
        path: '', title: '(任务)', status: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      job.finishedAt = new Date().toISOString();
    }
  });

  return job;
}
