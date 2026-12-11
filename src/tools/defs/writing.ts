// Model-backed writing tools: grounded drafting, suggestion, Q&A, polishing,
// autocomplete, continuation and range-limited co-writing.
import { sagSearch } from '../../sag.js';
import type { Verdict } from '../../db.js';
import { SAG_ID_BASE } from '../../db.js';
import { chatJson, checkModelConfig } from '../../model.js';
import { validateCitations, validateParagraphs, renderDraft, numberedCitations, extractKeywords, bridgeTerms, buildCardSuggestion, type ValidatedCitation } from '../../evidence.js';
import type { ToolDefinition } from '../context.js';
import { askWithContextSchema, autocompleteSchema, continueWritingSchema, cowriteSchema, draftWithEvidenceSchema, listCowriteLogSchema, polishWithEvidenceSchema, suggestEvidenceSchema } from '../schema.js';
import { escapeFtsQuery, headingForCitation } from '../chunking.js';
import { collectEvidence, defaultTiers, resolveLocalLibraryIds } from '../retrieval.js';
import type { RetrievalTrace } from '../retrieval.js';
import { classifyEpistemicStatus, downgradeSelfReference, extractConditions, markSelfReference } from '../verification.js';
import { ASK_SYSTEM, AUTOCOMPLETE_SYSTEM, CONTINUE_SYSTEM, COWRITE_SYSTEM, DRAFT_SYSTEM, POLISH_SYSTEM, assertQuota, cardsFromCitations, evidenceBlock, modelMeta, publicCard, recordModelUsage, styleAdvisoryBlock } from '../prompting.js';

export const draftWithEvidenceTool: ToolDefinition = {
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
        // Regenerating from scratch is an explicit user request, so it may replace
        // a longer body — the shrink guard would otherwise refuse a short draft.
        ? ctx.store.updateDraft(existing.id, content, parsed.title, { force: true })!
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
      for (const { marker, citation } of numberedCitations(validation.paragraphs)) {
        markerMap[marker] = citation.pointer.passageId;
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
  }

export const suggestEvidenceTool: ToolDefinition = {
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
  }

export const askWithContextTool: ToolDefinition = {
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
      // No early return when retrieval comes back empty.
      //
      // It used to answer "证据不足：当前没有可引用的证据片段。" in 7 ms without calling
      // the model at all. A retrieval miss — a compound Chinese query that FTS could
      // not match, see queryKeywords — was therefore reported as an absence of
      // evidence, so a library full of the answer looked empty, and the author got a
      // dead end instead of guidance on where to look. The model now answers, is told
      // plainly that nothing was retrieved, and the reply is flagged so it cannot be
      // mistaken for a sourced one.
      const noEvidence = pointers.length === 0;
      const modelStatus = checkModelConfig(ctx.config);
      if (!modelStatus.available) return { ok: false, error: modelStatus.message };
      assertQuota(ctx, 'ask_with_context');

      const selectionBlock = selection
        ? `SELECTED TEXT (context only — never cite this as an evidence passage):\n${selection.slice(0, 6000)}\n\n`
        : '';
      const passages = noEvidence
        ? '(none — no passage in the enabled libraries matched this question)'
        : evidenceBlock(pointers, ctx.config);
      const userContent = `${selectionBlock}QUESTION:\n${parsed.question}\n\nEVIDENCE PASSAGES:\n${passages}`;
      const { data, result } = await chatJson<{
        answer?: string;
        evidence?: unknown;
        styleNote?: string;
      }>(ctx.config, [
        { role: 'system', content: ASK_SYSTEM + styleAdvisoryBlock(ctx.styleBrief) },
        ...(parsed.messages ?? []),
        { role: 'user', content: userContent },
      ], { temperature: 0.1 });
      recordModelUsage(ctx, 'ask_with_context', result, parsed.draftId);

      const validation = validateCitations(data.evidence, pointers);
      const answer = (data.answer ?? '').trim();
      // Answer first, citations second.
      //
      // Discarding the prose whenever no citation validated meant a perfectly useful
      // answer was replaced by "证据不足：模型给出的引用未通过回验。" — the author saw a
      // dead end instead of the reasoning, and could not tell a wrong citation from a
      // genuinely unsupported claim. The answer now stands, with the citation problem
      // reported and no cards attached, so nothing unverifiable is presented as
      // evidence.
      // Distinguish "nothing was retrieved" from "retrieved but the citations failed".
      // They look identical to the author otherwise, and the remedies differ: the
      // first is a search problem worth rephrasing, the second is a checking problem.
      const warning = noEvidence
        ? '未在已启用的库中检索到相关段落，以下回答不含引用，请自行核实并考虑调整问法或启用更多来源。'
        : validation.accepted.length === 0
          ? (answer
            ? '回答未附可回验引用，请自行核对结论。'
            : '模型未给出回答，也未提供可回验引用。')
          : undefined;
      return {
        ok: true,
        question: parsed.question,
        answer: answer || '证据不足：未能就这个问题给出有依据的回答。',
        evidenceCards: cardsFromCitations(validation.accepted, ctx, {
          claim: parsed.question,
          verdict: 'support',
          draftId: parsed.draftId,
        }),
        rejected: validation.rejected,
        warning,
        ...(ctx.styleBrief && data.styleNote?.trim()
          ? { styleNote: data.styleNote.trim(), styleDocType: ctx.styleBrief.docType }
          : {}),
        search,
        model: modelMeta(result),
      };
    },
  }

