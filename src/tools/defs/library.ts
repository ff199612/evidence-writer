// Library and import tools: create/inspect libraries, ingest plain text and PDFs.
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { checkSagAvailable } from '../../sag.js';
import { extractPdf, checkPdfExtractor } from '../../pdf.js';
import { chunkPdfPages, joinPageText } from '../../chunk.js';
import { normalizePdfPageText, assessTextQuality } from '../../pdf-text.js';
import { normalizeOcrText } from '../../text-normalize.js';
import { detectOcrLanguage, ocrLanguageAvailable, recognizePages } from '../../ocr.js';
import { fileHash } from '../../db.js';
import { parseJsonArray, parseJsonObject } from '../context.js';
import type { ToolDefinition } from '../context.js';
import { MIN_RELIABLE_OCR_CHARS, createLibrarySchema, importPdfSchema, importTextSchema, listLibrariesSchema } from '../schema.js';
import { chunkText, parsePageRangeSpec } from '../chunking.js';

export const createLibraryTool: ToolDefinition = {
    name: 'create_library',
    description: 'Create a named evidence library to hold imported documents.',
    schema: createLibrarySchema,
    handler: async (args, ctx) => {
      const parsed = createLibrarySchema.parse(args);
      if (parsed.scope === 'project' && !parsed.draftId) {
        throw new Error('scope=project requires draftId');
      }
      return ctx.store.createLibrary(parsed.name, parsed.description, parsed.scope, parsed.draftId ?? null);
    },
  }

export const listLibrariesTool: ToolDefinition = {
    name: 'list_libraries',
    description: 'List all local evidence libraries and SAG connectivity status.',
    schema: listLibrariesSchema,
    handler: async (_args, ctx) => {
      const sag = checkSagAvailable(ctx.config);
      const stats = ctx.store.getLibraryStats();
      return {
        libraries: ctx.store.listLibraries().map((library) => ({
          ...library,
          documentCount: stats[library.id]?.documents ?? 0,
          passageCount: stats[library.id]?.passages ?? 0,
        })),
        mcpSources: ctx.store.listMcpSources().map((source) => ({
          ...source,
          enabled: Boolean(source.enabled),
          args: parseJsonArray(source.args),
          headers: parseJsonObject(source.headers),
        })),
        sag: { available: sag.available, message: sag.message },
        note: 'Use search_tiered to compare project / general / MCP / SAG evidence side by side.',
      };
    },
  }

export const importTextTool: ToolDefinition = {
    name: 'import_text',
    description: 'Import plain text into a local library and build an FTS5 index. Every chunk keeps its original character offset for citation.',
    schema: importTextSchema,
    handler: async (args, ctx) => {
      const parsed = importTextSchema.parse(args);
      const library = ctx.store.getLibrary(parsed.libraryId);
      if (!library) throw new Error(`Library ${parsed.libraryId} not found`);
      const doc = ctx.store.upsertDocument(parsed.libraryId, parsed.sourcePath, parsed.title, parsed.text);
      const chunks = chunkText(parsed.text, parsed.chunkSize).map((c, i) => ({
        chunk_index: i,
        offset_start: c.offset,
        offset_end: c.offset + c.rawLength,
        text: c.text,
        heading: c.heading || parsed.title,
        page: 1,
      }));
      ctx.store.insertPassages(doc.id, chunks);
      return { documentId: doc.id, libraryId: library.id, chunks: chunks.length, fileHash: doc.file_hash };
    },
  }

