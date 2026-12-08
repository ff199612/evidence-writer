import { existsSync, statSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import type { AppConfig } from './config.js';
import { fileHash, type Store } from './db.js';
import { extractPdf, type PdfPage } from './pdf.js';
import { normalizePdfPageText } from './pdf-text.js';
import { chunkPdfPages, joinPageText } from './chunk.js';
import { invalidatePageLayout } from './pdf-cache.js';
import { parseDocument } from './importer.js';
import { normalizeTextBasis } from './text-normalize.js';

export interface RebuildResult {
  documentId: number;
  title: string;
  chunks: number;
  characters: number;
  /** Cards whose quote was found in the rebuilt text and re-pointed. */
  relocated: number;
  /** Cards whose quote no longer exists anywhere in the text — provenance lost. */
  orphaned: number;
  note?: string;
}

/**
 * Rebuild one document's passages and content_text with the current chunker, then
 * re-point its evidence cards.
 *
 * Necessity: passages created before the offset-basis fix carry offsets that cannot
 * be reproduced from any stored string, so every citation on them points at the wrong
 * characters. Re-parsing the source and re-cutting is the only way to repair them;
 * card quotes are then relocated by exact search, and the ones that cannot be found
 * are flagged `citation_invalid` instead of pretending to be valid.
 */
export async function rebuildDocumentIndex(
  config: AppConfig,
  store: Store,
  documentId: number,
): Promise<RebuildResult | { error: string }> {
  const doc = store.getDocument(documentId);
  if (!doc) return { error: `文档 ${documentId} 不存在` };
  if (!doc.path.startsWith('bundle://') && !existsSync(doc.path)) {
    return { error: `来源文件已不存在：${doc.path}` };
  }

  const existing = store.getDocumentContent(doc.id);
  let pages: PdfPage[];
  let note: string | undefined;

  const isBundle = doc.path.startsWith('bundle://');
  if (isBundle) {
    // Bundle evidence has no file on disk: its passages were written contiguously from
    // the embedded text, so the authoritative string can be rebuilt from them exactly.
    const rebuilt = reconstructBasis(store, doc.id, doc.char_count);
    if (!rebuilt) return { error: '核验包片段已缺失，需重新导入核验包' };
    store.setDocumentContent(doc.id, rebuilt, [{ page: 1, offsetStart: 0, offsetEnd: rebuilt.length }]);
    const relocated = relocateCards(store, doc.id, rebuilt, [{ page: 1, offsetStart: 0, offsetEnd: rebuilt.length }]);
    return {
      documentId: doc.id,
      title: doc.title,
      chunks: store.passageIdsForDocument(doc.id).length,
      characters: rebuilt.length,
      relocated: relocated.ok,
      orphaned: relocated.failed,
      note: '核验包来源：按已存段落还原全文，未重新切分',
    };
  }

  if (/\.pdf$/i.test(doc.path)) {
    const extraction = await extractPdf(config, doc.path);
    if (!extraction.ok) return { error: extraction.error ?? 'PDF 解析失败' };
    pages = extraction.pages.map((page) => ({ ...page, text: normalizePdfPageText(page.text) }));
    if (doc.page_map && existing?.text) {
      note = '按 PDF 文本层重建；OCR 识别出的页面无法由源文件还原，会退回文本层内容';
    }
  } else if (existing?.text) {
    // Text-like sources are stored verbatim; canonicalize line endings and re-cut.
    pages = [{ page: 1, text: normalizeTextBasis(existing.text), blocks: [] }];
  } else {
    // Word/Markdown/plain-text imports keep no copy of the body, so re-extract it from
    // the original file with the same parser the importer uses.
    try {
      const parsed = await parseDocument(config, doc.path, { indexOnly: true });
      const text = normalizeTextBasis(parsed.text ?? '').trim();
      if (!text) throw new Error('解析结果为空');
      pages = [{ page: 1, text, blocks: [] }];
    } catch (error) {
      return { error: `无法重建：${String((error as Error).message ?? error)}；请重新导入该文档` };
    }
  }

  const joined = joinPageText(pages);
  const chunks = chunkPdfPages(pages);

  store.db.transaction(() => {
    store.db.prepare('DELETE FROM passages WHERE document_id = ?').run(doc.id);
    store.setDocumentContent(doc.id, joined.text, joined.spans);
    store.insertPassages(doc.id, chunks.map((chunk) => ({ ...chunk, previewOnly: false })));
  })();
  invalidatePageLayout(doc.id);

  // Vectors were cascaded away with the old passages; they get rebuilt on next index run.
  const relocated = relocateCards(store, doc.id, joined.text, joined.spans);

  // File identity is refreshed so stale detection stays meaningful after a rebuild.
  const stat = statSync(doc.path, { throwIfNoEntry: false });
  if (stat && !doc.path.startsWith('bundle://')) {
    store.db.prepare('UPDATE documents SET file_hash = ?, source_size = ?, source_mtime = ? WHERE id = ?')
      .run(fileHash(readFileSync(doc.path)), stat.size, Math.floor(stat.mtimeMs), doc.id);
  }

  return {
    documentId: doc.id,
    title: doc.title,
    chunks: chunks.length,
    characters: joined.text.length,
    relocated: relocated.ok,
    orphaned: relocated.failed,
    note,
  };
}

/**
 * Find a quote inside the authoritative text and return the exact character span.
 *
 * Exact search first (preferring the old offset's neighbourhood, since sentences can
 * repeat); then a whitespace-insensitive pass, because Word sources store `\r\n` while
 * a quote generated from the model often carries a plain `\n`. Returning the real span
 * — rather than `start + quote.length` — keeps `text.slice(start, end) === quote`
 * approximately true and makes highlighting land on the right words.
 */
export function locateQuote(
  basis: string,
  quote: string,
  hint = 0,
): { start: number; end: number } | null {
  const q = (quote ?? '').trim();
  if (!q) return null;
  const exact = nearestOccurrence(basis, q, hint);
  if (exact >= 0) return { start: exact, end: exact + q.length };

  const compact = q.replace(/\s+/g, '');
  if (!compact) return null;
  const map: number[] = [];
  let normalized = '';
  for (let i = 0; i < basis.length; i += 1) {
    const ch = basis[i];
    if (/\s/.test(ch)) continue;
    normalized += ch;
    map.push(i);
  }
  const at = nearestOccurrence(normalized, compact, hint);
  if (at < 0) return null;
  return { start: map[at], end: map[at + compact.length - 1] + 1 };
}

/**
 * Occurrence closest to `hint`, not merely the first one. A short basis makes a
 * "search from hint - 400" window meaningless: it starts at 0 and returns the first
 * hit, which is exactly the wrong sentence when a phrase repeats.
 */
function nearestOccurrence(haystack: string, needle: string, hint: number, limit = 40): number {
  let best = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  let from = 0;
  for (let i = 0; i < limit; i += 1) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    const distance = Math.abs(at - hint);
    if (distance < bestDistance) {
      best = at;
      bestDistance = distance;
    }
    from = at + 1;
  }
  return best;
}

