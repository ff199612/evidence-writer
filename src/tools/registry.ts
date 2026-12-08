// Tool registry: the single list every transport (MCP stdio, HTTP, web API) serves from.
// Handlers live here; helpers live in ./context, ./schema, ./chunking, ./retrieval,
// ./verification and ./prompting.

import { readFileSync, existsSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { Store } from '../db.js';
import { sagSearch, checkSagAvailable } from '../sag.js';
import { extractPdf, checkPdfExtractor } from '../pdf.js';
import { chunkPdfPages, joinPageText } from '../chunk.js';
import { normalizePdfPageText, assessTextQuality } from '../pdf-text.js';
import { normalizeOcrText } from '../text-normalize.js';
import { detectOcrLanguage, ocrLanguageAvailable, recognizePages } from '../ocr.js';
import { fileHash } from '../db.js';
import type { Verdict, ConflictAction, ReviewStatus, EpistemicStatus } from '../db.js';
import { EXTERNAL_ID_BASE, SAG_ID_BASE } from '../db.js';
import { chatJson, checkModelConfig } from '../model.js';
import { searchWeb } from '../web-search.js';
import { DEFAULT_TIER_ORDER } from '../retrieval.js';
import { semanticSearch } from '../embedding.js';
import { backfillDocumentContent } from '../document-text.js';
import { validateCitations, claimQuoteAlignment, validateParagraphs, renderDraft, detectConflicts, extractKeywords, splitClaimClauses, bridgeTerms, parseBibliography, buildCardSuggestion, type ValidatedCitation } from '../evidence.js';
import { queryMcpSource } from '../mcp-bridge.js';
import { localHit, parseJsonArray, parseJsonObject, webConfig } from './context.js';
import type { ToolDefinition } from './context.js';
import { MIN_RELIABLE_OCR_CHARS, TIER_VALUES, askWithContextSchema, auditLibrarySchema, autocompleteSchema, checkCitationsSchema, continueWritingSchema, cowriteSchema, createLibrarySchema, detectConflictsSchema, draftWithEvidenceSchema, exportVerificationBundleSchema, getUsageSchema, importPdfSchema, importTextSchema, importVerificationBundleSchema, listCowriteLogSchema, listLibrariesSchema, parseReferencesSchema, polishWithEvidenceSchema, readPassageSchema, reopenConflictSchema, resolveConflictSchema, searchEvidenceSchema, searchTieredSchema, suggestEvidenceSchema, verifyClaimSchema, verifyDocumentSchema } from './schema.js';
import type { EvidenceTier } from './schema.js';
import { chunkText, escapeFtsQuery, headingForCitation, parsePageRangeSpec } from './chunking.js';
import { collectEvidence, collectLiveWeb, defaultTiers, queryKeywords, resolveLocalLibraryIds } from './retrieval.js';
import type { RetrievalTrace } from './retrieval.js';
import { classifyEpistemicStatus, downgradeSelfReference, extractCitationMarkers, extractConditions, extractReferenceMetadata, isIndependentEvidence, markSelfReference, readVerificationCache, saveVerificationCache, verificationCacheKey } from './verification.js';
import { ASK_SYSTEM, AUTOCOMPLETE_SYSTEM, CONTINUE_SYSTEM, COWRITE_SYSTEM, DRAFT_SYSTEM, POLISH_SYSTEM, VERIFY_SYSTEM, assertQuota, cardsFromCitations, emptyDistribution, evidenceBlock, modelMeta, monthStartUtc, preview, publicCard, recordModelUsage } from './prompting.js';

export { clauseScopedFts } from './retrieval.js';
export { classifyEpistemicStatus } from './verification.js';
export type { ToolContext, ToolDefinition } from './context.js';

export const tools: ToolDefinition[] = [
  {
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
  },
  {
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
  },
  {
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
  },
  {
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
  },
  {
    name: 'search_evidence',
    description: 'Search evidence with verifiable source pointers. Local library uses FTS5; SAG uses the local sag CLI. Results always include path, offset, and file hash.',
    schema: searchEvidenceSchema,
    handler: async (args, ctx) => {
      const parsed = searchEvidenceSchema.parse(args);
      const results: Array<Record<string, unknown>> = [];

      if (parsed.source === 'local' || parsed.source === 'both') {
        const ftsQuery = escapeFtsQuery(parsed.query);
        let rows: ReturnType<Store['searchPassages']> = [];
        try {
          rows = ctx.store.searchPassages(ftsQuery, parsed.limit, parsed.libraryId ? { libraryId: parsed.libraryId } : {});
        } catch (error) {
          results.push({
            source: 'local',
            error: `FTS query failed: ${(error as Error).message}`,
          });
        }
        for (const row of rows) {
          results.push({
            ...localHit(row, 'local'),
            libraryId: row.library_id,
            libraryName: row.library_name,
            passageId: row.id,
            documentId: row.document_id,
            title: row.title,
            path: row.document_path,
            fileHash: row.file_hash,
            offsetStart: row.offset_start,
            offsetEnd: row.offset_end,
            heading: row.heading,
            page: row.page,
            text: row.text,
            rank: row.rank,
          });
        }
      }

      if (!ctx.config.sag.mcpOnly && (parsed.source === 'sag' || parsed.source === 'both')) {
        const sagResult = await sagSearch(ctx.config, parsed.query, parsed.limit);
        if (sagResult.warning) {
          results.push({ source: 'sag', warning: sagResult.warning });
        }
        for (const hit of sagResult.hits) {
          const snippet = hit.content.trim()
            ? ctx.store.addSagSnippet({
                path: hit.path,
                heading: hit.heading,
                startLine: hit.startLine,
                endLine: hit.endLine,
                content: hit.content,
              })
            : undefined;
          results.push({
            source: 'sag',
            passageId: snippet ? SAG_ID_BASE + snippet.id : undefined,
            documentId: null,
            path: hit.path,
            heading: hit.heading,
            startLine: hit.startLine,
            endLine: hit.endLine,
            lineStart: hit.startLine,
            lineEnd: hit.endLine,
            text: hit.content,
          });
        }
      }

      return {
        query: parsed.query,
        count: results.length,
        results,
        citationNote: 'Every local result carries path + fileHash + offsets. SAG results carry path + line range. Cite these in your writing.',
      };
    },
  },
  {
    name: 'search_tiered',
    description: 'Compare evidence across five tiers in one call, in priority order: project library > general library > external MCP (live) > web (live, opt-in), plus the independent SAG Wiki tier. External hits need human review.',
    schema: searchTieredSchema,
    handler: async (args, ctx) => {
      const parsed = searchTieredSchema.parse(args);
      const tiers: Record<EvidenceTier, Array<Record<string, unknown>>> = {
        project: [], general: [], mcp: [], sag: [], web: [],
      };
      // Replayed bundle passages are copies of the same source. Keep them out of
      // the general count so 8 copies cannot look like 16 independent witnesses.
      const derivedHits: Array<Record<string, unknown>> = [];
      const warnings: string[] = [];
      const ftsQuery = escapeFtsQuery(parsed.query);

      const selectedTiers = parsed.tiers && parsed.tiers.length > 0 ? new Set(parsed.tiers) : null;
      const projectLibrary = parsed.draftId ? ctx.store.getProjectLibrary(parsed.draftId) : undefined;
      const localSources = [
        ...(projectLibrary && (!selectedTiers || selectedTiers.has('project'))
          ? [{ library: projectLibrary, tier: 'project' as const }] : []),
        ...(selectedTiers && !selectedTiers.has('general')
          ? [] : ctx.store.listLibraries('general').map((library) => ({ library, tier: 'general' as const }))),
      ];
      for (const { library, tier } of localSources) {
        try {
          let rows = ctx.store.searchPassages(ftsQuery, parsed.limit, { libraryId: library.id });
          // A whole Chinese sentence is a single FTS token, so the literal probe often
          // returns nothing even when the library clearly holds the answer. Fall back
          // to keyword recall and then to vector recall, mirroring collectEvidence.
          if (rows.length === 0) {
            const keywords = queryKeywords(parsed.query);
            if (keywords.length > 0) {
              rows = ctx.store.searchPassages(escapeFtsQuery(keywords.join(' ')), parsed.limit, { libraryId: library.id });
            }
          }
          if (rows.length === 0 && ctx.config.semantic?.enabled === true) {
            try {
              const sem = await semanticSearch(parsed.query, ctx.store, ctx.config, {
                libraryIds: [library.id],
                limit: parsed.limit,
                backfill: false,
              });
              if (sem.ids.length > 0) {
                const pointers = ctx.store.getEvidencePointers(sem.ids);
                rows = pointers.map((pointer) => ({
                  id: pointer.passageId,
                  document_id: pointer.documentId,
                  title: pointer.title,
                  document_path: pointer.path,
                  file_hash: pointer.fileHash,
                  offset_start: pointer.offsetStart,
                  offset_end: pointer.offsetEnd,
                  heading: pointer.heading,
                  page: pointer.page,
                  text: pointer.text,
                  rank: 0,
                })) as unknown as typeof rows;
              }
            } catch {
              // Vector recall is an enhancement; the literal result stands.
            }
          }
          for (const row of rows) {
            const hit = {
              source: 'local',
              tier,
              derived: Boolean(library.derived),
              independent: !library.derived,
              tierLabel: library.derived ? '派生／不可独立佐证' : undefined,
              libraryId: library.id,
              libraryName: library.name,
              passageId: row.id,
              documentId: row.document_id,
              title: row.title,
              path: row.document_path,
              fileHash: row.file_hash,
              offsetStart: row.offset_start,
              offsetEnd: row.offset_end,
              heading: row.heading,
              page: row.page,
              text: row.text,
              rank: row.rank,
            };
            if (library.derived) derivedHits.push(hit);
            else tiers[tier].push(hit);
          }
        } catch (error) {
          warnings.push(`本地库「${library.name}」检索失败：${(error as Error).message}`);
        }
      }

      if (!selectedTiers || selectedTiers.has('mcp')) {
        for (const source of ctx.store.listMcpSources(true)) {
          try {
            for (const hit of await queryMcpSource(source, parsed.query, parsed.limit)) {
              tiers.mcp.push({ ...hit });
            }
          } catch (error) {
            warnings.push((error as Error).message);
          }
        }
      }

      if (!ctx.config.sag.mcpOnly && parsed.includeSag && (!selectedTiers || selectedTiers.has('sag'))) {
        const sagResult = await sagSearch(ctx.config, parsed.query, parsed.limit);
        if (sagResult.warning) warnings.push(sagResult.warning);
        for (const hit of sagResult.hits) {
          const snippet = hit.content.trim()
            ? ctx.store.addSagSnippet({
                path: hit.path, heading: hit.heading, startLine: hit.startLine,
                endLine: hit.endLine, content: hit.content,
              })
            : undefined;
          tiers.sag.push({
            source: 'sag',
            tier: 'sag',
            passageId: snippet ? SAG_ID_BASE + snippet.id : undefined,
            path: hit.path,
            heading: hit.heading,
            lineStart: hit.startLine,
            lineEnd: hit.endLine,
            text: hit.content,
          });
        }
      }

      const wantsWeb = parsed.includeWeb === true || (selectedTiers?.has('web') ?? false);
      if (wantsWeb && webConfig(ctx).enabled) {
        const webResult = await searchWeb(webConfig(ctx), parsed.query, parsed.limit);
        if (webResult.warning) warnings.push(webResult.warning);
        for (const hit of webResult.hits) {
          const text = hit.snippet.trim() || hit.title.trim();
          const snippet = text
            ? ctx.store.addExternalSnippet({
                kind: 'web',
                sourcePath: hit.url,
                title: hit.title,
                url: hit.url,
                text,
                fetchedAt: hit.fetchedAt,
              })
            : undefined;
          tiers.web.push({
            source: 'web',
            tier: 'web',
            passageId: snippet ? EXTERNAL_ID_BASE + snippet.id : undefined,
            title: hit.title,
            path: hit.url,
            url: hit.url,
            text: hit.snippet,
            fetchedAt: hit.fetchedAt,
            warning: '联网检索片段：来源与时效需人工复核，不可直接作为权威引用',
          });
        }
      }

      for (const key of TIER_VALUES) {
        tiers[key] = tiers[key].slice(0, parsed.limit);
      }
      const derived = derivedHits.slice(0, parsed.limit);
      const counts = Object.fromEntries(
        [...TIER_VALUES.map((key) => [key, tiers[key].length] as const), ['derived', derived.length] as const],
      );
      return {
        query: parsed.query,
        count: Object.values(counts).reduce((sum, value) => sum + value, 0),
        counts,
        tiers,
        derived: {
          count: derived.length,
          hits: derived,
          note: '核验包回放产生的派生副本，与来源 passage 内容重合，不得计为独立证据。',
        },
        warnings,
        priority: `${(ctx.config.retrieval?.tierOrder ?? DEFAULT_TIER_ORDER).join(' > ')} (SAG is an independent local tier; derived copies never count as independent)`,
        citationNote: 'Project/general/SAG hits are verifiable. MCP and web hits are external: they need human review and must not be treated as authoritative citations.',
      };
    },
  },
  {
    name: 'read_passage',
    description: 'Read a local passage with surrounding context, using stable source pointers.',
    schema: readPassageSchema,
    handler: async (args, ctx) => {
      const parsed = readPassageSchema.parse(args);
      const passage = ctx.store.readPassage(parsed.passageId);
      if (!passage) throw new Error(`Passage ${parsed.passageId} not found`);
      const doc = ctx.store.getDocument(passage.document_id);
      if (!doc) throw new Error(`Document for passage ${parsed.passageId} not found`);
      // Slice the context out of the stored offset basis. Returning only two numbers
      // (the old behaviour) made the "with surrounding context" promise meaningless,
      // and using char_count as the end bound pointed at a different string.
      let content = ctx.store.getDocumentContent(doc.id);
      if (!content || !content.text) {
        content = await backfillDocumentContent(ctx.config, ctx.store, doc);
      }
      const text = content?.text ?? passage.text;
      const start = Math.max(0, passage.offset_start - parsed.contextChars);
      const end = Math.min(text.length, passage.offset_end + parsed.contextChars);
      return {
        passageId: passage.id,
        documentId: doc.id,
        path: doc.path,
        title: doc.title,
        fileHash: doc.file_hash,
        passageOffsetStart: passage.offset_start,
        passageOffsetEnd: passage.offset_end,
        page: passage.page,
        contextStart: start,
        contextEnd: end,
        contextText: text.slice(start, end),
        passageText: passage.text,
        exactMatch: text.slice(passage.offset_start, passage.offset_end) === passage.text,
      };
    },
  },
  {
    name: 'verify_claim',
    description: 'Verify a claim against real evidence passages. Returns support/contradict/qualify/unclear with evidence cards that carry verifiable source pointers. Citations that cannot be traced to real passages are discarded.',
    schema: verifyClaimSchema,
    handler: async (args, ctx) => {
      const parsed = verifyClaimSchema.parse(args);
      const modelStatus = checkModelConfig(ctx.config);
      if (!modelStatus.available) {
        return { ok: false, error: modelStatus.message, hint: 'Set OPENAI_BASE_URL / OPENAI_MODEL / OPENAI_API_KEY. Local OpenAI-compatible servers (Ollama, vLLM, LM Studio) work too.' };
      }

      const searchTrace: RetrievalTrace = { usedKeywords: [], hops: 0 };
      let webKeywords: string[] = [];
      const searchQuery = parsed.query?.trim() || parsed.claim;
      const pointers = await collectEvidence(
        { ...parsed, query: searchQuery, enhanceRetrieval: true },
        ctx,
        searchTrace,
      );
      markSelfReference(pointers, parsed.draftId, ctx);
      // A local-only result made entirely of self-reference cannot corroborate anything.
      // When web is opted in, fall back to the lowest-priority external tier for independent
      // material. External hits are always qualify-only and need human review downstream.
      // Web is opt-in and is NOT part of defaultTiers() (which is why the old
      // `tiers.includes('web')` guard here was always false and the fallback
      // never ran). Mirror collectEvidence: includeWeb=true is the switch.
      const webAllowed = (parsed.includeWeb === true
        || (parsed.tiers?.includes('web') ?? false))
        && webConfig(ctx).enabled;
      // The tier ladder stops as soon as it has `enough` passages, and local tiers
      // sit above web. When a claim is quoted from the user's own imported draft,
      // the project library matches that sentence immediately and the ladder
      // short-circuits before web ever runs — so all we get back is self-reference.
      // Count *independent* evidence (excluding self-ref / OCR preview / SAG /
      // verification-bundle replay) instead of requiring every pointer to be weak:
      // a single bundle replay passage must not suppress the web fallback.
      const independentCount = pointers.filter(isIndependentEvidence).length;
      // A complex multi-clause claim needs broader independent coverage: local hits
      // usually come from the draft the sentence was copied from, so even 2-3
      // "independent" passages can all echo one clause. Widen the net for those.
      const complexClaim = searchQuery.length > 40 || splitClaimClauses(searchQuery).length > 1;
      const needWeb = independentCount < 2 || (complexClaim && independentCount < 4);
      if (webAllowed && needWeb) {
        // Chinese full sentences retrieve poorly from general web engines: they
        // tokenize into common single characters (e.g. "中") instead of the
        // era/person/office names that actually identify the claim. Always
        // search with extracted keywords, falling back to the raw query only
        // when extraction yields nothing.
        const keywords = queryKeywords(searchQuery);
        const webQuery = keywords.length > 0
          ? keywords.join(' ')
          : searchQuery.slice(0, 2000);
        webKeywords = keywords;
        const webIds = await collectLiveWeb(webQuery, Math.max(1, Math.min(parsed.limit, 6)), ctx);
        if (webIds.length > 0) {
          // Deduplicate against passages already collected (the ladder may have
          // reached web via a custom tier order) before appending.
          const seen = new Set(pointers.map((p) => p.passageId));
          for (const pointer of ctx.store.getEvidencePointers(webIds)) {
            if (!seen.has(pointer.passageId)) {
              pointers.push(pointer);
              seen.add(pointer.passageId);
            }
          }
        }
      }
      if (pointers.length === 0) {
        return {
          ok: true,
          claim: parsed.claim,
          verdict: 'unclear',
          reason: 'No local evidence passages were found. Import a document or supply passageIds from search_evidence.',
          evidenceCards: [],
          rejected: [],
          search: { query: parsed.query ?? parsed.claim, keywords: [] as string[] },
          model: { model: modelStatus.model, skipped: true },
        };
      }

      const cacheKey = verificationCacheKey('verify_claim', parsed, pointers, ctx);
      const cached = readVerificationCache<Record<string, unknown>>(ctx, cacheKey);
      if (cached) return cached;

      assertQuota(ctx, 'verify_claim');
      const userContent = `CLAIM:\n${parsed.claim}\n\nEVIDENCE PASSAGES:\n${evidenceBlock(pointers, ctx.config)}`;
      const { data, result } = await chatJson<{
        verdict?: string;
        reason?: string;
        confidence?: number;
        suggestion?: unknown;
        conditions?: unknown;
        evidence?: unknown;
      }>(ctx.config, [
        { role: 'system', content: VERIFY_SYSTEM },
        { role: 'user', content: userContent },
      ], { temperature: 0 });
      recordModelUsage(ctx, 'verify_claim', result, parsed.draftId);

      const allowed: Verdict[] = ['support', 'contradict', 'qualify', 'unclear'];
      let verdict: Verdict = allowed.includes(data.verdict as Verdict) ? data.verdict as Verdict : 'unclear';
      const validation = validateCitations(data.evidence, pointers, parsed.claim);
      if (validation.accepted.length === 0) verdict = 'unclear';
      const rawReason = typeof data.reason === 'string' ? data.reason : '';
      const graded = downgradeSelfReference(verdict, validation.accepted, rawReason);
      verdict = graded.verdict;
      const epistemicStatus = classifyEpistemicStatus(verdict, validation.accepted, validation.rejected);
      const conditions = extractConditions(data.conditions, verdict, graded.selfReference);

      const confidence = typeof data.confidence === 'number'
        ? Math.max(0, Math.min(1, data.confidence))
        : 0;
      const suggestion = buildCardSuggestion({
        claim: parsed.claim,
        verdict,
        quote: validation.accepted[0]?.quote ?? '',
        modelSuggestion: data.suggestion,
      });
      const cards = validation.accepted.map((citation) => {
        const card = ctx.store.addEvidenceCard({
          draft_id: parsed.draftId ?? null,
          claim: parsed.claim,
          verdict,
          source_document_id: citation.pointer.documentId >= 0 ? citation.pointer.documentId : null,
          source_path: citation.pointer.path,
          source_file_hash: citation.pointer.fileHash,
          offset_start: citation.pointer.offsetStart,
          offset_end: citation.pointer.offsetEnd,
          page: citation.pointer.page,
          quote: citation.quote,
          confidence: validation.accepted.length ? confidence : 0,
          source_kind: citation.pointer.sourceKind,
          self_reference: citation.pointer.selfReference,
          source_heading: headingForCitation(citation.pointer, citation.quote),
          epistemic_status: epistemicStatus,
          conditions,
          line_start: citation.pointer.lineStart,
          line_end: citation.pointer.lineEnd,
          suggestion: suggestion.text,
          suggestion_source: suggestion.source,
          suggestion_target: suggestion.target,
        });
        return { ...publicCard(card, citation.quoteExact), passageId: citation.pointer.passageId };
      });

      const value = {
        ok: true,
        claim: parsed.claim,
        verdict,
        epistemicStatus,
        conditions,
        reason: graded.reason,
        selfReference: graded.selfReference,
        confidence,
        suggestion,
        evidenceCards: cards,
        rejected: validation.rejected,
        passagesConsidered: pointers.map((p) => ({
          passageId: p.passageId,
          path: p.path,
          sourceKind: p.sourceKind,
          selfReference: Boolean(p.selfReference),
          page: p.page,
          lineStart: p.lineStart,
          lineEnd: p.lineEnd,
          offsetStart: p.offsetStart,
          offsetEnd: p.offsetEnd,
        })),
        model: modelMeta(result),
        cache: { hit: false },
        search: {
          query: parsed.query ?? parsed.claim,
          // Prefer the keywords actually sent to the web engine: multihop bridging
          // appends association terms (景元元/至景元...) to the trace that were never
          // sent to any search engine, so showing them misrepresents what was queried.
          keywords: webKeywords.length ? webKeywords : searchTrace.usedKeywords,
          hops: searchTrace.hops,
          // LLM paraphrase angles and semantic-vector recall, surfaced so the UI can
          // show that a complex claim was checked under multiple wordings.
          rewritten: searchTrace.rewritten ?? [],
          semanticHits: searchTrace.semanticHits ?? 0,
          reranked: searchTrace.reranked === true,
        },
      };
      saveVerificationCache(ctx, cacheKey, 'verify_claim', value);
      return value;
    },
  },
  {
    name: 'draft_with_evidence',
    description: 'Generate a draft paragraph by paragraph with mandatory verifiable citations. Paragraphs without a traceable source pointer are discarded server-side. Draft and evidence cards are saved locally.',
    schema: draftWithEvidenceSchema,
    handler: async (args, ctx) => {
      const parsed = draftWithEvidenceSchema.parse(args);
      const modelStatus = checkModelConfig(ctx.config);
      if (!modelStatus.available) {
        return { ok: false, error: modelStatus.message, hint: 'Set OPENAI_BASE_URL / OPENAI_MODEL / OPENAI_API_KEY. Local OpenAI-compatible servers work too.' };
      }

      const pointers = await collectEvidence(
        { passageIds: parsed.passageIds, query: parsed.query ?? parsed.topic, limit: parsed.limit },
        ctx
      );
      if (pointers.length === 0) {
        return {
          ok: false,
          error: 'No evidence passages found. Import a document or supply passageIds from search_evidence.',
        };
      }

      assertQuota(ctx, 'draft_with_evidence');
      const userContent = [
        `TOPIC:\n${parsed.topic}`,
        parsed.instruction ? `INSTRUCTION:\n${parsed.instruction}` : '',
        `EVIDENCE PASSAGES:\n${evidenceBlock(pointers, ctx.config)}`,
      ].filter(Boolean).join('\n\n');

      const { data, result } = await chatJson<{
        paragraphs?: unknown;
        notes?: string;
      }>(ctx.config, [
        { role: 'system', content: DRAFT_SYSTEM },
        { role: 'user', content: userContent },
      ], { temperature: parsed.temperature });
      recordModelUsage(ctx, 'draft_with_evidence', result, parsed.draftId);

      const validation = validateParagraphs(data.paragraphs, pointers);
      if (validation.paragraphs.length === 0) {
        return {
          ok: true,
          draftId: null,
          content: '',
          paragraphCount: 0,
          cards: [],
          dropped: validation.dropped,
          rejected: validation.rejected,
          warning: 'Every generated paragraph lacked a verifiable citation; nothing was saved.',
          model: modelMeta(result),
        };
      }

      const content = renderDraft(validation.paragraphs);
      const existing = parsed.draftId !== undefined ? ctx.store.getDraft(parsed.draftId) : undefined;
      if (parsed.draftId !== undefined && !existing) {
        throw new Error(`Draft ${parsed.draftId} not found`);
      }
      const draft = existing
        ? ctx.store.updateDraft(existing.id, content, parsed.title)!
        : ctx.store.createDraft(parsed.title ?? parsed.topic.slice(0, 80), content);

      const cards = validation.paragraphs.flatMap((paragraph) =>
        paragraph.citations.map((citation: ValidatedCitation) => {
          const suggestion = buildCardSuggestion({
            claim: paragraph.text,
            verdict: 'support',
            quote: citation.quote,
          });
          const card = ctx.store.addEvidenceCard({
            draft_id: draft.id,
            claim: paragraph.text.slice(0, 500),
            verdict: 'support',
            source_document_id: citation.pointer.documentId >= 0 ? citation.pointer.documentId : null,
            source_path: citation.pointer.path,
            source_file_hash: citation.pointer.fileHash,
            offset_start: citation.pointer.offsetStart,
            offset_end: citation.pointer.offsetEnd,
            page: citation.pointer.page,
            quote: citation.quote,
            confidence: citation.quoteExact ? 1 : 0.6,
            source_kind: citation.pointer.sourceKind,
            self_reference: citation.pointer.selfReference,
            source_heading: headingForCitation(citation.pointer, citation.quote),
            line_start: citation.pointer.lineStart,
            line_end: citation.pointer.lineEnd,
            suggestion: suggestion.text,
            suggestion_source: suggestion.source,
            suggestion_target: suggestion.target,
          });
          return { ...publicCard(card, citation.quoteExact), passageId: citation.pointer.passageId };
        })
      );

      const markerMap: Record<string, number> = {};
      for (const paragraph of validation.paragraphs) {
        paragraph.citations.forEach((citation, j) => {
          markerMap[`[E${paragraph.label}.${j + 1}]`] = citation.passageId;
        });
      }

      return {
        ok: true,
        draftId: draft.id,
        title: draft.title,
        content,
        markerMap,
        paragraphCount: validation.paragraphs.length,
        evidenceCount: cards.length,
        cards,
        dropped: validation.dropped,
        rejected: validation.rejected,
        notes: data.notes ?? '',
        model: modelMeta(result),
      };
    },
  },
  {
    name: 'verify_document',
    description: 'Verify a full manuscript paragraph by paragraph. Returns red/green/yellow distribution, a problem-paragraph list, and evidence cards for every verified paragraph. Paragraphs with no traceable evidence are reported, not silently accepted.',
    schema: verifyDocumentSchema,
    handler: async (args, ctx) => {
      const parsed = verifyDocumentSchema.parse(args);
      const modelStatus = checkModelConfig(ctx.config);
      if (!modelStatus.available) {
        return { ok: false, error: modelStatus.message };
      }

      const paragraphs = parsed.text.split(/\n\s*\n/)
        .map((p) => p.trim())
        .filter((p) => p.length >= 4)
        .slice(0, parsed.maxParagraphs);
      if (paragraphs.length === 0) {
        return { ok: true, total: 0, distribution: emptyDistribution(), paragraphs: [], problemParagraphs: [], conflicts: [] };
      }

      const paragraphPointers = await Promise.all(paragraphs.map((text) => collectEvidence({
        passageIds: parsed.passageIds,
        query: text.slice(0, 400),
        limit: 4,
        draftId: parsed.draftId,
        tiers: parsed.tiers,
        libraryIds: parsed.libraryIds,
        includeSag: parsed.includeSag,
      }, ctx)));
      paragraphPointers.forEach((pointers) => markSelfReference(pointers, parsed.draftId, ctx));
      const cacheKey = verificationCacheKey('verify_document', parsed, paragraphPointers.flat(), ctx);
      const cached = readVerificationCache<Record<string, unknown>>(ctx, cacheKey);
      if (cached) return cached;

      assertQuota(ctx, 'verify_document');
      const distribution = emptyDistribution();
      const results: Array<Record<string, unknown>> = [];
      const problems: Array<Record<string, unknown>> = [];
      let lastModel: Record<string, unknown> = {};

      for (let index = 0; index < paragraphs.length; index += 1) {
        const text = paragraphs[index];
        const pointers = paragraphPointers[index].slice(0, 8);

        if (pointers.length === 0) {
          const entry = {
            index: index + 1,
            text,
            verdict: 'unclear',
            reason: '未找到相关证据片段',
            evidenceCards: [],
            rejected: [],
            skipped: true,
          };
          distribution.unclear += 1;
          results.push(entry);
          problems.push({ index: index + 1, text: preview(text), verdict: 'unclear', reason: entry.reason });
          continue;
        }

        try {
          const { data, result } = await chatJson<{
            verdict?: string;
            reason?: string;
            confidence?: number;
            suggestion?: unknown;
            conditions?: unknown;
            evidence?: unknown;
          }>(ctx.config, [
            { role: 'system', content: VERIFY_SYSTEM },
            { role: 'user', content: `CLAIM:\n${text.slice(0, 2000)}\n\nEVIDENCE PASSAGES:\n${evidenceBlock(pointers, ctx.config)}` },
          ], { temperature: 0 });
          lastModel = modelMeta(result);
          recordModelUsage(ctx, 'verify_document', result, parsed.draftId);

          const allowed: Verdict[] = ['support', 'contradict', 'qualify', 'unclear'];
          let verdict: Verdict = allowed.includes(data.verdict as Verdict) ? data.verdict as Verdict : 'unclear';
          const validation = validateCitations(data.evidence, pointers, text);
          if (validation.accepted.length === 0) verdict = 'unclear';
          const graded = downgradeSelfReference(
            verdict, validation.accepted, typeof data.reason === 'string' ? data.reason : ''
          );
          verdict = graded.verdict;
          const epistemicStatus = classifyEpistemicStatus(verdict, validation.accepted, validation.rejected);
          const conditions = extractConditions(data.conditions, verdict, graded.selfReference);
          const confidence = typeof data.confidence === 'number' ? Math.max(0, Math.min(1, data.confidence)) : 0;
          const suggestion = buildCardSuggestion({
            claim: text,
            verdict,
            quote: validation.accepted[0]?.quote ?? '',
            modelSuggestion: data.suggestion,
          });

          const cards = validation.accepted.map((citation) => {
            const card = ctx.store.addEvidenceCard({
              draft_id: parsed.draftId ?? null,
              claim: text.slice(0, 500),
              verdict,
              source_document_id: citation.pointer.documentId >= 0 ? citation.pointer.documentId : null,
              source_path: citation.pointer.path,
              source_file_hash: citation.pointer.fileHash,
              offset_start: citation.pointer.offsetStart,
              offset_end: citation.pointer.offsetEnd,
              page: citation.pointer.page,
              source_kind: citation.pointer.sourceKind,
              self_reference: citation.pointer.selfReference,
              source_heading: headingForCitation(citation.pointer, citation.quote),
              epistemic_status: epistemicStatus,
              conditions,
              line_start: citation.pointer.lineStart,
              line_end: citation.pointer.lineEnd,
              quote: citation.quote,
              confidence,
              suggestion: suggestion.text,
              suggestion_source: suggestion.source,
              suggestion_target: suggestion.target,
            });
            return { ...publicCard(card, citation.quoteExact), passageId: citation.pointer.passageId };
          });

          const reason = graded.reason;
          distribution[verdict] += 1;
          const entry = {
            index: index + 1,
            text,
            verdict,
            epistemicStatus,
            conditions,
            reason,
            selfReference: graded.selfReference,
            confidence,
            suggestion,
            evidenceCards: cards,
            rejected: validation.rejected,
            passagesConsidered: pointers.length,
            skipped: false,
          };
          results.push(entry);
          if (verdict !== 'support' || validation.rejected.length > 0) {
            problems.push({
              index: index + 1,
              text: preview(text),
              verdict,
              reason: reason || (validation.rejected.length ? `${validation.rejected.length} 条引用被剔除` : '需要人工复核'),
            });
          }
        } catch (error) {
          distribution.unclear += 1;
          const reason = `模型核验失败：${(error as Error).message}`;
          results.push({ index: index + 1, text, verdict: 'unclear', reason, evidenceCards: [], rejected: [], skipped: true });
          problems.push({ index: index + 1, text: preview(text), verdict: 'unclear', reason });
        }
      }

      const allCards = results.flatMap((r) => (r.evidenceCards ?? []) as Array<Parameters<typeof detectConflicts>[0][number]>);
      const conflicts = detectConflicts(allCards);
      // Disagreeing evidence makes the claim contested until a human rules on it.
      for (const group of conflicts) {
        for (const card of group.cards) ctx.store.setEpistemicStatus(card.id, 'contested');
      }
      const value = {
        ok: true,
        total: paragraphs.length,
        distribution,
        paragraphs: results,
        problemParagraphs: problems,
        conflicts,
        model: lastModel,
        cache: { hit: false },
      };
      saveVerificationCache(ctx, cacheKey, 'verify_document', value);
      return value;
    },
  },
  {
    name: 'detect_conflicts',
    description: 'Find claims whose evidence cards disagree (e.g. one support and one contradict). Returns grouped conflicts, severity, and prior manual decisions.',
    schema: detectConflictsSchema,
    handler: async (args, ctx) => {
      const parsed = detectConflictsSchema.parse(args);
      const cards = ctx.store.listEvidenceCards(parsed.draftId).map((card) => ({
        id: card.id,
        claim: card.claim,
        verdict: card.verdict,
        quote: card.quote,
        path: card.source_path,
        page: card.page,
        lineStart: card.line_start,
        lineEnd: card.line_end,
        reviewStatus: card.review_status,
        decisionId: card.decision_id,
      }));
      const decisions = ctx.store.listConflictDecisions(parsed.draftId);
      const resolvedKeys = parsed.includeResolved ? undefined : new Set(decisions.map((d) => d.claim_key));
      const conflicts = detectConflicts(cards, resolvedKeys);
      for (const group of conflicts) {
        for (const card of group.cards) ctx.store.setEpistemicStatus(card.id, 'contested');
      }
      return {
        ok: true,
        scanned: cards.length,
        conflictCount: conflicts.length,
        resolvedCount: decisions.length,
        conflicts,
        decisions,
      };
    },
  },
  {
    name: 'resolve_conflict',
    description: 'Record a manual ruling on a conflict group and write accepted/superseded/reviewed status back to the underlying evidence cards. Decisions are local and reversible.',
    schema: resolveConflictSchema,
    handler: async (args, ctx) => {
      const parsed = resolveConflictSchema.parse(args);
      if (!ctx.store.getDraft(parsed.draftId)) throw new Error(`Draft ${parsed.draftId} not found`);
      const cards = ctx.store.listEvidenceCards(parsed.draftId);
      const conflicts = detectConflicts(cards.map((card) => ({
        id: card.id, verdict: card.verdict, claim: card.claim,
      })));
      const group = conflicts.find((item) => item.key === parsed.key);
      if (!group) throw new Error(`Conflict ${parsed.key} not found in draft ${parsed.draftId}`);

      const acceptedVerdict: Partial<Record<ConflictAction, string>> = {
        accept_support: 'support',
        accept_contradict: 'contradict',
        accept_qualify: 'qualify',
      };
      const target = acceptedVerdict[parsed.action];
      if (target && !group.cards.some((card) => card.verdict === target)) {
        throw new Error(`Conflict group has no ${target} card to accept`);
      }

      const statuses: Record<number, ReviewStatus> = {};
      for (const card of group.cards) {
        statuses[card.id] = target
          ? (card.verdict === target ? 'accepted' : 'superseded')
          : 'reviewed';
      }
      if (target) {
        for (const card of group.cards) {
          const next: EpistemicStatus = statuses[card.id] === 'accepted' && card.verdict === 'support'
            ? 'verified_fact'
            : 'working_hypothesis';
          ctx.store.setEpistemicStatus(card.id, next);
        }
      }
      const decision = ctx.store.resolveConflict({
        draftId: parsed.draftId,
        key: parsed.key,
        claim: group.claim,
        action: parsed.action,
        note: parsed.note,
        cardIds: group.cards.map((card) => card.id),
        statuses,
      });
      return {
        ok: true,
        decision,
        affectedCards: Object.entries(statuses).map(([id, status]) => ({ id: Number(id), status })),
        remainingConflicts: ctx.store.listConflictDecisions(parsed.draftId).length,
      };
    },
  },
  {
    name: 'reopen_conflict',
    description: 'Undo a conflict decision: reset the affected evidence cards to pending and surface the conflict again.',
    schema: reopenConflictSchema,
    handler: async (args, ctx) => {
      const parsed = reopenConflictSchema.parse(args);
      const reopened = ctx.store.reopenConflict(parsed.draftId, parsed.key);
      if (!reopened) throw new Error(`Decision for conflict ${parsed.key} not found in draft ${parsed.draftId}`);
      return { ok: true, reopened: true, key: parsed.key };
    },
  },
  {
    name: 'check_citations',
    description: 'Find evidence cards whose source file changed, was deleted, or no longer exists on disk. Stale cards must be re-verified.',
    schema: checkCitationsSchema,
    handler: async (args, ctx) => {
      const parsed = checkCitationsSchema.parse(args);
      const cards = ctx.store.listEvidenceCardsWithStatus(parsed.draftId);
      const stale = cards.filter((card) => card.stale).map((card) => ({
        id: card.id,
        claim: card.claim,
        path: card.source_path,
        reason: card.staleReason,
      }));
      return {
        ok: true,
        scanned: cards.length,
        staleCount: stale.length,
        stale,
      };
    },
  },
  {
    name: 'suggest_evidence',
    description: 'Context-aware recall: extract keywords from the current manuscript and return local/SAG passages ranked as candidate evidence. Offline, no model call.',
    schema: suggestEvidenceSchema,
    handler: async (args, ctx) => {
      const parsed = suggestEvidenceSchema.parse(args);
      const keywords = extractKeywords(parsed.text, parsed.maxKeywords);
      if (keywords.length === 0) {
        return { ok: true, keywords: [], query: '', suggestions: [], count: 0 };
      }
      const query = keywords.join(' ');
      const byId = new Map<number, Record<string, unknown>>();
      const tiers = defaultTiers(parsed);

      if (tiers.includes('project') || tiers.includes('general')) {
        const libraryIds = resolveLocalLibraryIds(parsed, ctx, tiers);
        if (libraryIds.length > 0) {
          const seedRows = ctx.store.searchPassages(escapeFtsQuery(query), parsed.limit, { libraryIds });
          const addLocal = (row: typeof seedRows[number]) => byId.set(row.id, {
            source: 'local',
            tier: row.library_scope === 'project' ? 'project' : 'general',
            libraryId: row.library_id,
            libraryName: row.library_name,
            passageId: row.id,
            documentId: row.document_id,
            title: row.title,
            path: row.document_path,
            fileHash: row.file_hash,
            heading: row.heading,
            page: row.page,
            offsetStart: row.offset_start,
            offsetEnd: row.offset_end,
            text: row.text,
            reason: keywords.find((term) => row.text.toLowerCase().includes(term.toLowerCase())) ?? keywords[0],
          });
          for (const row of seedRows) addLocal(row);

          // SAG2-style multi-hop: from thin local hits, extract fresh keywords from the
          // hit passages and re-search. Offline, bounded, no model or network call.
          // Re-query through searchPassages so the new rows carry full library metadata.
          if (seedRows.length > 0 && seedRows.length < parsed.limit) {
            const known = new Set(keywords.map((term) => term.toLowerCase()));
            let frontier = seedRows;
            for (let hop = 0; hop < 2 && byId.size < parsed.limit; hop += 1) {
              const fresh = new Set<string>();
              for (const row of frontier) {
                for (const term of bridgeTerms(row.text)) {
                  const key = term.toLowerCase();
                  if (key.length >= 2 && !known.has(key)) fresh.add(term);
                }
              }
              // One OR query over all fresh bridge terms so a late one-off alias (汉献帝)
              // is not lost to earlier n-grams.
              const hopTerms = [...fresh].slice(0, 40);
              if (hopTerms.length === 0) break;
              for (const term of hopTerms) known.add(term.toLowerCase());
              const hopRows = ctx.store.searchPassages(
                escapeFtsQuery(hopTerms.join(' ')), parsed.limit, { libraryIds },
              ).filter((row) => !byId.has(row.id));
              for (const row of hopRows) addLocal(row);
              frontier = hopRows;
            }
          }
        }
      }

      if (!ctx.config.sag.mcpOnly && tiers.includes('sag') && parsed.includeSag !== false) {
        const sag = await sagSearch(ctx.config, query, Math.min(parsed.limit, 8));
        for (const hit of sag.hits) {
          const snippet = hit.content.trim()
            ? ctx.store.addSagSnippet({
                path: hit.path,
                heading: hit.heading,
                startLine: hit.startLine,
                endLine: hit.endLine,
                content: hit.content,
              })
            : undefined;
          if (!snippet) continue;
          const passageId = SAG_ID_BASE + snippet.id;
          byId.set(passageId, {
            source: 'sag',
            tier: 'sag',
            passageId,
            path: hit.path,
            heading: hit.heading,
            lineStart: hit.startLine,
            lineEnd: hit.endLine,
            text: hit.content,
            reason: keywords.find((term) => hit.content.toLowerCase().includes(term.toLowerCase())) ?? keywords[0],
          });
        }
      }

      return {
        ok: true,
        keywords,
        query,
        suggestions: [...byId.values()].slice(0, parsed.limit),
        count: byId.size,
        note: 'Recall is deterministic and offline; select suggestions before asking, polishing, or continuing.',
      };
    },
  },
  {
    name: 'ask_with_context',
    description: 'Ask a question about the manuscript using selected evidence passages. The answer must carry verifiable citations; unsupported answers are marked as insufficient evidence.',
    schema: askWithContextSchema,
    handler: async (args, ctx) => {
      const parsed = askWithContextSchema.parse(args);
      const selection = parsed.selectionText?.trim();
      // Combine the selected passage with the question so web lookup can find
      // facts such as "景元元年 -> 公元 260 年" that local libraries may not hold.
      const combinedQuery = [selection, parsed.question].filter(Boolean).join(' ').slice(0, 2000);
      const webAllowed = parsed.includeWeb === true || (parsed.tiers ?? []).includes('web');
      const recallQuery = parsed.passageIds?.length && !webAllowed
        ? parsed.query
        : (parsed.query ?? combinedQuery);
      const trace: RetrievalTrace = { usedKeywords: [], hops: 0 };
      const pointers = await collectEvidence({ ...parsed, query: recallQuery, includeWeb: webAllowed }, ctx, trace);
      if (webAllowed) {
        // The ladder stops as soon as three local passages match, which can be
        // irrelevant for a factual question. Always add a web-only pass and
        // de-duplicate so "景元元年 -> 公元多少年" can actually be answered.
        const webOnly = await collectEvidence({
          ...parsed, passageIds: undefined, query: recallQuery,
          tiers: ['web'], includeWeb: true,
        }, ctx, trace);
        const seen = new Set(pointers.map((point) => point.passageId));
        for (const point of webOnly) {
          if (!seen.has(point.passageId)) { pointers.push(point); seen.add(point.passageId); }
        }
      }
      const search = {
        query: recallQuery,
        keywords: trace.usedKeywords,
        considered: pointers.map((point) => ({
          sourceKind: point.sourceKind, title: point.title, path: point.path,
        })),
      };
      if (pointers.length === 0) {
        return { ok: true, answer: '证据不足：当前没有可引用的证据片段。', evidenceCards: [], rejected: [], search, model: { skipped: true } };
      }
      const modelStatus = checkModelConfig(ctx.config);
      if (!modelStatus.available) return { ok: false, error: modelStatus.message };
      assertQuota(ctx, 'ask_with_context');

      const selectionBlock = selection
        ? `SELECTED TEXT (context only — never cite this as an evidence passage):\n${selection.slice(0, 6000)}\n\n`
        : '';
      const userContent = `${selectionBlock}QUESTION:\n${parsed.question}\n\nEVIDENCE PASSAGES:\n${evidenceBlock(pointers, ctx.config)}`;
      const { data, result } = await chatJson<{
        answer?: string;
        evidence?: unknown;
      }>(ctx.config, [
        { role: 'system', content: ASK_SYSTEM },
        ...(parsed.messages ?? []),
        { role: 'user', content: userContent },
      ], { temperature: 0.1 });
      recordModelUsage(ctx, 'ask_with_context', result, parsed.draftId);

      const validation = validateCitations(data.evidence, pointers);
      const warning = validation.accepted.length === 0
        ? '模型未给出可回验引用，回答已降级为“证据不足”。'
        : undefined;
      return {
        ok: true,
        question: parsed.question,
        answer: warning ? '证据不足：模型给出的引用未通过回验。' : (data.answer ?? ''),
        evidenceCards: cardsFromCitations(validation.accepted, ctx, {
          claim: parsed.question,
          verdict: 'support',
          draftId: parsed.draftId,
        }),
        rejected: validation.rejected,
        warning,
        search,
        model: modelMeta(result),
      };
    },
  },
  {
    name: 'polish_with_evidence',
    description: 'Evidence-backed academic polish. Improves clarity and claim calibration while keeping every factual commitment traceable; never overwrites the original automatically.',
    schema: polishWithEvidenceSchema,
    handler: async (args, ctx) => {
      const parsed = polishWithEvidenceSchema.parse(args);
      const pointers = await collectEvidence(
        { passageIds: parsed.passageIds, query: parsed.query ?? parsed.text.slice(0, 200), limit: parsed.limit },
        ctx
      );
      if (pointers.length === 0) {
        return { ok: true, applied: false, polished: parsed.text, warning: '未找到相关证据片段，原文未修改。', evidenceCards: [] };
      }
      const modelStatus = checkModelConfig(ctx.config);
      if (!modelStatus.available) return { ok: false, error: modelStatus.message };
      assertQuota(ctx, 'polish_with_evidence');

      const userContent = [
        `ORIGINAL PARAGRAPH:\n${parsed.text}`,
        parsed.instruction ? `INSTRUCTION:\n${parsed.instruction}` : '',
        `EVIDENCE PASSAGES:\n${evidenceBlock(pointers, ctx.config)}`,
      ].filter(Boolean).join('\n\n');
      const { data, result } = await chatJson<{
        polished?: string;
        evidence?: unknown;
        note?: string;
      }>(ctx.config, [
        { role: 'system', content: POLISH_SYSTEM },
        { role: 'user', content: userContent },
      ], { temperature: 0.2 });
      recordModelUsage(ctx, 'polish_with_evidence', result, parsed.draftId);

      const validation = validateCitations(data.evidence, pointers);
      if (validation.accepted.length === 0 || typeof data.polished !== 'string' || !data.polished.trim()) {
        return {
          ok: true,
          applied: false,
          polished: parsed.text,
          warning: '润色结果未通过证据回验，原文未修改。',
          rejected: validation.rejected,
          evidenceCards: [],
          model: modelMeta(result),
        };
      }
      return {
        ok: true,
        applied: true,
        polished: data.polished.trim(),
        note: data.note ?? '',
        evidenceCards: cardsFromCitations(validation.accepted, ctx, {
          claim: parsed.text, verdict: 'support', draftId: parsed.draftId,
        }),
        rejected: validation.rejected,
        model: modelMeta(result),
      };
    },
  },
  {
    name: 'autocomplete',
    description: 'Preview the next short sentence at the caret using the manuscript context and selected evidence. The suggestion is returned for review; it is not inserted automatically.',
    schema: autocompleteSchema,
    handler: async (args, ctx) => {
      const parsed = autocompleteSchema.parse(args);
      const pointers = await collectEvidence(
        { passageIds: parsed.passageIds, query: parsed.query ?? parsed.prefix.slice(-300), limit: parsed.limit },
        ctx
      );
      if (pointers.length === 0) {
        return { ok: true, suggestion: '', evidenceBacked: false, warning: '未找到相关证据片段，未生成补全。' };
      }
      const modelStatus = checkModelConfig(ctx.config);
      if (!modelStatus.available) return { ok: false, error: modelStatus.message };
      assertQuota(ctx, 'autocomplete');

      const userContent = [
        `PREFIX:\n${parsed.prefix.slice(-4000)}`,
        parsed.suffix ? `SUFFIX:\n${parsed.suffix.slice(0, 1000)}` : '',
        `EVIDENCE PASSAGES:\n${evidenceBlock(pointers, ctx.config)}`,
      ].filter(Boolean).join('\n\n');
      const { data, result } = await chatJson<{
        suggestion?: string;
        evidence?: unknown;
        note?: string;
      }>(ctx.config, [
        { role: 'system', content: AUTOCOMPLETE_SYSTEM },
        { role: 'user', content: userContent },
      ], { temperature: 0.3, maxTokens: parsed.maxTokens });
      recordModelUsage(ctx, 'autocomplete', result);

      const validation = validateCitations(data.evidence, pointers);
      const suggestion = typeof data.suggestion === 'string' ? data.suggestion.trim() : '';
      if (!suggestion || validation.accepted.length === 0) {
        return {
          ok: true,
          suggestion: '',
          evidenceBacked: false,
          warning: '补全建议未通过证据回验，未返回内容。',
          rejected: validation.rejected,
          model: modelMeta(result),
        };
      }
      return {
        ok: true,
        suggestion,
        evidenceBacked: true,
        evidence: validation.accepted.map((citation) => ({
          passageId: citation.pointer.passageId,
          quote: citation.quote,
          path: citation.pointer.path,
          page: citation.pointer.page,
          lineStart: citation.pointer.lineStart,
          lineEnd: citation.pointer.lineEnd,
        })),
        rejected: validation.rejected,
        note: data.note ?? '',
        model: modelMeta(result),
      };
    },
  },
  {
    name: 'continue_writing',
    description: 'Continue the current paragraph with representative evidence and a focused synthesis. Returned markers are generated server-side after citation verification.',
    schema: continueWritingSchema,
    handler: async (args, ctx) => {
      const parsed = continueWritingSchema.parse(args);
      const pointers = await collectEvidence(
        { passageIds: parsed.passageIds, query: parsed.query ?? parsed.contextBefore.slice(-400), limit: parsed.limit },
        ctx
      );
      if (pointers.length === 0) {
        return { ok: false, error: 'No evidence passages found. Recall or select passages first.' };
      }
      const modelStatus = checkModelConfig(ctx.config);
      if (!modelStatus.available) return { ok: false, error: modelStatus.message };
      assertQuota(ctx, 'continue_writing');

      const userContent = [
        `CONTEXT BEFORE:\n${parsed.contextBefore.slice(-6000)}`,
        parsed.contextAfter ? `CONTEXT AFTER:\n${parsed.contextAfter.slice(0, 2000)}` : '',
        parsed.instruction ? `INSTRUCTION:\n${parsed.instruction}` : '',
        `EVIDENCE PASSAGES:\n${evidenceBlock(pointers, ctx.config)}`,
      ].filter(Boolean).join('\n\n');
      const { data, result } = await chatJson<{
        text?: string;
        evidence?: unknown;
        note?: string;
      }>(ctx.config, [
        { role: 'system', content: CONTINUE_SYSTEM },
        { role: 'user', content: userContent },
      ], { temperature: 0.25, maxTokens: parsed.maxTokens });
      recordModelUsage(ctx, 'continue_writing', result, parsed.draftId);

      const validation = validateCitations(data.evidence, pointers);
      const body = typeof data.text === 'string' ? data.text.trim() : '';
      if (!body || validation.accepted.length === 0) {
        return {
          ok: true,
          applied: false,
          text: '',
          warning: '续写内容未通过证据回验，未插入正文。',
          rejected: validation.rejected,
          evidenceCards: [],
          model: modelMeta(result),
        };
      }
      const markerMap: Record<string, number> = {};
      validation.accepted.forEach((citation, index) => {
        markerMap[`[E${index + 1}]`] = citation.pointer.passageId;
      });
      const markers = Object.keys(markerMap).join('');
      return {
        ok: true,
        applied: true,
        text: `${body}${markers ? `\n${markers}` : ''}`,
        markerMap,
        evidenceCards: cardsFromCitations(validation.accepted, ctx, {
          claim: body, verdict: 'support', draftId: parsed.draftId,
        }),
        rejected: validation.rejected,
        note: data.note ?? '',
        model: modelMeta(result),
      };
    },
  },
  {
    name: 'parse_references',
    description: 'Parse the References block into structured entries with DOI/journal/volume metadata, and check in-text citation markers against the bibliography. DOI resolution is opt-in and sends only the DOI, never manuscript text.',
    schema: parseReferencesSchema,
    handler: async (args, ctx) => {
      const parsed = parseReferencesSchema.parse(args);
      const all = parseBibliography(parsed.text);
      const query = parsed.query?.trim().toLowerCase();
      const enriched = all.map((entry) => ({
        ...entry,
        metadata: extractReferenceMetadata(entry.raw),
      }));
      const entries = query
        ? enriched.filter((entry) => [entry.key, entry.label, entry.authors, entry.year, entry.raw]
            .some((value) => value?.toLowerCase().includes(query)))
        : enriched;

      const lines = parsed.text.split(/\r?\n/);
      const headingIndex = lines.findIndex((line) =>
        /^(?:references|bibliography|works cited|参考文献|引用文献)\s*[:：]?\s*$/i.test(line.trim()));
      const body = headingIndex >= 0 ? lines.slice(0, headingIndex).join('\n') : '';
      const markers = body ? extractCitationMarkers(body) : [];
      const known = new Set(all.flatMap((entry) => [entry.key.toLowerCase(), entry.label.toLowerCase()]));
      const cited = new Set<string>();
      const inconsistencies: Array<Record<string, unknown>> = [];
      for (const marker of markers) {
        if (marker.kind === 'authorYear') {
          const matched = all.some((entry) =>
            entry.year === marker.year && Boolean(entry.authors?.includes(marker.author ?? '')));
          if (!matched) {
            inconsistencies.push({
              marker: marker.raw,
              reason: `正文引用「${marker.author}，${marker.year}」未在参考文献表中找到同作者同年份条目`,
              suggestion: '补齐参考文献条目或修正正文中的作者/年份',
            });
          } else cited.add(marker.key);
          continue;
        }
        if (known.has(marker.key.toLowerCase())) cited.add(marker.key.toLowerCase());
        else inconsistencies.push({
          marker: marker.raw,
          reason: `正文引用 ${marker.raw} 在参考文献表中没有对应编号`,
          suggestion: '核对编号，或在参考文献表中补入该条目',
        });
      }
      const bibliographyOnly = all
        .filter((entry) => !cited.has(entry.key.toLowerCase()) && !cited.has(entry.label.toLowerCase()))
        .map((entry) => ({ key: entry.key, label: entry.label, raw: entry.raw.slice(0, 160) }));

      let doiResolution: Record<string, unknown> | null = null;
      if (parsed.resolveDoi) {
        if (!webConfig(ctx).enabled) {
          doiResolution = { enabled: false, reason: '联网核查未启用；DOI 元数据未解析，正文未外发' };
        } else {
          const resolved: Array<Record<string, unknown>> = [];
          for (const entry of all) {
            const doi = extractReferenceMetadata(entry.raw).doi;
            if (!doi) continue;
            try {
              const response = await fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
                headers: { 'User-Agent': 'evidence-writer/0.1 (local-first; DOI only)' },
                signal: AbortSignal.timeout(8000),
              });
              if (!response.ok) continue;
              const payload = await response.json() as {
                message?: { title?: string[]; publisher?: string; published?: { 'date-parts'?: number[][] } };
              };
              resolved.push({
                key: entry.key,
                doi,
                title: payload.message?.title?.[0] ?? '',
                publisher: payload.message?.publisher ?? '',
                year: payload.message?.published?.['date-parts']?.[0]?.[0] ?? null,
              });
            } catch {
              // Metadata enrichment is best-effort and must never break parsing.
            }
          }
          doiResolution = {
            enabled: true,
            resolved,
            note: '仅向 Crossref 发送 DOI 标识符，不发送正文或引文内容',
          };
        }
      }

      return {
        ok: true,
        count: entries.length,
        total: all.length,
        entries,
        citationCheck: {
          available: Boolean(body),
          markers,
          inconsistencies,
          bibliographyOnly,
          note: body
            ? '启发式检查，结果需人工复核；编号不匹配不等于引用错误。'
            : '未找到明确的参考文献标题，无法区分正文与文献表，跳过一致性检查。',
        },
        doiResolution,
      };
    },
  },
  {
    name: 'get_usage',
    description: 'Report local AI usage from the built-in accounting ledger, with a self-hosted quota shell instead of paid memberships.',
    schema: getUsageSchema,
    handler: async (args, ctx) => {
      const parsed = getUsageSchema.parse(args);
      const since = parsed.since ?? monthStartUtc();
      const summary = ctx.store.usageSummary(since);
      const quota = ctx.config.usage?.monthlyTokenQuota ?? 0;
      return {
        ok: true,
        account: {
          mode: 'local',
          plan: 'self-hosted',
          deviceBound: false,
          billing: 'none',
          quota,
          since,
          remaining: quota > 0 ? Math.max(0, quota - summary.totalTokens) : null,
        },
        summary,
      };
    },
  },
  {
    name: 'audit_library',
    description: 'Read-only health check: near-duplicate passages, self-referential evidence, low-relevance quotes, stale and unsourced cards. Never mutates data; cleanup requires separate explicit actions.',
    schema: auditLibrarySchema,
    handler: async (args, ctx) => {
      const parsed = auditLibrarySchema.parse(args);
      const rows = ctx.store.db.prepare(`
        SELECT p.id, p.document_id AS documentId, p.text, p.heading, d.library_id AS libraryId,
               d.path AS documentPath, COALESCE(l.derived, 0) AS libraryDerived, l.name AS libraryName
        FROM passages p JOIN documents d ON d.id = p.document_id
        JOIN libraries l ON l.id = d.library_id
        ${parsed.libraryId ? 'WHERE d.library_id = ?' : ''}
        ORDER BY p.id LIMIT 500
      `).all(...(parsed.libraryId ? [parsed.libraryId] : [])) as Array<{
        id: number; documentId: number; text: string; heading: string; libraryId: number;
        documentPath: string; libraryDerived: number; libraryName: string;
      }>;
      const grams = rows.map((row) => {
        const cleaned = row.text.toLowerCase().replace(/[\s\u3000]+/g, '').replace(/[^\p{L}\p{N}]/gu, '');
        const set = new Set<string>();
        for (let i = 0; i + 1 < cleaned.length; i += 1) set.add(cleaned.slice(i, i + 2));
        return set;
      });
      const duplicates: Array<Record<string, unknown>> = [];
      const derivedCopies: Array<Record<string, unknown>> = [];
      for (let i = 0; i < rows.length; i += 1) {
        for (let j = i + 1; j < rows.length; j += 1) {
          const a = grams[i];
          const b = grams[j];
          if (a.size === 0 || b.size === 0) continue;
          let shared = 0;
          for (const gram of a) if (b.has(gram)) shared += 1;
          const similarity = shared / (a.size + b.size - shared);
          if (similarity >= parsed.duplicateThreshold) {
            const a = rows[i];
            const b = rows[j];
            const derivedCopy = a.libraryId !== b.libraryId
              && Boolean(a.libraryDerived || b.libraryDerived);
            const record = {
              passageA: a.id,
              passageB: b.id,
              similarity: Number(similarity.toFixed(3)),
              previewA: a.text.slice(0, 80),
              previewB: b.text.slice(0, 80),
              derivedLibrary: derivedCopy ? (a.libraryDerived ? a.libraryName : b.libraryName) : null,
            };
            if (derivedCopy) {
              derivedCopies.push({
                ...record,
                suggestion: '派生库副本与源库原文重合，属核验包重建结果，不作为独立证据计数',
              });
            } else {
              duplicates.push({
                ...record,
                suggestion: '两段高度重合，建议人工确认后合并为一个来源指针',
              });
            }
          }
        }
      }

      const cards = ctx.store.listEvidenceCardsWithStatus(parsed.draftId);
      const selfRefs = cards.filter((card) => Boolean(card.self_reference));
      const lowRelevance = cards
        .map((card) => ({ card, alignment: claimQuoteAlignment(card.claim, card.quote) }))
        .filter((entry) => !entry.alignment.aligned)
        .map((entry) => ({
          cardId: entry.card.id,
          claim: entry.card.claim,
          quote: entry.card.quote,
          relevance: typeof entry.alignment.relevance === 'number'
            ? Number(entry.alignment.relevance.toFixed(3)) : null,
          reason: entry.alignment.reason,
          suggestion: '引文未包含论断的关键数字或结论词，建议重新定位逐字引文',
        }));
      const stale = cards.filter((card) => card.stale).map((card) => ({
        cardId: card.id, reason: card.staleReason, claim: card.claim,
        suggestion: '来源已变更或消失，需重新导入并核验',
      }));
      const unsourced = cards
        .filter((card) => {
          if (card.source_kind !== 'local') return false;
          if (!card.source_document_id) return true;
          if (card.source_path.startsWith('bundle://')) return false;
          return !existsSync(card.source_path);
        })
        .map((card) => ({
          cardId: card.id, claim: card.claim, path: card.source_path,
          suggestion: '卡片没有可回验的本地来源文档，不得作为结论依据',
        }));

      return {
        ok: true,
        readonly: true,
        scope: {
          libraryId: parsed.libraryId ?? null,
          draftId: parsed.draftId ?? null,
          passagesScanned: rows.length,
          cardsScanned: cards.length,
          duplicateThreshold: parsed.duplicateThreshold,
        },
        issues: {
          duplicates,
          derivedCopies,
          selfReference: {
            count: selfRefs.length,
            ratio: cards.length ? Number((selfRefs.length / cards.length).toFixed(3)) : 0,
            cardIds: selfRefs.map((card) => card.id),
            suggestion: '同源自证不能独立佐证论断，建议补充外部证据',
          },
          lowRelevance,
          stale,
          unsourced,
        },
        issueCount: duplicates.length + lowRelevance.length + stale.length + unsourced.length
          + (selfRefs.length > 0 ? 1 : 0),
        note: '本报告只读；任何合并、删除或重验都需要另行显式确认。',
      };
    },
  },
  {
    name: 'export_verification_bundle',
    description: 'Export a replayable verification bundle: original passage text plus historical card records. Bundle verdicts are never trusted on import; only the embedded source text is.',
    schema: exportVerificationBundleSchema,
    handler: async (args, ctx) => {
      const parsed = exportVerificationBundleSchema.parse(args);
      const requested = ctx.store.getEvidencePointers(parsed.passageIds);
      if (requested.length === 0) return { ok: false, error: 'No passages found for the supplied IDs' };
      const cards = parsed.draftId ? ctx.store.listEvidenceCards(parsed.draftId) : [];
      const exportDraft = parsed.draftId ? ctx.store.getDraft(parsed.draftId) : undefined;
      // A replayable bundle must be self-contained: include the source passage behind every
      // historical card, not only the passages explicitly selected by the caller. Otherwise
      // replay cannot anchor those cards and writes bundle://missing.
      const cardAnchor = new Map<string, number>();
      for (const card of cards) {
        if (card.source_kind !== 'local' || !card.source_document_id) continue;
        const row = ctx.store.db.prepare(
          'SELECT id FROM passages WHERE document_id = ? AND offset_start = ? ORDER BY id LIMIT 1'
        ).get(card.source_document_id, card.offset_start) as { id: number } | undefined;
        if (row) cardAnchor.set(`${card.source_document_id}:${card.offset_start}`, row.id);
      }
      const pointers = ctx.store.getEvidencePointers(
        [...new Set([...parsed.passageIds, ...cardAnchor.values()])]
      );
      const bundle = {
        format: 'evidence-writer/verification-bundle',
        version: 1,
        exportedAt: new Date().toISOString(),
        claim: parsed.claim ?? '',
        // Identity is exported so replay can detect a same-draft round trip. Verdicts are not trusted.
        draftId: exportDraft?.id ?? parsed.draftId ?? null,
        draftSourceHash: exportDraft?.source_hash ?? '',
        draftSourcePath: exportDraft?.source_path ?? '',
        evidence: pointers.map((p) => ({
          passageId: p.passageId,
          path: p.path,
          fileHash: p.fileHash,
          title: p.title,
          heading: p.heading,
          page: p.page,
          offsetStart: p.offsetStart,
          offsetEnd: p.offsetEnd,
          lineStart: p.lineStart,
          lineEnd: p.lineEnd,
          sourceKind: p.sourceKind,
          text: p.text,
        })),
        historicalCards: cards.map((c) => {
          const key = `${c.source_document_id}:${c.offset_start}`;
          const pointer = pointers.find((p) => p.path === c.source_path && p.offsetStart === c.offset_start)
            ?? pointers.find((p) => p.passageId === cardAnchor.get(key));
          return {
            passageId: pointer?.passageId ?? null,
            sourcePath: c.source_path,
            sourceOffset: c.offset_start,
            claim: c.claim,
            quote: c.quote,
            verdict: c.verdict,
            epistemicStatus: c.epistemic_status,
            conditions: c.conditions,
            reviewStatus: c.review_status,
            selfReference: Boolean(c.self_reference),
            sourceFileHash: c.source_file_hash,
            sourceHeading: c.source_heading,
          };
        }),
        trusted: { verdict: false, epistemicStatus: false, sourceText: true },
        note: '导入时只重建 evidence 中的原文 passage；所有结论按引文与原文重新回验，不采信包内 verdict。',
      };
      return {
        ok: true,
        bundle,
        json: JSON.stringify(bundle),
        passageCount: pointers.length,
        cardCount: cards.length,
      };
    },
  },
  {
    name: 'import_verification_bundle',
    description: 'Replay a verification bundle locally. Source passages are rebuilt in a local library; every card is re-validated against that text instead of trusting the bundle verdict.',
    schema: importVerificationBundleSchema,
    handler: async (args, ctx) => {
      const parsed = importVerificationBundleSchema.parse(args);
      let bundle: Record<string, unknown>;
      try {
        bundle = JSON.parse(parsed.bundle) as Record<string, unknown>;
      } catch {
        return { ok: false, error: '核验包不是合法 JSON' };
      }
      if (bundle.format !== 'evidence-writer/verification-bundle' || bundle.version !== 1) {
        return { ok: false, error: '不支持的核验包格式或版本' };
      }
      const evidence = Array.isArray(bundle.evidence)
        ? bundle.evidence as Array<Record<string, unknown>>
        : [];
      if (evidence.length === 0) return { ok: false, error: '核验包没有可重建的原文片段' };

      let libraryId = parsed.targetLibraryId;
      let derivedLibrary = false;
      if (!libraryId || !ctx.store.getLibrary(libraryId)) {
        const existing = ctx.store.listLibraries('general').find((lib) => lib.name === '核验包导入');
        if (existing) {
          libraryId = existing.id;
        } else {
          libraryId = ctx.store.createLibrary('核验包导入', '由核验包重建的派生证据，不可独立佐证', 'general', null, true).id;
          derivedLibrary = true;
        }
      }
      if (derivedLibrary) ctx.store.markLibraryDerived(libraryId);
      const stamp = String(bundle.exportedAt ?? Date.now()).replace(/[^\w-]/g, '_');
      const idMap = new Map<number, number>();
      // Fallback for bundles exported before historicalCards carried a real passageId:
      // map the original source path to the rebuilt passage so replay can still anchor it.
      const originalPathToNewId = new Map<string, number>();
      const pendingPaths: Array<{ path: string; originalId: number }> = [];
      for (const item of evidence) {
        const text = typeof item.text === 'string' ? item.text : '';
        if (!text.trim()) continue;
        const originalId = Number(item.passageId);
        const path = `bundle://${stamp}/${originalId}.txt`;
        const originalPath = String(item.path ?? '');
        if (originalPath) pendingPaths.push({ path: originalPath, originalId });
        const doc = ctx.store.upsertDocument(libraryId, path, String(item.title ?? '核验包证据'), text);
        ctx.store.insertPassages(doc.id, [{
          chunk_index: 0,
          offset_start: Number(item.offsetStart) || 0,
          offset_end: Number(item.offsetEnd) || text.length,
          text,
          heading: String(item.heading ?? ''),
          page: Number(item.page) || 1,
        }]);
        const rows = ctx.store.db.prepare(
          'SELECT id FROM passages WHERE document_id = ? ORDER BY id'
        ).all(doc.id) as Array<{ id: number }>;
        const newest = rows[rows.length - 1];
        if (newest) {
          idMap.set(originalId, newest.id);
          for (const pending of pendingPaths) {
            if (pending.originalId === originalId) originalPathToNewId.set(pending.path, newest.id);
          }
        }
      }
      if (idMap.size === 0) return { ok: false, error: '核验包中的原文片段为空' };

      const pointers = ctx.store.getEvidencePointers([...idMap.values()]);
      const claimFallback = typeof bundle.claim === 'string' ? bundle.claim : '';
      const historical = Array.isArray(bundle.historicalCards)
        ? bundle.historicalCards as Array<Record<string, unknown>>
        : [];
      // A bundle exported from this draft and replayed into it is a round trip, not
      // independent corroboration. Detect it from the exported identity so replay can
      // never promote a self-certifying card to verified_fact.
      const targetDraft = parsed.draftId ? ctx.store.getDraft(parsed.draftId) : undefined;
      const bundleDraftId = Number(bundle.draftId) || undefined;
      const sameDraftRoundTrip = Boolean(bundleDraftId && parsed.draftId && bundleDraftId === parsed.draftId);
      const normalizeSource = (value: unknown) => String(value ?? '').replace(/\\/g, '/').toLowerCase();
      const sameSource = Boolean(
        (String(bundle.draftSourceHash ?? '') && targetDraft?.source_hash
          && String(bundle.draftSourceHash) === targetDraft.source_hash)
        || (normalizeSource(bundle.draftSourcePath) && normalizeSource(targetDraft?.source_path)
          && normalizeSource(bundle.draftSourcePath) === normalizeSource(targetDraft?.source_path))
      );
      const results: Array<Record<string, unknown>> = [];
      const cards: Array<Record<string, unknown>> = [];
      for (const item of historical) {
        const claim = String(item.claim ?? claimFallback).slice(0, 500);
        const quote = String(item.quote ?? '');
        const byPath = originalPathToNewId.get(String(item.sourcePath ?? ''));
        const newId = idMap.get(Number(item.passageId)) ?? byPath;
        const validation = newId
          ? validateCitations([{ passageId: newId, quote }], pointers, claim || undefined)
          : { accepted: [], rejected: [{ passageId: item.passageId, quote, reason: '原文片段未随包提供' }] };
        const replaySelfReference = sameDraftRoundTrip || sameSource || Boolean(item.selfReference);
        // Mechanical replay never audits meaning. An accepted quote is at most
        // working_hypothesis; a weaker historical verdict is never upgraded.
        const mechanical: Verdict = validation.accepted.length > 0 ? 'support' : 'unclear';
        const originalVerdict = item.verdict;
        let verdict: Verdict = mechanical;
        if (replaySelfReference) verdict = 'qualify';
        else if (originalVerdict === 'qualify' || originalVerdict === 'unclear' || originalVerdict === 'contradict') {
          verdict = originalVerdict as Verdict;
        }
        const status: EpistemicStatus = replaySelfReference
          ? 'working_hypothesis'
          : verdict === 'support'
            ? 'working_hypothesis'
            : classifyEpistemicStatus(verdict, validation.accepted, validation.rejected);
        const baseConditions = validation.accepted.length === 0
          ? '核验包引文与原文不匹配，需人工复核'
          : '由核验包原文机械回验，未经过模型语义判断，需人工复核';
        const conditions = replaySelfReference
          ? `${baseConditions}；同草稿/同源自证需补充独立于本稿件的外部证据`
          : baseConditions;
        const first = validation.accepted[0];
        // Always point at the rebuilt passage, even when the quote failed validation.
        // A mismatch is a citation problem, not a deleted source file.
        const anchor = first?.pointer ?? pointers.find((pointer) => pointer.passageId === newId);
        const sourceMissing = !anchor;
        const citationInvalid = validation.accepted.length === 0;
        const card = ctx.store.addEvidenceCard({
          draft_id: parsed.draftId ?? null,
          claim: claim || '（未提供论断）',
          verdict,
          source_document_id: anchor?.documentId ?? null,
          source_path: anchor?.path ?? 'bundle://missing',
          source_file_hash: anchor?.fileHash ?? '',
          offset_start: anchor?.offsetStart ?? 0,
          offset_end: anchor?.offsetEnd ?? 0,
          page: anchor?.page ?? 1,
          quote: first?.quote ?? quote,
          confidence: first ? 0.6 : 0,
          source_kind: 'local',
          line_start: anchor?.lineStart ?? 0,
          line_end: anchor?.lineEnd ?? 0,
          suggestion: '',
          suggestion_source: '',
          suggestion_target: '',
          self_reference: replaySelfReference,
          source_heading: headingForCitation(anchor, first?.quote ?? quote),
          epistemic_status: status,
          conditions,
          citation_invalid: citationInvalid,
        });
        cards.push({ ...publicCard(card, Boolean(first?.quoteExact)), citationInvalid, sourceMissing });
        results.push({
          claim,
          quote,
          originalVerdict: item.verdict ?? null,
          originalStatus: item.epistemicStatus ?? null,
          reVerifiedVerdict: verdict,
          reVerifiedStatus: status,
          selfReference: replaySelfReference,
          changed: item.verdict !== verdict || item.epistemicStatus !== status,
          citationInvalid,
          sourceMissing,
          conditions,
          rejected: validation.rejected,
        });
      }
      return {
        ok: true,
        libraryId,
        rebuiltPassages: idMap.size,
        replayed: results.length,
        changed: results.filter((item) => item.changed).length,
        results,
        cards,
        note: '核验包内的 verdict 与结论状态均不采信；此处为基于原文的机械回验。同草稿/同源自证强制 qualify / working_hypothesis，不得视为独立证据。',
      };
    },
  },
  {
    name: 'cowrite',
    description: 'Human-AI co-writing in the manuscript: rewrite ONLY the selected text (or append at the end) following a natural-language instruction. The client re-reads live editor state so manual edits are always visible. Each action is recorded as an audit log and every citation is re-verified locally.',
    schema: cowriteSchema,
    handler: async (args, ctx) => {
      const parsed = cowriteSchema.parse(args);
      const selection = parsed.selection.trim();
      if (parsed.mode === 'replace' && !selection) {
        return { ok: false, error: '替换模式需要选中文字；未选中时请改用 append / insert_after / insert_before' };
      }
      const pointers = await collectEvidence({
        ...parsed,
        query: parsed.query ?? (selection || parsed.instruction).slice(0, 300),
      }, ctx);
      const selfReference = parsed.draftId ? markSelfReference(pointers, parsed.draftId, ctx) : false;

      const modelStatus = checkModelConfig(ctx.config);
      if (!modelStatus.available) return { ok: false, error: modelStatus.message };
      assertQuota(ctx, 'cowrite');

      const userContent = [
        `INSTRUCTION:\n${parsed.instruction}`,
        selection
          ? `SELECTED TEXT (this is the ONLY region you may rewrite):\n${selection}`
          : 'SELECTED TEXT: (none — append at the document end)',
        parsed.contextBefore ? `CONTEXT BEFORE (READ-ONLY, never rewrite):\n${parsed.contextBefore.slice(-6000)}` : '',
        parsed.contextAfter ? `CONTEXT AFTER (READ-ONLY, never rewrite):\n${parsed.contextAfter.slice(0, 2500)}` : '',
        pointers.length ? `EVIDENCE PASSAGES:\n${evidenceBlock(pointers, ctx.config)}` : 'EVIDENCE PASSAGES: (none available — editorial changes only)',
      ].filter(Boolean).join('\n\n');

      const { data, result } = await chatJson<{
        text?: string;
        evidence?: unknown;
        conditions?: unknown;
        note?: string;
      }>(ctx.config, [
        { role: 'system', content: COWRITE_SYSTEM },
        { role: 'user', content: userContent },
      ], { temperature: 0.2, maxTokens: parsed.maxTokens });
      recordModelUsage(ctx, 'cowrite', result, parsed.draftId);

      const text = typeof data.text === 'string' ? data.text.trim() : '';
      if (!text) {
        return { ok: false, error: '模型未返回可用的改写文本，正文未改动', model: modelMeta(result) };
      }

      // The selected text is the rewrite target, not a claim being verified. Use the
      // verbatim/anchor checks but not the claim-level alignment guard, which would
      // reject every stylistic rewrite whose selection has no lexical overlap.
      const validation = validateCitations(data.evidence, pointers);
      let verdict: Verdict = 'unclear';
      if (validation.accepted.length > 0) {
        verdict = downgradeSelfReference('support', validation.accepted, '').verdict;
      }
      const hasSelfReference = validation.accepted.some((citation) => citation.pointer.selfReference);
      const epistemicStatus = classifyEpistemicStatus(verdict, validation.accepted, validation.rejected);
      const conditions = extractConditions(data.conditions, verdict, hasSelfReference);
      const warning = epistemicStatus === 'verified_fact'
        ? ''
        : `${validation.accepted.length === 0 ? '模型引文未通过本地回验' : '证据尚未达到独立一手事实标准'}，已作为研究假设插入，须人工复核`;

      const cards = validation.accepted.map((citation) => {
        const card = ctx.store.addEvidenceCard({
          draft_id: parsed.draftId ?? null,
          claim: selection || parsed.instruction,
          verdict,
          source_document_id: citation.pointer.documentId >= 0 ? citation.pointer.documentId : null,
          source_path: citation.pointer.path,
          source_file_hash: citation.pointer.fileHash,
          offset_start: citation.pointer.offsetStart,
          offset_end: citation.pointer.offsetEnd,
          page: citation.pointer.page,
          quote: citation.quote,
          confidence: 0.8,
          source_kind: citation.pointer.sourceKind,
          self_reference: citation.pointer.selfReference,
          source_heading: headingForCitation(citation.pointer, citation.quote),
          epistemic_status: epistemicStatus,
          conditions,
          line_start: citation.pointer.lineStart,
          line_end: citation.pointer.lineEnd,
          suggestion: '',
          suggestion_source: '',
          suggestion_target: '',
        });
        return { ...publicCard(card, citation.quoteExact), passageId: citation.pointer.passageId };
      });

      const audit = ctx.store.addCowriteLog({
        draftId: parsed.draftId,
        instruction: parsed.instruction,
        mode: parsed.mode,
        selection,
        result: text,
        epistemicStatus,
        verdict,
        evidenceCount: validation.accepted.length,
        model: result.model,
        warning,
      });

      return {
        ok: true,
        applied: true,
        text,
        mode: parsed.mode,
        verdict,
        epistemicStatus,
        conditions,
        note: typeof data.note === 'string' ? data.note : '',
        warning,
        evidenceCards: cards,
        rejected: validation.rejected,
        auditId: audit.id,
        selfReference,
        model: modelMeta(result),
      };
    },
  },
  {
    name: 'list_cowrite_log',
    description: 'Read-only audit trail of human-AI co-writing actions: instruction, resulting text, evidence count and epistemic status. Nothing is deleted.',
    schema: listCowriteLogSchema,
    handler: async (args, ctx) => {
      const parsed = listCowriteLogSchema.parse(args);
      const entries = ctx.store.listCowriteLog(parsed.draftId, parsed.limit);
      return { ok: true, count: entries.length, entries };
    },
  },
];

export function findTool(name: string): ToolDefinition | undefined {
  return tools.find((tool) => tool.name === name);
}
