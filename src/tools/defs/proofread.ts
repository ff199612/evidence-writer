// Proofreading tools: report defects in the writing and propose a replacement
// for each. Separate from verification in both directions — a typo is not a
// missing citation, and a well-sourced sentence can still be ungrammatical.
//
// The output is shaped as evidence cards so the pane has one rendering path.
// That reuse is deliberate but partial: a proofread "card" has no passage, no
// verdict and no strength, so it carries its defect kind in the verdict slot and
// its corrected span in the suggestion slot. See proofreadCards() below.

import { chatJson, checkModelConfig } from '../../model.js';
import type { ToolDefinition } from '../context.js';
import { proofreadDocumentSchema, proofreadSchema, type ProofreadKind } from '../schema.js';
import { PROOFREAD_DOCUMENT_SYSTEM, PROOFREAD_SYSTEM, assertQuota, modelMeta, recordModelUsage, styleAdvisoryBlock } from '../prompting.js';
import { checkFormulations } from '../formulation.js';

/** Human labels for the card header. Kept here so client and server agree. */
export const PROOFREAD_KIND_LABEL: Record<ProofreadKind, string> = {
  typo: '错别字',
  grammar: '语法',
  punct: '标点',
  wording: '用词',
  number: '数字不一致',
  quote: '引文不符',
  consistency: '前后矛盾',
  filler: '套话空转',
  redundancy: '冗余重复',
  style: '文风建议',
};

/**
 * Paragraph-level advice that the client must NOT write into the manuscript.
 *
 * An issue carries a verbatim span and a drop-in replacement, so applying it is
 * mechanical. A structure suggestion carries an instruction ("move this after
 * paragraph 3") — there is no span to replace, and guessing one would silently
 * destroy text. Keeping the two in separate arrays makes the read-only nature of
 * structural advice a property of the data model, not just of the current UI.
 */
export type StructureKind = 'reorder' | 'merge' | 'split' | 'move' | 'cut';

export const STRUCTURE_KIND_LABEL: Record<StructureKind, string> = {
  reorder: '调整顺序',
  merge: '合并段落',
  split: '拆分段落',
  move: '移动位置',
  cut: '建议删除',
};

export interface StructureSuggestion {
  kind: StructureKind;
  severity: 'high' | 'medium' | 'low';
  /** Verbatim text from the paragraph, used only to locate the place. */
  anchor: string;
  /** Short instruction for the author. Never a replacement text. */
  suggestion: string;
  reason: string;
  paragraph: number;
  /** Document offset of `anchor`, for display only. */
  offset: number;
}

interface RawIssue {
  kind?: string;
  severity?: string;
  original?: string;
  suggestion?: string;
  reason?: string;
  explain?: string;
}

export interface ProofIssue {
  kind: ProofreadKind;
  severity: 'high' | 'medium' | 'low';
  /** Verbatim offending span, as copied from the input. */
  original: string;
  /** Drop-in replacement for `original`. */
  suggestion: string;
  reason: string;
  /** Character offset of `original` within the scanned text, or -1 if not found. */
  offset: number;
  /** Paragraph index for whole-document runs; 0 for a single selection. */
  paragraph: number;
}

const KINDS = new Set(Object.keys(PROOFREAD_KIND_LABEL));

/** Count occurrences so a repeated phrase is located at successive offsets. */
function locate(text: string, needle: string, from: number): number {
  if (!needle) return -1;
  const found = text.indexOf(needle, from);
  if (found >= 0) return found;
  // The model occasionally normalises full-width punctuation or drops a space.
  // A fuzzy retry keeps such issues locatable instead of silently dropping them.
  const loose = (value: string) => value.replace(/[\s\u3000]+/g, '').replace(/[，,。.；;：:]/g, '');
  const target = loose(needle);
  if (!target) return -1;
  for (let i = from; i < text.length; i += 1) {
    const window = text.slice(i, i + target.length * 2 + 8);
    if (loose(window).startsWith(target)) return i;
  }
  return -1;
}

/**
 * Turn model output into issues anchored to the stored text.
 *
 * An issue whose `original` cannot be found is dropped and counted. Applying a
 * replacement at the wrong offset would silently corrupt the manuscript, so an
 * unlocatable suggestion is worse than no suggestion.
 */
/**
 * Re-file misfiled kinds.
 *
 * The model labels a defect by what it sees rather than by cause, so a
 * straight-vs-curly quote mark came back as `quote` ("引文不符") when it is a
 * punctuation problem: nothing was being compared against a source. The badge
 * then told the author that a quotation disagreed with its original, which is a
 * much graver claim than a wrong quote mark, and a false one.
 *
 * Detection is from the diff itself: when the only thing that changes between
 * original and suggestion is quote-mark characters, the defect is punct no matter
 * what the model called it.
 */
