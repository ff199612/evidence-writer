// Prompt assembly and result shaping: context budgeting, evidence blocks, usage and
// quota accounting, and the system prompts for each model-backed tool.

import { parseSightings, type Verdict, type EvidenceCard } from '../db.js';
import { type ChatResult } from '../model.js';
import { buildCardSuggestion, evidenceStrength, type EvidencePointer, type ValidatedCitation } from '../evidence.js';
import type { AppConfig } from '../config.js';
import type { ToolContext } from './context.js';
import { headingForCitation } from './chunking.js';
import { classifyEpistemicStatus } from './verification.js';

/**
 * Model context window as a character budget.
 *
 * The block used to be unbounded: 12 pointers × 3500 characters ≈ 40k characters,
 * which overflows an 8k/16k local model and comes back as a hard 400 that cannot be
 * retried. Budget is derived from the configured model when it is recognisable, and
 * allocated across passages so ranking (the order pointers arrive in) decides what
 * survives rather than the accidental shape of the corpus.
 */
export function contextCharBudget(config: AppConfig): number {
  const model = (config.model?.model ?? '').toLowerCase();
  // 8k tokens ≈ 4k Chinese characters on the safe side; be conservative on purpose.
  if (!model) return 24_000;
  if (/128k|131k/.test(model)) return 120_000;
  if (/64k/.test(model)) return 60_000;
  if (/32k/.test(model)) return 28_000;
  if (/16k/.test(model)) return 12_000;
  if (/8k|7b|8b|qwen2|qwen3/.test(model) && !/32b|72b/.test(model)) return 12_000;
  return 24_000;
}

export function evidenceBlock(pointers: EvidencePointer[], config?: AppConfig): string {
  const budget = config ? contextCharBudget(config) : 24_000;
  // Reserve room for the prompt scaffolding around the block.
  const available = Math.max(2000, budget - 3000);
  const perPassage = pointers.length > 0
    ? Math.max(600, Math.min(3500, Math.floor(available / pointers.length)))
    : 3500;
  return pointers.map((p, i) => {
    const page = p.page > 1 ? `, page ${p.page}` : '';
    const truncated = p.text.length > perPassage ? `${p.text.slice(0, perPassage)}…[truncated]` : p.text;
    const selfNote = p.selfReference
      ? '\ntier: self-referential (imported source of this draft) — restates the manuscript, cannot independently support it'
      : '';
    const tierNote = p.sourceKind === 'web'
      ? `\ntier: web (lowest priority, live internet excerpt, fetched ${p.fetchedAt ?? 'unknown'} — must be qualified and verified manually)`
      : p.sourceKind === 'mcp'
        ? '\ntier: mcp (external knowledge base, comparison only — must be qualified and verified manually)'
        : `\ntier: ${p.sourceKind === 'sag' ? 'sag wiki' : 'local library'}`;
    return `--- passage ${i + 1} ---\npassageId: ${p.passageId}\nsource: ${p.path}${page}${tierNote}${selfNote}\noffset: ${p.offsetStart}-${p.offsetEnd}\nheading: ${p.heading || '(none)'}\ntext:\n${truncated}`;
  }).join('\n\n');
}

export function emptyDistribution(): Record<Verdict, number> {
  return { support: 0, contradict: 0, qualify: 0, unclear: 0 };
}

export function preview(text: string, max = 160): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function modelMeta(result: ChatResult): Record<string, unknown> {
  return {
    model: result.model,
    usage: result.usage,
    jsonModeFallback: result.jsonModeFallback,
  };
}

export function monthStartUtc(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
    .toISOString().slice(0, 19).replace('T', ' ');
}

export function assertQuota(ctx: ToolContext, tool: string): void {
  const quota = ctx.config.usage?.monthlyTokenQuota ?? 0;
  if (!quota || quota <= 0) return;
  const used = ctx.store.usageSummary(monthStartUtc()).totalTokens;
  if (used >= quota) {
    throw new Error(`${tool}：本月本地 AI 额度已用尽（${used}/${quota} tokens）。可更换模型端点、调高 EVIDENCE_WRITER_MONTHLY_TOKEN_QUOTA，或改用检索/核验等离线功能。`);
  }
}

