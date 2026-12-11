// Zod schemas for every tool, the shared tier vocabulary, and the evidence-scope shape.
// Schemas live apart from handlers so a tool signature can be read without its body.

import { z } from 'zod';

export const listLibrariesSchema = z.object({});

export const createLibrarySchema = z.object({
  name: z.string().min(1).max(200).describe('Unique library name'),
  description: z.string().default(''),
  scope: z.enum(['project', 'general', 'mcp']).default('general')
    .describe('project = one draft only, general = shared across drafts'),
  draftId: z.number().int().positive().optional()
    .describe('Required when scope is project: the draft this library belongs to'),
});

/**
 * Shared tier filter. Priority when collecting evidence:
 * project > general > external MCP (live) > web (live, opt-in). SAG is an independent local tier.
 */

/**
 * Shared tier filter. Priority when collecting evidence:
 * project > general > external MCP (live) > web (live, opt-in). SAG is an independent local tier.
 */
export const TIER_VALUES = ['project', 'general', 'mcp', 'sag', 'web'] as const;
/** Below this length an OCR page is a preview, not a citable evidence source. */

/** Below this length an OCR page is a preview, not a citable evidence source. */
export const MIN_RELIABLE_OCR_CHARS = 200;

export const evidenceScopeShape = {
  tiers: z.array(z.enum(TIER_VALUES)).max(5).optional()
    .describe('Evidence tiers to search/verify, in priority order: project > general > mcp > web. SAG is a separate local tier.'),
  libraryIds: z.array(z.number().int().positive()).max(50).optional()
    .describe('Exact local library IDs to search; takes precedence over tiers'),
  includeSag: z.boolean().optional().describe('Include SAG tier when tiers is not supplied'),
  includeWeb: z.boolean().optional().describe('Allow the lowest-priority live web search when higher tiers are insufficient'),
};

export const searchTieredSchema = z.object({
  query: z.string().min(1).max(2000).describe('Natural-language query or keywords'),
  draftId: z.number().int().positive().optional()
    .describe('Scope project tier to this draft; project tier is empty when omitted'),
  limit: z.number().int().min(1).max(20).default(8),
  includeSag: z.boolean().default(true),
  tiers: z.array(z.enum(TIER_VALUES)).max(5).optional()
    .describe('Return only these tiers; MCP and web are external and need human review'),
  includeWeb: z.boolean().optional().describe('Allow live web search when local/MCP evidence is insufficient'),
});

export const searchEvidenceSchema = z.object({
  query: z.string().min(1).max(2000).describe('Natural-language query or keywords'),
  limit: z.number().int().min(1).max(100).default(10),
  source: z.enum(['local', 'sag', 'both']).default('both')
    .describe('Which evidence source to search'),
  libraryId: z.number().int().positive().optional(),
});

export const readPassageSchema = z.object({
  passageId: z.number().int().positive().describe('ID returned by search_evidence'),
  contextChars: z.number().int().min(0).max(4000).default(800),
});

export const importTextSchema = z.object({
  libraryId: z.number().int().positive(),
  title: z.string().min(1),
  text: z.string().min(1),
  sourcePath: z.string().min(1).describe('Original file path for citation'),
  chunkSize: z.number().int().min(200).max(8000).default(500),
});

export const importPdfSchema = z.object({
  libraryId: z.number().int().positive(),
  path: z.string().min(1).describe('Absolute path to the PDF file'),
  title: z.string().optional().describe('Override title (default: filename)'),
  targetChunkSize: z.number().int().min(400).max(6000).default(1600),
  ocrPages: z.string().max(200).optional()
    .describe('Optional 1-based page range to OCR, e.g. "1-5,9". Required when the PDF text layer is unreadable.'),
  ocrLanguage: z.enum(['chi_sim', 'chi_tra', 'eng']).optional()
    .describe('OCR language for the selected pages; auto-detected from the document when omitted.'),
  allowUnreadable: z.boolean().default(false)
    .describe('Override the garbage-text guard. Off by default: unreadable text is never silently indexed.'),
});

