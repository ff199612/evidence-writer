// Normalizing arbitrary MCP payloads into display-only evidence hits.
//
// Two rules drive this module:
//
// 1. Never invent local offsets. MCP snippets carry no character offsets or file
//    hashes we can verify, so citation validation must keep rejecting them. The
//    synthetic passageId is a stable React key and an explicit "do not cite" marker.
// 2. Never discard the locator. `heading` / `start_line` / `end_line` / `page`
//    arrive from the server and are the only way a human can re-check a snippet
//    against the original document. The previous version kept `heading` as a
//    title fallback and dropped the line range entirely, which made every
//    external hit unverifiable even for a human reader.

import type { McpSource } from '../db.js';
import type { McpCapabilities } from './probe.js';
import { sourceDisplayName } from '../evidence.js';

/** Synthetic id space for MCP snippets. */
export const MCP_ID_BASE = 2_000_000_000;

export interface McpEvidenceHit {
  source: 'mcp';
  tier: 'mcp';
  mcpSourceId: number;
  mcpSourceName: string;
  passageId: number;
  title: string;
  path: string;
  url?: string;
  /** Nearest structural heading the server reported (chapter, section, file title). */
  heading: string;
  lineStart: number;
  lineEnd: number;
  /** Human-readable locator, e.g. `第45回 · L1230-L1260`. Empty when unavailable. */
  locator: string;
  page?: number;
  text: string;
  score?: number;
  warning: string;
}

const EXTERNAL_WARNING = '外部知识库片段：无本地页码与字符偏移，仅供比对参考，不可作为可回验引用';

function stableId(sourceId: number, text: string): number {
  let hash = 2166136261;
  const input = `${sourceId}:${text}`;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  // Use the full 32-bit space: the old %100_000_000 threw away 97 digits of entropy
  // and started colliding at a few thousand snippets.
  return MCP_ID_BASE + (hash >>> 0);
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    const value = JSON.parse(raw || '') as T;
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

export { parseJson };

function unwrapText(payload: unknown): unknown {
  if (Array.isArray(payload)) {
    const texts = payload
      .map((entry) => (entry && typeof entry === 'object' && (entry as { type?: unknown }).type === 'text'
        ? (entry as { text?: unknown }).text : undefined))
      .filter((value): value is string => typeof value === 'string');
    if (texts.length === 0) return payload;
    const parsed = texts.map((text) => {
      try { return JSON.parse(text) as unknown; } catch { return text; }
    });
    return parsed.length === 1 ? parsed[0] : parsed;
  }
  return payload;
}

/** Accept common MCP search payload shapes: arrays, {results}, {structuredContent}, plain text. */
export function extractMcpItems(payload: unknown): unknown[] {
  const value = unwrapText(payload);
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    for (const key of ['results', 'items', 'hits', 'documents', 'chunks', 'matches', 'snippets', 'data']) {
      if (Array.isArray(object[key])) return object[key] as unknown[];
    }
    for (const key of ['structuredContent', 'content', 'result']) {
      if (object[key] !== undefined) {
        const nested = extractMcpItems(object[key]);
        if (nested.length) return nested;
      }
    }
  }
  if (typeof value === 'string' && value.trim()) return [value];
  return [];
}

