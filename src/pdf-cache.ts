import { extractPdf, type PdfBlock } from './pdf.js';
import type { AppConfig } from './config.js';

/**
 * Bounded cache of PDF block layouts.
 *
 * The PDF viewer needs bbox boxes to draw highlights, and only PyMuPDF can give
 * them — so re-parsing cannot be avoided entirely. It CAN be avoided on every
 * single card click: a 415-page annual report takes ~2 s to re-extract, and users
 * open several cards in a row. Keyed by (docId, file hash) so an updated file
 * never serves stale boxes, and capped at a few documents so an 8 GB host is safe.
 */
interface CachedLayout {
  hash: string;
  pageCount: number;
  blocks: Map<number, PdfBlock[]>;
}

const MAX_CACHED_DOCS = 3;
const cache = new Map<number, CachedLayout>();

function touch(docId: number): void {
  const entry = cache.get(docId);
  if (!entry) return;
  // Refresh LRU order.
  cache.delete(docId);
  cache.set(docId, entry);
}

export async function getPageLayout(
  config: AppConfig,
  docId: number,
  path: string,
  hash: string,
): Promise<{ pageCount: number; blocks: Map<number, PdfBlock[]> } | null> {
  const hit = cache.get(docId);
  if (hit && hit.hash === hash) {
    touch(docId);
    return { pageCount: hit.pageCount, blocks: hit.blocks };
  }
  const extraction = await extractPdf(config, path);
  if (!extraction.ok) return null;
  const blocks = new Map<number, PdfBlock[]>();
  for (const page of extraction.pages) blocks.set(page.page, page.blocks ?? []);
  cache.set(docId, { hash, pageCount: extraction.pageCount, blocks });
  while (cache.size > MAX_CACHED_DOCS) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  return { pageCount: extraction.pageCount, blocks };
}

/** Drop a document's cached layout (e.g. after re-import). */
export function invalidatePageLayout(docId: number): void {
  cache.delete(docId);
}
