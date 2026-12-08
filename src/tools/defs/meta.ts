// Bibliography parsing, usage accounting, library audit and verification-bundle exchange.
import { existsSync } from 'node:fs';
import type { Verdict, EpistemicStatus } from '../../db.js';
import { validateCitations, claimQuoteAlignment, parseBibliography } from '../../evidence.js';
import { webConfig } from '../context.js';
import type { ToolDefinition } from '../context.js';
import { auditLibrarySchema, exportVerificationBundleSchema, getUsageSchema, importVerificationBundleSchema, parseReferencesSchema } from '../schema.js';
import { headingForCitation } from '../chunking.js';
import { classifyEpistemicStatus, extractCitationMarkers, extractReferenceMetadata } from '../verification.js';
import { monthStartUtc, publicCard } from '../prompting.js';

export const parseReferencesTool: ToolDefinition = {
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
  }

export const getUsageTool: ToolDefinition = {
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
  }

export const auditLibraryTool: ToolDefinition = {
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
  }

export const exportVerificationBundleTool: ToolDefinition = {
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
  }

export const importVerificationBundleTool: ToolDefinition = {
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
  }