export const verifyClaimSchema = z.object({
  ...evidenceScopeShape,
  claim: z.string().min(1).max(30_000).describe('The claim to verify against evidence; only the selected text is checked, never the whole draft automatically'),
  query: z.string().min(1).max(2000).optional().describe('Search query used when passageIds are not supplied'),
  passageIds: z.array(z.number().int().positive()).max(12).optional()
    .describe('Explicit passage IDs from search_evidence; takes precedence over query'),
  limit: z.number().int().min(1).max(12).default(6).describe('How many passages to retrieve when querying'),
  draftId: z.number().int().positive().optional().describe('Attach generated evidence cards to an existing draft'),
});

export const draftWithEvidenceSchema = z.object({
  topic: z.string().min(1).max(4000).describe('What to write about'),
  instruction: z.string().max(4000).optional().describe('Style/length/audience guidance, e.g. "公文风格，300字"'),
  query: z.string().min(1).max(2000).optional().describe('Search query (default: topic)'),
  passageIds: z.array(z.number().int().positive()).max(12).optional()
    .describe('Explicit passage IDs from search_evidence'),
  limit: z.number().int().min(1).max(12).default(8),
  draftId: z.number().int().positive().optional().describe('Update an existing draft instead of creating one'),
  title: z.string().max(200).optional(),
  temperature: z.number().min(0).max(1).default(0.2),
});

export const verifyDocumentSchema = z.object({
  ...evidenceScopeShape,
  text: z.string().min(1).max(200_000).describe('Full manuscript text; blank-line separated paragraphs are verified individually'),
  maxParagraphs: z.number().int().min(1).max(40).default(20),
  passageIds: z.array(z.number().int().positive()).max(12).optional()
    .describe('Optional shared evidence set; when omitted each paragraph retrieves its own passages'),
  draftId: z.number().int().positive().optional().describe('Attach all generated evidence cards to this draft'),
});

export const detectConflictsSchema = z.object({
  draftId: z.number().int().positive().optional().describe('Scope to one draft; omit to scan all cards'),
  includeResolved: z.boolean().default(false).describe('Include conflicts that already have a manual decision'),
});

export const resolveConflictSchema = z.object({
  draftId: z.number().int().positive().describe('Draft that owns the conflicting evidence cards'),
  key: z.string().min(1).describe('Conflict group key returned by detect_conflicts'),
  action: z.enum(['accept_support', 'accept_contradict', 'accept_qualify', 'keep_both', 'dismiss'])
    .describe('Manual ruling; accepted/superseded/reviewed status is written back to evidence cards'),
  note: z.string().max(2000).default('').describe('Optional rationale kept with the decision'),
});

export const reopenConflictSchema = z.object({
  draftId: z.number().int().positive(),
  key: z.string().min(1).describe('Conflict group key to reopen'),
});

export const checkCitationsSchema = z.object({
  draftId: z.number().int().positive().optional().describe('Scope to one draft; omit to check all cards'),
});

export const suggestEvidenceSchema = z.object({
  ...evidenceScopeShape,
  text: z.string().min(1).max(30_000).describe('Current manuscript context used to recall relevant passages'),
  maxKeywords: z.number().int().min(1).max(12).default(8),
  limit: z.number().int().min(1).max(20).default(12),
  source: z.enum(['local', 'sag', 'both']).default('both'),
  draftId: z.number().int().positive().optional().describe('Include this draft\'s project library in recall'),
});

export const askWithContextSchema = z.object({
  question: z.string().min(1).max(4000).describe('Question about the current draft'),
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().min(1).max(12_000),
  })).max(20).optional().describe('Optional prior turns for a continuing conversation'),
  query: z.string().min(1).max(2000).optional(),
  selectionText: z.string().max(30_000).optional().describe('Text selected in the editor; context only, never citable as evidence'),
  passageIds: z.array(z.number().int().positive()).max(12).optional(),
  limit: z.number().int().min(1).max(12).default(6),
  draftId: z.number().int().positive().optional(),
  tiers: z.array(z.enum(['project', 'general', 'mcp', 'sag', 'web'])).optional(),
  includeWeb: z.boolean().optional().describe('Allow live web lookup when local evidence is insufficient'),
});