export function recordModelUsage(ctx: ToolContext, tool: string, result: ChatResult, draftId?: number): void {
  try {
    ctx.store.recordUsage({
      tool,
      model: result.model,
      promptTokens: result.usage?.promptTokens,
      completionTokens: result.usage?.completionTokens,
      totalTokens: result.usage?.totalTokens,
      draftId,
    });
  } catch {
    // Usage accounting must never break a writing operation.
  }
}

export function cardsFromCitations(
  citations: ValidatedCitation[],
  ctx: ToolContext,
  options: {
    claim: string;
    verdict: 'support' | 'qualify';
    draftId?: number;
    confidence?: number;
    modelSuggestion?: unknown;
    conditions?: string;
    rejected?: Array<{ reason: string }>;
  }
): Array<Record<string, unknown>> {
  return citations.map((citation) => {
    const suggestion = buildCardSuggestion({
      claim: options.claim,
      verdict: options.verdict,
      quote: citation.quote,
      modelSuggestion: options.modelSuggestion,
    });
    const card = ctx.store.addEvidenceCard({
      draft_id: options.draftId ?? null,
      claim: options.claim.slice(0, 500),
      verdict: options.verdict,
      source_document_id: citation.pointer.documentId >= 0 ? citation.pointer.documentId : null,
      source_path: citation.pointer.path,
      source_file_hash: citation.pointer.fileHash,
      offset_start: citation.pointer.offsetStart,
      offset_end: citation.pointer.offsetEnd,
      page: citation.pointer.page,
      quote: citation.quote,
      confidence: options.confidence ?? (citation.quoteExact ? 1 : 0.6),
      source_kind: citation.pointer.sourceKind,
      self_reference: citation.pointer.selfReference,
      source_heading: headingForCitation(citation.pointer, citation.quote),
      epistemic_status: classifyEpistemicStatus(
        options.verdict, [citation], options.rejected ?? []
      ),
      conditions: options.conditions ?? '',
      line_start: citation.pointer.lineStart,
      line_end: citation.pointer.lineEnd,
      suggestion: suggestion.text,
      suggestion_source: suggestion.source,
      suggestion_target: suggestion.target,
      also_seen_in: citation.pointer.alsoSeenIn?.length
        ? JSON.stringify(citation.pointer.alsoSeenIn) : '',
    });
    return { ...publicCard(card, citation.quoteExact), passageId: citation.pointer.passageId };
  });
}

export function publicCard(card: EvidenceCard, quoteExact: boolean): Record<string, unknown> {
  return {
    id: card.id,
    draftId: card.draft_id,
    documentId: card.source_document_id,
    claim: card.claim,
    verdict: card.verdict,
    path: card.source_path,
    fileHash: card.source_file_hash,
    offsetStart: card.offset_start,
    offsetEnd: card.offset_end,
    page: card.page,
    sourceKind: card.source_kind,
    selfReference: Boolean(card.self_reference),
    citationInvalid: Boolean(card.citation_invalid),
    sourceHeading: card.source_heading,
    epistemicStatus: card.epistemic_status,
    conditions: card.conditions,
    tier: card.source_kind === 'web' ? 'web'
      : card.source_kind === 'mcp' ? 'mcp'
        : card.source_kind === 'sag' ? 'sag' : undefined,
    ...(card.source_kind === 'web' && /^https?:\/\//i.test(card.source_path)
      ? { url: card.source_path } : {}),
    lineStart: card.line_start,
    lineEnd: card.line_end,
    quote: card.quote,
    quoteExact,
    confidenceModel: card.confidence,
    strength: evidenceStrength({
      citationInvalid: Boolean(card.citation_invalid),
      selfReference: Boolean(card.self_reference),
      lowRelevance: Boolean(card.low_relevance),
      relevance: card.relevance ?? 0,
      sightings: parseSightings(card.also_seen_in).length,
      sourceKind: card.source_kind,
    }),
    reviewStatus: card.review_status,
    decisionId: card.decision_id,
    suggestion: card.suggestion,
    suggestionSource: card.suggestion_source,
    suggestionTarget: card.suggestion_target,
    suggestionStatus: card.suggestion_status,
    // Same passage, additional servers: shown as corroboration, never as a citable
    // sub-source (each entry is an unverifiable external locator of its own).
    alsoSeenIn: parseSightings(card.also_seen_in),
    relevance: card.relevance ?? 0,
    lowRelevance: Boolean(card.low_relevance),
    stanceNote: card.stance_note ?? '',
  };
}

