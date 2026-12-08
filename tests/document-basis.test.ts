import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/db.js';
import { joinPageText } from '../src/chunk.js';
import { findTool } from '../src/tools/registry.js';
import { locateQuote } from '../src/rebuild.js';
import type { AppConfig } from '../src/config.js';

let dir: string;
let store: Store;
let config: AppConfig;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-basis-'));
  config = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'none', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: '', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 5000, maxRetries: 0 },
  } as AppConfig;
  store = new Store(config);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('offset basis', () => {
  it('keeps every passage offset sliceable out of content_text', async () => {
    const make = join(process.cwd(), 'scripts', 'python', 'make_fixture.py');
    if (!existsSync(make)) return; // fixture generator not available in this checkout
    const pdfPath = join(dir, 'fixture.pdf');
    execFileSync('python', [make, pdfPath], { stdio: 'pipe' });

    const ctx = { store, config } as never;
    const lib = store.createLibrary('basis');
    const result = await findTool('import_pdf')!.handler(
      { libraryId: lib.id, path: pdfPath }, ctx,
    ) as { documentId: number };

    const content = store.getDocumentContent(result.documentId);
    expect(content?.text.length).toBeGreaterThan(0);

    const doc = store.getDocument(result.documentId)!;
    expect(doc.char_count).toBe(content!.text.length);

    const passages = store.db
      .prepare('SELECT * FROM passages WHERE document_id = ? ORDER BY chunk_index')
      .all(result.documentId) as Array<{ offset_start: number; offset_end: number; text: string; page: number }>;
    expect(passages.length).toBeGreaterThan(0);

    for (const passage of passages) {
      // The authoritative text must reproduce the passage byte-for-byte; otherwise
      // the PDF viewer derives a garbage needle and highlights nothing.
      expect(content!.text.slice(passage.offset_start, passage.offset_end)).toBe(passage.text);
      // And the page map must locate that passage on the page it claims.
      // A chunk may continue onto the next page, but it must START on the page it claims.
      const span = content!.pageMap.find((entry) => entry.page === passage.page)!;
      expect(span).toBeTruthy();
      expect(passage.offset_start).toBeGreaterThanOrEqual(span.offsetStart);
      expect(passage.offset_start).toBeLessThanOrEqual(span.offsetEnd);
    }
  });

  it('read_passage returns real surrounding text', async () => {
    const text = 'A'.repeat(50) + '核心论断需要可回溯的原始片段' + 'B'.repeat(50);
    const lib = store.createLibrary('ctx');
    const doc = store.upsertDocument(lib.id, '/data/ctx.txt', 'Ctx', text);
    store.insertPassages(doc.id, [{
      chunk_index: 0,
      offset_start: 50,
      offset_end: 50 + '核心论断需要可回溯的原始片段'.length,
      text: '核心论断需要可回溯的原始片段',
      heading: '第一节',
      page: 1,
    }]);
    const passage = store.db
      .prepare('SELECT id FROM passages WHERE document_id = ?')
      .get(doc.id) as { id: number };

    const result = await findTool('read_passage')!.handler(
      { passageId: passage.id, contextChars: 20 }, { store, config } as never,
    ) as { contextText: string; exactMatch: boolean };

    expect(result.exactMatch).toBe(true);
    expect(result.contextText).toContain('核心论断需要可回溯的原始片段');
    // 20 characters on each side of the passage, from the same basis.
    expect(result.contextText.length).toBe('核心论断需要可回溯的原始片段'.length + 40);
  });

  it('joining pages keeps one authoritative string', () => {
    const joined = joinPageText([
      { page: 1, text: 'abc', blocks: [] },
      { page: 2, text: 'defg', blocks: [] },
    ]);
    expect(joined.text).toBe('abc\ndefg');
    expect(joined.spans).toEqual([
      { page: 1, offsetStart: 0, offsetEnd: 3 },
      { page: 2, offsetStart: 4, offsetEnd: 8 },
    ]);
  });
});

