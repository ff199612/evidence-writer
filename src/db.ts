import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { assessOverwrite, DraftShrinkError, recordDraftSnapshot } from './draft-guard.js';
import type { AppConfig } from './config.js';
import type { EvidencePointer } from './evidence.js';
import { normalizeIndexText, toSimplified } from './text-normalize.js';

/** Project libraries are scoped to one draft; general libraries are visible everywhere. */
export type LibraryScope = 'project' | 'general' | 'mcp';

export interface Library {
  id: number;
  name: string;
  description: string;
  scope: LibraryScope;
  /** Rebuilt from another library (e.g. a verification bundle): not independent evidence. */
  derived: number;
  draft_id: number | null;
  created_at: string;
}

export interface LibraryStats {
  documents: number;
  passages: number;
}

/** An external MCP knowledge base, queried live rather than copied into the local FTS index. */
export interface McpSource {
  id: number;
  name: string;
  transport: 'stdio' | 'http';
  command: string;
  args: string;
  url: string;
  headers: string;
  tool_name: string;
  /** JSON object of arguments merged into every tool call (e.g. {"mode":"fast"} for SAG MCP). */
  default_args: string;
  /**
   * JSON of the last capability probe: query/limit/scope argument names read from
   * the tool's own inputSchema. Persisted so a restart does not re-probe.
   */
  capabilities?: string;
  /** JSON array of folder/collection paths this source may search; empty = whole corpus. */
  paths?: string;
  /** Fusion weight for this source's ranked list; 1 is neutral. */
  weight?: number;
  /** How many query shapes one retrieval may send to this source (1..3). */
  max_queries?: number;
  /** Relevance floor in [0,1]; snippets scoring lower are dropped before fusion. */
  min_coverage?: number;
  enabled: number;
  description: string;
  created_at: string;
}

export interface PageSpan {
  page: number;
  offsetStart: number;
  offsetEnd: number;
}

export interface Document {
  id: number;
  library_id: number;
  path: string;
  title: string;
  file_hash: string;
  char_count: number;
  indexed_at: string;
  /**
   * Authoritative full text every passage offset is measured against. Storing it
   * makes the offset basis explicit: citation verification, context reads and PDF
   * preview all slice this exact string, so normalization/OCR cannot drift apart.
   * Only populated by getDocumentContent() — `getDocument()` omits it.
   */
  content_text?: string;
  /** JSON array of PageSpan: page number → character range inside content_text. */
  page_map?: string;
  /** Original file size/mtime, used to detect on-disk edits that were never re-imported. */
  source_size: number;
  source_mtime: number;
}

export interface Passage {
  id: number;
  document_id: number;
  chunk_index: number;
  offset_start: number;
  offset_end: number;
  text: string;
  /** Retrieval-normalized copy of `text` (CJK spacing collapsed); never used for citation offsets. */
  index_text?: string;
  heading: string;
  page: number;
  preview_only?: number;
}

export interface Draft {
  id: number;
  title: string;
  content: string;
  updated_at: string;
  /** Source document this draft was imported from; used to detect self-referential evidence. */
  source_path: string;
  source_hash: string;
  /** Last local DOCX export time; drives the final step of the project workflow. */
  exported_at: string;
}

/** A project is an editable draft plus exactly one bound project-scoped library. */
export interface ProjectView extends Draft {
  libraryId: number;
  libraryName: string;
  documentCount: number;
  passageCount: number;
  /** Workflow progress derived from existing local data, not a separate state machine. */
  cardCount: number;
  verifiedCount: number;
  contentLength: number;
  exportedAt: string;
  /** The Word document this project is bound to, so the add-in can recognise it. */
  sourcePath: string;
}

export type Verdict = 'support' | 'contradict' | 'qualify' | 'unclear';

/** SAG snippets live in their own table; their public passage IDs start here so they never collide with local passages. */
export const SAG_ID_BASE = 1_000_000_000;

/** Live external snapshots (MCP / web). Stored so a quote can be re-checked against the captured text. */
export const EXTERNAL_ID_BASE = 3_000_000_000;

export type ExternalKind = 'mcp' | 'web';

export interface SagSnippet {
  id: number;
  source_path: string;
  heading: string;
  start_line: number;
  end_line: number;
  text: string;
  file_hash: string;
  created_at: string;
}

export interface ExternalSnippet {
  id: number;
  kind: ExternalKind;
  source_path: string;
  title: string;
  url: string;
  heading: string;
  line_start: number;
  line_end: number;
  text: string;
  file_hash: string;
  /** JSON array of other sources that returned the same text (cross-source corroboration). */
  also_seen_in: string;
  fetched_at: string;
  created_at: string;
}

/** One additional MCP/web source that returned a byte-identical passage. */
export interface ExternalSighting {
  name: string;
  path: string;
  locator?: string;
  seenAt?: string;
}

/**
 * Epistemic status is orthogonal to `verdict`: verdict says how strongly a passage
 * supports a claim, status says whether the claim itself may be treated as fact.
 * A model-generated but unverified claim must never silently become a fact.
 */
export type EpistemicStatus = 'verified_fact' | 'working_hypothesis' | 'contested' | 'rejected';

/** Immutable audit record of one human-AI co-writing action in the manuscript. */
export interface CowriteLog {
  id: number;
  draft_id: number | null;
  instruction: string;
  mode: string;
  selection: string;
  result: string;
  epistemic_status: EpistemicStatus;
  verdict: Verdict;
  evidence_count: number;
  model: string;
  warning: string;
  created_at: string;
}

/** One point in a document's version history. */
export interface DocSnapshot {
  id: number;
  doc_key: string;
  title: string;
  content: string;
  hash: string;
  origin: 'ai' | 'human' | 'pre-ai';
  reason: string;
  draft_id: number | null;
  created_at: string;
}

export interface StyleMemory {
  id: number;
  doc_type: string;
  category: 'term' | 'banned' | 'sentence' | 'example';
  surface: string;
  value: string;
  source: 'manual' | 'draft' | 'diff';
  source_label: string;
  weight: number;
  created_at: string;
}

export interface EvidenceCard {
  id: number;
  draft_id: number | null;
  claim: string;
  verdict: Verdict;
  source_document_id: number | null;
  source_path: string;
  source_file_hash: string;
  offset_start: number;
  offset_end: number;
  page: number;
  line_start: number;
  line_end: number;
  quote: string;
  confidence: number;
  created_at: string;
  source_kind: 'local' | 'sag' | ExternalKind;
  /** True when the cited passage comes from the draft's own imported source (self-certification). */
  self_reference: number;
  /** Replay produced a quote mismatch; distinct from a missing source document. */
  citation_invalid: number;
  source_heading: string;
  epistemic_status: EpistemicStatus;
  /** Applicability boundary / evidence still needed before the claim can be relied on. */
  conditions: string;
  review_status: ReviewStatus;
  decision_id: number | null;
  suggestion: string;
  suggestion_source: SuggestionSource;
  suggestion_target: string;
  suggestion_status: SuggestionStatus;
  /** Times this claim/passage pair was verified; 1 means first observation. */
  recheck_count?: number;
  last_checked_at?: string;
  /** JSON array of other external sources that returned the same passage. */
  also_seen_in?: string;
  /** Lexical relevance of the cited quote to the claim (0..1); drives card order. */
  relevance?: number;
  /** True when the quote was located verbatim but shares little wording with the claim. */
  low_relevance?: number;
  /** This passage's own position on the claim; may differ from the overall verdict. */
  stance_note?: string;
}

export type SuggestionSource = '' | 'model' | 'rule';
export type SuggestionStatus = 'pending' | 'accepted' | 'dismissed';

export interface EvidenceCardStatus extends EvidenceCard {
  stale: boolean;
  staleReason: string;
  tier: 'project' | 'general' | 'sag' | ExternalKind;
  libraryId: number | null;
  libraryName: string;
}

/** Review state written back by manual conflict decisions. */
export type ReviewStatus = 'pending' | 'accepted' | 'superseded' | 'reviewed';

export type ConflictAction = 'accept_support' | 'accept_contradict' | 'accept_qualify' | 'keep_both' | 'dismiss';

export interface ConflictDecision {
  id: number;
  draft_id: number;
  claim_key: string;
  claim: string;
  action: ConflictAction;
  note: string;
  card_ids: string;
  created_at: string;
  updated_at: string;
}

export interface UsageEvent {
  id: number;
  draft_id: number | null;
  tool: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  created_at: string;
}

export interface UsageBucket {
  name: string;
  calls: number;
  totalTokens: number;
}

export interface UsageSummary {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  byTool: UsageBucket[];
  byModel: UsageBucket[];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS libraries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'general' CHECK(scope IN ('project','general','mcp')),
  derived INTEGER NOT NULL DEFAULT 0,
  draft_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  title TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  char_count INTEGER NOT NULL DEFAULT 0,
  indexed_at TEXT NOT NULL DEFAULT (datetime('now')),
  /** Offset basis: the normalized page-joined text passages were cut from. */
  content_text TEXT NOT NULL DEFAULT '',
  /** JSON PageSpan[]: page → [offsetStart, offsetEnd) inside content_text. */
  page_map TEXT NOT NULL DEFAULT '[]',
  source_size INTEGER NOT NULL DEFAULT 0,
  source_mtime INTEGER NOT NULL DEFAULT 0,
  UNIQUE(library_id, path)
);

CREATE TABLE IF NOT EXISTS passages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  offset_start INTEGER NOT NULL,
  offset_end INTEGER NOT NULL,
  text TEXT NOT NULL,
  heading TEXT NOT NULL DEFAULT '',
  page INTEGER NOT NULL DEFAULT 1,
  /** OCR sample too short to be independently citable; preview and human review only. */
  preview_only INTEGER NOT NULL DEFAULT 0,
  /** Retrieval-normalized text; the raw text column stays byte-exact so citation offsets keep verifying. */
  index_text TEXT NOT NULL DEFAULT '',
  UNIQUE(document_id, chunk_index)
);

CREATE VIRTUAL TABLE IF NOT EXISTS passages_fts USING fts5(
  index_text,
  heading,
  content='passages',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS passages_ai AFTER INSERT ON passages BEGIN
  INSERT INTO passages_fts(rowid, index_text, heading) VALUES (new.id, new.index_text, new.heading);
END;
CREATE TRIGGER IF NOT EXISTS passages_ad AFTER DELETE ON passages BEGIN
  INSERT INTO passages_fts(passages_fts, rowid, index_text, heading) VALUES('delete', old.id, old.index_text, old.heading);
END;
CREATE TRIGGER IF NOT EXISTS passages_au AFTER UPDATE ON passages BEGIN
  INSERT INTO passages_fts(passages_fts, rowid, index_text, heading) VALUES('delete', old.id, old.index_text, old.heading);
  INSERT INTO passages_fts(rowid, index_text, heading) VALUES (new.id, new.index_text, new.heading);
END;

CREATE TABLE IF NOT EXISTS sag_snippets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_path TEXT NOT NULL,
  heading TEXT NOT NULL DEFAULT '',
  start_line INTEGER NOT NULL DEFAULT 1,
  end_line INTEGER NOT NULL DEFAULT 1,
  text TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(source_path, start_line, end_line, file_hash)
);

CREATE TABLE IF NOT EXISTS external_snippets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK(kind IN ('mcp','web')),
  source_path TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  heading TEXT NOT NULL DEFAULT '',
  line_start INTEGER NOT NULL DEFAULT 0,
  line_end INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  also_seen_in TEXT NOT NULL DEFAULT '',
  fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(kind, source_path, file_hash)
);

