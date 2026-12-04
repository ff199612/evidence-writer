import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { strFromU8, unzipSync } from 'fflate';
import { Store, SAG_ID_BASE } from '../src/db.js';
import { detectConflicts } from '../src/evidence.js';
import { buildDocx } from '../src/export.js';
import { findTool } from '../src/tools/registry.js';
import { createWebApp } from '../src/web/api.js';
import { makeConfig, startMockModel, completion, firstPassageId, firstQuote, userContent } from './mock-model.js';

describe('extended capabilities', () => {
  let dir: string;
  let store: Store;
  let config: ReturnType<typeof makeConfig>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ew-ext-'));
    config = makeConfig({ dataDir: dir, dbPath: join(dir, 'test.sqlite') });
    store = new Store(config);
  });

  afterEach(() => store.close());

  it('stores SAG hits as citable pointers with line ranges', () => {
    const snippet = store.addSagSnippet({
      path: '/data/notes.md',
      heading: '背景',
      startLine: 12,
      endLine: 18,
      content: 'SAG 中的一段可引用文本。',
    });
    const id = SAG_ID_BASE + snippet.id;
    const [pointer] = store.getEvidencePointers([id]);
    expect(pointer.sourceKind).toBe('sag');
    expect(pointer.lineStart).toBe(12);
    expect(pointer.lineEnd).toBe(18);
    expect(pointer.path).toBe('/data/notes.md');
  });

  it('detects conflicting verdicts for the same claim', () => {
    const conflicts = detectConflicts([
      { id: 1, claim: '证据锚定写作可降低幻觉。', verdict: 'support' },
      { id: 2, claim: '证据锚定写作可降低幻觉。', verdict: 'contradict' },
      { id: 3, claim: '另一论断。', verdict: 'support' },
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].severity).toBe('high');
    expect(conflicts[0].verdicts.sort()).toEqual(['contradict', 'support']);
  });

  it('marks cards stale when the source document changes', () => {
    const lib = store.createLibrary('stale-lib');
    const path = join(dir, 'source.txt');
    writeFileSync(path, 'original content');
    const doc = store.upsertDocument(lib.id, path, 'Source', 'original content');
    const card = store.addEvidenceCard({
      draft_id: null,
      claim: '论断',
      verdict: 'support',
      source_document_id: doc.id,
      source_path: path,
      source_file_hash: doc.file_hash,
      offset_start: 0,
      offset_end: 8,
      page: 1,
      quote: 'original',
      confidence: 1,
      source_kind: 'local',
    });
    expect(store.listEvidenceCardsWithStatus().find((c) => c.id === card.id)?.stale).toBe(false);

    store.upsertDocument(lib.id, path, 'Source', 'changed content');
    const updated = store.listEvidenceCardsWithStatus().find((c) => c.id === card.id);
    expect(updated?.stale).toBe(true);
    expect(updated?.staleReason).toContain('更新');
  });

  it('verifies a full document paragraph by paragraph', async () => {
    const mock = await startMockModel((req) => {
      const content = userContent(req);
      const claim = content.split('\n')[1] ?? '';
      const verdict = claim.includes('Citations') ? 'contradict' : 'support';
      return completion(JSON.stringify({
        verdict,
        reason: 'mock 判定',
        confidence: 0.7,
        evidence: [{ passageId: firstPassageId(content), quote: firstQuote(content) }],
      }));
    });
    try {
      config.model.baseUrl = mock.baseUrl;
      config.model.model = 'mock-model';
      const lib = store.createLibrary('batch-lib');
      await findTool('import_text')!.handler({
        libraryId: lib.id,
        title: 'Batch',
        text: 'Verifiable source pointers support academic writing. Citations must be traceable to sources. '.repeat(4),
        sourcePath: join(dir, 'batch.txt'),
      }, { store, config });

      const tool = findTool('verify_document')!;
      const result = await tool.handler({
        text: 'Verifiable source pointers support academic writing.\n\nCitations must be traceable to sources.',
        maxParagraphs: 4,
      }, { store, config }) as Record<string, any>;

      expect(result.ok).toBe(true);
      expect(result.total).toBe(2);
      expect(result.distribution.support).toBe(1);
      expect(result.distribution.contradict).toBe(1);
      expect(result.problemParagraphs).toHaveLength(1);
      expect(result.paragraphs[0].evidenceCards[0].fileHash).toBeTruthy();
    } finally {
      await mock.close();
    }
  });

  it('exports a GB/T 9704 styled docx with evidence appendix', async () => {
    const draft = store.createDraft('测试公文', '<p>第一段正文。</p><p>第二段正文。</p>');
    const card = store.addEvidenceCard({
      draft_id: draft.id,
      claim: '论断',
      verdict: 'support',
      source_document_id: null,
      source_path: '/data/note.md',
      source_file_hash: 'hash',
      offset_start: 0,
      offset_end: 4,
      page: 1,
      quote: '原文',
      confidence: 1,
      source_kind: 'sag',
      line_start: 3,
      line_end: 5,
      source_heading: '第一节',
      self_reference: true,
    });
    const buffer = await buildDocx(draft, store.listEvidenceCardsWithStatus(draft.id), { includeEvidence: true });
    expect(buffer.subarray(0, 2).toString()).toBe('PK');
    expect(buffer.length).toBeGreaterThan(3000);
    expect(card.source_kind).toBe('sag');
    const docXml = strFromU8(unzipSync(buffer)['word/document.xml']);
    expect(docXml).not.toContain('/data/note.md');
    expect(docXml).toContain('SAG：note.md');
    expect(docXml).toContain('第 3–5 行');
    expect(docXml).toContain('第一节');
    expect(docXml).toContain('同源自证');
  });

  it('serves conflicts, citations and docx export over HTTP', async () => {
    const lib = store.createLibrary('api-ext');
    const path = join(dir, 'api.txt');
    const doc = store.upsertDocument(lib.id, path, 'Doc', 'Verifiable claims need sources. '.repeat(10));
    for (const verdict of ['support', 'contradict'] as const) {
      store.addEvidenceCard({
        draft_id: null, claim: '论断', verdict,
        source_document_id: doc.id, source_path: path, source_file_hash: doc.file_hash,
        offset_start: 0, offset_end: 8, page: 1, quote: 'Verifiable', confidence: 1, source_kind: 'local',
      });
    }
    const app = createWebApp(store, config);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const conflicts = await (await fetch(`${base}/api/conflicts`)).json() as Record<string, any>;
      expect(conflicts.conflictCount).toBe(1);
      const citations = await (await fetch(`${base}/api/citations`)).json() as Record<string, any>;
      expect(citations.scanned).toBe(2);
      const draft = store.createDraft('导出测试', '<p>正文</p>');
      const response = await fetch(`${base}/api/export/docx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ draftId: draft.id }),
      });
      expect(response.status).toBe(200);
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(3000);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