export const polishWithEvidenceTool: ToolDefinition = {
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
      const hasText = typeof data.polished === 'string' && data.polished.trim().length > 0;
      if (!hasText) {
        return {
          ok: true,
          applied: false,
          polished: parsed.text,
          warning: '模型未返回改写文本，原文未修改。',
          rejected: validation.rejected,
          evidenceCards: [],
          model: modelMeta(result),
        };
      }
      // Citations are optional here.
      //
      // A rewrite that only changes register ("more formal", "shorter") introduces no
      // new facts, so requiring at least one validated citation rejected perfectly
      // good output: the model was told to cite, produced one bad passageId, and the
      // whole rewrite was discarded in favour of the original — which looked like the
      // feature was broken. What matters is that a rewrite does not ADD unsupported
      // claims; that is what the rejected list reports.
      // `hasText` above already proved this is a non-empty string.
      const polished = (data.polished as string).trim();
      if (validation.rejected.length > 0 && validation.accepted.length === 0) {
        return {
          ok: true,
          applied: true,
          polished,
          warning: '改写已生成，但所附引用无法回验，请人工核对是否有新增事实。',
          rejected: validation.rejected,
          evidenceCards: [],
          model: modelMeta(result),
        };
      }
      return {
        ok: true,
        applied: true,
        polished,
        note: data.note ?? '',
        evidenceCards: cardsFromCitations(validation.accepted, ctx, {
          claim: parsed.text, verdict: 'support', draftId: parsed.draftId,
        }),
        rejected: validation.rejected,
        model: modelMeta(result),
      };
    },
  }

export const autocompleteTool: ToolDefinition = {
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
      if (!suggestion) {
        return {
          ok: true,
          suggestion: '',
          evidenceBacked: false,
          warning: '模型未返回续写内容。',
          rejected: validation.rejected,
          model: modelMeta(result),
        };
      }
      // As with rewrite: a failed citation does not invalidate the prose. It means the
      // passage the model pointed at could not be verified, so `evidenceBacked` stays
      // false and the author is told to check — but withholding the text entirely left
      // the button looking dead.
      if (validation.accepted.length === 0) {
        return {
          ok: true,
          suggestion,
          evidenceBacked: false,
          warning: '续写已生成，但所附引用无法回验，请人工核对。',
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
  }

export const continueWritingTool: ToolDefinition = {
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
      if (!body) {
        return {
          ok: true,
          applied: false,
          text: '',
          warning: '模型未返回改写内容。',
          rejected: validation.rejected,
          evidenceCards: [],
          model: modelMeta(result),
        };
      }
      // Same rule as rewrite and continue: unverifiable citations downgrade the result
      // to "needs review" rather than discarding the author's requested edit.
      if (validation.accepted.length === 0) {
        return {
          ok: true,
          applied: true,
          text: body,
          warning: '已按指令生成，但所附引用无法回验，请人工核对是否有新增事实。',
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
  }

export const cowriteTool: ToolDefinition = {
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
  }

export const listCowriteLogTool: ToolDefinition = {
    name: 'list_cowrite_log',
    description: 'Read-only audit trail of human-AI co-writing actions: instruction, resulting text, evidence count and epistemic status. Nothing is deleted.',
    schema: listCowriteLogSchema,
    handler: async (args, ctx) => {
      const parsed = listCowriteLogSchema.parse(args);
      const entries = ctx.store.listCowriteLog(parsed.draftId, parsed.limit);
      return { ok: true, count: entries.length, entries };
    },
  }
