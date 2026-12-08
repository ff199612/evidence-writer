import { z } from 'zod';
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
import type { Verdict, EvidenceCard, ConflictAction, ReviewStatus, EpistemicStatus } from '../db.js';
import { EXTERNAL_ID_BASE, SAG_ID_BASE } from '../db.js';
import { chatJson, checkModelConfig, type ChatResult } from '../model.js';
import { defaultWebSearchConfig, searchWeb, type WebSearchConfig } from '../web-search.js';
import { DEFAULT_TIER_ORDER, type EvidenceTier as OrderedTier } from '../retrieval.js';
import { rewriteQueries, isComplexQuery } from '../query-rewrite.js';
import { semanticSearch } from '../embedding.js';
import { reciprocalRankFusion, type RankedList } from '../fusion.js';
import { rerankCandidates } from '../rerank.js';
import { backfillDocumentContent } from '../document-text.js';

/** Tests and older callers may construct AppConfig without the optional web tier. */
function webConfig(ctx: ToolContext): WebSearchConfig {
  return ctx.config.web ?? defaultWebSearchConfig();
}
import {
  validateCitations,
  claimQuoteAlignment,
  validateParagraphs,
  renderDraft,
  detectConflicts,
  extractKeywords,
  expandKeywords,
  extractProperNouns,
  splitClaimClauses,
  bridgeTerms,
  parseBibliography,
  buildCardSuggestion,
  type EvidencePointer,
  type ValidatedCitation,
} from '../evidence.js';
import type { AppConfig } from '../config.js';
import { queryMcpSource } from '../mcp-bridge.js';

function parseJsonArray(raw: string): string[] {
  try { const value = JSON.parse(raw || '[]') as unknown; return Array.isArray(value) ? value.map(String) : []; }
  catch { return []; }
}

function parseJsonObject(raw: string): Record<string, string> {
  try { const value = JSON.parse(raw || '{}') as unknown; return value && typeof value === 'object' ? value as Record<string, string> : {}; }
  catch { return {}; }
}

function localHit(
  row: { library_scope: string; library_id: number; library_name: string; library_derived?: number },
  source: 'local',
) {
  const derived = Boolean(row.library_derived);
  return {
    ...row,
    source,
    tier: derived ? 'derived' : row.library_scope === 'project' ? 'project' : 'general',
    derived,
    independent: !derived,
    tierLabel: derived ? '派生／不可独立佐证' : undefined,
  };
}

export interface ToolContext {
  store: Store;
  config: AppConfig;
}

