import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import type { AppConfig } from './config.js';
import { fileHash, type Store } from './db.js';
import { extractPdf } from './pdf.js';

/** Batch import of existing documents and manuscripts. No model calls are made here. */

export const IMPORT_EXTENSIONS = ['.pdf', '.docx', '.md', '.markdown', '.txt'] as const;

export type ImportFileType = 'pdf' | 'docx' | 'text' | 'unsupported' | 'missing';

/** Optional heading level: 1 = H1, 2 = H2, 3 = H3. Plain headings default to 2. */
export interface ParagraphInput {
  text: string;
  heading?: boolean;
  level?: number;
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
  const archive = unzipSync(new Uint8Array(buffer));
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
    const html = renderInlineMarkdown(paragraph.text);
    if (!paragraph.heading) return `<p>${html}</p>`;
    const level = Math.min(4, Math.max(1, paragraph.level ?? 2));
    return `<h${level}>${html}</h${level}>`;
  }).join('');
}

function titleFromFile(path: string): string {
  return basename(path).replace(/\.(pdf|docx|md|markdown|txt)$/i, '');
}

/** Extract editable manuscript text from a supported local document. */
export async function parseDocument(config: AppConfig, path: string): Promise<ParsedDocument> {
  const type = typeOf(path);
  if (type === 'missing' || type === 'unsupported') {
    throw new Error(type === 'missing' ? `路径不存在：${path}` : `不支持的文件类型：${path}`);
  }
  const title = titleFromFile(path);
  if (type === 'pdf') {
    const extraction = await extractPdf(config, path);
    if (!extraction.ok) throw new Error(extraction.error ?? 'PDF 提取失败');
    const paragraphs = paragraphize(extraction.text);
    const split = splitReferences(paragraphs);
    return {
      path, title, kind: 'pdf', text: extraction.text, paragraphs,
      bodyHtml: paragraphsToHtml(split.body), references: split.references.join('\n\n'),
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
  const paragraphs = paragraphize(text);
  const split = splitReferences(paragraphs);
  return {
    path, title, kind: 'text', text, paragraphs,
    bodyHtml: paragraphsToHtml(split.body), references: split.references.join('\n\n'),
    pageCount: 0,
  };
}

const jobs = new Map<string, ImportJob>();
let jobCounter = 0;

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
          const parsed = await parseDocument(options.config, file.path);
          const item: ImportJobItem = { path: file.path, title: parsed.title, status: 'ok' };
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