CREATE TABLE IF NOT EXISTS mcp_source_stats (
  source_id INTEGER NOT NULL REFERENCES mcp_sources(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  empty INTEGER NOT NULL DEFAULT 0,
  filtered INTEGER NOT NULL DEFAULT 0,
  hits INTEGER NOT NULL DEFAULT 0,
  total_ms INTEGER NOT NULL DEFAULT 0,
  max_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(source_id, day)
);

CREATE TABLE IF NOT EXISTS drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL DEFAULT 'Untitled',
  content TEXT NOT NULL DEFAULT '',
  source_path TEXT NOT NULL DEFAULT '',
  source_hash TEXT NOT NULL DEFAULT '',
  exported_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS evidence_cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  draft_id INTEGER REFERENCES drafts(id) ON DELETE CASCADE,
  claim TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK(verdict IN ('support','contradict','qualify','unclear')),
  source_document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  source_path TEXT NOT NULL,
  source_file_hash TEXT NOT NULL,
  offset_start INTEGER NOT NULL,
  offset_end INTEGER NOT NULL,
  page INTEGER NOT NULL DEFAULT 1,
  line_start INTEGER NOT NULL DEFAULT 0,
  line_end INTEGER NOT NULL DEFAULT 0,
  quote TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0,
  source_kind TEXT NOT NULL DEFAULT 'local' CHECK(source_kind IN ('local','sag','mcp','web')),
  self_reference INTEGER NOT NULL DEFAULT 0,
  citation_invalid INTEGER NOT NULL DEFAULT 0,
  source_heading TEXT NOT NULL DEFAULT '',
  epistemic_status TEXT NOT NULL DEFAULT 'working_hypothesis',
  conditions TEXT NOT NULL DEFAULT '',
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK(review_status IN ('pending','accepted','superseded','reviewed')),
  decision_id INTEGER,
  suggestion TEXT NOT NULL DEFAULT '',
  suggestion_source TEXT NOT NULL DEFAULT '' CHECK(suggestion_source IN ('','model','rule')),
  suggestion_target TEXT NOT NULL DEFAULT '',
  suggestion_status TEXT NOT NULL DEFAULT 'pending' CHECK(suggestion_status IN ('pending','accepted','dismissed')),
  /** JSON array of other external sources that returned the same passage. */
  also_seen_in TEXT NOT NULL DEFAULT '',
  /** Lexical relevance of the cited quote to the claim (0..1); drives card order. */
  relevance REAL NOT NULL DEFAULT 0,
  /** 1 = located verbatim but weak lexical overlap; shown last, still reviewable. */
  low_relevance INTEGER NOT NULL DEFAULT 0,
  /** Why this passage takes its own stance on the claim (<=200 chars, Chinese). */
  stance_note TEXT NOT NULL DEFAULT '',
  /** How many times this claim was re-verified against the same passage (1 = first). */
  recheck_count INTEGER NOT NULL DEFAULT 1,
  last_checked_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS conflict_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  claim_key TEXT NOT NULL,
  claim TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('accept_support','accept_contradict','accept_qualify','keep_both','dismiss')),
  note TEXT NOT NULL DEFAULT '',
  card_ids TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(draft_id, claim_key)
);

CREATE INDEX IF NOT EXISTS idx_decisions_draft ON conflict_decisions(draft_id);

/** Human-AI co-writing audit trail: what instruction produced what text, with which evidence. */
-- Manuscript version snapshots. Unlike draft-backups (a shrink-guard artefact
-- on disk), these are addressable rows keyed by the open document, so the add-in
-- can attribute each stretch of change to AI or to the author's own hand.
-- Manuscript style memory. Deliberately NOT linked to documents/passages: style
-- is the author's habit, not evidence, and must never be retrieved as a citable
-- source (that would let an old draft "prove" a claim in a new one).
-- Each row is one learned preference under a document type; multiple rows of a
-- category form that type's style brief.
CREATE TABLE IF NOT EXISTS style_memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_type TEXT NOT NULL,
  -- category: term (preferred wording), banned (never used), sentence (length/pattern), example (representative line)
  category TEXT NOT NULL CHECK(category IN ('term','banned','sentence','example')),
  -- surface is the trigger phrase (a banned term, or the "from" side of a term pair); value is the preferred form / note.
  surface TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  -- provenance: manual | draft (learned from a finished manuscript) | diff (learned from the author's edits)
  source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','draft','diff')),
  source_label TEXT NOT NULL DEFAULT '',
  weight REAL NOT NULL DEFAULT 1.0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(doc_type, category, surface)
);
CREATE INDEX IF NOT EXISTS idx_style_memories_type ON style_memories(doc_type, category);