const QUOTE_CHARS = /[「」『』“”‘’"'《》〈〉]/g;

export function refileKinds(issues: ProofIssue[]): ProofIssue[] {
  return issues.map((issue) => {
    if (issue.kind !== 'quote') return issue;
    const bare = (value: string) => value.replace(QUOTE_CHARS, '');
    // Same text once the marks are removed => the marks were the whole problem.
    if (bare(issue.original) === bare(issue.suggestion)) {
      return { ...issue, kind: 'punct' };
    }
    return issue;
  });
}

export function normalizeIssues(raw: unknown, text: string, paragraph = 0): { issues: ProofIssue[]; dropped: number } {
  const list = Array.isArray((raw as { issues?: unknown })?.issues)
    ? ((raw as { issues: RawIssue[] }).issues)
    : [];
  const issues: ProofIssue[] = [];
  let dropped = 0;
  // Offsets of spans already claimed, so a phrase that occurs twice is assigned
  // to two different places. A single monotonic cursor was wrong: the model
  // returns its findings in whatever order it noticed them, and a later-in-text
  // issue claimed first made every earlier one unfindable.
  const claimed = new Set<number>();
  for (const item of list) {
    const kind = (item?.kind ?? '').trim() as ProofreadKind;
    const original = typeof item?.original === 'string' ? item.original : '';
    const suggestion = typeof item?.suggestion === 'string' ? item.suggestion : '';
    if (!KINDS.has(kind) || !original.trim() || !suggestion.trim()) { dropped += 1; continue; }
    // A "fix" identical to the original is not a fix.
    if (original === suggestion) { dropped += 1; continue; }
    let offset = locate(text, original, 0);
    // Walk forward past an already-claimed occurrence until a free one turns up.
    while (offset >= 0 && claimed.has(offset)) {
      const next = locate(text, original, offset + 1);
      if (next === offset) break;
      offset = next;
    }
    if (offset < 0 || claimed.has(offset)) { dropped += 1; continue; }
    claimed.add(offset);
    const severity = item.severity === 'high' || item.severity === 'medium' || item.severity === 'low'
      ? item.severity
      : 'medium';
    issues.push({
      kind,
      severity,
      original,
      suggestion,
      reason: (item.reason || item.explain || '').trim(),
      offset,
      paragraph,
    });
  }
  issues.sort((a, b) => a.offset - b.offset);
  return { issues, dropped };
}

/** Cap on structural advice per document. More cards than this bury the defects. */
const MAX_STRUCTURES = 3;

/**
 * Normalise paragraph-level structural advice.
 *
 * Two guards matter here. First, the anchor must exist verbatim in the
 * paragraph — otherwise the card points at no place in the manuscript and the
 * author cannot act on it. Second, the "suggestion" is an instruction, never a
 * replacement: nothing from this array may reach a write API. The client has no
 * apply button for these cards, and this function drops anything that looks
 * like it came from the issue channel (no `original`, no replacement pair).
 */
export function normalizeStructures(
  raw: unknown,
  text: string,
  paragraph: number,
  paragraphOffset = 0,
): StructureSuggestion[] {
  const list = Array.isArray((raw as { structures?: unknown })?.structures)
    ? (raw as { structures?: Array<Record<string, unknown>> }).structures ?? []
    : [];
  const kinds = new Set<StructureKind>(['reorder', 'merge', 'split', 'move', 'cut']);
  const out: StructureSuggestion[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const kind = (item?.kind ?? '').toString().trim() as StructureKind;
    const anchor = typeof item?.anchor === 'string' ? item.anchor.trim() : '';
    const suggestion = typeof item?.suggestion === 'string' ? item.suggestion.trim() : '';
    if (!kinds.has(kind) || !anchor || !suggestion) continue;
    const offset = text.indexOf(anchor);
    if (offset < 0) continue;
    // Dedupe by anchor+kind: several paragraphs often describe the same move.
    const key = `${kind}:${anchor}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const severity = item?.severity === 'high' || item?.severity === 'medium' || item?.severity === 'low'
      ? item.severity : 'medium';
    out.push({
      kind,
      severity,
      anchor,
      suggestion,
      reason: typeof item?.reason === 'string' ? item.reason.trim() : '',
      paragraph,
      offset: paragraphOffset + offset,
    });
  }
  return out.sort((a, b) => a.offset - b.offset).slice(0, MAX_STRUCTURES);
}

/**
 * Split a document into paragraph-sized units, keeping each paragraph's own
 * offset so a reported issue maps back to the document, not to the slice.
 */
export function splitParagraphs(text: string, max: number): Array<{ text: string; offset: number }> {
  const out: Array<{ text: string; offset: number }> = [];
  const re = /[^\n]+(?:\n(?!\n)[^\n]+)*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const value = m[0];
    if (!value.trim()) continue;
    out.push({ text: value, offset: m.index });
    if (out.length >= max) break;
  }
  // A document without blank lines is one long paragraph; fall back to sentence
  // groups so a single call does not have to hold the whole body.
  if (out.length === 0) {
    const sentences = text.split(/(?<=[。！？\n])/u).filter((s) => s.trim());
    let acc = '';
    let start = 0;
    for (const sentence of sentences) {
      if (!acc) start = text.indexOf(sentence, start);
      acc += sentence;
      if (acc.length >= 500) { out.push({ text: acc, offset: start }); acc = ''; }
    }
    if (acc.trim()) out.push({ text: acc, offset: start });
  }
  return out.slice(0, max);
}

export const proofreadTextTool: ToolDefinition = {
  name: 'proofread_text',
  description: 'Proofread a passage for defects in the writing itself — typos, grammar, punctuation, wording, and internal inconsistencies in numbers or quoted text. Returns each defect with the exact offending span and a drop-in replacement. Does not verify facts; use verify_claim for that.',
  schema: proofreadSchema,
  handler: async (args, ctx) => {
    const parsed = proofreadSchema.parse(args);
    const modelStatus = checkModelConfig(ctx.config);
    if (!modelStatus.available) return { ok: false, error: modelStatus.message };
    assertQuota(ctx, 'proofread_text');

    const userContent = [
      `TEXT TO PROOFREAD:\n${parsed.text}`,
      parsed.contextBefore ? `PRECEDING CONTEXT (read-only, do not proofread):\n${parsed.contextBefore}` : '',
      parsed.contextAfter ? `FOLLOWING CONTEXT (read-only, do not proofread):\n${parsed.contextAfter}` : '',
      parsed.kinds?.length ? `RESTRICT TO THESE KINDS ONLY: ${parsed.kinds.join(', ')}` : '',
    ].filter(Boolean).join('\n\n');

    const { data, result } = await chatJson<{ issues?: RawIssue[]; suspectTerms?: Array<{ term?: string; suggest?: string }> }>(ctx.config, [
      { role: 'system', content: PROOFREAD_SYSTEM + styleAdvisoryBlock(ctx.styleBrief) },
      { role: 'user', content: userContent },
    ], { temperature: 0.1 });
    recordModelUsage(ctx, 'proofread_text', result, parsed.draftId);

    const normalized = normalizeIssues(data, parsed.text);
    // Re-file before the kind filter, so an issue the model called `quote` but
    // which is really punct still survives a punct-only run.
    const issues = refileKinds(normalized.issues);
    const dropped = normalized.dropped;
    const filtered = parsed.kinds?.length ? issues.filter((i) => parsed.kinds!.includes(i.kind)) : issues;

    // Formulation check runs alongside, on the same text, and is not a kind of
    // proofreading defect: it answers "does an authoritative source write it
    // this way?" rather than "is this sentence well formed?". Results come back
    // separately so the client can render them with their sources.
    const suspects = (data.suspectTerms ?? [])
      .map((item) => ({
        term: typeof item?.term === 'string' ? item.term : '',
        ...(typeof item?.suggest === 'string' ? { suggest: item.suggest } : {}),
      }))
      .filter((item) => item.term.trim().length >= 2);
    const formulation = await checkFormulations(parsed.text, ctx, {
      ...(parsed.includeWeb !== undefined ? { includeWeb: parsed.includeWeb } : {}),
      suspectTerms: suspects,
    });

    return {
      ok: true,
      issues: filtered,
      formulations: formulation.findings,
      formulationsChecked: formulation.checked,
      ...(formulation.skipped ? { formulationNote: formulation.skipped } : {}),
      dropped,
      scanned: parsed.text.length,
      model: modelMeta(result),
    };
  },
};

export const proofreadDocumentTool: ToolDefinition = {
  name: 'proofread_document',
  description: 'Proofread a whole document paragraph by paragraph, reporting defects with their exact span and a replacement. Each issue carries the paragraph index and a document offset. Does not verify facts.',
  schema: proofreadDocumentSchema,
  handler: async (args, ctx) => {
    const parsed = proofreadDocumentSchema.parse(args);
    const modelStatus = checkModelConfig(ctx.config);
    if (!modelStatus.available) return { ok: false, error: modelStatus.message };

    const paragraphs = splitParagraphs(parsed.text, parsed.maxParagraphs);
    if (!paragraphs.length) return { ok: true, issues: [], structures: [], paragraphs: 0, dropped: 0 };

    const results = await Promise.all(paragraphs.map(async (para, index) => {
      const before = index > 0 ? paragraphs[index - 1].text.slice(-300) : '';
      const after = index + 1 < paragraphs.length ? paragraphs[index + 1].text.slice(0, 300) : '';
      try {
        assertQuota(ctx, 'proofread_text');
        const { data, result } = await chatJson<{
          issues?: RawIssue[];
          suspectTerms?: Array<{ term?: string; suggest?: string }>;
          structures?: Array<Record<string, unknown>>;
        }>(ctx.config, [
          { role: 'system', content: PROOFREAD_DOCUMENT_SYSTEM + styleAdvisoryBlock(ctx.styleBrief) },
          { role: 'user', content: [
            `PARAGRAPH (index ${index + 1} of ${paragraphs.length}):\n${para.text}`,
            before ? `PREVIOUS PARAGRAPH (context only):\n${before}` : '',
            after ? `NEXT PARAGRAPH (context only):\n${after}` : '',
            parsed.kinds?.length ? `RESTRICT TO THESE KINDS ONLY: ${parsed.kinds.join(', ')}` : '',
          ].filter(Boolean).join('\n\n') },
        ], { temperature: 0.1 });
        recordModelUsage(ctx, 'proofread_text', result, parsed.draftId);
        const normalized = normalizeIssues(data, para.text, index + 1);
        const issues = refileKinds(normalized.issues);
        const dropped = normalized.dropped;
        const suspects = (data.suspectTerms ?? [])
          .map((item) => ({
            term: typeof item?.term === 'string' ? item.term : '',
            ...(typeof item?.suggest === 'string' ? { suggest: item.suggest } : {}),
          }))
          .filter((item) => item.term.trim().length >= 2);
        // Structural advice is parsed from every paragraph; the per-document cap
        // is applied after all paragraphs are collected so one chatty paragraph
        // cannot crowd out advice from the rest of the file.
        const structures = normalizeStructures(data, para.text, index + 1, para.offset);
        // Re-anchor to the document, not the slice.
        return {
          issues: issues.map((issue) => ({ ...issue, offset: issue.offset + para.offset })),
          dropped,
          suspects,
          structures,
        };
      } catch {
        return {
          issues: [] as ProofIssue[], dropped: 0, suspects: [] as Array<{ term: string; suggest?: string }>,
          structures: [] as StructureSuggestion[],
        };
      }
    }));

    const issues = results
      .flatMap((r) => r.issues)
      .filter((issue) => !parsed.kinds?.length || parsed.kinds.includes(issue.kind))
      .sort((a, b) => a.offset - b.offset);

    const structures = results
      .flatMap((r) => r.structures)
      .sort((a, b) => a.offset - b.offset)
      .slice(0, MAX_STRUCTURES);

    // Formulation check runs once over the whole body, not per paragraph: a
    // document title or a leader's assertion can wrap a line break, and a
    // per-paragraph pass would cut it in half. Suspect terms were collected per
    // paragraph; they are checked here, against the full text.
    //
    // Dedupe by term text, keeping the first proposed alternative: two paragraphs
    // can flag the same coinage, and checking it twice would double the searches
    // for one answer.
    const suspectMap = new Map<string, { term: string; suggest?: string }>();
    for (const item of results.flatMap((r) => r.suspects)) {
      const key = item.term.trim();
      if (!key || suspectMap.has(key)) continue;
      suspectMap.set(key, item);
    }
    const formulation = await checkFormulations(parsed.text, ctx, {
      ...(parsed.includeWeb !== undefined ? { includeWeb: parsed.includeWeb } : {}),
      suspectTerms: [...suspectMap.values()],
    });

    return {
      ok: true,
      issues,
      structures,
      formulations: formulation.findings,
      formulationsChecked: formulation.checked,
      ...(formulation.skipped ? { formulationNote: formulation.skipped } : {}),
      paragraphs: paragraphs.length,
      dropped: results.reduce((sum, r) => sum + r.dropped, 0),
      scanned: parsed.text.length,
    };
  },
};