export const VERIFY_SYSTEM = `You are a strict evidence verifier. Judge the claim ONLY against the numbered evidence passages supplied by the user.
Return STRICT JSON only, no markdown fences, with this shape:
{"verdict":"support|contradict|qualify|unclear","reason":"short explanation in Chinese","confidence":0.0,"suggestion":"a concrete rewrite of the claim as it should read IN THIS MANUSCRIPT (<=120 chars), or empty string","conditions":"applicability boundary and/or evidence still needed (<=120 chars, empty if none)","evidence":[{"passageId":123,"quote":"verbatim excerpt from that passage","stance":"support|contradict|qualify|unclear","note":"short Chinese note on what THIS passage does or does not establish"}]}
Rules:
- The top-level "verdict" is your overall judgement of the claim. EVERY evidence item must ALSO carry its OWN "stance" and "note": judge each passage independently, because passages can disagree. A passage that only hints at part of the claim, or states a different outcome, must be marked "qualify" or "contradict" even when the overall verdict is "support". Cite such passages anyway — the author wants to see supporting and non-supporting evidence side by side and will decide what to trust.
- "note" must say concretely what this passage establishes or fails to establish (e.g. 原文只说"已怀废立之意"，未载废汉少帝、立陈留王为帝的结果). Keep it <=80 chars, Chinese, no citation markers.
- suggestion must be a ready-to-use replacement sentence that fits the claim's surrounding CONTEXT (register, tense, the point the paragraph is making) and is grounded ONLY in the supplied passages. No new facts, numbers, URLs or citation markers. It is a draft for human review, not a verified claim.
- If you cannot write a genuinely better, context-fitting sentence from the supplied passages, return "" for suggestion. Do NOT invent a generic "建议收窄表述/补充证据" note — that belongs in conditions, not in the rewrite.
- If the claim is fully supported and already reads well in context, return "" for suggestion (nothing to improve) rather than paraphrasing it.
- conditions must state when the claim does NOT hold or what extra evidence is still required; never invent facts.
- passageId MUST be one of the IDs listed in the evidence block. Never invent or guess an ID.
- quote MUST be copied verbatim from that passage. Do not paraphrase.
- support = the passage directly confirms the WHOLE claim; contradict = the passage states the opposite;
  qualify = the passage confirms only PART of the claim or adds an important limitation; unclear = no passage addresses the claim at all.
- IMPORTANT for long multi-clause claims: if a passage verbatim corroborates even ONE clause
  (a named person, place, event or relationship), that is partial corroboration. Return verdict
  "qualify", include that passage's verbatim quote in evidence, and use "conditions" to spell out
  exactly which clauses are NOT yet supported. Do NOT call this "unclear" — an empty evidence array
  is only correct when no supplied passage touches any part of the claim.
- For passages that restate the claim's own source, name the gap in "conditions" (e.g. 该细节为文学
  创作/未见于可查史料，需独立史料核实) so the author sees why it is not treated as confirmed.
- Prefer local library passages. For passages marked tier "mcp" or "web", never claim certainty:
  choose "qualify" and say the excerpt needs independent verification; cite the URL/path as shown.
- Do not use outside knowledge. Output in Chinese for reason.`;

/**
 * Co-writing prompt. The model is a proposer, never an authority: the server re-verifies every
 * citation, and unverified prose is recorded as a working hypothesis with visible provenance.
 */

/**
 * Co-writing prompt. The model is a proposer, never an authority: the server re-verifies every
 * citation, and unverified prose is recorded as a working hypothesis with visible provenance.
 */