export const polishWithEvidenceSchema = z.object({
  text: z.string().min(1).max(30_000).describe('Paragraph to polish; the original is never overwritten automatically'),
  instruction: z.string().max(2000).optional().describe('Tone, discourse function, or claim-calibration guidance'),
  query: z.string().min(1).max(2000).optional(),
  passageIds: z.array(z.number().int().positive()).max(12).optional(),
  limit: z.number().int().min(1).max(12).default(8),
  draftId: z.number().int().positive().optional(),
});

export const autocompleteSchema = z.object({
  prefix: z.string().min(1).max(30_000).describe('Text immediately before the caret'),
  suffix: z.string().max(30_000).optional().describe('Text immediately after the caret, if any'),
  query: z.string().min(1).max(2000).optional(),
  passageIds: z.array(z.number().int().positive()).max(12).optional(),
  limit: z.number().int().min(1).max(12).default(6),
  maxTokens: z.number().int().min(32).max(400).default(180),
});

export const continueWritingSchema = z.object({
  contextBefore: z.string().min(1).max(30_000),
  contextAfter: z.string().max(30_000).optional(),
  instruction: z.string().max(2000).optional(),
  query: z.string().min(1).max(2000).optional(),
  passageIds: z.array(z.number().int().positive()).max(12).optional(),
  limit: z.number().int().min(1).max(12).default(8),
  draftId: z.number().int().positive().optional(),
  maxTokens: z.number().int().min(80).max(1200).default(600),
});

/**
 * Human-AI co-writing. The selection is the ONLY writable region; contextBefore/contextAfter
 * are read-only. The client re-reads the live editor state at submit time so manual edits made
 * after the last AI action are always visible ("人机同区，修改实时同步").
 */

/**
 * Human-AI co-writing. The selection is the ONLY writable region; contextBefore/contextAfter
 * are read-only. The client re-reads the live editor state at submit time so manual edits made
 * after the last AI action are always visible ("人机同区，修改实时同步").
 */
export const cowriteSchema = z.object({
  ...evidenceScopeShape,
  instruction: z.string().min(1).max(2000)
    .describe('Natural-language instruction from the human author, e.g. 压缩成一句 / 补一段证据支撑 / 改成公文语体'),
  selection: z.string().max(30_000).default('')
    .describe('Currently selected manuscript text. When empty the whole document is context only.'),
  contextBefore: z.string().max(30_000).default('').describe('Read-only text before the selection'),
  contextAfter: z.string().max(30_000).default('').describe('Read-only text after the selection'),
  mode: z.enum(['replace', 'insert_after', 'insert_before', 'append']).default('replace')
    .describe('replace only applies when a selection exists; append writes at document end'),
  passageIds: z.array(z.number().int().positive()).max(12).optional(),
  query: z.string().min(1).max(2000).optional()
    .describe('Override the evidence retrieval query; defaults to the selection or instruction'),
  limit: z.number().int().min(1).max(12).default(6),
  draftId: z.number().int().positive().optional(),
  maxTokens: z.number().int().min(64).max(1200).default(500),
});

