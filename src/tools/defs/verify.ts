// Claim verification and conflict handling: verify one claim or a whole draft, then
// record how contradictions were resolved.
import type { Verdict, ConflictAction, ReviewStatus, EpistemicStatus } from '../../db.js';
import { chatJson, checkModelConfig } from '../../model.js';
import { validateCitations, detectConflicts, splitClaimClauses, buildCardSuggestion, cardStance } from '../../evidence.js';
import { webConfig } from '../context.js';
import type { ToolDefinition } from '../context.js';
import { checkCitationsSchema, detectConflictsSchema, reopenConflictSchema, resolveConflictSchema, verifyClaimSchema, verifyDocumentSchema } from '../schema.js';
import { headingForCitation } from '../chunking.js';
import { collectEvidence, collectLiveWeb, queryKeywords } from '../retrieval.js';
import type { RetrievalTrace } from '../retrieval.js';
import { classifyEpistemicStatus, downgradeSelfReference, extractConditions, isIndependentEvidence, markSelfReference, readVerificationCache, saveVerificationCache, verificationCacheKey } from '../verification.js';
import { VERIFY_SYSTEM, assertQuota, emptyDistribution, evidenceBlock, modelMeta, preview, publicCard, recordModelUsage } from '../prompting.js';

/**
 * The sentence as it actually sits in the manuscript: the claim plus its
 * neighbouring text. A rewrite that ignores this sounds like a generic caveat
 * ("建议收窄表述范围") instead of a replacement that fits the surrounding
 * argument. Located by substring so it works even when the author paraphrased
 * slightly when selecting the sentence.
 */
function claimContext(claim: string, draftId: number | undefined, ctx: { store: { getDraft(id: number): { content: string } | undefined } }): string {
  if (!draftId) return '';
  const content = ctx.store.getDraft(draftId)?.content ?? '';
  if (!content) return '';
  const needle = claim.replace(/\s*(?:\[E[^\]]+\]|\[\d+\])+\s*$/, '').trim().slice(0, 120);
  const at = needle ? content.indexOf(needle) : -1;
  if (at < 0) return '';
  const from = Math.max(0, at - 220);
  const to = Math.min(content.length, at + claim.length + 220);
  return content.slice(from, to).replace(/\s+/g, ' ').trim();
}

function withContext(claim: string, context: string): string {
  if (!context) return `CLAIM:\n${claim}`;
  return `CLAIM:\n${claim}\n\nMANUSCRIPT CONTEXT (the claim in place; a rewrite must fit here):\n…${context}…`;
}

export const verifyClaimTool: ToolDefinition = {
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
      const context = claimContext(parsed.claim, parsed.draftId, ctx);
      const userContent = `${withContext(parsed.claim, context)}\n\nEVIDENCE PASSAGES:\n${evidenceBlock(pointers, ctx.config)}`;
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
      // Keep verbatim quotes the model actually used, even when lexical overlap
      // is weak. A counter-example ("only hints at X") is exactly the card the
      // author wants to see; dropping it produced "0 cards" for a real finding.
      const validation = validateCitations(data.evidence, pointers, parsed.claim, { keepLowRelevance: true });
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
        allowRuleFallback: false,
      });
      // Strongest lexical match first, weak/located-only quotes last. The author
      // decides what to trust; ordering just keeps the useful material on top.
      const ordered = [...validation.accepted].sort((a, b) =>
        (b.relevance ?? 0) - (a.relevance ?? 0)
        || Number(Boolean(a.lowRelevance)) - Number(Boolean(b.lowRelevance)));
      const cards = ordered.map((citation) => {
        const card = ctx.store.addEvidenceCard({
          draft_id: parsed.draftId ?? null,
          claim: parsed.claim,
          verdict: cardStance(citation, verdict),
          stance_note: citation.stanceNote ?? '',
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
          relevance: citation.relevance ?? 0,
          low_relevance: Boolean(citation.lowRelevance),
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
          // Whether the live external tier was consulted, and what each MCP source
          // returned. Without this a "0 外部片段" result is indistinguishable from
          // a misconfigured source, a query that failed, and a genuinely empty corpus.
          externalGate: searchTrace.externalGate ?? null,
          mcp: searchTrace.mcp ?? [],
        },
      };
      saveVerificationCache(ctx, cacheKey, 'verify_claim', value);
      return value;
    },
  }

export const verifyDocumentTool: ToolDefinition = {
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
            { role: 'user', content: `${withContext(text.slice(0, 2000), claimContext(text, parsed.draftId, ctx))}\n\nEVIDENCE PASSAGES:\n${evidenceBlock(pointers, ctx.config)}` },
          ], { temperature: 0 });
          lastModel = modelMeta(result);
          recordModelUsage(ctx, 'verify_document', result, parsed.draftId);

          const allowed: Verdict[] = ['support', 'contradict', 'qualify', 'unclear'];
          let verdict: Verdict = allowed.includes(data.verdict as Verdict) ? data.verdict as Verdict : 'unclear';
          const validation = validateCitations(data.evidence, pointers, text, { keepLowRelevance: true });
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
            allowRuleFallback: false,
          });

          const ordered = [...validation.accepted].sort((a, b) =>
            (b.relevance ?? 0) - (a.relevance ?? 0)
            || Number(Boolean(a.lowRelevance)) - Number(Boolean(b.lowRelevance)));
          const cards = ordered.map((citation) => {
            const card = ctx.store.addEvidenceCard({
              draft_id: parsed.draftId ?? null,
              claim: text.slice(0, 500),
              verdict: cardStance(citation, verdict),
              stance_note: citation.stanceNote ?? '',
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
              relevance: citation.relevance ?? 0,
              low_relevance: Boolean(citation.lowRelevance),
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
  }

export const detectConflictsTool: ToolDefinition = {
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
  }

export const resolveConflictTool: ToolDefinition = {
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
  }

export const reopenConflictTool: ToolDefinition = {
    name: 'reopen_conflict',
    description: 'Undo a conflict decision: reset the affected evidence cards to pending and surface the conflict again.',
    schema: reopenConflictSchema,
    handler: async (args, ctx) => {
      const parsed = reopenConflictSchema.parse(args);
      const reopened = ctx.store.reopenConflict(parsed.draftId, parsed.key);
      if (!reopened) throw new Error(`Decision for conflict ${parsed.key} not found in draft ${parsed.draftId}`);
      return { ok: true, reopened: true, key: parsed.key };
    },
  }

export const checkCitationsTool: ToolDefinition = {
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
  }