export const COWRITE_SYSTEM = `You are an inline co-writer embedded in the author's manuscript. The author gives a natural-language instruction and may select text; you rewrite ONLY that text or append at the document end.
Return STRICT JSON only, no markdown fences, with this shape:
{"text":"replacement text in Chinese","evidence":[{"passageId":123,"quote":"verbatim excerpt"}],"conditions":"applicability boundary or evidence still needed (<=120 chars, empty if none)","note":"very short explanation of what you changed"}
Rules:
- CONTEXT BEFORE and CONTEXT AFTER are READ-ONLY. Never restate them, never claim to have edited them, and never change anything outside the target region.
- Rewrite ONLY the SELECTED TEXT (or append at the end when the selection is empty). Do not add headings, summaries or commentary the author did not ask for.
- passageId and quote MUST come from the supplied evidence passages. Never invent either. quote must be copied verbatim.
- Do NOT put citation markers in the text; the server handles traceability.
- If the instruction is purely stylistic (typo, tone, compression, formatting), an empty evidence array is acceptable — but then set conditions to indicate the change is editorial, not factual.
- If you introduce a factual claim not present in the supplied passages, return an empty evidence array and say so in conditions. Never invent facts, numbers, dates or URLs.
- Preserve the author's voice and technical terms. Output in Chinese.`;

export const DRAFT_SYSTEM = `You are an academic writer. Write a coherent Chinese draft using ONLY the numbered evidence passages supplied by the user.
Return STRICT JSON only, no markdown fences, with this shape:
{"paragraphs":[{"text":"paragraph text","evidence":[{"passageId":123,"quote":"verbatim excerpt"}]}],"notes":"optional note"}
Rules:
- Each paragraph MUST cite at least one passageId from the evidence block. Uncited paragraphs are rejected.
- passageId and quote MUST come from the supplied passages. Never invent either.
- Do NOT put citation markers inside text; the server inserts them automatically.
- Do not make factual claims that the supplied passages do not support.
- Keep the writing style required by the user's instruction. Output text in Chinese.`;

export const ASK_SYSTEM = `You are a research assistant answering questions about a manuscript. Use ONLY the numbered evidence passages supplied by the user.
Return STRICT JSON only, no markdown fences, with this shape:
{"answer":"Chinese answer","evidence":[{"passageId":123,"quote":"verbatim excerpt"}],"styleNote":"optional short advisory"}
Rules:
- passageId and quote MUST come from the supplied passages; never invent either.
- If the passages do not answer the question, say so plainly and return an empty evidence array.
- Keep the answer concise and directly useful for academic writing.
- "styleNote" is OPTIONAL and only used when an author style brief is supplied. Put ONE short Chinese sentence there noting where your wording differs from the author's recorded habit, so they can decide whether to keep yours. Never rewrite the answer to force style; the note is advice the author may ignore. Omit it entirely when there is nothing to note.`;

export const POLISH_SYSTEM = `You are an academic writing editor. Polish the supplied paragraph WITHOUT changing its factual commitments beyond the supplied evidence.
Return STRICT JSON only, no markdown fences, with this shape:
{"polished":"polished paragraph","evidence":[{"passageId":123,"quote":"verbatim excerpt"}],"note":"short note"}
Rules:
- Improve clarity, discourse function and claim calibration, not merely wording.
- passageId and quote MUST come from the supplied passages; never invent either.
- Do NOT add citation markers to the polished text; the server inserts them.
- Preserve the paragraph's language and technical terms. Output in Chinese.`;

export const AUTOCOMPLETE_SYSTEM = `You are an inline academic autocomplete engine. Suggest the NEXT SHORT CONTINUATION after the caret, grounded in the supplied evidence.
Return STRICT JSON only, no markdown fences, with this shape:
{"suggestion":"one short sentence or clause","evidence":[{"passageId":123,"quote":"verbatim excerpt"}],"note":"optional"}
Rules:
- Do not repeat the prefix. Do not write a survey or a new paragraph.
- passageId and quote MUST come from the supplied passages; never invent either.
- Do NOT put citation markers in the suggestion text.
- Output only the suggestion itself in Chinese, not explanations.`;

export const CONTINUE_SYSTEM = `You are an academic co-writer. Continue the current paragraph with representative evidence and tight synthesis, matching its section and line of argument.
Return STRICT JSON only, no markdown fences, with this shape:
{"text":"new continuation text","evidence":[{"passageId":123,"quote":"verbatim excerpt"}],"note":"optional"}
Rules:
- Continue from the supplied context; do not repeat it and do not drift into a mini literature survey.
- passageId and quote MUST come from the supplied passages; never invent either.
- Do NOT put citation markers in the text; the server inserts them.
- Output in Chinese and keep terminology consistent with the context.`;

