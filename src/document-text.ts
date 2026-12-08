import { existsSync } from 'node:fs';
import type { AppConfig } from './config.js';
import type { Store, PageSpan } from './db.js';
import { extractPdf } from './pdf.js';
import { normalizePdfPageText } from './pdf-text.js';
import { joinPageText } from './chunk.js';
import { invalidatePageLayout } from './pdf-cache.js';

/**
 * Fill `content_text`/`page_map` for documents imported before those columns existed.
 *
 * Documents created by the current importer always carry them; only legacy rows need
 * this. We reconstruct from the PDF text layer with the same normalization the
 * importer applies, which reproduces the historical offset basis exactly — except for
 * pages that were OCR'd, whose recognized text is not recoverable from the file. Those
 * passages are preview-only (never citable), so an approximate map is acceptable there.
 */
export async function backfillDocumentContent(
  config: AppConfig,
  store: Store,
  doc: { id: number; path: string },
): Promise<{ text: string; pageMap: PageSpan[] } | undefined> {
  if (!existsSync(doc.path) || !/\.pdf$/i.test(doc.path)) return undefined;
  const extraction = await extractPdf(config, doc.path);
  if (!extraction.ok) return undefined;
  const pages = extraction.pages.map((page) => ({ ...page, text: normalizePdfPageText(page.text) }));
  const joined = joinPageText(pages);
  store.setDocumentContent(doc.id, joined.text, joined.spans);
  invalidatePageLayout(doc.id);
  return { text: joined.text, pageMap: joined.spans };
}