export const importPdfTool: ToolDefinition = {
    name: 'import_pdf',
    description: 'Import a PDF into a library. Extracts text with PyMuPDF, detects chapter headings, indexes chunks with page numbers and stable character offsets for citation.',
    schema: importPdfSchema,
    handler: async (args, ctx) => {
      const parsed = importPdfSchema.parse(args);
      const library = ctx.store.getLibrary(parsed.libraryId);
      if (!library) throw new Error(`Library ${parsed.libraryId} not found`);

      const extractor = checkPdfExtractor(ctx.config);
      if (!extractor.available) throw new Error(extractor.message);

      const ocrPages = parsePageRangeSpec(parsed.ocrPages);
      const extraction = await extractPdf(ctx.config, parsed.path, { renderPages: ocrPages });
      if (!extraction.ok) throw new Error(extraction.error ?? 'PDF extraction failed');
      const detectedLanguage = detectOcrLanguage(extraction.text);
      const ocrLanguage = parsed.ocrLanguage ?? detectedLanguage;
      if (ocrPages.length > 0 && !ocrLanguageAvailable(ocrLanguage)) {
        throw new Error(`缺少 ${ocrLanguage} OCR 语言包，请先安装 @tesseract.js-data/${ocrLanguage}`);
      }

      const rawQuality = extraction.quality ?? assessTextQuality(extraction.text);
      if (!parsed.allowUnreadable && !rawQuality.readable && ocrPages.length === 0) {
        throw new Error(
          `此 PDF 文本层不可读（常用字符占比 ${rawQuality.readableRatio}，乱码占比 ${rawQuality.garbledRatio}），未建立索引。` +
          '请用 ocrPages 指定页码范围（如 "1-5,9"）走本地 OCR；确需强制导入可读文本层以外的字符时设置 allowUnreadable=true。'
        );
      }

      // P1-2: merge PDF hard wraps and drop page-number / dotted-TOC noise before chunking.
      let pages = extraction.pages.map((page) => ({
        ...page,
        text: normalizePdfPageText(page.text),
      }));
      let ocrUsed: number[] = [];
      if (ocrPages.length > 0) {
        const wanted = new Set(ocrPages);
        const images = extraction.images.filter((image) => wanted.has(image.page));
        if (images.length === 0) {
          throw new Error(`所选页码 ${parsed.ocrPages} 没有可渲染的图像，OCR 未执行`);
        }
        const recognized = await recognizePages(images, ocrLanguage);
        const byPage = new Map(recognized.map((item) => [item.page, item.text]));
        // Only the OCR-selected pages are indexed. Including the remaining raw pages
        // in the quality check would make any partial OCR import impossible to pass.
        pages = pages
          .filter((page) => wanted.has(page.page))
          .map((page) => {
            const text = byPage.get(page.page);
            // Tesseract emits "小 米 集 團" style spacing; normalize before chunking so
            // FTS5 and the embedding model both see ordinary Chinese text.
            return text
              ? { ...page, text: normalizeOcrText(text), blocks: [], quality: assessTextQuality(normalizeOcrText(text)) }
              : page;
          });
        ocrUsed = recognized.map((item) => item.page).sort((a, b) => a - b);
      }

      const readableAfter = assessTextQuality(pages.map((page) => page.text).join('\n'));
      if (!parsed.allowUnreadable && !readableAfter.readable) {
        throw new Error(
          `OCR 后文本仍不可读（常用字符占比 ${readableAfter.readableRatio}，乱码占比 ${readableAfter.garbledRatio}），未建立索引。`
        );
      }

      const ocrPreviewOnly = ocrUsed.length > 0 && readableAfter.totalChars < MIN_RELIABLE_OCR_CHARS;
      const chunks = chunkPdfPages(pages, { targetSize: parsed.targetChunkSize })
        .map((chunk) => ({ ...chunk, previewOnly: ocrPreviewOnly }));
      // Offsets are relative to the page-joined normalized text — the same string
      // chunkPdfPages measured against. Storing THAT (not a re-joined copy of the
      // chunk texts) is what keeps citation offsets, page maps and the PDF viewer
      // on one basis.
      const joined = joinPageText(pages);
      const searchableText = joined.text;
      const title = parsed.title ?? basename(parsed.path);
      const sourceStat = statSync(parsed.path, { throwIfNoEntry: false });
      const doc = ctx.store.upsertDocument(parsed.libraryId, parsed.path, title, searchableText, {
        pageMap: joined.spans,
        sourceHash: fileHash(readFileSync(parsed.path)),
        sourceSize: sourceStat?.size ?? 0,
        sourceMtime: Math.floor(sourceStat?.mtimeMs ?? 0),
      });
      ctx.store.insertPassages(doc.id, chunks);

      const pageRange = [...new Set(chunks.map((c) => c.page))].sort((a, b) => a - b);
      return {
        documentId: doc.id,
        libraryId: library.id,
        title,
        pageCount: extraction.pageCount,
        charCount: searchableText.length,
        chunks: chunks.length,
        pageRange: pageRange.length ? [pageRange[0], pageRange[pageRange.length - 1]] : [],
        fileHash: fileHash(readFileSync(parsed.path)),
        headings: [...new Set(chunks.map((c) => c.heading).filter(Boolean))].slice(0, 50),
        textQuality: readableAfter,
        ocrPages: ocrUsed,
        ocrLanguage: ocrUsed.length ? ocrLanguage : undefined,
        ocrLanguageDetected: ocrUsed.length ? detectedLanguage : undefined,
        indexedPages: pages.map((page) => page.page),
        ocrPreviewOnly,
        suspiciousNumbers: [...new Set((pages.map((page) => page.text).join(' ').match(/\d{5,}/g) ?? []))].slice(0, 10),
        warning: ocrPreviewOnly
          ? `所选页由本地 OCR 重建，但样本仅 ${readableAfter.totalChars} 字符（低于 ${MIN_RELIABLE_OCR_CHARS}），只标记为「预览／需人工复核」，不得直接引用；核验卡片会强制 qualify。长数字可能多识一位（对照原图逐字核对）。`
          : ocrUsed.length
            ? '所选页由本地 OCR 重建，OCR 结果可能存在识别误差，引用前请人工复核。'
            : 'PDF 硬换行已按段落合并，页码与目录点线已过滤；证据偏移指向归一化后的文本。',
      };
    },
  }