function relocateCards(
  store: Store,
  documentId: number,
  basis: string,
  spans: Array<{ page: number; offsetStart: number; offsetEnd: number }>,
): { ok: number; failed: number } {
  let ok = 0;
  let failed = 0;
  for (const card of store.listCardsByDocument(documentId)) {
    const found = locateQuote(basis, card.quote, card.offset_start);
    if (!found) {
      // Keep the card (it stays human-reviewable) but mark it unusable as a citation.
      store.relocateEvidenceCard(card.id, {
        offset_start: card.offset_start,
        offset_end: card.offset_end,
        page: card.page,
        citation_invalid: true,
      });
      failed += 1;
      continue;
    }
    const span = spans.find((entry) => found.start >= entry.offsetStart && found.start <= entry.offsetEnd);
    store.relocateEvidenceCard(card.id, {
      offset_start: found.start,
      offset_end: found.end,
      page: span?.page ?? card.page,
      citation_invalid: false,
    });
    ok += 1;
  }
  return { ok, failed };
}

/**
 * Rebuild a document's full text from its own passages: each passage is written back
 * at the offset it claims, gaps are filled with spaces. Used for bundle-backed
 * documents whose passages were created as contiguous slices of one embedded string.
 */
function reconstructBasis(store: Store, documentId: number, charCount: number): string | null {
  const rows = store.db
    .prepare('SELECT offset_start, offset_end, text FROM passages WHERE document_id = ? ORDER BY offset_start')
    .all(documentId) as Array<{ offset_start: number; offset_end: number; text: string }>;
  if (rows.length === 0) return null;
  const length = Math.max(charCount, ...rows.map((row) => row.offset_end));
  const buffer = new Array<string>(Math.max(1, length)).fill(' ');
  for (const row of rows) {
    const text = row.text ?? '';
    // Trust the offset only when it is consistent; otherwise append contiguously so the
    // reconstructed string never silently misrepresents a passage.
    const start = row.offset_start >= 0 && row.offset_start + text.length <= buffer.length
      ? row.offset_start
      : 0;
    if (start === 0 && row.offset_start !== 0) {
      buffer.push(text);
      continue;
    }
    for (let i = 0; i < text.length; i += 1) buffer[start + i] = text[i];
  }
  return buffer.join('');
}

/** Rebuild every document that predates the offset-basis column (content_text empty). */
export async function rebuildLegacyDocuments(
  config: AppConfig,
  store: Store,
): Promise<RebuildResult[]> {
  const legacy = store.db
    .prepare("SELECT id FROM documents WHERE content_text = '' ORDER BY id")
    .all() as Array<{ id: number }>;
  return rebuildMany(config, store, legacy.map((row) => row.id));
}

/** Rebuild every document, whether or not it already has a stored basis. */
export async function rebuildAllDocuments(
  config: AppConfig,
  store: Store,
): Promise<RebuildResult[]> {
  const all = store.db.prepare('SELECT id FROM documents ORDER BY id').all() as Array<{ id: number }>;
  return rebuildMany(config, store, all.map((row) => row.id));
}

async function rebuildMany(config: AppConfig, store: Store, ids: number[]): Promise<RebuildResult[]> {
  const results: RebuildResult[] = [];
  for (const id of ids) {
    const result = await rebuildDocumentIndex(config, store, id);
    if ('error' in result) {
      results.push({
        documentId: id, title: '(failed)', chunks: 0, characters: 0, relocated: 0, orphaned: 0,
        note: result.error,
      });
    } else {
      results.push(result);
    }
  }
  return results;
}