/**
 * Proofreading prompt.
 *
 * Two rules keep this useful rather than noisy. First, every issue must quote
 * the offending span VERBATIM so the client can locate it by string match — a
 * model that paraphrases makes the suggestion impossible to apply. Second, when
 * a span is fine the model must say so by returning an empty list, not by
 * inventing a stylistic preference: a proofread that reports something in every
 * sentence trains the author to ignore all of it.
 */
/**
 * Author style brief, appended to system prompts when a document type is
 * selected. Deliberately phrased as OBSERVATION + suggestion, never instruction:
 * the author chose the type to nudge tone, not to hand the model a rewrite rule.
 * Models are told a style mismatch is a `style` issue (advisory) and that an
 * empty list is still correct — style must not manufacture work.
 */
export function styleAdvisoryBlock(brief: {
  docType: string;
  text: string;
  terms?: Array<{ from: string; to: string }>;
  banned?: string[];
} | undefined): string {
  if (!brief || !brief.text) return '';
  return [
    '',
    `AUTHOR STYLE MEMORY — document type: ${brief.docType} (ADVISORY, not a rule).`,
    'This is what the author habitually writes in THIS type of document. It is a preference to align with, NOT a correction to enforce:',
    brief.text,
    'How to use it:',
    '- If a span departs from a recorded preference AND the change is a genuine improvement, report it as kind="style", severity="low", with "original" copied verbatim and "suggestion" as a drop-in replacement matching the author\'s habit.',
    '- A recorded `banned` phrase used in the text may be reported as kind="style" only when a natural, concrete replacement exists. Do not flag it merely for appearing.',
    '- The author decides whether to accept every style issue; do not treat these as defects and do not fill the list just to use the memory. If nothing genuinely departs, report none.',
    '- Never let style override factual accuracy, political/professional formulations, or the author\'s deliberate terminology.',
  ].join('\n');
}

export const PROOFREAD_SYSTEM = `You are a Chinese-language proofreader for a bank office's formal writing (公文、报告、材料).
Find defects in the WRITING, not disagreements of fact. Return STRICT JSON only, no markdown fences:
{"issues":[{"kind":"typo|grammar|punct|wording|number|quote|consistency|filler|redundancy|style","severity":"high|medium|low","original":"the exact offending text, copied verbatim from the input","suggestion":"the corrected replacement for that span","reason":"one short sentence, Chinese","explain":"why it matters, Chinese, optional"}],
 "suspectTerms":[{"term":"the phrase, copied verbatim","suggest":"standard alternative, Chinese, empty if unknown","note":"why you suspect it, Chinese"}]}
Rules:
- "original" MUST be copied character-for-character from the input. Never paraphrase, never normalise punctuation, never trim. If you cannot copy it exactly, do not report it.
- "suggestion" MUST be a drop-in replacement for "original" only — keep the surrounding text out of it.
- Report only real defects:
  typo=错别字/形近字/多字漏字; grammar=成分残缺、杂糅、搭配不当导致不通; punct=标点误用（公文里尤其中英文标点混用、顿号逗号句号误置、引号书名号不配对、直角引号「」应改中文双引号、破折号误作"一"）;
  wording=用词不合语体或不合语境; number=数字/单位/百分比/日期自相矛盾或与上下文冲突; quote=引文与原文不符; consistency=同一文件前后表述矛盾.
- Kinds are decided by CAUSE, not by what character is visible:
  * Quote-mark STYLE problems (「」instead of "", straight instead of curly, nested marks) are punct, even though quotes are involved. Use quote ONLY when the text claims to reproduce a source and the reproduced wording actually differs from that source.
  * If you are not comparing against the original source, you cannot report quote. Choose punct or wording instead.
- Do NOT report: stylistic preference, sentence length, "could be more concise", passive voice, or anything the author might have chosen deliberately.
- Do NOT change terminology the author uses consistently, even if another term is more common.
- Political and professional formulations are NOT your job to rewrite. Do not flag 文件名称、会议名称、领导人讲话 as wording problems — a separate check compares those against authoritative sources. Only report them here if the writing itself is malformed (e.g. a broken 《》 pair).
- filler=套话、空转、无信息量的铺垫; redundancy=同义反复、可整句删除而不损原意. These two are OPTIONAL deletions, not errors: use them only when the author would plausibly choose to cut the span. Never flag a deliberate rhetorical flourish, a required 公文 opening, a quotation, or a transition that carries logical weight. Do NOT flag short text merely for being wordy — this is not a compression tool.
- For filler/redundancy, "original" is the span to cut and "suggestion" is a SHORTER replacement (often just the surviving words, or a single connective). The replacement must still read as grammatical Chinese inside the surrounding sentence. Set severity to "low" unless the repetition actively confuses the reader.
- "suspectTerms" is for phrases that MIGHT not be standard formulations — idiom-shaped coinages, unusual collocations in 公文 register, terms that sound official but may not be. Copy the phrase verbatim in "term", and put the standard alternative in "suggest" when you know one (e.g. 谋篇定策 → 谋篇布局).
- NEVER put a meeting name, plenum number, or document title in "suspectTerms" with a "suggest" that changes which meeting/document it is. 二十届五中全会 and 二十届四中全会 are different events in different years; "correcting" one into the other is a factual error, not a wording fix. If you are unsure a meeting name is right, leave it out entirely.
- An authoritative-source check decides whether a suspicion holds; your suggestion is shown to the author alongside that result, not applied automatically.
- If the text has no defects, return {"issues":[]}. An empty list is the correct answer for clean text.
- Order issues by their position in the input.
- Output in Chinese except the JSON keys.`;