CREATE TABLE IF NOT EXISTS doc_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_key TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  hash TEXT NOT NULL,
  origin TEXT NOT NULL CHECK(origin IN ('ai','human','pre-ai')),
  reason TEXT NOT NULL DEFAULT '',
  draft_id INTEGER REFERENCES drafts(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_doc_snapshots_key ON doc_snapshots(doc_key, id);

CREATE TABLE IF NOT EXISTS cowrite_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  draft_id INTEGER REFERENCES drafts(id) ON DELETE SET NULL,
  instruction TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'replace',
  selection TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '',
  epistemic_status TEXT NOT NULL DEFAULT 'working_hypothesis',
  verdict TEXT NOT NULL DEFAULT 'unclear',
  evidence_count INTEGER NOT NULL DEFAULT 0,
  model TEXT NOT NULL DEFAULT '',
  warning TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_cowrite_draft ON cowrite_log(draft_id);

CREATE TABLE IF NOT EXISTS usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  draft_id INTEGER REFERENCES drafts(id) ON DELETE SET NULL,
  tool TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS mcp_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  transport TEXT NOT NULL DEFAULT 'stdio' CHECK(transport IN ('stdio','http')),
  command TEXT NOT NULL DEFAULT '',
  args TEXT NOT NULL DEFAULT '[]',
  url TEXT NOT NULL DEFAULT '',
  headers TEXT NOT NULL DEFAULT '{}',
  tool_name TEXT NOT NULL DEFAULT '',
  default_args TEXT NOT NULL DEFAULT '{}',
  capabilities TEXT NOT NULL DEFAULT '{}',
  paths TEXT NOT NULL DEFAULT '[]',
  weight REAL NOT NULL DEFAULT 1,
  max_queries INTEGER NOT NULL DEFAULT 3,
  min_coverage REAL NOT NULL DEFAULT 0.2,
  enabled INTEGER NOT NULL DEFAULT 1,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

/** Persistent verification cache. Key includes text + passage fingerprints + model fingerprint. */
CREATE TABLE IF NOT EXISTS verification_cache (
  cache_key TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  payload TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT NOT NULL DEFAULT (datetime('now'))
);

/** Local semantic embedding vectors. One row per passage per model; BLOB is Float32 little-endian. */
CREATE TABLE IF NOT EXISTS passage_embeddings (
  passage_id INTEGER NOT NULL REFERENCES passages(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (passage_id, model)
);
CREATE INDEX IF NOT EXISTS idx_documents_library ON documents(library_id);
CREATE INDEX IF NOT EXISTS idx_passages_document ON passages(document_id);
CREATE INDEX IF NOT EXISTS idx_cards_draft ON evidence_cards(draft_id);
CREATE INDEX IF NOT EXISTS idx_usage_created_at ON usage_events(created_at);
-- Vector lookups filter by model key alone; without this every query scans all rows.
CREATE INDEX IF NOT EXISTS idx_embeddings_model ON passage_embeddings(model);
`;

export function fileHash(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Parse the persisted `also_seen_in` JSON, tolerating legacy empty values. */
export function parseSightings(raw: string | undefined | null): ExternalSighting[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    return value.filter((entry): entry is ExternalSighting =>
      Boolean(entry) && typeof entry === 'object' && typeof (entry as ExternalSighting).name === 'string');
  } catch {
    return [];
  }
}

/**
 * SAG2-style relevance weighting: rank a merged set of FTS5 and substring rows by how
 * many distinct query terms a passage actually covers, with a bonus for heading hits.
 * FTS5 bm25 (stored in `rank`, lower is better) is the primary signal; coverage is the
 * tie-breaker that rescues Chinese passages which unicode61 cannot tokenize and which
 * the substring fallback previously inserted with a flat rank of 100 (destroying order).
 */
export function rankPassagesByCoverage<T extends { heading: string; text: string; index_text?: string; rank: number }>(
  rows: T[],
  terms: string[],
): T[] {
  const needles = terms
    .map((term) => term.toLowerCase())
    .filter((term) => term.length > 0);
  if (needles.length === 0) return rows;

  // Term weights by rarity within this candidate set.
  //
  // Counting every term equally let a generic word decide the order. Verifying
  // "商业银行的杠杆率不得低于百分之四" against the statute library, 杠杆率 matched two
  // passages and 银行 many, so the two rows that actually discuss the ratio were
  // pushed out of the top six by rows that merely mention a bank. The narrow term is
  // the one that identifies the passage, so it must weigh more — the same intuition as
  // IDF, estimated from the rows in hand rather than the whole corpus.
  const total = Math.max(1, rows.length);
  const weightOf = (needle: string): number => {
    let df = 0;
    for (const row of rows) {
      const haystack = `${row.heading ?? ''} ${row.index_text || row.text || ''}`.toLowerCase();
      if (haystack.includes(needle)) df += 1;
    }
    // A term in every row carries no discriminating power; a term in one row is the
    // strongest signal available. Floored at 0.25 so a ubiquitous word still counts.
    return Math.log(1 + total / Math.max(1, df));
  };
  const weights = new Map(needles.map((needle) => [needle, weightOf(needle)]));

  const score = (row: T): number => {
    const heading = (row.heading ?? '').toLowerCase();
    // Prefer the retrieval-normalized copy so spaced OCR text still counts as a hit.
    const text = (row.index_text || row.text || '').toLowerCase();
    let coverage = 0;
    for (const needle of needles) {
      const weight = weights.get(needle) ?? 1;
      if (heading.includes(needle)) coverage += weight * 2;
      else if (text.includes(needle)) coverage += weight;
    }
    return coverage;
  };
  // Combined score rather than a strict lexicographic order.
  //
  // bm25-first (the previous rule) let a short passage matching one common term beat a
  // long passage matching all of them: measured on the statute library, a 372-character
  // page of chart captions outranked the 477-character passage containing 银行 + 金融 +
  // 科技金融. Coverage-as-tie-break never rescued it either, because bm25 is a float
  // and two rows practically never tie.
  //
  // Pure coverage swings too far the other way and ignores how well a term is matched.
  // Here coverage dominates but bm25 still counts: a passage one term short can win if
  // bm25 likes it enough, and a marginally better bm25 cannot overturn a full term
  // deficit. Rank is inverted (`1/rank`) and bounded so it can shift the result by at
  // most one coverage level.
  const bm25Bonus = (row: T): number => {
    if (!Number.isFinite(row.rank) || row.rank <= 0) return 0;
    return Math.min(1, 1 / row.rank);
  };
  return [...rows].sort((a, b) => {
    const delta = (score(b) + bm25Bonus(b)) - (score(a) + bm25Bonus(a));
    if (delta !== 0) return delta;
    return a.rank - b.rank;
  });
}

export class Store {
  readonly db: Database.Database;
  /** Where draft backups live. Kept here so *every* writer passes the same gate. */
  private readonly dataDir: string;

  /** Bumped on every vector write so in-memory caches can invalidate cheaply. */
  private embeddingGenerationCounter = 0;

  constructor(config: AppConfig) {
    this.dataDir = config.dataDir;
    this.db = new Database(config.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  private migrate(): void {
    const libraryColumns = this.db.prepare('PRAGMA table_info(libraries)').all() as Array<{ name: string }>;
    if (!libraryColumns.some((c) => c.name === 'scope')) {
      this.db.exec("ALTER TABLE libraries ADD COLUMN scope TEXT NOT NULL DEFAULT 'general'");
    }
    if (!libraryColumns.some((c) => c.name === 'draft_id')) {
      this.db.exec('ALTER TABLE libraries ADD COLUMN draft_id INTEGER');
    }
    if (!libraryColumns.some((c) => c.name === 'derived')) {
      this.db.exec('ALTER TABLE libraries ADD COLUMN derived INTEGER NOT NULL DEFAULT 0');
    }
    const docColumns = this.db.prepare('PRAGMA table_info(documents)').all() as Array<{ name: string }>;
    if (!docColumns.some((c) => c.name === 'content_text')) {
      this.db.exec("ALTER TABLE documents ADD COLUMN content_text TEXT NOT NULL DEFAULT ''");
    }
    if (!docColumns.some((c) => c.name === 'page_map')) {
      this.db.exec("ALTER TABLE documents ADD COLUMN page_map TEXT NOT NULL DEFAULT '[]'");
    }
    if (!docColumns.some((c) => c.name === 'source_size')) {
      this.db.exec('ALTER TABLE documents ADD COLUMN source_size INTEGER NOT NULL DEFAULT 0');
    }
    if (!docColumns.some((c) => c.name === 'source_mtime')) {
      this.db.exec('ALTER TABLE documents ADD COLUMN source_mtime INTEGER NOT NULL DEFAULT 0');
    }
    const columns = this.db.prepare('PRAGMA table_info(passages)').all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === 'page')) {
      this.db.exec('ALTER TABLE passages ADD COLUMN page INTEGER NOT NULL DEFAULT 1');
    }
    if (!columns.some((c) => c.name === 'preview_only')) {
      this.db.exec('ALTER TABLE passages ADD COLUMN preview_only INTEGER NOT NULL DEFAULT 0');
    }
    const hasIndexText = columns.some((c) => c.name === 'index_text');
    if (!hasIndexText) {
      this.db.exec("ALTER TABLE passages ADD COLUMN index_text TEXT NOT NULL DEFAULT ''");
    }
    // Backfill the retrieval-normalized text for legacy rows (OCR output used to be
    // stored as "小 米 集 團", which neither FTS5 nor an embedding model can match).
    const unnormalized = this.db
      .prepare("SELECT id, text FROM passages WHERE index_text = ''")
      .all() as Array<{ id: number; text: string }>;
    if (unnormalized.length > 0) {
      const update = this.db.prepare('UPDATE passages SET index_text = ? WHERE id = ?');
      this.db.transaction(() => {
        for (const row of unnormalized) update.run(normalizeIndexText(row.text ?? ''), row.id);
      })();
    }
    // The FTS index is bound to a column of `passages`; rebuild it when the bound
    // column changed from `text` to `index_text`.
    const ftsSql = (this.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'passages_fts'")
      .get() as { sql?: string } | undefined)?.sql ?? '';
    if (ftsSql && !ftsSql.includes('index_text')) {
      this.db.exec(`
        DROP TRIGGER IF EXISTS passages_ai;
        DROP TRIGGER IF EXISTS passages_ad;
        DROP TRIGGER IF EXISTS passages_au;
        DROP TABLE IF EXISTS passages_fts;
        CREATE VIRTUAL TABLE passages_fts USING fts5(
          index_text,
          heading,
          content='passages',
          content_rowid='id',
          tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TRIGGER passages_ai AFTER INSERT ON passages BEGIN
          INSERT INTO passages_fts(rowid, index_text, heading) VALUES (new.id, new.index_text, new.heading);
        END;
        CREATE TRIGGER passages_ad AFTER DELETE ON passages BEGIN
          INSERT INTO passages_fts(passages_fts, rowid, index_text, heading) VALUES('delete', old.id, old.index_text, old.heading);
        END;
        CREATE TRIGGER passages_au AFTER UPDATE ON passages BEGIN
          INSERT INTO passages_fts(passages_fts, rowid, index_text, heading) VALUES('delete', old.id, old.index_text, old.heading);
          INSERT INTO passages_fts(rowid, index_text, heading) VALUES (new.id, new.index_text, new.heading);
        END;
      `);
      this.db.exec("INSERT INTO passages_fts(passages_fts) VALUES('rebuild')");
    }
    const draftColumns = this.db.prepare('PRAGMA table_info(drafts)').all() as Array<{ name: string }>;
    if (!draftColumns.some((c) => c.name === 'source_path')) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN source_path TEXT NOT NULL DEFAULT ''");
    }
    if (!draftColumns.some((c) => c.name === 'source_hash')) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN source_hash TEXT NOT NULL DEFAULT ''");
    }
    if (!draftColumns.some((c) => c.name === 'exported_at')) {
      this.db.exec("ALTER TABLE drafts ADD COLUMN exported_at TEXT NOT NULL DEFAULT ''");
    }
    const cardColumns = this.db.prepare('PRAGMA table_info(evidence_cards)').all() as Array<{ name: string }>;
    if (!cardColumns.some((c) => c.name === 'page')) {
      this.db.exec('ALTER TABLE evidence_cards ADD COLUMN page INTEGER NOT NULL DEFAULT 1');
    }
    if (!cardColumns.some((c) => c.name === 'line_start')) {
      this.db.exec('ALTER TABLE evidence_cards ADD COLUMN line_start INTEGER NOT NULL DEFAULT 0');
    }
    if (!cardColumns.some((c) => c.name === 'line_end')) {
      this.db.exec('ALTER TABLE evidence_cards ADD COLUMN line_end INTEGER NOT NULL DEFAULT 0');
    }
    if (!cardColumns.some((c) => c.name === 'review_status')) {
      this.db.exec("ALTER TABLE evidence_cards ADD COLUMN review_status TEXT NOT NULL DEFAULT 'pending'");
    }
    if (!cardColumns.some((c) => c.name === 'decision_id')) {
      this.db.exec('ALTER TABLE evidence_cards ADD COLUMN decision_id INTEGER');
    }
    if (!cardColumns.some((c) => c.name === 'suggestion')) {
      this.db.exec("ALTER TABLE evidence_cards ADD COLUMN suggestion TEXT NOT NULL DEFAULT ''");
    }
    if (!cardColumns.some((c) => c.name === 'suggestion_source')) {
      this.db.exec("ALTER TABLE evidence_cards ADD COLUMN suggestion_source TEXT NOT NULL DEFAULT ''");
    }
    if (!cardColumns.some((c) => c.name === 'suggestion_target')) {
      this.db.exec("ALTER TABLE evidence_cards ADD COLUMN suggestion_target TEXT NOT NULL DEFAULT ''");
    }
    if (!cardColumns.some((c) => c.name === 'suggestion_status')) {
      this.db.exec("ALTER TABLE evidence_cards ADD COLUMN suggestion_status TEXT NOT NULL DEFAULT 'pending'");
    }
    if (!cardColumns.some((c) => c.name === 'self_reference')) {
      this.db.exec('ALTER TABLE evidence_cards ADD COLUMN self_reference INTEGER NOT NULL DEFAULT 0');
    }
    if (!cardColumns.some((c) => c.name === 'source_heading')) {
      this.db.exec("ALTER TABLE evidence_cards ADD COLUMN source_heading TEXT NOT NULL DEFAULT ''");
    }
    if (!cardColumns.some((c) => c.name === 'epistemic_status')) {
      this.db.exec("ALTER TABLE evidence_cards ADD COLUMN epistemic_status TEXT NOT NULL DEFAULT 'working_hypothesis'");
    }
    if (!cardColumns.some((c) => c.name === 'conditions')) {
      this.db.exec("ALTER TABLE evidence_cards ADD COLUMN conditions TEXT NOT NULL DEFAULT ''");
    }
    if (!cardColumns.some((c) => c.name === 'citation_invalid')) {
      this.db.exec('ALTER TABLE evidence_cards ADD COLUMN citation_invalid INTEGER NOT NULL DEFAULT 0');
    }
    // SQLite cannot ALTER a CHECK constraint: rebuild once so mcp/web cards can be stored.
    const cardTable = this.db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'evidence_cards'"
    ).get() as { sql: string } | undefined;
    if (cardTable && !cardTable.sql.includes("'web'")) {
      this.db.exec(`
        PRAGMA foreign_keys = OFF;
        BEGIN;
        CREATE TABLE evidence_cards_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          draft_id INTEGER REFERENCES drafts(id) ON DELETE CASCADE,
          claim TEXT NOT NULL,
          verdict TEXT NOT NULL CHECK(verdict IN ('support','contradict','qualify','unclear')),
          source_document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
          source_path TEXT NOT NULL,
          source_file_hash TEXT NOT NULL,
          offset_start INTEGER NOT NULL,
          offset_end INTEGER NOT NULL,
          page INTEGER NOT NULL DEFAULT 1,
          line_start INTEGER NOT NULL DEFAULT 0,
          line_end INTEGER NOT NULL DEFAULT 0,
          quote TEXT NOT NULL,
          confidence REAL NOT NULL DEFAULT 0,
          source_kind TEXT NOT NULL DEFAULT 'local' CHECK(source_kind IN ('local','sag','mcp','web')),
          self_reference INTEGER NOT NULL DEFAULT 0,
          citation_invalid INTEGER NOT NULL DEFAULT 0,
          source_heading TEXT NOT NULL DEFAULT '',
          epistemic_status TEXT NOT NULL DEFAULT 'working_hypothesis',
          conditions TEXT NOT NULL DEFAULT '',
          review_status TEXT NOT NULL DEFAULT 'pending' CHECK(review_status IN ('pending','accepted','superseded','reviewed')),
          decision_id INTEGER,
          suggestion TEXT NOT NULL DEFAULT '',
          suggestion_source TEXT NOT NULL DEFAULT '' CHECK(suggestion_source IN ('','model','rule')),
          suggestion_target TEXT NOT NULL DEFAULT '',
          suggestion_status TEXT NOT NULL DEFAULT 'pending' CHECK(suggestion_status IN ('pending','accepted','dismissed')),
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO evidence_cards_v2 (id, draft_id, claim, verdict, source_document_id, source_path,
          source_file_hash, offset_start, offset_end, page, line_start, line_end, quote, confidence,
          source_kind, self_reference, citation_invalid, source_heading, epistemic_status, conditions,
          review_status, decision_id, suggestion, suggestion_source, suggestion_target,
          suggestion_status, created_at)
        SELECT id, draft_id, claim, verdict, source_document_id, source_path, source_file_hash,
          offset_start, offset_end, page, line_start, line_end, quote, confidence, source_kind,
          COALESCE(self_reference, 0), COALESCE(citation_invalid, 0), COALESCE(source_heading, ''),
          COALESCE(epistemic_status, 'working_hypothesis'), COALESCE(conditions, ''),
          review_status, decision_id, suggestion, suggestion_source, suggestion_target,
          suggestion_status, created_at
        FROM evidence_cards;
        DROP TABLE evidence_cards;
        ALTER TABLE evidence_cards_v2 RENAME TO evidence_cards;
        COMMIT;
        PRAGMA foreign_keys = ON;
      `);
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_cards_draft ON evidence_cards(draft_id)');
    }
    // Card identity: re-verifying the same claim against the same passage must not
    // append a new row. Runs after the CHECK-constraint rebuild above, which would
    // otherwise drop the index and any freshly added columns.
    const cardIdentityColumns = this.db.prepare('PRAGMA table_info(evidence_cards)').all() as Array<{ name: string }>;
    if (!cardIdentityColumns.some((c) => c.name === 'recheck_count')) {
      this.db.exec('ALTER TABLE evidence_cards ADD COLUMN recheck_count INTEGER NOT NULL DEFAULT 1');
    }
    if (!cardIdentityColumns.some((c) => c.name === 'last_checked_at')) {
      // SQLite refuses a non-constant DEFAULT in ADD COLUMN, so backfill afterwards.
      this.db.exec("ALTER TABLE evidence_cards ADD COLUMN last_checked_at TEXT NOT NULL DEFAULT ''");
      this.db.exec("UPDATE evidence_cards SET last_checked_at = created_at WHERE last_checked_at = ''");
    }
    const hasIdentityIndex = this.db
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type='index' AND name='idx_cards_identity'")
      .get() !== undefined;
    if (!hasIdentityIndex) {
      // Preserve how often each duplicate group had been checked BEFORE collapsing it,
      // so the surviving row reports real history instead of a bare "1".
      this.db.exec(`
        UPDATE evidence_cards
        SET recheck_count = (
          SELECT COUNT(*) FROM evidence_cards c2
          WHERE ifnull(c2.draft_id,0) = ifnull(evidence_cards.draft_id,0)
            AND c2.claim = evidence_cards.claim
            AND c2.verdict = evidence_cards.verdict
            AND c2.source_kind = evidence_cards.source_kind
            AND c2.source_path = evidence_cards.source_path
            AND c2.offset_start = evidence_cards.offset_start
            AND c2.offset_end = evidence_cards.offset_end
        )
      `);
      this.db.prepare(`
        DELETE FROM evidence_cards WHERE id NOT IN (
          SELECT MAX(id) FROM evidence_cards
          GROUP BY ifnull(draft_id, 0), claim, verdict, source_kind, source_path, offset_start, offset_end
        )
      `).run();
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_identity
        ON evidence_cards (ifnull(draft_id, 0), claim, verdict, source_kind, source_path, offset_start, offset_end)
      `);
    }
    // MCP sources may pin extra tool arguments (SAG MCP needs mode=fast).
    const mcpColumns = this.db.prepare('PRAGMA table_info(mcp_sources)').all() as Array<{ name: string }>;
    if (!mcpColumns.some((c) => c.name === 'default_args')) {
      this.db.exec("ALTER TABLE mcp_sources ADD COLUMN default_args TEXT NOT NULL DEFAULT '{}'");
    }
    // Capability probe result + per-source retrieval policy. Without these the
    // bridge had to brute-force argument shapes on every call and could not
    // scope a search to one folder or weight one source above another.
    if (!mcpColumns.some((c) => c.name === 'capabilities')) {
      this.db.exec("ALTER TABLE mcp_sources ADD COLUMN capabilities TEXT NOT NULL DEFAULT '{}'");
    }
    if (!mcpColumns.some((c) => c.name === 'paths')) {
      this.db.exec("ALTER TABLE mcp_sources ADD COLUMN paths TEXT NOT NULL DEFAULT '[]'");
    }
    if (!mcpColumns.some((c) => c.name === 'weight')) {
      this.db.exec('ALTER TABLE mcp_sources ADD COLUMN weight REAL NOT NULL DEFAULT 1');
    }
    if (!mcpColumns.some((c) => c.name === 'max_queries')) {
      this.db.exec('ALTER TABLE mcp_sources ADD COLUMN max_queries INTEGER NOT NULL DEFAULT 3');
    }
    if (!mcpColumns.some((c) => c.name === 'min_coverage')) {
      this.db.exec('ALTER TABLE mcp_sources ADD COLUMN min_coverage REAL NOT NULL DEFAULT 0.2');
    }
    // External snippets now keep the locator the server reported, so a human can
    // re-check a snippet even though it cannot be cited with local offsets.
    const snippetColumns = this.db.prepare('PRAGMA table_info(external_snippets)').all() as Array<{ name: string }>;
    if (!snippetColumns.some((c) => c.name === 'heading')) {
      this.db.exec("ALTER TABLE external_snippets ADD COLUMN heading TEXT NOT NULL DEFAULT ''");
    }
    if (!snippetColumns.some((c) => c.name === 'line_start')) {
      this.db.exec('ALTER TABLE external_snippets ADD COLUMN line_start INTEGER NOT NULL DEFAULT 0');
    }
    if (!snippetColumns.some((c) => c.name === 'line_end')) {
      this.db.exec('ALTER TABLE external_snippets ADD COLUMN line_end INTEGER NOT NULL DEFAULT 0');
    }
    // Which other sources returned the same text. Kept as JSON on the row so the
    // card can say "3 源印证" without a join table for a handful of entries.
    if (!snippetColumns.some((c) => c.name === 'also_seen_in')) {
      this.db.exec("ALTER TABLE external_snippets ADD COLUMN also_seen_in TEXT NOT NULL DEFAULT ''");
    }
    if (!cardColumns.some((c) => c.name === 'also_seen_in')) {
      this.db.exec("ALTER TABLE evidence_cards ADD COLUMN also_seen_in TEXT NOT NULL DEFAULT ''");
    }
    if (!cardColumns.some((c) => c.name === 'relevance')) {
      this.db.exec('ALTER TABLE evidence_cards ADD COLUMN relevance REAL NOT NULL DEFAULT 0');
    }
    if (!cardColumns.some((c) => c.name === 'low_relevance')) {
      this.db.exec('ALTER TABLE evidence_cards ADD COLUMN low_relevance INTEGER NOT NULL DEFAULT 0');
    }
    if (!cardColumns.some((c) => c.name === 'stance_note')) {
      this.db.exec("ALTER TABLE evidence_cards ADD COLUMN stance_note TEXT NOT NULL DEFAULT ''");
    }
  }

  close(): void {
    this.db.close();
  }

  createLibrary(
    name: string,
    description = '',
    scope: LibraryScope = 'general',
    draftId: number | null = null,
    derived = false,
  ): Library {
    const info = this.db
      .prepare('INSERT INTO libraries (name, description, scope, draft_id, derived) VALUES (?,?,?,?,?)')
      .run(name, description, scope, draftId, derived ? 1 : 0);
    return this.getLibrary(Number(info.lastInsertRowid))!;
  }

  /** Mark a library as rebuilt from another source so it is never counted as independent evidence. */
  markLibraryDerived(id: number): void {
    this.db.prepare('UPDATE libraries SET derived = 1 WHERE id = ?').run(id);
  }

  getLibrary(id: number): Library | undefined {
    return this.db.prepare('SELECT * FROM libraries WHERE id = ?').get(id) as Library | undefined;
  }

  listLibraries(scope?: LibraryScope): Library[] {
    return (scope
      ? this.db.prepare('SELECT * FROM libraries WHERE scope = ? ORDER BY id').all(scope)
      : this.db.prepare('SELECT * FROM libraries ORDER BY id').all()) as Library[];
  }

  /** Cheap counts for the library manager; avoids loading passage bodies into the UI. */
  getLibraryStats(): Record<number, LibraryStats> {
    const stats: Record<number, LibraryStats> = {};
    for (const library of this.listLibraries()) stats[library.id] = { documents: 0, passages: 0 };
    const documents = this.db
      .prepare('SELECT library_id, COUNT(*) AS n FROM documents GROUP BY library_id')
      .all() as Array<{ library_id: number; n: number }>;
    for (const row of documents) {
      if (stats[row.library_id]) stats[row.library_id].documents = row.n;
    }
    const passages = this.db
      .prepare(`SELECT d.library_id, COUNT(*) AS n FROM passages p
                JOIN documents d ON d.id = p.document_id GROUP BY d.library_id`)
      .all() as Array<{ library_id: number; n: number }>;
    for (const row of passages) {
      if (stats[row.library_id]) stats[row.library_id].passages = row.n;
    }
    return stats;
  }

  updateLibrary(id: number, name: string, description: string): Library | undefined {
    const info = this.db
      .prepare('UPDATE libraries SET name = ?, description = ? WHERE id = ?')
      .run(name, description, id);
    return info.changes > 0 ? this.getLibrary(id) : undefined;
  }

  /** Cascading foreign keys remove documents, passages and FTS rows with the library. */
  deleteLibrary(id: number): boolean {
    return this.db.prepare('DELETE FROM libraries WHERE id = ?').run(id).changes > 0;
  }

  private projectLibraryName(draftId: number, title: string): string {
    const base = `项目库 #${draftId}${title ? ` · ${title.slice(0, 40)}` : ''}`;
    let name = base;
    let suffix = 2;
    while (this.db.prepare(
      'SELECT 1 FROM libraries WHERE name = ? AND (draft_id IS NULL OR draft_id <> ?)'
    ).get(name, draftId)) {
      name = `${base} (${suffix++})`;
    }
    return name;
  }

  /** One library per draft, created on first use so older drafts work without migration. */
  ensureProjectLibrary(draftId: number): Library {
    const existing = this.db.prepare(
      "SELECT * FROM libraries WHERE scope = 'project' AND draft_id = ?"
    ).get(draftId) as Library | undefined;
    if (existing) return existing;
    const draft = this.getDraft(draftId);
    return this.createLibrary(
      this.projectLibraryName(draftId, draft?.title ?? ''),
      '仅对当前项目可见的项目级参考文件',
      'project',
      draftId,
    );
  }

  /** Keep the bound library label in sync when a project is renamed. */
  syncProjectLibraryName(draftId: number, title: string): void {
    const library = this.getProjectLibrary(draftId);
    if (!library) return;
    const name = this.projectLibraryName(draftId, title);
    if (name !== library.name) {
      this.db.prepare('UPDATE libraries SET name = ? WHERE id = ?').run(name, library.id);
    }
  }

  getProjectLibrary(draftId: number): Library | undefined {
    return this.db.prepare(
      "SELECT * FROM libraries WHERE scope = 'project' AND draft_id = ?"
    ).get(draftId) as Library | undefined;
  }

  /**
   * Find the project bound to a source document, creating one on first use.
   *
   * The Word add-in has no draft id: it only knows which file is open. Binding by
   * `source_path` makes "one document = one project" hold across sessions, so the
   * materials uploaded for a project stay attached to that document instead of
   * piling into whichever draft happened to be newest.
   */
  findOrCreateProjectForSource(path: string, title: string): ProjectView {
    const cleanPath = path.trim();
    const cleanTitle = title.trim() || '未命名项目';
    if (cleanPath) {
      const existing = this.db.prepare(
        'SELECT id FROM drafts WHERE source_path = ? LIMIT 1'
      ).get(cleanPath) as { id: number } | undefined;
      if (existing) return this.getProject(existing.id)!;
    }
    const draft = this.createDraft(cleanTitle, '', cleanPath ? { path: cleanPath, hash: '' } : undefined);
    return this.getProject(draft.id)!;
  }

  /** First project whose title matches, for documents the add-in cannot path-identify. */
  findProjectByTitle(title: string): ProjectView | undefined {
    const clean = title.trim();
    if (!clean) return undefined;
    const row = this.db.prepare(
      'SELECT id FROM drafts WHERE title = ? ORDER BY updated_at DESC LIMIT 1'
    ).get(clean) as { id: number } | undefined;
    return row ? this.getProject(row.id) : undefined;
  }

  /** Bind a document path to an existing project, so later opens resolve to it. */
  attachProjectSource(draftId: number, sourcePath: string): void {
    this.db.prepare('UPDATE drafts SET source_path = ? WHERE id = ?').run(sourcePath.trim(), draftId);
  }

  /** Detach a document from its project without deleting the project or its materials. */
  detachProjectSource(draftId: number): void {
    this.db.prepare("UPDATE drafts SET source_path = '' WHERE id = ?").run(draftId);
  }

  listMcpSources(enabledOnly = false): McpSource[] {
    return (enabledOnly
      ? this.db.prepare('SELECT * FROM mcp_sources WHERE enabled = 1 ORDER BY id').all()
      : this.db.prepare('SELECT * FROM mcp_sources ORDER BY id').all()) as McpSource[];
  }

  getMcpSource(id: number): McpSource | undefined {
    return this.db.prepare('SELECT * FROM mcp_sources WHERE id = ?').get(id) as McpSource | undefined;
  }

  addMcpSource(source: Omit<McpSource, 'id' | 'created_at' | 'enabled'> & { enabled?: number }): McpSource {
    const info = this.db.prepare(`
      INSERT INTO mcp_sources
        (name, transport, command, args, url, headers, tool_name, default_args,
         capabilities, paths, weight, max_queries, min_coverage, enabled, description)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      source.name, source.transport, source.command, source.args, source.url,
      source.headers, source.tool_name, source.default_args ?? '{}',
      source.capabilities ?? '{}', source.paths ?? '[]',
      source.weight ?? 1, source.max_queries ?? 3, source.min_coverage ?? 0.2,
      source.enabled ?? 1, source.description
    );
    return this.getMcpSource(Number(info.lastInsertRowid))!;
  }

  /** Persist a capability probe so the next process start skips the round trip. */
  setMcpCapabilities(id: number, capabilities: string): boolean {
    return this.db.prepare('UPDATE mcp_sources SET capabilities = ? WHERE id = ?')
      .run(capabilities, id).changes > 0;
  }

  /** Update the per-source retrieval policy (scope paths, weight, query budget). */
  updateMcpSourcePolicy(
    id: number,
    patch: { paths?: string; weight?: number; maxQueries?: number; minCoverage?: number },
  ): McpSource | undefined {
    const existing = this.getMcpSource(id);
    if (!existing) return undefined;
    this.db.prepare(`
      UPDATE mcp_sources SET paths = ?, weight = ?, max_queries = ?, min_coverage = ? WHERE id = ?
    `).run(
      patch.paths ?? existing.paths ?? '[]',
      patch.weight ?? existing.weight ?? 1,
      patch.maxQueries ?? existing.max_queries ?? 3,
      patch.minCoverage ?? existing.min_coverage ?? 0.2,
      id,
    );
    return this.getMcpSource(id);
  }

  removeMcpSource(id: number): boolean {
    return this.db.prepare('DELETE FROM mcp_sources WHERE id = ?').run(id).changes > 0;
  }

  setMcpSourceEnabled(id: number, enabled: boolean): boolean {
    return this.db.prepare('UPDATE mcp_sources SET enabled = ? WHERE id = ?')
      .run(enabled ? 1 : 0, id).changes > 0;
  }

  /**
   * @param content Authoritative offset basis (the page-joined normalized text
   *   passages were cut from), NOT a re-joined copy of chunk texts — those differ
   *   by trimming and separators, which silently breaks every citation offset.
   * @param options.pageMap page → character range inside `content`.
   * @param options.sourceHash hash of the source bytes; lets a file-backed document
   *   keep a stable identity even when the extracted text changes.
   */
  upsertDocument(
    libraryId: number,
    path: string,
    title: string,
    content: string,
    options: {
      pageMap?: PageSpan[];
      sourceHash?: string;
      sourceSize?: number;
      sourceMtime?: number;
    } = {},
  ): Document {
    const hash = options.sourceHash ?? fileHash(content);
    const pageMap = JSON.stringify(options.pageMap ?? [{ page: 1, offsetStart: 0, offsetEnd: content.length }]);
    const existing = this.db
      .prepare('SELECT * FROM documents WHERE library_id = ? AND path = ?')
      .get(libraryId, path) as Document | undefined;

    if (existing && existing.file_hash === hash && existing.content_text === content) return existing;

    const tx = this.db.transaction(() => {
      if (existing) {
        this.db.prepare('DELETE FROM passages WHERE document_id = ?').run(existing.id);
        this.db
          .prepare(`UPDATE documents SET title=?, file_hash=?, char_count=?, content_text=?, page_map=?,
                    source_size=?, source_mtime=?, indexed_at=datetime('now') WHERE id=?`)
          .run(
            title, hash, content.length, content, pageMap,
            options.sourceSize ?? 0, options.sourceMtime ?? 0, existing.id,
          );
        return existing.id;
      }
      const info = this.db
        .prepare(`INSERT INTO documents (library_id, path, title, file_hash, char_count,
                  content_text, page_map, source_size, source_mtime) VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(
          libraryId, path, title, hash, content.length,
          content, pageMap, options.sourceSize ?? 0, options.sourceMtime ?? 0,
        );
      return Number(info.lastInsertRowid);
    });

    const docId = tx();
    return this.getDocument(docId)!;
  }

  /**
   * Full text + page map for offset-based reads. Kept out of `getDocument` on
   * purpose: `SELECT *` on a 415-page PDF would drag ~300 KB through every card query.
   */
  getDocumentContent(id: number): { text: string; pageMap: PageSpan[] } | undefined {
    const row = this.db
      .prepare('SELECT content_text, char_count FROM documents WHERE id = ?')
      .get(id) as { content_text: string; char_count: number } | undefined;
    if (!row) return undefined;
    return {
      text: row.content_text ?? '',
      pageMap: this.readPageMap(id, row.content_text ?? '', row.char_count ?? 0),
    };
  }

  /** Fill in content_text for documents imported before the column existed. */
  setDocumentContent(id: number, text: string, pageMap: PageSpan[]): void {
    this.db
      .prepare('UPDATE documents SET content_text = ?, page_map = ?, char_count = ? WHERE id = ?')
      .run(text, JSON.stringify(pageMap), text.length, id);
  }

  private readPageMap(id: number, text: string, charCount: number): PageSpan[] {
    const raw = this.db.prepare('SELECT page_map FROM documents WHERE id = ?').get(id) as
      | { page_map?: string }
      | undefined;
    try {
      const parsed = JSON.parse(raw?.page_map || '[]') as PageSpan[];
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      // fall through to a single-page map
    }
    return [{ page: 1, offsetStart: 0, offsetEnd: text.length || charCount }];
  }

  getDocument(id: number): Document | undefined {
    // Metadata only; content_text is fetched via getDocumentContent().
    return this.db.prepare(`
      SELECT id, library_id, path, title, file_hash, char_count, indexed_at, source_size, source_mtime
      FROM documents WHERE id = ?
    `).get(id) as Document | undefined;
  }

  insertPassages(documentId: number, passages: Array<Omit<Passage, 'id' | 'document_id'> & { page?: number; previewOnly?: boolean }>): void {
    const stmt = this.db.prepare(
      'INSERT OR REPLACE INTO passages (document_id, chunk_index, offset_start, offset_end, text, index_text, heading, page, preview_only) VALUES (?,?,?,?,?,?,?,?,?)'
    );
    this.db.transaction(() => {
      for (const p of passages) {
        stmt.run(
          documentId, p.chunk_index, p.offset_start, p.offset_end, p.text,
          normalizeIndexText(p.text ?? ''), p.heading, p.page ?? 1, p.previewOnly ? 1 : 0,
        );
      }
    })();
  }

  searchPassages(
    rawQuery: string,
    limit = 10,
    options: { libraryId?: number; excludeLibraryId?: number; libraryIds?: number[] } = {},
  ): Array<Passage & { document_path: string; file_hash: string; title: string; rank: number; library_id: number; library_name: string; library_scope: string; library_derived: number }> {
    // Stored text is folded to simplified, so the query is too. Spacing is NOT
    // collapsed here: whitespace in a query separates search terms.
    const query = toSimplified(rawQuery);
    type SearchRow = Passage & { document_path: string; file_hash: string; title: string; rank: number; library_id: number; library_name: string; library_scope: string; library_derived: number };
    const filters: string[] = [];
    const filterParams: Array<string | number> = [];
    if (options.libraryId) {
      filters.push('d.library_id = ?');
      filterParams.push(options.libraryId);
    }
    if (options.libraryIds && options.libraryIds.length > 0) {
      const ids = [...new Set(options.libraryIds)].filter((id) => Number.isInteger(id) && id > 0);
      if (ids.length === 0) return [];
      filters.push(`d.library_id IN (${ids.map(() => '?').join(',')})`);
      filterParams.push(...ids);
    }
    if (options.excludeLibraryId) {
      filters.push('d.library_id != ?');
      filterParams.push(options.excludeLibraryId);
    }
    const filterSql = filters.length ? ` AND ${filters.join(' AND ')}` : '';

    const rows = this.db.prepare(`
      SELECT p.*, d.path AS document_path, d.file_hash, d.title,
             d.library_id, l.name AS library_name, l.scope AS library_scope, l.derived AS library_derived,
             bm25(passages_fts) AS rank
      FROM passages_fts
      JOIN passages p ON p.id = passages_fts.rowid
      JOIN documents d ON d.id = p.document_id
      JOIN libraries l ON l.id = d.library_id
      WHERE passages_fts MATCH ?${filterSql}
      ORDER BY rank
      LIMIT ?
    `).all(query, ...filterParams, limit) as SearchRow[];

    // FTS5 unicode61 treats a run of CJK characters as one token, so "证据锚定" cannot
    // match inside "项目专属证据锚定材料". Add substring fallback for Chinese queries.
    if (!/[\u3400-\u9fff]/.test(query)) return rows;
    const terms = query.replace(/["*():]/g, ' ')
      .split(/\s+/).map((term) => term.trim()).filter((term) => term && !/^OR$/i.test(term));
    if (terms.length === 0) return rows;
    // Parenthesise the OR group: `a OR b AND filter` parses as `a OR (b AND filter)`,
    // which silently drops the library scope for every clause but the last one.
    //
    // Query one term at a time rather than OR-ing them into a single window.
    //
    // A combined LIKE with ORDER BY p.id returns the lowest ids that mention ANY term,
    // so a ubiquitous token crowds out the rare one that identifies the passage. For
    // "杠杆率 商业银行 4%" the library has 10 rows containing 杠杆率, 178 containing
    // 商业银行 and 221 containing 4%; the OR window filled with rows matching only 4%
    // and the passage holding all three (id 292) never entered it at any window size.
    // Per-term queries bound each term's contribution, so the ten rows that actually
    // discuss the ratio always make it into the pool for ranking.
    const perTermLimit = Math.max(limit * 3, 30);
    const seenLike = new Set<number>();
    const likeRows: SearchRow[] = [];
    for (const term of terms) {
      const clause = '(p.index_text LIKE ? OR p.heading LIKE ?)';
      const fetched = this.db.prepare(`
        SELECT p.*, d.path AS document_path, d.file_hash, d.title,
               d.library_id, l.name AS library_name, l.scope AS library_scope, l.derived AS library_derived,
               100.0 AS rank
        FROM passages p
        JOIN documents d ON d.id = p.document_id
        JOIN libraries l ON l.id = d.library_id
        WHERE ${clause}${filterSql}
        ORDER BY p.id
        LIMIT ?
      `).all(`%${term}%`, `%${term}%`, ...filterParams, perTermLimit) as SearchRow[];
      for (const row of fetched) {
        if (seenLike.has(row.id)) continue;
        seenLike.add(row.id);
        likeRows.push(row);
      }
    }
    const seen = new Set(rows.map((row) => row.id));
    const merged = [...rows, ...likeRows.filter((row) => !seen.has(row.id))];
    return rankPassagesByCoverage(merged, terms).slice(0, limit);
  }

  readPassage(passageId: number): Passage | undefined {
    return this.db.prepare('SELECT * FROM passages WHERE id = ?').get(passageId) as Passage | undefined;
  }

  // ---- Local semantic embeddings (opt-in; see src/embedding.ts) ----

  /** Read one passage embedding. Returns undefined when not indexed for this model. */
  readEmbedding(passageId: number, model: string): number[] | undefined {
    const row = this.db.prepare('SELECT vector FROM passage_embeddings WHERE passage_id = ? AND model = ?')
      .get(passageId, model) as { vector: Buffer } | undefined;
    if (!row) return undefined;
    const buf = row.vector;
    const out = new Array<number>(Math.floor(buf.length / 4));
    for (let i = 0; i < out.length; i += 1) out[i] = buf.readFloatLE(i * 4);
    return out;
  }

  /** Read many embeddings in one query. Avoids the per-row N+1 scan during ranking. */
  readEmbeddings(passageIds: number[], model: string, dim?: number): Map<number, number[]> {
    const out = new Map<number, number[]>();
    const ids = [...new Set(passageIds)].filter((id) => Number.isInteger(id) && id > 0);
    if (ids.length === 0) return out;
    const placeholders = ids.map(() => '?').join(',');
    // Filtering by dim in SQL skips decoding rows from a stale index whose width no
    // longer matches the query vector (a 512-dim vector can never match a 1024-dim one).
    const sql = dim
      ? `SELECT passage_id, vector FROM passage_embeddings WHERE model = ? AND dim = ? AND passage_id IN (${placeholders})`
      : `SELECT passage_id, vector FROM passage_embeddings WHERE model = ? AND passage_id IN (${placeholders})`;
    const params = dim ? [model, dim, ...ids] : [model, ...ids];
    const rows = this.db.prepare(sql).all(...params) as Array<{ passage_id: number; vector: Buffer }>;
    for (const row of rows) {
      const buf = row.vector;
      const vector = new Array<number>(Math.floor(buf.length / 4));
      for (let i = 0; i < vector.length; i += 1) vector[i] = buf.readFloatLE(i * 4);
      out.set(row.passage_id, vector);
    }
    return out;
  }

  /** Vector width actually stored for a model, if anything is indexed yet. */
  embeddingDim(model: string): number | undefined {
    const row = this.db.prepare('SELECT dim FROM passage_embeddings WHERE model = ? LIMIT 1')
      .get(model) as { dim: number } | undefined;
    return row?.dim;
  }

  /** Persist a passage embedding, replacing any prior vector for the same model. */
  writeEmbedding(passageId: number, model: string, vector: number[]): void {
    const buf = Buffer.alloc(vector.length * 4);
    for (let i = 0; i < vector.length; i += 1) buf.writeFloatLE(vector[i], i * 4);
    this.db.prepare(`
      INSERT INTO passage_embeddings(passage_id, model, dim, vector)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(passage_id, model) DO UPDATE SET dim = excluded.dim, vector = excluded.vector, created_at = datetime('now')
    `).run(passageId, model, vector.length, buf);
    this.embeddingGenerationCounter += 1;
  }

  /** Monotonic counter: any cache keyed on it is invalidated by the next vector write. */
  embeddingGeneration(): number {
    return this.embeddingGenerationCounter;
  }

  /** Passage IDs indexed for a model (optionally restricted to a set of libraries). */
  indexedEmbeddingIds(model: string, libraryIds?: number[]): number[] {
    let sql = 'SELECT e.passage_id AS id FROM passage_embeddings e';
    const params: unknown[] = [model];
    if (libraryIds && libraryIds.length > 0) {
      sql += ' JOIN passages p ON p.id = e.passage_id JOIN documents d ON d.id = p.document_id';
      sql += ` WHERE e.model = ? AND d.library_id IN (${libraryIds.map(() => '?').join(',')})`;
      params.push(...libraryIds);
    } else {
      sql += ' WHERE e.model = ?';
    }
    return (this.db.prepare(sql).all(...params) as Array<{ id: number }>).map((row) => row.id);
  }

  /** Count of indexed passages and total passages, for UI status. */
  embeddingStats(model: string): { indexed: number; total: number } {
    const indexed = (this.db.prepare('SELECT count(*) AS n FROM passage_embeddings WHERE model = ?').get(model) as { n: number }).n;
    const total = (this.db.prepare('SELECT count(*) AS n FROM passages').get() as { n: number }).n;
    return { indexed, total };
  }

  /** Every model key currently holding vectors, with row counts — used by GC and status. */
  embeddingKeys(): Array<{ model: string; rows: number }> {
    return this.db
      .prepare('SELECT model, COUNT(*) AS rows FROM passage_embeddings GROUP BY model ORDER BY rows DESC')
      .all() as Array<{ model: string; rows: number }>;
  }

  /**
   * Drop vectors belonging to any model key except `keep`.
   *
   * Changing the embedding model or the text version leaves a full parallel index
   * behind (this DB had four: bare model, #ctx1, #ctx2 and the remote 1024-dim key).
   * Those rows are never read again — they only grow the file — so they are purged
   * whenever the active key is known.
   */
  pruneEmbeddings(keep: string): number {
    const removed = this.db.prepare('DELETE FROM passage_embeddings WHERE model <> ?').run(keep).changes;
    if (removed > 0) this.embeddingGenerationCounter += 1;
    return removed;
  }

  /**
   * Persist a card, collapsing re-verifications of the same claim against the same
   * passage into one row.
   *
   * Without this, every cache miss appended a new row: one draft accumulated 109
   * cards of which 30 groups were byte-identical, inflating the verdict counters and
   * making the conflict detector read duplicate cards as independent corroboration.
   * A repeated check refreshes the verdict/quote and bumps recheck_count instead.
   */
  addEvidenceCard(card: Omit<EvidenceCard,
    'id' | 'created_at' | 'line_start' | 'line_end' | 'review_status' | 'decision_id'
    | 'suggestion' | 'suggestion_source' | 'suggestion_target' | 'suggestion_status'
    | 'self_reference' | 'citation_invalid' | 'source_heading' | 'epistemic_status' | 'conditions'
    | 'relevance' | 'low_relevance' | 'stance_note'
  > & {
    line_start?: number;
    line_end?: number;
    suggestion?: string;
    suggestion_source?: SuggestionSource;
    suggestion_target?: string;
    self_reference?: boolean;
    citation_invalid?: boolean;
    source_heading?: string;
    epistemic_status?: EpistemicStatus;
    conditions?: string;
    also_seen_in?: string;
    relevance?: number;
    low_relevance?: boolean;
    stance_note?: string;
  }): EvidenceCard {
    const existing = this.findEvidenceCardIdentity(card);
    if (existing) {
      this.db.prepare(`
        UPDATE evidence_cards SET
          verdict = ?, quote = ?, confidence = ?, page = ?, line_start = ?, line_end = ?,
          source_heading = ?, epistemic_status = ?, conditions = ?, citation_invalid = ?,
          self_reference = ?, source_document_id = ?, source_file_hash = ?,
          also_seen_in = CASE WHEN also_seen_in = '' THEN ? ELSE also_seen_in END,
          relevance = ?, low_relevance = ?, stance_note = ?,
          recheck_count = recheck_count + 1, last_checked_at = datetime('now')
        WHERE id = ?
      `).run(
        card.verdict, card.quote, card.confidence, card.page ?? 1,
        card.line_start ?? existing.line_start, card.line_end ?? existing.line_end,
        card.source_heading ?? existing.source_heading,
        card.epistemic_status ?? existing.epistemic_status,
        card.conditions ?? existing.conditions,
        card.citation_invalid ? 1 : 0, card.self_reference ? 1 : 0,
        card.source_document_id ?? existing.source_document_id,
        card.source_file_hash, card.also_seen_in ?? '',
        card.relevance ?? 0, card.low_relevance ? 1 : 0, card.stance_note ?? '',
        existing.id,
      );
      return this.db.prepare('SELECT * FROM evidence_cards WHERE id = ?').get(existing.id) as EvidenceCard;
    }

    const info = this.db.prepare(`
      INSERT INTO evidence_cards
        (draft_id, claim, verdict, source_document_id, source_path, source_file_hash,
         offset_start, offset_end, page, line_start, line_end, quote, confidence, source_kind,
         self_reference, citation_invalid, source_heading, epistemic_status, conditions,
         suggestion, suggestion_source, suggestion_target, also_seen_in, relevance, low_relevance,
         stance_note)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      card.draft_id, card.claim, card.verdict, card.source_document_id, card.source_path,
      card.source_file_hash, card.offset_start, card.offset_end, card.page,
      card.line_start ?? 0, card.line_end ?? 0, card.quote,
      card.confidence, card.source_kind,
      card.self_reference ? 1 : 0, card.citation_invalid ? 1 : 0, card.source_heading ?? '',
      card.epistemic_status ?? 'working_hypothesis', card.conditions ?? '',
      card.suggestion ?? '', card.suggestion_source ?? '', card.suggestion_target ?? '',
      card.also_seen_in ?? '', card.relevance ?? 0, card.low_relevance ? 1 : 0,
      card.stance_note ?? ''
    );
    return this.db.prepare('SELECT * FROM evidence_cards WHERE id = ?').get(Number(info.lastInsertRowid)) as EvidenceCard;
  }

  /**
   * Identity of a card: same claim, same verdict, same passage, same tier.
   *
   * Verdict is part of the key on purpose — two opposing verdicts on one passage is
   * exactly what the conflict detector must see (an unstable judgment needing human
   * review). Repeating the SAME verdict is pure duplication and gets folded.
   */
  private findEvidenceCardIdentity(card: {
    draft_id?: number | null;
    claim: string;
    verdict: string;
    source_kind: string;
    source_path: string;
    offset_start: number;
    offset_end: number;
  }): EvidenceCard | undefined {
    return this.db.prepare(`
      SELECT * FROM evidence_cards
      WHERE ifnull(draft_id, 0) = ifnull(?, 0)
        AND claim = ? AND verdict = ? AND source_kind = ? AND source_path = ?
        AND offset_start = ? AND offset_end = ?
      ORDER BY id DESC LIMIT 1
    `).get(
      card.draft_id ?? null, card.claim, card.verdict, card.source_kind, card.source_path,
      card.offset_start, card.offset_end,
    ) as EvidenceCard | undefined;
  }

  /** Persist the human decision to adopt or ignore a card's revision suggestion. */
  setSuggestionStatus(cardId: number, status: SuggestionStatus): EvidenceCard | undefined {
    if (status !== 'pending' && status !== 'accepted' && status !== 'dismissed') return undefined;
    const result = this.db.prepare(
      'UPDATE evidence_cards SET suggestion_status = ? WHERE id = ?'
    ).run(status, cardId);
    if (!result.changes) return undefined;
    return this.db.prepare('SELECT * FROM evidence_cards WHERE id = ?').get(cardId) as EvidenceCard;
  }

  /** Update the epistemic status after conflict detection or a human ruling. */
  setEpistemicStatus(cardId: number, status: EpistemicStatus): EvidenceCard | undefined {
    if (!['verified_fact', 'working_hypothesis', 'contested', 'rejected'].includes(status)) return undefined;
    const result = this.db.prepare(
      'UPDATE evidence_cards SET epistemic_status = ? WHERE id = ?'
    ).run(status, cardId);
    if (!result.changes) return undefined;
    return this.getEvidenceCard(cardId);
  }

  getEvidenceCard(id: number): EvidenceCard | undefined {
    return this.db.prepare('SELECT * FROM evidence_cards WHERE id = ?').get(id) as EvidenceCard | undefined;
  }

  /** Cards pointing at one document, across every draft. */
  listCardsByDocument(documentId: number): EvidenceCard[] {
    return this.db
      .prepare('SELECT * FROM evidence_cards WHERE source_document_id = ? ORDER BY id')
      .all(documentId) as EvidenceCard[];
  }

  /**
   * Re-point a card after its document was re-indexed. `citation_invalid` is set when
   * the quote can no longer be found at all — that is a real loss of provenance and
   * must surface in the UI instead of silently pointing at arbitrary text.
   */
  relocateEvidenceCard(
    id: number,
    patch: { offset_start: number; offset_end: number; page: number; citation_invalid: boolean },
  ): void {
    this.db.prepare(`
      UPDATE evidence_cards SET offset_start = ?, offset_end = ?, page = ?, citation_invalid = ?
      WHERE id = ?
    `).run(patch.offset_start, patch.offset_end, patch.page, patch.citation_invalid ? 1 : 0, id);
  }

  passageIdsForDocument(documentId: number): number[] {
    return (this.db.prepare('SELECT id FROM passages WHERE document_id = ?').all(documentId) as Array<{ id: number }>)
      .map((row) => row.id);
  }

  listEvidenceCards(draftId?: number): EvidenceCard[] {
    if (draftId === undefined) {
      return this.db.prepare('SELECT * FROM evidence_cards ORDER BY id DESC LIMIT 100').all() as EvidenceCard[];
    }
    return this.db.prepare('SELECT * FROM evidence_cards WHERE draft_id = ? ORDER BY id').all(draftId) as EvidenceCard[];
  }

  /** Persist a manual conflict decision and write its outcome back onto the evidence cards. */
  resolveConflict(decision: {
    draftId: number;
    key: string;
    claim: string;
    action: ConflictAction;
    note: string;
    cardIds: number[];
    statuses: Record<number, ReviewStatus>;
  }): ConflictDecision {
    const tx = this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO conflict_decisions (draft_id, claim_key, claim, action, note, card_ids)
        VALUES (?,?,?,?,?,?)
        ON CONFLICT(draft_id, claim_key) DO UPDATE SET
          claim=excluded.claim, action=excluded.action, note=excluded.note,
          card_ids=excluded.card_ids, updated_at=datetime('now')
      `).run(
        decision.draftId, decision.key, decision.claim, decision.action,
        decision.note, JSON.stringify(decision.cardIds)
      );
      const saved = this.db.prepare(
        'SELECT * FROM conflict_decisions WHERE draft_id = ? AND claim_key = ?'
      ).get(decision.draftId, decision.key) as ConflictDecision;

      this.db.prepare('UPDATE evidence_cards SET review_status = ?, decision_id = ? WHERE decision_id = ?')
        .run('pending', null, saved.id);
      const update = this.db.prepare(
        'UPDATE evidence_cards SET review_status = ?, decision_id = ? WHERE id = ? AND draft_id = ?'
      );
      for (const cardId of decision.cardIds) {
        update.run(decision.statuses[cardId] ?? 'reviewed', saved.id, cardId, decision.draftId);
      }
      return saved;
    });
    return tx();
  }

  listConflictDecisions(draftId?: number): ConflictDecision[] {
    if (draftId === undefined) {
      return this.db.prepare('SELECT * FROM conflict_decisions ORDER BY updated_at DESC LIMIT 100').all() as ConflictDecision[];
    }
    return this.db.prepare(
      'SELECT * FROM conflict_decisions WHERE draft_id = ? ORDER BY updated_at DESC'
    ).all(draftId) as ConflictDecision[];
  }

  /** Undo a decision: cards return to pending and the conflict surfaces again. */
  reopenConflict(draftId: number, key: string): boolean {
    const decision = this.db.prepare(
      'SELECT * FROM conflict_decisions WHERE draft_id = ? AND claim_key = ?'
    ).get(draftId, key) as ConflictDecision | undefined;
    if (!decision) return false;
    const tx = this.db.transaction(() => {
      this.db.prepare('UPDATE evidence_cards SET review_status = ?, decision_id = NULL WHERE decision_id = ?')
        .run('pending', decision.id);
      this.db.prepare('DELETE FROM conflict_decisions WHERE id = ?').run(decision.id);
    });
    tx();
    return true;
  }

  createDraft(title: string, content = '', source?: { path: string; hash: string }): Draft {
    const info = this.db.prepare(
      'INSERT INTO drafts (title, content, source_path, source_hash) VALUES (?, ?, ?, ?)'
    ).run(title, content, source?.path ?? '', source?.hash ?? '');
    return this.getDraft(Number(info.lastInsertRowid))!;
  }

  getDraft(id: number): Draft | undefined {
    return this.db.prepare('SELECT * FROM drafts WHERE id = ?').get(id) as Draft | undefined;
  }

  /**
   * Replace a draft body.
   *
   * Two things happen before the row is touched, both of them because a rename
   * path once shipped a 54-character placeholder over a 9,597-character
   * manuscript:
   *
   * 1. The outgoing body is snapshotted to `draft-backups/<id>/` so a rollback is
   *    a file copy rather than a WAL replay.
   * 2. A replacement that keeps less than 15% of a substantial body throws
   *    {@link DraftShrinkError} unless `options.force` is set. Tools that
   *    legitimately regenerate a whole draft pass `force`; the autosave path
   *    never does, and has to ask the user.
   */
  updateDraft(id: number, content: string, title?: string, options: { force?: boolean } = {}): Draft | undefined {
    const existing = this.getDraft(id);
    if (!existing) return undefined;
    const nextTitle = title ?? existing.title;

    if (content !== existing.content) {
      const verdict = assessOverwrite(existing.content, content);
      if (verdict.blocked && !options.force) throw new DraftShrinkError(id, verdict);
      recordDraftSnapshot({
        dataDir: this.dataDir,
        draftId: id,
        previousContent: existing.content,
        nextContent: content,
        title: existing.title,
      });
    }

    const tx = this.db.transaction(() => {
      this.db.prepare(`
        UPDATE drafts SET content = ?, title = ?, updated_at = datetime('now') WHERE id = ?
      `).run(content, nextTitle, id);
      if (nextTitle !== existing.title) this.syncProjectLibraryName(id, nextTitle);
    });
    tx();
    return this.getDraft(id);
  }

  /** Record a successful local export so the project workflow can show its final step. */
  markDraftExported(id: number): Draft | undefined {
    const result = this.db.prepare(
      "UPDATE drafts SET exported_at = datetime('now') WHERE id = ?"
    ).run(id);
    if (!result.changes) return undefined;
    return this.getDraft(id);
  }

  /**
   * Append a version snapshot for a document. Deduplicates: consecutive writes of
   * identical content are ignored, so an AI write that produced no actual change
   * does not create a misleading pair of snapshots.
   */
  addDocSnapshot(input: {
    docKey: string;
    title?: string;
    content: string;
    origin: 'ai' | 'human' | 'pre-ai';
    reason?: string;
    draftId?: number | null;
  }): DocSnapshot | null {
    const docKey = String(input.docKey ?? '').trim();
    if (!docKey) return null;
    const hash = fileHash(input.content);
    const last = this.db.prepare(
      'SELECT hash FROM doc_snapshots WHERE doc_key = ? ORDER BY id DESC LIMIT 1'
    ).get(docKey) as { hash: string } | undefined;
    if (last?.hash === hash) return null;
    const info = this.db.prepare(`
      INSERT INTO doc_snapshots (doc_key, title, content, hash, origin, reason, draft_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      docKey,
      input.title ?? '',
      input.content,
      hash,
      input.origin,
      input.reason ?? '',
      input.draftId ?? null,
    );
    return this.db.prepare('SELECT * FROM doc_snapshots WHERE id = ?').get(info.lastInsertRowid) as DocSnapshot;
  }

  /** Version history for a document, newest first. */
  listDocSnapshots(docKey: string, limit = 80): DocSnapshot[] {
    return this.db.prepare(
      'SELECT * FROM doc_snapshots WHERE doc_key = ? ORDER BY id DESC LIMIT ?'
    ).all(docKey, Math.max(1, Math.min(500, limit))) as DocSnapshot[];
  }

  getDocSnapshot(id: number): DocSnapshot | undefined {
    return this.db.prepare('SELECT * FROM doc_snapshots WHERE id = ?').get(id) as DocSnapshot | undefined;
  }

  // ── Style memory ──────────────────────────────────────────────────────────
  // Upsert by (doc_type, category, surface). Higher weight wins on conflict: a
  // manually-entered rule must not be overwritten by an automatic re-learn.
  upsertStyleMemory(input: {
    docType: string;
    category: StyleMemory['category'];
    surface: string;
    value?: string;
    source?: StyleMemory['source'];
    sourceLabel?: string;
    weight?: number;
  }): StyleMemory | null {
    const docType = String(input.docType ?? '').trim();
    const surface = String(input.surface ?? '').trim();
    if (!docType || !surface) return null;
    const weight = Number.isFinite(input.weight) ? Math.max(0, Math.min(10, input.weight as number)) : 1;
    const existing = this.db.prepare(
      'SELECT * FROM style_memories WHERE doc_type = ? AND category = ? AND surface = ?'
    ).get(docType, input.category, surface) as StyleMemory | undefined;
    if (existing) {
      // Manual rules are authoritative: never let an auto-learn downgrade them.
      if (existing.source === 'manual' && input.source !== 'manual') return existing;
      this.db.prepare(
        'UPDATE style_memories SET value = ?, source = ?, source_label = ?, weight = ? WHERE id = ?'
      ).run(
        input.value ?? '', input.source ?? 'manual', input.sourceLabel ?? '', weight, existing.id
      );
      return this.db.prepare('SELECT * FROM style_memories WHERE id = ?').get(existing.id) as StyleMemory;
    }
    const info = this.db.prepare(`
      INSERT INTO style_memories (doc_type, category, surface, value, source, source_label, weight)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      docType, input.category, surface, input.value ?? '',
      input.source ?? 'manual', input.sourceLabel ?? '', weight
    );
    return this.db.prepare('SELECT * FROM style_memories WHERE id = ?').get(info.lastInsertRowid) as StyleMemory;
  }

  listStyleMemories(docType?: string, category?: StyleMemory['category']): StyleMemory[] {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (docType) { clauses.push('doc_type = ?'); args.push(docType); }
    if (category) { clauses.push('category = ?'); args.push(category); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.prepare(
      `SELECT * FROM style_memories ${where} ORDER BY doc_type, weight DESC, id ASC`
    ).all(...args) as StyleMemory[];
  }

  listStyleDocTypes(): Array<{ doc_type: string; entries: number; updated_at: string }> {
    return this.db.prepare(`
      SELECT doc_type, COUNT(*) AS entries, MAX(created_at) AS updated_at
      FROM style_memories GROUP BY doc_type ORDER BY entries DESC, doc_type ASC
    `).all() as Array<{ doc_type: string; entries: number; updated_at: string }>;
  }

  getStyleMemory(id: number): StyleMemory | undefined {
    return this.db.prepare('SELECT * FROM style_memories WHERE id = ?').get(id) as StyleMemory | undefined;
  }

  deleteStyleMemory(id: number): boolean {
    return this.db.prepare('DELETE FROM style_memories WHERE id = ?').run(id).changes > 0;
  }

  clearStyleMemories(docType: string): number {
    return this.db.prepare('DELETE FROM style_memories WHERE doc_type = ?').run(docType).changes;
  }

  listDrafts(limit = 50): Draft[] {
    return this.db.prepare('SELECT * FROM drafts ORDER BY updated_at DESC LIMIT ?').all(limit) as Draft[];
  }

  /** Project page view: one editable draft and its bound project library. */
  getProject(id: number): ProjectView | undefined {
    const draft = this.getDraft(id);
    if (!draft) return undefined;
    const library = this.ensureProjectLibrary(id);
    const stats = this.getLibraryStats()[library.id] ?? { documents: 0, passages: 0 };
    const cards = this.listEvidenceCards(id);
    return {
      ...draft,
      libraryId: library.id,
      libraryName: library.name,
      documentCount: stats.documents,
      passageCount: stats.passages,
      cardCount: cards.length,
      verifiedCount: cards.filter((card) => card.epistemic_status === 'verified_fact').length,
      contentLength: draft.content.replace(/<[^>]+>/g, '').replace(/\s+/g, '').length,
      exportedAt: draft.exported_at ?? '',
      sourcePath: draft.source_path ?? '',
    };
  }

  listProjects(limit = 100): ProjectView[] {
    const stats = this.getLibraryStats();
    return this.listDrafts(limit).map((draft) => {
      const library = this.ensureProjectLibrary(draft.id);
      const counter = stats[library.id] ?? { documents: 0, passages: 0 };
      const cards = this.listEvidenceCards(draft.id);
      return {
        ...draft,
        libraryId: library.id,
        libraryName: library.name,
        documentCount: counter.documents,
        passageCount: counter.passages,
        cardCount: cards.length,
        verifiedCount: cards.filter((card) => card.epistemic_status === 'verified_fact').length,
        contentLength: draft.content.replace(/<[^>]+>/g, '').replace(/\s+/g, '').length,
        exportedAt: draft.exported_at ?? '',
        sourcePath: draft.source_path ?? '',
      };
    });
  }

  /** Deleting a project removes its bound library; evidence cards and decisions cascade. */
  deleteDraft(id: number): boolean {
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM libraries WHERE scope = 'project' AND draft_id = ?").run(id);
      return this.db.prepare('DELETE FROM drafts WHERE id = ?').run(id).changes > 0;
    });
    return tx();
  }

  addSagSnippet(hit: { path: string; heading?: string; startLine?: number; endLine?: number; content: string }): SagSnippet {
    const startLine = Math.max(1, Math.floor(hit.startLine ?? 1));
    const endLine = Math.max(startLine, Math.floor(hit.endLine ?? startLine));
    const hash = fileHash(`${hit.path}:${startLine}:${endLine}:${hit.content}`);
    this.db.prepare(`
      INSERT OR IGNORE INTO sag_snippets (source_path, heading, start_line, end_line, text, file_hash)
      VALUES (?,?,?,?,?,?)
    `).run(hit.path, hit.heading ?? '', startLine, endLine, hit.content, hash);
    return this.db.prepare(`
      SELECT * FROM sag_snippets
      WHERE source_path = ? AND start_line = ? AND end_line = ? AND file_hash = ?
    `).get(hit.path, startLine, endLine, hash) as SagSnippet;
  }

  getSagSnippet(id: number): SagSnippet | undefined {
    return this.db.prepare('SELECT * FROM sag_snippets WHERE id = ?').get(id) as SagSnippet | undefined;
  }

  /** Store a live MCP/web excerpt with its URL and capture time so quotes stay re-verifiable. */
  addExternalSnippet(hit: {
    kind: ExternalKind;
    sourcePath: string;
    title?: string;
    url?: string;
    heading?: string;
    lineStart?: number;
    lineEnd?: number;
    text: string;
    fetchedAt?: string;
  }): ExternalSnippet {
    const hash = fileHash(`${hit.kind}:${hit.sourcePath}:${hit.text}`);
    this.db.prepare(`
      INSERT OR IGNORE INTO external_snippets
        (kind, source_path, title, url, heading, line_start, line_end, text, file_hash, fetched_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(
      hit.kind, hit.sourcePath, hit.title ?? '', hit.url ?? '',
      hit.heading ?? '', hit.lineStart ?? 0, hit.lineEnd ?? 0,
      hit.text, hash, hit.fetchedAt ?? new Date().toISOString(),
    );
    // The same snippet can be seen twice: once without a locator (e.g. from an
    // earlier code path) and once with one. Fill the gap instead of overwriting.
    if (hit.heading || hit.lineStart) {
      this.db.prepare(`
        UPDATE external_snippets
        SET heading = CASE WHEN heading = '' THEN ? ELSE heading END,
            line_start = CASE WHEN line_start = 0 THEN ? ELSE line_start END,
            line_end = CASE WHEN line_end = 0 THEN ? ELSE line_end END
        WHERE kind = ? AND source_path = ? AND file_hash = ?
      `).run(hit.heading ?? '', hit.lineStart ?? 0, hit.lineEnd ?? 0, hit.kind, hit.sourcePath, hash);
    }
    return this.db.prepare(`
      SELECT * FROM external_snippets
      WHERE kind = ? AND source_path = ? AND file_hash = ?
    `).get(hit.kind, hit.sourcePath, hash) as ExternalSnippet;
  }

  getExternalSnippet(id: number): ExternalSnippet | undefined {
    return this.db.prepare('SELECT * FROM external_snippets WHERE id = ?').get(id) as ExternalSnippet | undefined;
  }

  /**
   * Persist one MCP call into the per-source daily rollup.
   *
   * The in-memory metrics in `mcp/stats.ts` reset on every restart, so "is this
   * source getting worse" was unanswerable. One row per (source, day) keeps that
   * history without storing a row per call.
   */
  recordMcpSourceStat(entry: {
    sourceId: number;
    ms: number;
    hits: number;
    filtered?: number;
    error?: string;
  }): void {
    const day = new Date().toISOString().slice(0, 10);
    const failed = entry.error ? 1 : 0;
    const empty = !entry.error && entry.hits === 0 ? 1 : 0;
    this.db.prepare(`
      INSERT INTO mcp_source_stats
        (source_id, day, calls, errors, empty, filtered, hits, total_ms, max_ms, last_error)
      VALUES (?,?,1,?,?,?,?,?,?,?)
      ON CONFLICT(source_id, day) DO UPDATE SET
        calls = calls + 1,
        errors = errors + excluded.errors,
        empty = empty + excluded.empty,
        filtered = filtered + excluded.filtered,
        hits = hits + excluded.hits,
        total_ms = total_ms + excluded.total_ms,
        max_ms = MAX(max_ms, excluded.max_ms),
        last_error = CASE WHEN excluded.last_error = '' THEN last_error ELSE excluded.last_error END
    `).run(
      entry.sourceId, day, failed, empty, entry.filtered ?? 0,
      entry.hits, entry.ms, entry.ms, entry.error?.slice(0, 300) ?? '',
    );
  }

  /** Daily rollup for one source, newest last, limited to the last `days` days. */
  mcpSourceTrend(sourceId: number, days = 7): Array<{
    day: string; calls: number; errors: number; empty: number; filtered: number;
    hits: number; avgMs: number; maxMs: number; lastError: string;
  }> {
    const rows = this.db.prepare(`
      SELECT day, calls, errors, empty, filtered, hits, total_ms, max_ms, last_error
      FROM mcp_source_stats
      WHERE source_id = ? AND day >= date('now', ?)
      ORDER BY day ASC
    `).all(sourceId, `-${Math.max(1, Math.min(90, days))} days`) as Array<{
      day: string; calls: number; errors: number; empty: number; filtered: number;
      hits: number; total_ms: number; max_ms: number; last_error: string;
    }>;
    return rows.map((row) => ({
      day: row.day,
      calls: row.calls,
      errors: row.errors,
      empty: row.empty,
      filtered: row.filtered,
      hits: row.hits,
      avgMs: row.calls > 0 ? Math.round(row.total_ms / row.calls) : 0,
      maxMs: row.max_ms,
      lastError: row.last_error,
    }));
  }

  /**
   * Record that another source returned the same text.
   *
   * Cross-source duplicates used to be dropped on the floor: two servers indexing
   * one book produced one snippet and a `duplicates` counter, so the strongest
   * thing a writer wants to know — "how many independent sources say this" — was
   * the one fact thrown away. Identical (name, path) pairs are not stored twice.
   */
  addExternalSnippetSeen(id: number, sighting: ExternalSighting): ExternalSighting[] {
    const row = this.getExternalSnippet(id);
    if (!row) return [];
    const existing = parseSightings(row.also_seen_in);
    const key = `${sighting.name}|${sighting.path}`;
    if (existing.some((entry) => `${entry.name}|${entry.path}` === key)) return existing;
    const next = [...existing, { ...sighting, seenAt: sighting.seenAt ?? new Date().toISOString() }];
    this.db.prepare('UPDATE external_snippets SET also_seen_in = ? WHERE id = ?')
      .run(JSON.stringify(next), id);
    return next;
  }

  getEvidencePointers(passageIds: number[]): EvidencePointer[] {
    const ids = [...new Set(passageIds)].filter((id) => Number.isInteger(id) && id > 0);
    const localIds = ids.filter((id) => id < SAG_ID_BASE);
    const sagIds = ids.filter((id) => id >= SAG_ID_BASE && id < EXTERNAL_ID_BASE).map((id) => id - SAG_ID_BASE);
    const externalIds = ids.filter((id) => id >= EXTERNAL_ID_BASE).map((id) => id - EXTERNAL_ID_BASE);
    const pointers: EvidencePointer[] = [];

    if (localIds.length) {
      const placeholders = localIds.map(() => '?').join(',');
      const rows = this.db.prepare(`
        SELECT p.id AS passageId, p.document_id AS documentId, d.path, d.file_hash AS fileHash,
               d.title, p.heading, p.page, p.offset_start AS offsetStart,
               p.offset_end AS offsetEnd, p.text, p.preview_only AS previewOnly
        FROM passages p JOIN documents d ON d.id = p.document_id
        WHERE p.id IN (${placeholders})
      `).all(...localIds) as Array<Omit<EvidencePointer, 'sourceKind' | 'lineStart' | 'lineEnd'>>;
      pointers.push(...rows.map((row) => ({ ...row, lineStart: 0, lineEnd: 0, sourceKind: 'local' as const })));
    }

    if (sagIds.length) {
      const placeholders = sagIds.map(() => '?').join(',');
      const rows = this.db.prepare(`SELECT * FROM sag_snippets WHERE id IN (${placeholders})`).all(...sagIds) as SagSnippet[];
      pointers.push(...rows.map((row) => ({
        passageId: SAG_ID_BASE + row.id,
        documentId: -1,
        path: row.source_path,
        fileHash: row.file_hash,
        title: row.source_path.split(/[\\/]/).pop() ?? row.source_path,
        heading: row.heading,
        page: 1,
        offsetStart: 0,
        offsetEnd: row.text.length,
        lineStart: row.start_line,
        lineEnd: row.end_line,
        text: row.text,
        sourceKind: 'sag' as const,
      })));
    }

    if (externalIds.length) {
      const placeholders = externalIds.map(() => '?').join(',');
      const rows = this.db.prepare(`SELECT * FROM external_snippets WHERE id IN (${placeholders})`).all(...externalIds) as ExternalSnippet[];
      pointers.push(...rows.map((row) => ({
        passageId: EXTERNAL_ID_BASE + row.id,
        documentId: -1,
        path: row.url || row.source_path,
        fileHash: row.file_hash,
        title: row.title || row.source_path,
        heading: row.heading ?? '',
        page: 1,
        offsetStart: 0,
        offsetEnd: row.text.length,
        lineStart: row.line_start ?? 0,
        lineEnd: row.line_end ?? 0,
        text: row.text,
        sourceKind: row.kind,
        ...(row.url ? { url: row.url } : {}),
        ...(row.fetched_at ? { fetchedAt: row.fetched_at } : {}),
        ...(parseSightings(row.also_seen_in).length
          ? { alsoSeenIn: parseSightings(row.also_seen_in) } : {}),
      })));
    }

    const order = new Map(ids.map((id, index) => [id, index]));
    return pointers.sort((a, b) => (order.get(a.passageId) ?? 0) - (order.get(b.passageId) ?? 0));
  }

  /** Append a co-writing audit record. Never updated or deleted by the application. */
  addCowriteLog(entry: {
    draftId?: number | null;
    instruction: string;
    mode: string;
    selection?: string;
    result?: string;
    epistemicStatus: EpistemicStatus;
    verdict: Verdict;
    evidenceCount?: number;
    model?: string;
    warning?: string;
  }): CowriteLog {
    const info = this.db.prepare(`
      INSERT INTO cowrite_log
        (draft_id, instruction, mode, selection, result, epistemic_status, verdict,
         evidence_count, model, warning)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(
      entry.draftId ?? null, entry.instruction, entry.mode, entry.selection ?? '',
      entry.result ?? '', entry.epistemicStatus, entry.verdict,
      Math.max(0, Math.floor(entry.evidenceCount ?? 0)), entry.model ?? '', entry.warning ?? ''
    );
    return this.db.prepare('SELECT * FROM cowrite_log WHERE id = ?').get(info.lastInsertRowid) as CowriteLog;
  }

  listCowriteLog(draftId?: number, limit = 50): CowriteLog[] {
    const rows = draftId === undefined
      ? this.db.prepare('SELECT * FROM cowrite_log ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(500, limit)))
      : this.db.prepare('SELECT * FROM cowrite_log WHERE draft_id = ? ORDER BY id DESC LIMIT ?')
          .all(draftId, Math.max(1, Math.min(500, limit)));
    return rows as CowriteLog[];
  }

  recordUsage(event: {
    tool: string;
    model: string;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    draftId?: number | null;
  }): UsageEvent {
    const prompt = Math.max(0, Math.floor(event.promptTokens ?? 0));
    const completion = Math.max(0, Math.floor(event.completionTokens ?? 0));
    const total = Math.max(0, Math.floor(event.totalTokens ?? prompt + completion));
    const info = this.db.prepare(`
      INSERT INTO usage_events (draft_id, tool, model, prompt_tokens, completion_tokens, total_tokens)
      VALUES (?,?,?,?,?,?)
    `).run(event.draftId ?? null, event.tool, event.model, prompt, completion, total);
    return this.db.prepare('SELECT * FROM usage_events WHERE id = ?').get(Number(info.lastInsertRowid)) as UsageEvent;
  }

  usageSummary(since?: string): UsageSummary {
    const rows = (since
      ? this.db.prepare('SELECT * FROM usage_events WHERE created_at >= ? ORDER BY id').all(since)
      : this.db.prepare('SELECT * FROM usage_events ORDER BY id').all()) as UsageEvent[];
    const byTool = new Map<string, UsageBucket>();
    const byModel = new Map<string, UsageBucket>();
    const summary: UsageSummary = {
      calls: rows.length,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      byTool: [],
      byModel: [],
    };
    for (const row of rows) {
      summary.promptTokens += row.prompt_tokens;
      summary.completionTokens += row.completion_tokens;
      summary.totalTokens += row.total_tokens;
      for (const [bucket, name] of [[byTool, row.tool], [byModel, row.model || '(unknown)']] as const) {
        const entry = bucket.get(name) ?? { name, calls: 0, totalTokens: 0 };
        entry.calls += 1;
        entry.totalTokens += row.total_tokens;
        bucket.set(name, entry);
      }
    }
    summary.byTool = [...byTool.values()].sort((a, b) => b.totalTokens - a.totalTokens);
    summary.byModel = [...byModel.values()].sort((a, b) => b.totalTokens - a.totalTokens);
    return summary;
  }

  /** Cards whose source document changed, vanished on disk, or was deleted from the library. */
  listEvidenceCardsWithStatus(draftId?: number): EvidenceCardStatus[] {
    const cards = this.listEvidenceCards(draftId);
    return cards.map((card) => {
      if (card.source_kind === 'sag') {
        return {
          ...card, stale: false, staleReason: '',
          tier: 'sag' as const, libraryId: null, libraryName: 'SAG WIKI',
        };
      }
      if (card.source_kind === 'mcp' || card.source_kind === 'web') {
        return {
          ...card, stale: false, staleReason: '',
          tier: card.source_kind,
          libraryId: null,
          libraryName: card.source_kind === 'web' ? '联网核查' : '外部 MCP 知识库',
        };
      }
      const doc = card.source_document_id ? this.getDocument(card.source_document_id) : undefined;
      const library = doc ? this.getLibrary(doc.library_id) : undefined;
      const origin = {
        tier: (library?.scope === 'project' ? 'project' : 'general') as 'project' | 'general',
        libraryId: library?.id ?? null,
        libraryName: library?.name ?? '未知知识库',
      };
      if (card.citation_invalid) {
        return {
          ...card, ...origin, stale: true,
          staleReason: card.source_path.startsWith('bundle://') && !card.source_document_id
            ? '核验包原文片段缺失，需重新导出核验包'
            : '核验包引文与重建原文不匹配，需人工复核（非来源缺失）',
        };
      }
      if (!doc) return { ...card, ...origin, stale: true, staleReason: '来源文档已被删除' };
      if (doc.file_hash !== card.source_file_hash) {
        return { ...card, ...origin, stale: true, staleReason: '来源文件已更新，引文偏移可能失效' };
      }
      // Bundle sources are rebuilt from embedded text and live in SQLite; they have no
      // corresponding file on disk, so a filesystem check would be a false positive.
      if (!doc.path.startsWith('bundle://') && !existsSync(doc.path)) {
        return { ...card, ...origin, stale: true, staleReason: '来源文件在磁盘上不存在' };
      }
      // The stored hash only changes when the document is re-imported. A file edited in
      // place (same path, new bytes) therefore kept its old hash and looked valid while
      // the quoted offsets now point at different characters. Compare size+mtimes too.
      if (!doc.path.startsWith('bundle://') && (doc.source_size || doc.source_mtime)) {
        try {
          const stat = statSync(doc.path);
          const changed = (doc.source_size && stat.size !== doc.source_size)
            || (doc.source_mtime && Math.abs(Math.floor(stat.mtimeMs) - doc.source_mtime) > 1000);
          if (changed) {
            return { ...card, ...origin, stale: true, staleReason: '来源文件已在磁盘上被修改，需重新导入后复核' };
          }
        } catch {
          // unreadable stat: fall through to the benign result rather than a false alarm
        }
      }
      return { ...card, ...origin, stale: false, staleReason: '' };
    });
  }

  getVerificationCache(key: string): string | null {
    const row = this.db.prepare('SELECT payload, last_used_at FROM verification_cache WHERE cache_key = ?').get(key) as
      | { payload: string; last_used_at: string } | undefined;
    if (!row) return null;
    // Throttle the hit counter: an UPDATE on every read turns a pure lookup into a
    // write (and a WAL flush) on the hot path. The first hit always registers, later
    // ones refresh at most every five minutes.
    this.db.prepare(`
      UPDATE verification_cache SET hit_count = hit_count + 1, last_used_at = datetime('now')
      WHERE cache_key = ? AND (hit_count = 0 OR last_used_at < datetime('now', '-5 minutes'))
    `).run(key);
    return row.payload;
  }

  setVerificationCache(key: string, tool: string, payload: string): void {
    this.db.prepare(`
      INSERT INTO verification_cache (cache_key, tool, payload) VALUES (?,?,?)
      ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, last_used_at = datetime('now')
    `).run(key, tool, payload);
  }

  verificationCacheStats(): { entries: number; hits: number; byTool: Array<{ tool: string; entries: number; hits: number }> } {
    const rows = this.db.prepare(`
      SELECT tool, COUNT(*) AS entries, SUM(hit_count) AS hits
      FROM verification_cache GROUP BY tool ORDER BY entries DESC
    `).all() as Array<{ tool: string; entries: number; hits: number }>;
    return {
      entries: rows.reduce((sum, row) => sum + row.entries, 0),
      hits: rows.reduce((sum, row) => sum + row.hits, 0),
      byTool: rows,
    };
  }

  clearVerificationCache(tool?: string): number {
    const result = tool
      ? this.db.prepare('DELETE FROM verification_cache WHERE tool = ?').run(tool)
      : this.db.prepare('DELETE FROM verification_cache').run();
    return result.changes;
  }

  /**
   * Age out accumulated caches.
   *
   * external_snippets, verification_cache and usage_events only ever grew: 229 web
   * excerpts and 90 cached verdicts stay forever even though the underlying pages
   * changed and the verdicts are stale. Pruning is time-based and deliberately
   * conservative so recently useful entries survive.
   */
  pruneStale(olderThanDays = { snippets: 30, cache: 14, usage: 400 }): {
    snippets: number; cache: number; usage: number;
  } {
    const snippets = this.db
      .prepare("DELETE FROM external_snippets WHERE fetched_at < datetime('now', ?)")
      .run(`-${olderThanDays.snippets} days`).changes;
    const cache = this.db
      .prepare("DELETE FROM verification_cache WHERE last_used_at < datetime('now', ?)")
      .run(`-${olderThanDays.cache} days`).changes;
    const usage = this.db
      .prepare("DELETE FROM usage_events WHERE created_at < datetime('now', ?)")
      .run(`-${olderThanDays.usage} days`).changes;
    return { snippets, cache, usage };
  }
}