function pickString(item: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = item[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function pickNumber(item: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = item[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value);
  }
  return undefined;
}

/**
 * Strip transport artifacts that leaked into snippet text.
 *
 * SAG returns fragments cut mid-markup (`…</p><p>…`, `<br/>`), and Windows paths
 * arrive with the `\\?\` extended-length prefix that makes them unrecognisable in
 * the UI and breaks any path comparison against local documents.
 */
export function cleanSnippetText(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function cleanSnippetPath(raw: string): string {
  return raw.replace(/^\\\\\?\\/, '').replace(/^\/\/\?\//, '').trim();
}

function buildLocator(heading: string, page: number | undefined, lineStart: number, lineEnd: number): string {
  const parts: string[] = [];
  if (heading) parts.push(heading.length > 40 ? `${heading.slice(0, 40)}…` : heading);
  if (page !== undefined && page > 1) parts.push(`第${page}页`);
  if (lineStart > 0) parts.push(lineEnd > lineStart ? `L${lineStart}-L${lineEnd}` : `L${lineStart}`);
  return parts.join(' · ');
}

/** Identity of one snippet for de-duplication across queries and sources. */
export function snippetKey(hit: Pick<McpEvidenceHit, 'path' | 'lineStart' | 'lineEnd' | 'text'>): string {
  return `${hit.path}|${hit.lineStart}|${hit.lineEnd}|${hit.text.slice(0, 60)}`;
}

const SHINGLE_CHARS = 40;

/**
 * Content shingles for *cross-source* de-duplication.
 *
 * Two servers can index the same book and return the same paragraph under
 * different paths, so `snippetKey` (path based) cannot see the overlap. Three
 * fixed windows — head, middle, tail — are compared instead: a shared prefix
 * alone (a chapter heading, a boilerplate notice) is not enough to merge them.
 */
export function textShingles(text: string): string[] {
  const flat = text.toLowerCase().replace(/\s+/g, '');
  if (!flat) return [];
  if (flat.length <= SHINGLE_CHARS * 2) return [flat];
  const step = Math.floor((flat.length - SHINGLE_CHARS) / 2);
  return [flat.slice(0, SHINGLE_CHARS), flat.slice(step, step + SHINGLE_CHARS), flat.slice(-SHINGLE_CHARS)];
}

/** Stable fingerprint of a snippet's content, used to merge duplicates across sources. */
export function textFingerprint(text: string): string {
  return textShingles(text).join('|');
}

/** Normalize an arbitrary MCP tool payload into display-only evidence hits. */
export function normalizeMcpPayload(
  payload: unknown,
  source: McpSource,
  limit = 8,
  caps?: McpCapabilities,
): McpEvidenceHit[] {
  const hits: McpEvidenceHit[] = [];
  const fields = caps?.textFields ?? [];
  for (const raw of extractMcpItems(payload)) {
    const item = (raw && typeof raw === 'object' ? raw : { text: raw }) as Record<string, unknown>;
    const rawText = pickString(item, [
      ...fields,
      'text', 'content', 'snippet', 'body', 'excerpt', 'chunk', 'value', 'summary',
    ]);
    if (!rawText) continue;
    const text = cleanSnippetText(rawText);
    if (!text) continue;
    const rawPath = pickString(item, ['path', 'uri', 'url', 'source', 'file', 'filePath', 'link', 'id']);
    const path = cleanSnippetPath(rawPath);
    const url = pickString(item, ['url', 'link', 'href']) || (/^https?:\/\//i.test(path) ? path : '');
    const heading = pickString(item, ['heading', 'section', 'chapter', 'breadcrumb', 'title_path']);
    // A tool often reports its own name as the title; prefer the real file name
    // from path so cards cite 《三国演义》 instead of "SAG Wiki".
    const fileTitle = sourceDisplayName(path);
    const pickedTitle = pickString(item, ['title', 'name', 'fileName', 'filename', 'document_title', 'heading', 'source']);
    const lineStart = pickNumber(item, ['start_line', 'startLine', 'lineStart', 'line_start', 'line_from']) ?? 0;
    const lineEnd = pickNumber(item, ['end_line', 'endLine', 'lineEnd', 'line_end', 'line_to']) ?? lineStart;
    const page = pickNumber(item, ['page', 'page_no', 'pageNo']);
    const score = pickNumber(item, ['score', 'relevance', 'rerank_score', 'similarity', 'rank_score']);
    hits.push({
      source: 'mcp',
      tier: 'mcp',
      mcpSourceId: source.id,
      mcpSourceName: source.name,
      passageId: stableId(source.id, text),
      title: (pickedTitle && pickedTitle !== source.name ? pickedTitle : fileTitle) || pickedTitle || source.name,
      path: path || `mcp://${source.name}`,
      ...(url ? { url } : {}),
      heading,
      lineStart,
      lineEnd,
      locator: buildLocator(heading, page, lineStart, lineEnd),
      ...(page !== undefined ? { page } : {}),
      text: text.slice(0, 4000),
      ...(score !== undefined ? { score } : {}),
      warning: EXTERNAL_WARNING,
    });
    if (hits.length >= limit) break;
  }
  return hits;
}