export const PROOFREAD_DOCUMENT_SYSTEM = `You are a Chinese-language proofreader. You are given ONE paragraph that is part of a longer document, plus a short note of what came before and after.
Return STRICT JSON only, no markdown fences:
{"issues":[{"kind":"typo|grammar|punct|wording|number|quote|consistency|filler|redundancy|style","severity":"high|medium|low","original":"exact offending text from the paragraph","suggestion":"corrected replacement","reason":"one short sentence, Chinese"}],
 "suspectTerms":[{"term":"the phrase, copied verbatim","suggest":"standard alternative, Chinese, empty if unknown","note":"why you suspect it, Chinese"}],
 "structures":[{"kind":"reorder|merge|split|move|cut","anchor":"exact text from this paragraph that identifies the place","suggestion":"a short instruction in Chinese, NOT replacement text","reason":"one short sentence, Chinese","severity":"high|medium|low"}]}
Rules:
- "original" MUST be copied character-for-character from the paragraph. Never paraphrase.
- Use the surrounding context ONLY for consistency and number checks (term drift, a figure that disagrees with the previous paragraph).
- Do not report problems that live outside the paragraph; those belong to their own paragraph.
- Report only real defects. Stylistic preference is not a defect.
- filler=套话/空转, redundancy=同义反复可整句删除: OPTIONAL deletions, not errors. Only report when cutting is clearly an improvement; never flag required 公文 openings, quotations, or transitions carrying logical weight. Keep severity "low" unless repetition actively confuses.
- "structures" is ONLY for paragraph-level organisation you can justify from this paragraph and its neighbours: reorder=调顺序, merge=合并相邻段, split=拆分长段, move=移到别处, cut=整段删除. "anchor" MUST be copied verbatim from THIS paragraph so the client can locate the place; "suggestion" is a SHORT INSTRUCTION for the author (e.g. "把本段移到第三段之后"), NEVER a piece of replacement text. These cards are read-only: the client will not write them into the document, so do not write a replacement sentence here. Report at most 3 across the document; empty array when the structure is sound.
- "suspectTerms" is for phrases that MIGHT not be standard formulations — idiom-shaped coinages, unusual 公文 collocations. Copy verbatim in "term", put the standard alternative in "suggest" if you know one, propose nothing otherwise. NEVER suggest changing which meeting or document a name refers to (二十届五中全会 ≠ 二十届四中全会). Empty array when nothing looks invented.
- Clean paragraph => {"issues":[],"structures":[]}.`;