describe('evidence card identity', () => {
  const base = {
    draft_id: 1,
    claim: '同一论断',
    source_path: '/data/x.txt',
    source_file_hash: 'hash',
    offset_start: 10,
    offset_end: 20,
    page: 1,
    quote: '引文',
    confidence: 0.8,
    source_kind: 'local' as const,
    source_document_id: null,
  };

  it('folds a repeated verification into one card instead of appending', () => {
    const draft = store.createDraft('d', '<p>x</p>');
    const first = store.addEvidenceCard({ ...base, draft_id: draft.id, verdict: 'support' });
    const second = store.addEvidenceCard({ ...base, draft_id: draft.id, verdict: 'support', confidence: 0.95 });

    expect(second.id).toBe(first.id);
    expect(store.listEvidenceCards(draft.id)).toHaveLength(1);
    expect(second.recheck_count).toBe(2);
    expect(second.confidence).toBeCloseTo(0.95);
  });

  it('keeps opposing verdicts on the same passage (that is a real conflict)', () => {
    const draft = store.createDraft('d2', '<p>x</p>');
    store.addEvidenceCard({ ...base, draft_id: draft.id, verdict: 'support' });
    store.addEvidenceCard({ ...base, draft_id: draft.id, verdict: 'contradict' });
    expect(store.listEvidenceCards(draft.id)).toHaveLength(2);
  });

  it('collapses legacy duplicate rows on migration without dropping either verdict', () => {
    const draft = store.createDraft('legacy', '<p>x</p>');
    // Migration only runs when the identity index is absent, i.e. a legacy database.
    store.db.exec('DROP INDEX IF EXISTS idx_cards_identity');
    const insert = store.db.prepare(`
      INSERT INTO evidence_cards
        (draft_id, claim, verdict, source_document_id, source_path, source_file_hash,
         offset_start, offset_end, page, quote, confidence, source_kind)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    // Simulate the old append-only behaviour that produced 109 rows for 79 claims.
    for (let i = 0; i < 3; i += 1) {
      insert.run(draft.id, base.claim, 'support', null, base.source_path, 'hash', 10, 20, 1, 'q', 0.8, 'local');
    }
    insert.run(draft.id, base.claim, 'contradict', null, base.source_path, 'hash', 10, 20, 1, 'q', 0.8, 'local');

    store.close();
    store = new Store(config);

    const cards = store.listEvidenceCards(draft.id);
    expect(cards).toHaveLength(2);
    const support = cards.find((card) => card.verdict === 'support')!;
    expect(support.recheck_count).toBe(3);
    expect(cards.some((card) => card.verdict === 'contradict')).toBe(true);
  });
});

describe('quote relocation', () => {
  it('finds a quote across CRLF/LF differences and returns the real span', () => {
    const basis = '第一条 总则\r\n本行于1996年1月29日注册登记领取\r\n《企业法人营业执照》。\r\n第二条 经营范围';
    const quote = '本行于1996年1月29日注册登记领取\n《企业法人营业执照》。';
    const found = locateQuote(basis, quote)!;
    expect(found).toBeTruthy();
    expect(basis.slice(found.start, found.end)).toContain('1996年1月29日');
    expect(basis.slice(found.start, found.end)).toContain('营业执照');
  });

  it('returns null for a quote that is not in the text', () => {
    expect(locateQuote('短文内容', '完全无关的一段话')).toBeNull();
  });

  it('prefers the occurrence near the old offset when a sentence repeats', () => {
    const basis = '重复句。中间内容。重复句。';
    const found = locateQuote(basis, '重复句。', 9);
    expect(found?.start).toBe(9);
  });
});

describe('vector index maintenance', () => {
  it('prunes every model key except the active one', () => {
    const lib = store.createLibrary('vec');
    const doc = store.upsertDocument(lib.id, '/data/v.txt', 'V', 'Some passage text long enough.');
    store.insertPassages(doc.id, [{
      chunk_index: 0, offset_start: 0, offset_end: 30, text: 'Some passage text long enough.',
      heading: '', page: 1,
    }]);
    const id = (store.db.prepare('SELECT id FROM passages LIMIT 1').get() as { id: number }).id;
    store.writeEmbedding(id, 'local:bge-small#ctx2', [0.1, 0.2]);
    store.writeEmbedding(id, 'remote:bge-m3#ctx1', [0.1, 0.2, 0.3]);

    expect(store.embeddingKeys()).toHaveLength(2);
    expect(store.pruneEmbeddings('local:bge-small#ctx2')).toBe(1);
    expect(store.embeddingKeys()).toEqual([{ model: 'local:bge-small#ctx2', rows: 1 }]);
  });
});
