// Retrieval-facing tools: raw passage search, tiered search and passage reading.
import type { Store } from '../../db.js';
import { sagSearch } from '../../sag.js';
import { EXTERNAL_ID_BASE, SAG_ID_BASE } from '../../db.js';
import { searchWeb } from '../../web-search.js';
import { DEFAULT_TIER_ORDER } from '../../retrieval.js';
import { semanticSearch } from '../../embedding.js';
import { backfillDocumentContent } from '../../document-text.js';
import { queryMcpSource } from '../../mcp-bridge.js';
import { claimQuoteRelevance } from '../../evidence.js';
import { trimToRelevantExcerpt } from '../../excerpt.js';
import { localHit, webConfig } from '../context.js';
import type { ToolDefinition } from '../context.js';
import { TIER_VALUES, readPassageSchema, searchEvidenceSchema, searchTieredSchema } from '../schema.js';
import type { EvidenceTier } from '../schema.js';
import { escapeFtsQuery } from '../chunking.js';
import { queryKeywords } from '../retrieval.js';

export const searchEvidenceTool: ToolDefinition = {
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
  }

export const searchTieredTool: ToolDefinition = {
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
            // Score every candidate against the query. The candidate list is what
            // the author sees before deciding whether to verify, so an unranked list
            // gives no way to tell the provision they need from an incidental match
            // on a common word.
            const relevance = claimQuoteRelevance(parsed.query, String(row.text ?? ''));
            if (relevance !== undefined) (hit as Record<string, unknown>).relevance = relevance;
            // The candidate list is for scanning, not citing: show only the sentences
            // that matched. The full passage stays available through read_passage, and
            // verification re-quotes from the stored text, so nothing is lost.
            (hit as Record<string, unknown>).text = trimToRelevantExcerpt(parsed.query, String(row.text ?? ''));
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
              // Score MCP snippets the same way as local rows. External material is
              // more varied and noisier than a curated statute, so an unranked list
              // here is where the "not very relevant" impression came from.
              const relevance = claimQuoteRelevance(parsed.query, String(hit.text ?? ''));
              tiers.mcp.push({
                ...hit,
                text: trimToRelevantExcerpt(parsed.query, String(hit.text ?? '')),
                ...(relevance !== undefined ? { relevance } : {}),
              });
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
            ...(claimQuoteRelevance(parsed.query, String(hit.snippet ?? '')) !== undefined
              ? { relevance: claimQuoteRelevance(parsed.query, String(hit.snippet ?? '')) }
              : {}),
            fetchedAt: hit.fetchedAt,
            warning: '联网检索片段：来源与时效需人工复核，不可直接作为权威引用',
          });
        }
      }

      // Rank by relevance before truncating. FTS order is a bag-of-words signal that
      // happily puts a provision matched on one common word above the one that
      // actually states the claim, and slicing first would then discard the good hit.
      for (const key of TIER_VALUES) {
        tiers[key] = tiers[key]
          .sort((a, b) => Number((b as { relevance?: number }).relevance ?? -1)
            - Number((a as { relevance?: number }).relevance ?? -1))
          .slice(0, parsed.limit);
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
  }

export const readPassageTool: ToolDefinition = {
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
  }