export interface ToolDefinition {
  name: string;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

const listLibrariesSchema = z.object({});

const createLibrarySchema = z.object({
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
const TIER_VALUES = ['project', 'general', 'mcp', 'sag', 'web'] as const;
/** Below this length an OCR page is a preview, not a citable evidence source. */
const MIN_RELIABLE_OCR_CHARS = 200;
const evidenceScopeShape = {
  tiers: z.array(z.enum(TIER_VALUES)).max(5).optional()
    .describe('Evidence tiers to search/verify, in priority order: project > general > mcp > web. SAG is a separate local tier.'),
  libraryIds: z.array(z.number().int().positive()).max(50).optional()
    .describe('Exact local library IDs to search; takes precedence over tiers'),
  includeSag: z.boolean().optional().describe('Include SAG tier when tiers is not supplied'),
  includeWeb: z.boolean().optional().describe('Allow the lowest-priority live web search when higher tiers are insufficient'),
};

const searchTieredSchema = z.object({
  query: z.string().min(1).max(2000).describe('Natural-language query or keywords'),
  draftId: z.number().int().positive().optional()
    .describe('Scope project tier to this draft; project tier is empty when omitted'),
  limit: z.number().int().min(1).max(20).default(8),
  includeSag: z.boolean().default(true),
  tiers: z.array(z.enum(TIER_VALUES)).max(5).optional()
    .describe('Return only these tiers; MCP and web are external and need human review'),
  includeWeb: z.boolean().optional().describe('Allow live web search when local/MCP evidence is insufficient'),
});

const searchEvidenceSchema = z.object({
  query: z.string().min(1).max(2000).describe('Natural-language query or keywords'),
  limit: z.number().int().min(1).max(100).default(10),
  source: z.enum(['local', 'sag', 'both']).default('both')
    .describe('Which evidence source to search'),
  libraryId: z.number().int().positive().optional(),
});

const readPassageSchema = z.object({
  passageId: z.number().int().positive().describe('ID returned by search_evidence'),
  contextChars: z.number().int().min(0).max(4000).default(800),
});

const importTextSchema = z.object({
  libraryId: z.number().int().positive(),
  title: z.string().min(1),
  text: z.string().min(1),
  sourcePath: z.string().min(1).describe('Original file path for citation'),
  chunkSize: z.number().int().min(200).max(8000).default(500),
});

const importPdfSchema = z.object({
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

const verifyClaimSchema = z.object({
  ...evidenceScopeShape,
  claim: z.string().min(1).max(30_000).describe('The claim to verify against evidence; only the selected text is checked, never the whole draft automatically'),
  query: z.string().min(1).max(2000).optional().describe('Search query used when passageIds are not supplied'),
  passageIds: z.array(z.number().int().positive()).max(12).optional()
    .describe('Explicit passage IDs from search_evidence; takes precedence over query'),
  limit: z.number().int().min(1).max(12).default(6).describe('How many passages to retrieve when querying'),
  draftId: z.number().int().positive().optional().describe('Attach generated evidence cards to an existing draft'),
});

const draftWithEvidenceSchema = z.object({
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

const verifyDocumentSchema = z.object({
  ...evidenceScopeShape,
  text: z.string().min(1).max(200_000).describe('Full manuscript text; blank-line separated paragraphs are verified individually'),
  maxParagraphs: z.number().int().min(1).max(40).default(20),
  passageIds: z.array(z.number().int().positive()).max(12).optional()
    .describe('Optional shared evidence set; when omitted each paragraph retrieves its own passages'),
  draftId: z.number().int().positive().optional().describe('Attach all generated evidence cards to this draft'),
});

const detectConflictsSchema = z.object({
  draftId: z.number().int().positive().optional().describe('Scope to one draft; omit to scan all cards'),
  includeResolved: z.boolean().default(false).describe('Include conflicts that already have a manual decision'),
});

const resolveConflictSchema = z.object({
  draftId: z.number().int().positive().describe('Draft that owns the conflicting evidence cards'),
  key: z.string().min(1).describe('Conflict group key returned by detect_conflicts'),
  action: z.enum(['accept_support', 'accept_contradict', 'accept_qualify', 'keep_both', 'dismiss'])
    .describe('Manual ruling; accepted/superseded/reviewed status is written back to evidence cards'),
  note: z.string().max(2000).default('').describe('Optional rationale kept with the decision'),
});

const reopenConflictSchema = z.object({
  draftId: z.number().int().positive(),
  key: z.string().min(1).describe('Conflict group key to reopen'),
});

const checkCitationsSchema = z.object({
  draftId: z.number().int().positive().optional().describe('Scope to one draft; omit to check all cards'),
});

const suggestEvidenceSchema = z.object({
  ...evidenceScopeShape,
  text: z.string().min(1).max(30_000).describe('Current manuscript context used to recall relevant passages'),
  maxKeywords: z.number().int().min(1).max(12).default(8),
  limit: z.number().int().min(1).max(20).default(12),
  source: z.enum(['local', 'sag', 'both']).default('both'),
  draftId: z.number().int().positive().optional().describe('Include this draft\'s project library in recall'),
});

const askWithContextSchema = z.object({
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

const polishWithEvidenceSchema = z.object({
  text: z.string().min(1).max(30_000).describe('Paragraph to polish; the original is never overwritten automatically'),
  instruction: z.string().max(2000).optional().describe('Tone, discourse function, or claim-calibration guidance'),
  query: z.string().min(1).max(2000).optional(),
  passageIds: z.array(z.number().int().positive()).max(12).optional(),
  limit: z.number().int().min(1).max(12).default(8),
  draftId: z.number().int().positive().optional(),
});

const autocompleteSchema = z.object({
  prefix: z.string().min(1).max(30_000).describe('Text immediately before the caret'),
  suffix: z.string().max(30_000).optional().describe('Text immediately after the caret, if any'),
  query: z.string().min(1).max(2000).optional(),
  passageIds: z.array(z.number().int().positive()).max(12).optional(),
  limit: z.number().int().min(1).max(12).default(6),
  maxTokens: z.number().int().min(32).max(400).default(180),
});

const continueWritingSchema = z.object({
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
const cowriteSchema = z.object({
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

const listCowriteLogSchema = z.object({
  draftId: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

const parseReferencesSchema = z.object({
  text: z.string().min(1).max(200_000).describe('Manuscript text containing a References / Bibliography / Works Cited block'),
  query: z.string().max(200).optional().describe('Optional @-picker filter over key, label, authors, year and raw text'),
  resolveDoi: z.boolean().default(false)
    .describe('Opt-in only: resolve DOI metadata via Crossref. Requires web tier enabled; never happens by default.'),
});

const getUsageSchema = z.object({
  since: z.string().optional().describe('SQLite datetime lower bound; defaults to the current UTC month start'),
});

const exportVerificationBundleSchema = z.object({
  passageIds: z.array(z.number().int().positive()).min(1).max(12)
    .describe('Passage IDs whose original text will be embedded in the bundle'),
  claim: z.string().max(4000).optional().describe('Claim being verified'),
  draftId: z.number().int().positive().optional()
    .describe('Include this draft\'s evidence cards as unverified historical records'),
});

const importVerificationBundleSchema = z.object({
  bundle: z.string().min(1).max(2_000_000).describe('JSON string produced by export_verification_bundle'),
  targetLibraryId: z.number().int().positive().optional()
    .describe('General library to rebuild source passages in; a dedicated library is created when omitted'),
  draftId: z.number().int().positive().optional().describe('Attach re-verified cards to this draft'),
});

const auditLibrarySchema = z.object({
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
function cleanChunkText(text: string): string {
  return text.split('\n')
    .map((line) => line
      .replace(/^\s{0,3}#{1,6}\s+/, '')
      .replace(/^\s*>\s?/, '')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/__([^_\n]+)__/g, '$1')
      .replace(/~~([^~\n]+)~~/g, '$1')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/\*([^*\n]+)\*/g, '$1'))
    .filter((line) => !/^\s*(?:---+|\*{3,}|_{3,})\s*$/.test(line))
    .join('\n')
    .trim();
}

/**
 * An evidence card must point at the clause the quote actually came from.
 * Long passages can span many 第X条 clauses; the passage heading only names the first one.
 */
function headingFromQuote(quote: string): string | undefined {
  const match = /(第[一二三四五六七八九十百千零〇\d]+[章节条款篇部])/.exec(quote);
  return match?.[1];
}

/** Resolve a card's source heading from the cited text before falling back to the passage heading. */
function headingForCitation(pointer: EvidencePointer | undefined, quote: string): string {
  return headingFromQuote(quote) || pointer?.heading || pointer?.title || '';
}

/** Find a chapter/article marker inside a long block so its chunks keep a real heading. */
function headingInText(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const heading = headingFromBlock(line);
    if (heading && /^(?:第[一二三四五六七八九十百\d]+[章节条款篇部]|[一二三四五六七八九十百]+[、.．]|\d+(?:\.\d+){0,3}\s|#{1,6}\s)/.test(heading)) {
      return heading;
    }
  }
  return undefined;
}

/** Recognise ATX headings and 第X条/第X章 clause markers as stable passage headings. */
function headingFromBlock(block: string): string | undefined {
  const value = cleanChunkText(block);
  const clause = /^(第[一二三四五六七八九十百\d]+[章节条款篇部])(.*)$/.exec(value);
  if (clause) return clause[2].trim().length <= 24 ? value : clause[1];
  if (value.length <= 24 && value.length >= 2 && !/[。；;！？!?]$/.test(value)) return value;
  return undefined;
}

/** Split text at paragraph/sentence boundaries, never in the middle of a short paragraph. */
interface TextChunk {
  offset: number;
  /** Length of the ORIGINAL source slice, before Markdown markers are stripped. */
  rawLength: number;
  text: string;
  heading?: string;
}

function chunkText(text: string, size: number, overlap: number = DEFAULT_CHUNK_OVERLAP): TextChunk[] {
  const blocks: Array<{ offset: number; text: string }> = [];
  const paragraphPattern = /[^\n]+(?:\n(?!\s*\n)[^\n]+)*/g;
  let match: RegExpExecArray | null;
  while ((match = paragraphPattern.exec(text)) !== null) {
    const value = match[0].trim();
    if (value) {
      const leading = match[0].length - match[0].trimStart().length;
      blocks.push({ offset: match.index + leading, text: value });
    }
  }
  if (blocks.length === 0) return [];

  const chunks: TextChunk[] = [];
  let buffer = '';
  let bufferStart = blocks[0].offset;
  let bufferEnd = blocks[0].offset;
  let currentHeading = '';

  const push = (offset: number, rawLength: number, rawText: string) => {
    const cleaned = cleanChunkText(rawText);
    if (!cleaned) return;
    const local = headingInText(cleaned);
    if (local) currentHeading = local;
    chunks.push({ offset, rawLength, text: cleaned, heading: currentHeading || undefined });
  };

  const flush = () => {
    if (!buffer.trim()) return;
    push(bufferStart, bufferEnd - bufferStart, buffer);
    buffer = '';
  };

  for (const block of blocks) {
    const heading = headingFromBlock(block.text);
    const isHeading = Boolean(heading);
    if (isHeading && buffer.length >= Math.min(size, 320)) flush();

    // A single block can be longer than the requested size (PDF/OCR extractions often
    // contain no blank lines at all). Split it on its own, independently of the buffer.
    if (block.text.length > size) {
      flush();
      let rest = block.text;
      let cursor = block.offset;
      while (rest.length > size) {
        const cut = findSentenceCut(rest, size);
        const rawPiece = rest.slice(0, cut);
        const leading = rawPiece.length - rawPiece.trimStart().length;
        const trailing = rawPiece.length - rawPiece.trimEnd().length;
        push(cursor + leading, rawPiece.length - leading - trailing, rawPiece);
        cursor += cut;
        rest = rest.slice(cut);
      }
      const leading = rest.length - rest.trimStart().length;
      const trailing = rest.length - rest.trimEnd().length;
      buffer = rest.trim();
      bufferStart = cursor + leading;
      bufferEnd = cursor + rest.length - trailing;
    } else {
      const candidate = buffer ? `${buffer}\n\n${block.text}` : block.text;
      if (candidate.length > size && buffer.length >= Math.min(size, 320)) {
        flush();
        buffer = block.text;
        bufferStart = block.offset;
        bufferEnd = block.offset + block.text.length;
      } else {
        if (!buffer) bufferStart = block.offset;
        buffer = candidate;
        bufferEnd = block.offset + block.text.length;
      }
    }
    if (heading) currentHeading = heading;
  }
  flush();
  return applyOverlap(text, chunks, overlap);
}

/**
 * Characters each chunk borrows from the one before it. A sentence that straddles
 * a chunk boundary is otherwise only half-present in each neighbour, so neither
 * chunk can match a claim about it. Offsets stay valid because we re-slice the
 * ORIGINAL source text.
 */
const DEFAULT_CHUNK_OVERLAP = 80;

function applyOverlap(source: string, chunks: TextChunk[], overlap: number): TextChunk[] {
  if (overlap <= 0 || chunks.length < 2) return chunks;
  return chunks.map((chunk, index) => {
    if (index === 0) return chunk;
    const previous = chunks[index - 1];
    const end = chunk.offset + chunk.rawLength;
    const floor = previous.offset + 1;
    const wanted = Math.max(floor, chunk.offset - overlap);
    if (wanted >= chunk.offset) return chunk;
    // Snap forward to the FIRST sentence/line boundary in the window: snapping to
    // the last one would land back on the chunk's own start and overlap nothing.
    const window = source.slice(wanted, chunk.offset);
    const boundaries = [window.indexOf('。'), window.indexOf('\n'), window.indexOf('. ')]
      .filter((at) => at >= 0);
    const cut = boundaries.length > 0 ? Math.min(...boundaries) : -1;
    const start = cut >= 0 ? wanted + cut + 1 : wanted;
    if (start >= chunk.offset) return chunk;
    const cleaned = cleanChunkText(source.slice(start, end));
    if (!cleaned) return chunk;
    return { ...chunk, offset: start, rawLength: end - start, text: cleaned };
  });
}

function findSentenceCut(text: string, size: number): number {
  const window = text.slice(0, size);
  for (const marker of ['。', '！', '？', '；', '. ', '\n']) {
    const at = window.lastIndexOf(marker);
    if (at >= Math.max(20, Math.floor(size * 0.5))) return at + marker.length;
  }
  return size;
}

/** Parse a compact 1-based page selection such as "1-5,9,12". */
function parsePageRangeSpec(spec: string | undefined): number[] {
  if (!spec?.trim()) return [];
  const pages = new Set<number>();
  for (const part of spec.split(',')) {
    const value = part.trim();
    if (!value) continue;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(value);
    if (range) {
      const start = Math.max(1, Number(range[1]));
      const end = Math.max(start, Number(range[2]));
      for (let page = start; page <= Math.min(end, start + 500); page += 1) pages.add(page);
    } else if (/^\d+$/.test(value)) {
      const page = Number(value);
      if (page > 0) pages.add(page);
    }
  }
  return [...pages].sort((a, b) => a - b);
}

function escapeFtsQuery(query: string): string {
  const tokens = query.trim().split(/\s+/).filter(Boolean)
    .map((token) => token.replace(/["*():]/g, ' ').trim())
    .filter(Boolean);
  return tokens.map((token) => `"${token}"`).join(' OR ') || '""';
}

type EvidenceTier = typeof TIER_VALUES[number];

interface EvidenceScopeInput {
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

function defaultTiers(input: EvidenceScopeInput): EvidenceTier[] {
  if (input.tiers && input.tiers.length > 0) return input.tiers;
  if (input.source === 'local') return ['project', 'general'];
  if (input.source === 'sag') return ['sag'];
  // Web is opt-in: never silently send a claim to an external search engine.
  return ['project', 'general', 'mcp', 'sag'];
}

async function collectLiveMcp(query: string, limit: number, ctx: ToolContext): Promise<number[]> {
  const ids: number[] = [];
  for (const source of ctx.store.listMcpSources(true)) {
    try {
      const hits = await queryMcpSource(source, query, Math.min(limit, 6));
      for (const hit of hits) {
        const text = hit.text.trim();
        if (!text) continue;
        const snippet = ctx.store.addExternalSnippet({
          kind: 'mcp',
          sourcePath: hit.path || `mcp://${source.name}`,
          title: hit.title,
          url: hit.url,
          text,
          fetchedAt: new Date().toISOString(),
        });
        if (snippet) ids.push(EXTERNAL_ID_BASE + snippet.id);
      }
    } catch {
      // One failing MCP source must not break the whole verification.
    }
  }
  return ids;
}

async function collectLiveWeb(query: string, limit: number, ctx: ToolContext): Promise<number[]> {
  const result = await searchWeb(webConfig(ctx), query, limit);
  const ids: number[] = [];
  for (const hit of result.hits) {
    const text = hit.snippet.trim() || hit.title.trim();
    if (!text) continue;
    const snippet = ctx.store.addExternalSnippet({
      kind: 'web',
      sourcePath: hit.url,
      title: hit.title,
      url: hit.url,
      text,
      fetchedAt: hit.fetchedAt,
    });
    if (snippet) ids.push(EXTERNAL_ID_BASE + snippet.id);
  }
  return ids;
}

function resolveLocalLibraryIds(input: EvidenceScopeInput, ctx: ToolContext, tiers: EvidenceTier[]): number[] {
  if (input.libraryIds && input.libraryIds.length > 0) {
    return input.libraryIds.filter((id) => Boolean(ctx.store.getLibrary(id)));
  }
  const ids: number[] = [];
  if (tiers.includes('project') && input.draftId) {
    const library = ctx.store.listLibraries('project').find((item) => item.draft_id === input.draftId);
    if (library) ids.push(library.id);
  }
  if (tiers.includes('general')) {
    ids.push(...ctx.store.listLibraries('general').map((library) => library.id));
  }
  return ids;
}

/**
 * Collect evidence in strict priority order. Higher tiers are tried first; each lower tier
 * is consulted only when the tiers above it did not produce enough passages.
 *
 *   project library > general library > external MCP (live) > web (live, opt-in)
 *   SAG Wiki is an independent local tier and is collected alongside the ladder.
 */
function queryKeywords(query: string): string[] {
  // Literature-search Skill pattern: expand "大语言模型" -> "LLM / large language model".
  // Bilingual synonyms are static and local; cap the OR breadth so precision is not diluted.
  // Downstream BM25 coverage ranking and citation guards tolerate a few CJK n-gram fragments.
  //
  // Complex narrative claims (multiple clauses, or a long single sentence) carry their
  // identity in proper nouns — names, places, eras. Frequency-ranked n-grams bury these
  // inside long fragments and emit cross-word garbage like "马昭亦念", which retrieves
  // nothing. Lead with function-word-aware proper-noun extraction for those claims, then
  // fill with the generic terms. Short/simple queries keep the original behaviour.
  const complex = query.length > 40 || splitClaimClauses(query).length > 1;
  const proper = complex ? extractProperNouns(query, 8) : [];
  const seed = [...proper, ...extractKeywords(query, 6)].filter((term) => term.length >= 2);
  const seen = new Set<string>();
  const unique = seed.filter((term) => {
    const key = term.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return expandKeywords(unique, 10)
    .map((term) => term.trim())
    .filter((term) => term.length >= 2)
    .slice(0, 10);
}

/**
 * Build one FTS query per clause of a complex claim so each sub-proposition can
 * recall its own material. A single OR of all keywords lets the高频 proper nouns
 * dominate BM25 and pushes the evidence for secondary clauses (e.g. "望其网罗
 * 天下贤才") out of the top-N, which reads as "long sentences cannot be found".
 * Deterministic and local; no model or network call.
 */
export function clauseScopedFts(query: string): string[] {
  const clauses = splitClaimClauses(query);
  if (clauses.length < 2) return [];
  const seen = new Set<string>();
  const queries: string[] = [];
  for (const clause of clauses) {
    // Per-clause proper nouns keep identifying names; the generic terms cover
    // clauses made of common words. Cap breadth so a clause cannot dilute itself.
    const terms = [...extractProperNouns(clause, 5), ...extractKeywords(clause, 3)]
      .map((term) => term.trim())
      .filter((term) => term.length >= 2);
    const unique = terms.filter((term) => {
      const key = term.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (unique.length === 0) continue;
    queries.push(escapeFtsQuery(unique.join(' ')));
  }
  return queries;
}

interface RetrievalTrace {
  usedKeywords: string[];
  /** Number of SAG2-style multi-hop expansion rounds actually executed. */
  hops: number;
  /** LLM-produced paraphrase search angles (retrieval only, never evidence). */
  rewritten?: string[];
  /** Semantic-vector recall actually contributed passage ids. */
  semanticHits?: number;
  /** A cross-encoder reordered the fused candidate pool. */
  reranked?: boolean;
}

/**
 * SAG2-style multi-hop expansion over the local index: from the passages already hit,
 * extract fresh keywords that were not in the original query and re-search. This walks
 * the dynamic keyword<->passage hyper-edge one or more hops, surfacing passages that use
 * different wording (e.g. "刘协" -> "汉献帝" via a hit that mentions both). It only widens
 * the local candidate pool; tier priority and later network tiers are unchanged.
 */
function multihopLocalRecall(
  seedIds: number[],
  query: string,
  ctx: ToolContext,
  trace: RetrievalTrace,
  localIdsFor: (scope: 'project' | 'general') => number[],
  needed: number,
): number[] {
  const MAX_HOPS = 2;
  const collected = new Set(seedIds);
  const known = new Set<string>([
    ...queryKeywords(query).map((term) => term.toLowerCase()),
    ...trace.usedKeywords.map((term) => term.toLowerCase()),
  ]);
  let frontier = [...seedIds];

  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    if (collected.size >= needed) break;
    const fresh = new Set<string>();
    for (const id of frontier) {
      const passage = ctx.store.readPassage(id);
      // OCR previews / cover pages are not reliable bridge material for a new hop.
      if (!passage || passage.preview_only) continue;
      for (const term of bridgeTerms(passage.text)) {
        const key = term.toLowerCase();
        if (key.length >= 2 && !known.has(key)) fresh.add(term);
      }
    }
    // Keep every fresh bridge term in one OR query: a one-off alias like 汉献帝 can sit
    // late in the passage and would be lost if we only took the first few n-grams.
    const hopTerms = [...fresh].slice(0, 40);
    if (hopTerms.length === 0) break; // no new lead: stop (the "when to stop" signal)
    for (const term of hopTerms) known.add(term.toLowerCase());
    trace.usedKeywords.push(...hopTerms.slice(0, 8));
    trace.hops = hop + 1;
    const hopFts = escapeFtsQuery(hopTerms.join(' '));
    const next: number[] = [];
    for (const scope of ['project', 'general'] as const) {
      const scopedIds = localIdsFor(scope);
      if (scopedIds.length === 0) continue;
      for (const row of ctx.store.searchPassages(hopFts, needed, { libraryIds: scopedIds })) {
        if (!collected.has(row.id)) {
          collected.add(row.id);
          next.push(row.id); // only genuinely new passages seed the next hop
        }
      }
    }
    frontier = next;
  }
  return [...collected];
}

async function collectEvidence(
  input: EvidenceScopeInput,
  ctx: ToolContext,
  trace?: RetrievalTrace,
): Promise<EvidencePointer[]> {
  const explicitPassages = input.passageIds ?? [];
  if (explicitPassages.length > 0) return ctx.store.getEvidencePointers(explicitPassages).slice(0, POINTER_LIMIT);

  const query = input.query?.trim();
  if (!query) return [];
  const tiers = defaultTiers(input);
  if (input.includeWeb === true && !tiers.includes('web')) tiers.push('web');
  // Per-channel recall width. Wide recall + RRF fusion + cross-encoder rerank is
  // what makes the semantic channel usable; a narrow single list cannot.
  const pool = Math.min(30, Math.max(12, (input.limit ?? 6) * 3));
  // Still gates whether LOWER tiers (MCP / web) are consulted at all. Local
  // enhancement channels below are never gated by it.
  const enough = Math.min(Math.max(1, Math.min(input.limit, 6)), 3);
  // A long claim (up to 30k chars) is one giant FTS token with no whitespace and can
  // never match. Retrieve with extracted keywords first instead of probing the whole text.
  const longQuery = query.length > 2000;
  const leadingKeywords = longQuery ? queryKeywords(query) : [];
  if (longQuery && trace && leadingKeywords.length > 0) trace.usedKeywords = leadingKeywords;
  const fts = escapeFtsQuery(longQuery && leadingKeywords.length > 0
    ? leadingKeywords.join(' ')
    : query);
  const explicit = input.libraryIds?.filter((id) => Boolean(ctx.store.getLibrary(id)));

  const localIdsFor = (scope: 'project' | 'general'): number[] => {
    if (explicit) return explicit.filter((id) => ctx.store.getLibrary(id)?.scope === scope);
    if (!tiers.includes(scope)) return [];
    if (scope === 'project') {
      const library = input.draftId
        ? ctx.store.listLibraries('project').find((item) => item.draft_id === input.draftId)
        : undefined;
      return library ? [library.id] : [];
    }
    return ctx.store.listLibraries('general').map((library) => library.id);
  };

  // Tier ladder in the user-configured order (Settings > 核查顺序). A tier is
  // consulted only while the tiers above it did not produce enough passages;
  // once `enough` is reached, lower tiers are skipped. Default order is the
  // historical project > general > mcp > web, so behaviour is unchanged unless
  // the user customizes it. SAG is an independent local dimension, not in the ladder.
  const order: OrderedTier[] = ctx.config.retrieval?.tierOrder ?? DEFAULT_TIER_ORDER;
  const localTiersInOrder = order.filter((tier) => tier === 'project' || tier === 'general');

  /** Ranked local recall channels; fused with RRF after all of them have run. */
  const localLists: RankedList[] = [];
  /** Live external ids (MCP / web) and legacy SAG, kept in tier order. */
  const externalIds: number[] = [];
  let found = 0;

  for (const tier of order) {
    // Enough evidence already found: stop consulting lower-priority tiers.
    if (found >= enough) break;

    if (tier === 'project' || tier === 'general') {
      if (!tiers.includes(tier)) continue;
      const scopedIds = localIdsFor(tier);
      if (scopedIds.length > 0) {
        const rows = ctx.store.searchPassages(fts, pool, { libraryIds: scopedIds });
        if (rows.length > 0) localLists.push({ ids: rows.map((row) => row.id), weight: 1 });
        found += rows.length;
      }
    } else if (tier === 'mcp') {
      if (tiers.includes('mcp')) {
        const live = await collectLiveMcp(query, neededForExternal(input), ctx);
        externalIds.push(...live);
        found += live.length;
      }
    } else if (tier === 'web') {
      // Web stays opt-in no matter where it sits in the ladder.
      if (tiers.includes('web') && input.includeWeb !== false && webConfig(ctx).enabled) {
        // Full Chinese sentences retrieve poorly from web engines: they carry
        // no word boundaries and get tokenized into common single characters.
        // Search with identifying proper nouns/keywords for complex claims, and
        // record them in the trace so the UI can show what was actually queried.
        const complex = query.length > 40 || splitClaimClauses(query).length > 1;
        const keywords = complex ? queryKeywords(query) : [];
        const webQuery = keywords.length > 0 ? keywords.join(' ') : query;
        if (trace && keywords.length > 0) trace.usedKeywords = keywords;
        const live = await collectLiveWeb(webQuery, neededForExternal(input), ctx);
        externalIds.push(...live);
        found += live.length;
      }
    }
  }

  // Local enhancement channels. They used to live inside the tier loop and were
  // skipped whenever the first lexical pass already returned `enough` hits — which
  // is exactly why semantic recall looked broken on any library that answers
  // keyword queries. They now always run when a local tier is in scope.
  const localActive = localTiersInOrder.some((scope) => localIdsFor(scope).length > 0);
  if (localActive) {
    const pushList = (ids: number[], weight: number) => {
      const unique = [...new Set(ids)];
      if (unique.length > 0) localLists.push({ ids: unique, weight });
    };

    // A full sentence is one FTS token under unicode61, so retry with extracted
    // keywords when the literal probe matched nothing.
    if (found === 0 && query.length >= 8) {
      const keywords = queryKeywords(query);
      if (keywords.length > 0) {
        if (trace) trace.usedKeywords = keywords;
        const keywordFts = escapeFtsQuery(keywords.join(' '));
        for (const scope of localTiersInOrder) {
          const retryIds = localIdsFor(scope);
          if (retryIds.length === 0) continue;
          pushList(ctx.store.searchPassages(keywordFts, pool, { libraryIds: retryIds }).map((row) => row.id), 0.8);
        }
      }
    }

    // Multi-clause long claims: retrieve each sub-proposition separately. Without
    // this, one OR query is ranked by the loudest names and the evidence for
    // secondary clauses never enters the pool — the "long sentences cannot be
    // found" shape the user reported.
    const clauseFts = clauseScopedFts(query);
    if (clauseFts.length > 0) {
      const clauseIds: number[] = [];
      for (const scope of localTiersInOrder) {
        const scopedIds = localIdsFor(scope);
        if (scopedIds.length === 0) continue;
        for (const ftsQuery of clauseFts) {
          for (const row of ctx.store.searchPassages(ftsQuery, pool, { libraryIds: scopedIds })) {
            if (!clauseIds.includes(row.id)) clauseIds.push(row.id);
          }
        }
      }
      pushList(clauseIds, 0.9);
    }

    // LLM query rewriting: for complex claims, ask the model for several
    // paraphrased retrieval angles, then FTS each. These are SEARCH QUERIES only —
    // never evidence, never a citation. rewriteQueries silently returns [] on any
    // failure, so the literal path stays authoritative.
    if (input.enhanceRetrieval === true && isComplexQuery(query) && checkModelConfig(ctx.config).available) {
      const rewritten = await rewriteQueries(query, ctx.store, ctx.config);
      if (rewritten.queries.length > 0) {
        if (trace) trace.rewritten = rewritten.queries;
        const angleIds: number[] = [];
        for (const angle of rewritten.queries) {
          const angleFts = escapeFtsQuery(angle);
          for (const scope of localTiersInOrder) {
            const scopedIds = localIdsFor(scope);
            if (scopedIds.length === 0) continue;
            for (const row of ctx.store.searchPassages(angleFts, pool, { libraryIds: scopedIds })) {
              if (!angleIds.includes(row.id)) angleIds.push(row.id);
            }
          }
        }
        pushList(angleIds, 0.8);
      }
    }

    // Semantic-vector recall (opt-in in Settings). Ranks passages by embedding
    // cosine similarity so a paraphrased claim still finds its source. Fully
    // failure-isolated: no ids on error, main path unaffected.
    if (input.enhanceRetrieval === true && ctx.config.semantic?.enabled === true) {
      try {
        const scopes = localTiersInOrder.flatMap((scope) => localIdsFor(scope));
        const sem = await semanticSearch(query, ctx.store, ctx.config, {
          libraryIds: scopes.length ? scopes : undefined,
          limit: pool,
        });
        pushList(sem.ids, 1.2);
        if (trace) trace.semanticHits = sem.ids.length;
      } catch {
        // Semantic tier is an enhancement; never break verification.
      }
    }

    // Multi-hop bridging only widens a thin pool; skip it once recall is healthy.
    const seedIds = localLists.flatMap((list) => list.ids);
    if (trace && seedIds.length > 0 && seedIds.length < enough) {
      const expanded = multihopLocalRecall([...new Set(seedIds)], query, ctx, trace, localIdsFor, pool);
      pushList(expanded, 0.6);
    }
  }

  // Fuse every channel by rank, not by insertion order, so a semantic hit that
  // ranks 2nd in its own channel is not buried behind keyword hits.
  let localIds = reciprocalRankFusion(localLists).slice(0, pool);

  // Cross-encoder rerank over the fused pool: the biggest precision lever, and it
  // only reorders what retrieval already found. The rerank window is capped so a
  // CPU cross-encoder cannot dominate verification latency.
  if (localIds.length > 1 && ctx.config.semantic?.rerank?.enabled === true) {
    const head = localIds.slice(0, RERANK_WINDOW);
    const candidates = ctx.store.getEvidencePointers(head)
      .map((pointer) => ({ id: pointer.passageId, text: pointer.text }));
    const outcome = await rerankCandidates(query, candidates, ctx.config, POINTER_LIMIT);
    if (outcome.applied) {
      localIds = [...outcome.ids, ...localIds.slice(RERANK_WINDOW)];
      if (trace) trace.reranked = true;
    }
  }

  // Legacy standalone SAG CLI tier. Disabled by default now that SAG Wiki is
  // reached through its MCP source (config.sag.mcpOnly). Kept for rollback.
  if (!ctx.config.sag.mcpOnly && tiers.includes('sag') && input.includeSag !== false) {
    const sag = await sagSearch(ctx.config, query, Math.min(input.limit, 8));
    for (const hit of sag.hits) {
      const snippet = hit.content.trim()
        ? ctx.store.addSagSnippet({
            path: hit.path, heading: hit.heading, startLine: hit.startLine,
            endLine: hit.endLine, content: hit.content,
          })
        : undefined;
      if (snippet) externalIds.push(SAG_ID_BASE + snippet.id);
    }
  }

  return ctx.store.getEvidencePointers([...localIds, ...externalIds]).slice(0, POINTER_LIMIT);
}

/** How many fused candidates a cross-encoder may reorder, and how many pointers the model sees. */
const RERANK_WINDOW = 16;
const POINTER_LIMIT = 12;

/** External (MCP / web) channels keep their original narrow width: they cost money and latency. */
function neededForExternal(input: EvidenceScopeInput): number {
  return Math.max(1, Math.min(input.limit, 6));
}

/**
 * Bump this whenever the verification prompt, citation guards or retrieval logic
 * change. It invalidates stored results so an algorithm upgrade is actually visible
 * instead of being masked by a cached verdict from the old code.
 */
const VERIFICATION_ALGO_VERSION = '2026-12-08-rrf-rerank-v3';

function verificationCacheKey(
  tool: 'verify_claim' | 'verify_document',
  input: Record<string, unknown>,
  pointers: EvidencePointer[],
  ctx: ToolContext
): string {
  const modelFingerprint = fileHash(JSON.stringify({
    baseUrl: ctx.config.model.baseUrl,
    model: ctx.config.model.model,
    apiKey: ctx.config.model.apiKey,
  }));
  const passageFingerprint = pointers.map((pointer) => ({
    passageId: pointer.passageId,
    fileHash: pointer.fileHash,
    offsetStart: pointer.offsetStart,
    offsetEnd: pointer.offsetEnd,
    page: pointer.page,
    lineStart: pointer.lineStart,
    lineEnd: pointer.lineEnd,
    textHash: fileHash(pointer.text),
  }));
  return fileHash(JSON.stringify({
    tool,
    algoVersion: VERIFICATION_ALGO_VERSION,
    target: tool === 'verify_document' ? input.text : input.claim,
    scope: {
      draftId: input.draftId ?? null,
      tiers: input.tiers ?? null,
      tierOrder: ctx.config.retrieval?.tierOrder ?? DEFAULT_TIER_ORDER,
      libraryIds: input.libraryIds ?? null,
      includeSag: input.includeSag ?? null,
      includeWeb: input.includeWeb ?? null,
      webFingerprint: fileHash(JSON.stringify({
        enabled: webConfig(ctx).enabled,
        provider: webConfig(ctx).provider,
        apiKey: webConfig(ctx).apiKey,
      })),
      maxParagraphs: input.maxParagraphs ?? null,
    },
    passages: passageFingerprint,
    modelFingerprint,
  }));
}

function readVerificationCache<T extends Record<string, unknown>>(ctx: ToolContext, key: string): T | null {
  const raw = ctx.store.getVerificationCache(key);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as T;
    const record = value as Record<string, unknown>;
    const refresh = (card: Record<string, unknown>): Record<string, unknown> | null => {
      const current = typeof card.id === 'number' ? ctx.store.getEvidenceCard(card.id) : undefined;
      if (!current) return null; // deleted since caching: a ghost card must not resurface
      return {
        ...card,
        reviewStatus: current.review_status,
        decisionId: current.decision_id,
        suggestionStatus: current.suggestion_status,
      };
    };
    if (Array.isArray(record.evidenceCards)) {
      record.evidenceCards = (record.evidenceCards as Array<Record<string, unknown>>)
        .map(refresh)
        .filter((card): card is Record<string, unknown> => Boolean(card));
    }
    if (Array.isArray(record.paragraphs)) {
      record.paragraphs = (record.paragraphs as Array<Record<string, unknown>>).map((paragraph) => ({
        ...paragraph,
        evidenceCards: Array.isArray(paragraph.evidenceCards)
          ? (paragraph.evidenceCards as Array<Record<string, unknown>>)
            .map(refresh)
            .filter((card): card is Record<string, unknown> => Boolean(card))
          : paragraph.evidenceCards,
      }));
    }
    return { ...record, cache: { hit: true } } as unknown as T;
  } catch {
    return null;
  }
}

function saveVerificationCache(ctx: ToolContext, key: string, tool: string, value: Record<string, unknown>): void {
  try {
    ctx.store.setVerificationCache(key, tool, JSON.stringify(value));
  } catch {
    // Cache is an optimization; a full cache must never fail verification.
  }
}

/**
 * Mark passages that come from the draft's own imported source. Such evidence is
 * self-certification: it can restate the manuscript but cannot independently support it.
 */
function markSelfReference(pointers: EvidencePointer[], draftId: number | undefined, ctx: ToolContext): boolean {
  if (!draftId) return false;
  const draft = ctx.store.getDraft(draftId);
  if (!draft?.source_path) return false;
  const path = draft.source_path.replace(/\\/g, '/').toLowerCase();
  let any = false;
  for (const pointer of pointers) {
    if (pointer.sourceKind !== 'local') continue;
    const samePath = pointer.path.replace(/\\/g, '/').toLowerCase() === path;
    const sameHash = Boolean(draft.source_hash && pointer.fileHash === draft.source_hash);
    if (samePath || sameHash) {
      pointer.selfReference = true;
      any = true;
    }
  }
  return any;
}

/**
 * Whether a pointer can independently corroborate a claim. Material that is the
 * claim's own source (self-reference), an OCR preview, a SAG snippet that merely
 * restates local notes, or a verification-bundle replay cannot count as independent
 * support. Used to decide whether to widen the ladder into the live web tier: a
 * ladder that stopped early on self-referential local hits must still consult the
 * web, otherwise the user sees only their own words echoed back as "evidence".
 */
function isIndependentEvidence(p: EvidencePointer): boolean {
  if (p.selfReference || p.previewOnly) return false;
  if (p.sourceKind === 'sag') return false;
  if (p.path.startsWith('bundle://')) return false;
  return true;
}

/** A support verdict built only from weak sources (own manuscript or OCR preview) must not count as green. */
function downgradeSelfReference(verdict: Verdict, accepted: ValidatedCitation[], reason: string): {
  verdict: Verdict; reason: string; selfReference: boolean;
} {
  if (accepted.length === 0) return { verdict, reason, selfReference: false };
  const self = accepted.every((citation) => citation.pointer.selfReference);
  const previewOnly = accepted.every((citation) => citation.pointer.previewOnly);
  if (!self && !previewOnly) return { verdict, reason, selfReference: false };
  const notes: string[] = [];
  if (self) notes.push('同源自证：证据来自当前稿件导入的原文，不能独立佐证该论断，需外部证据复核');
  if (previewOnly) notes.push('OCR 预览样本过短：仅可查看，不得作为可引用证据，需人工复核');
  return {
    verdict: verdict === 'support' ? 'qualify' : verdict,
    reason: `${reason}【${notes.join('；')}】`.trim(),
    selfReference: self,
  };
}

/** Offline metadata extraction from a bibliography entry; no network involved. */
function extractReferenceMetadata(raw: string): {
  doi?: string; journal?: string; volume?: string; issue?: string; pages?: string;
} {
  const doi = raw.match(/10\.\d{4,9}\/[^\s;，,）)]+/i)?.[0]?.replace(/[.,;]$/, '');
  const journal = raw.match(/《([^》]{2,80})》/)?.[1];
  const volumeIssue = raw.match(/(?:第\s*)?(\d{1,3})\s*卷\s*(?:第\s*)?(\d{1,2})\s*期/)
    ?? raw.match(/(\d{1,3})\s*[（(]\s*(\d{1,2})\s*[）)]/);
  const pages = raw.match(/(?:pp?\.?|页码?|：|:)\s*(\d+)\s*[-–—]\s*(\d+)/i)?.[0]
    ?? raw.match(/\b(\d{2,4})\s*[-–—]\s*(\d{2,4})\b/)?.[0];
  return {
    doi,
    journal,
    volume: volumeIssue?.[1],
    issue: volumeIssue?.[2],
    pages: pages?.replace(/^(?:pp?\.?|页码?|：|:)\s*/i, '').trim(),
  };
}

interface CitationMarker {
  raw: string;
  key: string;
  kind: 'numeric' | 'citeKey' | 'authorYear';
  author?: string;
  year?: string;
}

/** Best-effort in-text citation markers; heuristic by design and always surfaced for review. */
function extractCitationMarkers(body: string): CitationMarker[] {
  const markers: CitationMarker[] = [];
  const seen = new Set<string>();
  const pattern = /\\cite\{([^}]+)\}|\[(R?\d+)\]|[（(]([^（）()"',，]{2,30})\s*[,，]\s*((?:19|20)\d{2}[a-z]?)\s*[）)]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const marker: CitationMarker = match[1]
      ? { raw: match[0], key: match[1], kind: 'citeKey' }
      : match[2]
        ? { raw: match[0], key: match[2], kind: 'numeric' }
        : { raw: match[0], key: `${match[3]}-${match[4]}`, kind: 'authorYear', author: match[3].trim(), year: match[4] };
    if (seen.has(marker.key)) continue;
    seen.add(marker.key);
    markers.push(marker);
  }
  return markers;
}

/**
 * Verdict measures how strongly a passage supports a claim; epistemic status decides
 * whether the claim may be treated as fact. Model output alone is never a fact.
 * A verified fact additionally requires an independent, first-hand local passage.
 */
export function classifyEpistemicStatus(
  verdict: Verdict,
  accepted: ValidatedCitation[],
  rejected: Array<{ reason: string }>,
  contested = false
): EpistemicStatus {
  if (contested) return 'contested';
  const independent = accepted.filter((citation) => !citation.pointer.selfReference
    && !citation.pointer.previewOnly && !citation.lowRelevance);
  if (verdict === 'contradict') return 'rejected';
  if (accepted.length === 0 && rejected.length > 0) return 'rejected';
  if (verdict === 'support' && independent.length > 0) {
    return independent.some((citation) => citation.pointer.sourceKind === 'local')
      ? 'verified_fact'
      : 'working_hypothesis';
  }
  return 'working_hypothesis';
}

/** Applicability boundary / open evidence needs, drawn from the model plus deterministic rules. */
function extractConditions(raw: unknown, verdict: Verdict, selfReference: boolean): string {
  const parts: string[] = [];
  if (typeof raw === 'string' && raw.trim()) parts.push(raw.trim().slice(0, 300));
  if (verdict === 'qualify') parts.push('证据仅部分支持，适用边界需人工确认');
  if (verdict === 'unclear') parts.push('证据不足，暂不得作为结论引用');
  if (selfReference) parts.push('需补充独立于本稿件的外部证据');
  return parts.join('；').slice(0, 500);
}

/**
 * Model context window as a character budget.
 *
 * The block used to be unbounded: 12 pointers × 3500 characters ≈ 40k characters,
 * which overflows an 8k/16k local model and comes back as a hard 400 that cannot be
 * retried. Budget is derived from the configured model when it is recognisable, and
 * allocated across passages so ranking (the order pointers arrive in) decides what
 * survives rather than the accidental shape of the corpus.
 */
function contextCharBudget(config: AppConfig): number {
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

function evidenceBlock(pointers: EvidencePointer[], config?: AppConfig): string {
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

function emptyDistribution(): Record<Verdict, number> {
  return { support: 0, contradict: 0, qualify: 0, unclear: 0 };
}

function preview(text: string, max = 160): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function modelMeta(result: ChatResult): Record<string, unknown> {
  return {
    model: result.model,
    usage: result.usage,
    jsonModeFallback: result.jsonModeFallback,
  };
}

function monthStartUtc(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
    .toISOString().slice(0, 19).replace('T', ' ');
}

function assertQuota(ctx: ToolContext, tool: string): void {
  const quota = ctx.config.usage?.monthlyTokenQuota ?? 0;
  if (!quota || quota <= 0) return;
  const used = ctx.store.usageSummary(monthStartUtc()).totalTokens;
  if (used >= quota) {
    throw new Error(`${tool}：本月本地 AI 额度已用尽（${used}/${quota} tokens）。可更换模型端点、调高 EVIDENCE_WRITER_MONTHLY_TOKEN_QUOTA，或改用检索/核验等离线功能。`);
  }
}

function recordModelUsage(ctx: ToolContext, tool: string, result: ChatResult, draftId?: number): void {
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

function cardsFromCitations(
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
    });
    return { ...publicCard(card, citation.quoteExact), passageId: citation.pointer.passageId };
  });
}

function publicCard(card: EvidenceCard, quoteExact: boolean): Record<string, unknown> {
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
    confidence: card.confidence,
    reviewStatus: card.review_status,
    decisionId: card.decision_id,
    suggestion: card.suggestion,
    suggestionSource: card.suggestion_source,
    suggestionTarget: card.suggestion_target,
    suggestionStatus: card.suggestion_status,
  };
}

const VERIFY_SYSTEM = `You are a strict evidence verifier. Judge the claim ONLY against the numbered evidence passages supplied by the user.
Return STRICT JSON only, no markdown fences, with this shape:
{"verdict":"support|contradict|qualify|unclear","reason":"short explanation in Chinese","confidence":0.0,"suggestion":"one short Chinese rewrite of the claim (<=120 chars)","conditions":"applicability boundary and/or evidence still needed (<=120 chars, empty if none)","evidence":[{"passageId":123,"quote":"verbatim excerpt from that passage"}]}
Rules:
- suggestion must be a concrete but cautious rewrite grounded ONLY in the supplied passages; no new facts, numbers, URLs or citation markers. It is a draft for human review, not a verified claim.
- conditions must state when the claim does NOT hold or what extra evidence is still required; never invent facts.
- If the claim is fully supported, the suggestion may say to keep the wording and add the source pointer.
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
const COWRITE_SYSTEM = `You are an inline co-writer embedded in the author's manuscript. The author gives a natural-language instruction and may select text; you rewrite ONLY that text or append at the document end.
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

const DRAFT_SYSTEM = `You are an academic writer. Write a coherent Chinese draft using ONLY the numbered evidence passages supplied by the user.
Return STRICT JSON only, no markdown fences, with this shape:
{"paragraphs":[{"text":"paragraph text","evidence":[{"passageId":123,"quote":"verbatim excerpt"}]}],"notes":"optional note"}
Rules:
- Each paragraph MUST cite at least one passageId from the evidence block. Uncited paragraphs are rejected.
- passageId and quote MUST come from the supplied passages. Never invent either.
- Do NOT put citation markers inside text; the server inserts them automatically.
- Do not make factual claims that the supplied passages do not support.
- Keep the writing style required by the user's instruction. Output text in Chinese.`;

const ASK_SYSTEM = `You are a research assistant answering questions about a manuscript. Use ONLY the numbered evidence passages supplied by the user.
Return STRICT JSON only, no markdown fences, with this shape:
{"answer":"Chinese answer","evidence":[{"passageId":123,"quote":"verbatim excerpt"}]}
Rules:
- passageId and quote MUST come from the supplied passages; never invent either.
- If the passages do not answer the question, say so plainly and return an empty evidence array.
- Keep the answer concise and directly useful for academic writing.`;

const POLISH_SYSTEM = `You are an academic writing editor. Polish the supplied paragraph WITHOUT changing its factual commitments beyond the supplied evidence.
Return STRICT JSON only, no markdown fences, with this shape:
{"polished":"polished paragraph","evidence":[{"passageId":123,"quote":"verbatim excerpt"}],"note":"short note"}
Rules:
- Improve clarity, discourse function and claim calibration, not merely wording.
- passageId and quote MUST come from the supplied passages; never invent either.
- Do NOT add citation markers to the polished text; the server inserts them.
- Preserve the paragraph's language and technical terms. Output in Chinese.`;

const AUTOCOMPLETE_SYSTEM = `You are an inline academic autocomplete engine. Suggest the NEXT SHORT CONTINUATION after the caret, grounded in the supplied evidence.
Return STRICT JSON only, no markdown fences, with this shape:
{"suggestion":"one short sentence or clause","evidence":[{"passageId":123,"quote":"verbatim excerpt"}],"note":"optional"}
Rules:
- Do not repeat the prefix. Do not write a survey or a new paragraph.
- passageId and quote MUST come from the supplied passages; never invent either.
- Do NOT put citation markers in the suggestion text.
- Output only the suggestion itself in Chinese, not explanations.`;

const CONTINUE_SYSTEM = `You are an academic co-writer. Continue the current paragraph with representative evidence and tight synthesis, matching its section and line of argument.
Return STRICT JSON only, no markdown fences, with this shape:
{"text":"new continuation text","evidence":[{"passageId":123,"quote":"verbatim excerpt"}],"note":"optional"}
Rules:
- Continue from the supplied context; do not repeat it and do not drift into a mini literature survey.
- passageId and quote MUST come from the supplied passages; never invent either.
- Do NOT put citation markers in the text; the server inserts them.
- Output in Chinese and keep terminology consistent with the context.`;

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