export const listCowriteLogSchema = z.object({
  draftId: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

export const parseReferencesSchema = z.object({
  text: z.string().min(1).max(200_000).describe('Manuscript text containing a References / Bibliography / Works Cited block'),
  query: z.string().max(200).optional().describe('Optional @-picker filter over key, label, authors, year and raw text'),
  resolveDoi: z.boolean().default(false)
    .describe('Opt-in only: resolve DOI metadata via Crossref. Requires web tier enabled; never happens by default.'),
});

export const getUsageSchema = z.object({
  since: z.string().optional().describe('SQLite datetime lower bound; defaults to the current UTC month start'),
});

export const exportVerificationBundleSchema = z.object({
  passageIds: z.array(z.number().int().positive()).min(1).max(12)
    .describe('Passage IDs whose original text will be embedded in the bundle'),
  claim: z.string().max(4000).optional().describe('Claim being verified'),
  draftId: z.number().int().positive().optional()
    .describe('Include this draft\'s evidence cards as unverified historical records'),
});

export const importVerificationBundleSchema = z.object({
  bundle: z.string().min(1).max(2_000_000).describe('JSON string produced by export_verification_bundle'),
  targetLibraryId: z.number().int().positive().optional()
    .describe('General library to rebuild source passages in; a dedicated library is created when omitted'),
  draftId: z.number().int().positive().optional().describe('Attach re-verified cards to this draft'),
});

export const auditLibrarySchema = z.object({
  libraryId: z.number().int().positive().optional().describe('Limit the passage scan to one library'),
  draftId: z.number().int().positive().optional().describe('Limit the card scan to one draft'),
  duplicateThreshold: z.number().min(0.5).max(1).default(0.85)
    .describe('CJK bigram Jaccard threshold for near-duplicate passages'),
});

/**
 * Strip Markdown markers from passage text while keeping source offsets intact.
 * Inline markers are removed too: a model quoting the rendered text must not be
 * rejected just because the stored passage still carries `**` or backticks.
 * Callers keep the ORIGINAL slice length separately, so offsets stay aligned.
 */

export type EvidenceTier = typeof TIER_VALUES[number];

export interface EvidenceScopeInput {
  passageIds?: number[];
  query?: string;
  limit: number;
  draftId?: number;
  tiers?: EvidenceTier[];
  libraryIds?: number[];
  includeSag?: boolean;
  includeWeb?: boolean;
  source?: 'local' | 'sag' | 'both';
  /** Enable LLM query rewriting + semantic vector recall (verify_claim only). */
  enhanceRetrieval?: boolean;
}

/**
 * Proofreading: what is wrong with the writing, not whether it is true.
 *
 * Deliberately separate from verify_claim. Verification asks "does a source
 * support this?", which needs retrieval and can come back empty; proofreading
 * asks "is this sentence well formed and internally consistent?", which needs
 * only the text. Merging them would make a typo look like a missing citation.
 */
export const PROOFREAD_KINDS = [
  'typo',        // 错别字 / 形近字 / 多字漏字
  'grammar',     // 语法、句子成分残缺或杂糅
  'punct',       // 标点误用
  'wording',     // 用词不当、搭配不当、语体不合
  'number',      // 数字、单位、百分比、日期与上下文不一致
  'quote',       // 引文与原文不符
  'consistency', // 同文内前后表述矛盾
  'filler',      // 套话、空转、无信息量的过渡（建议删，非缺陷）
  'redundancy',  // 同义反复、可整句删去而不损内容（建议删，非缺陷）
  'style',       // 与此文稿类型的作者文风不符（建议，非缺陷；来自风格记忆）
] as const;

export type ProofreadKind = typeof PROOFREAD_KINDS[number];

export const proofreadSchema = z.object({
  text: z.string().min(1).max(30_000)
    .describe('Text to proofread (the selection, or one paragraph)'),
  contextBefore: z.string().max(8_000).default('').describe('Read-only preceding text, for consistency checks'),
  contextAfter: z.string().max(8_000).default('').describe('Read-only following text, for consistency checks'),
  kinds: z.array(z.enum(PROOFREAD_KINDS)).max(10).optional()
    .describe('Restrict which classes of problem to report; omit for all'),
  // Same name and meaning as verify_claim's switch, so one setting governs both:
  // whether authoritative web sources may be consulted at all.
  includeWeb: z.boolean().optional()
    .describe('Check 文件名称/会议名称/领导人论断 against authoritative web sources (official/regulator only)'),
  draftId: z.number().int().positive().optional(),
});

/** Whole-document proofread: splits paragraphs and reports per-paragraph issues. */
export const proofreadDocumentSchema = z.object({
  text: z.string().min(1).max(200_000),
  kinds: z.array(z.enum(PROOFREAD_KINDS)).max(10).optional(),
  maxParagraphs: z.number().int().min(1).max(80).default(40),
  includeWeb: z.boolean().optional(),
  draftId: z.number().int().positive().optional(),
});
