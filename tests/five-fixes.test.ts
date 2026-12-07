import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { findTool } from '../src/tools/registry.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext as Ctx } from '../src/tools/registry.js';
import { startMockModel, completion } from './mock-model.js';

let dir: string;
let ctx: Ctx;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-fivefix-'));
  const config: AppConfig = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'nonexistent-sag-cli', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: '', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 5000, maxRetries: 0 },
  };
  ctx = { store: new Store(config), config };
});

afterEach(() => {
  ctx.store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function importText(libraryId: number, title: string, text: string, name: string) {
  return await findTool('import_text')!.handler({
    libraryId, title, text, sourcePath: join(dir, `${name}.md`), chunkSize: 700,
  }, ctx) as { documentId: number };
}

describe('five fixes from the four-document trial', () => {
  it('P0: same-draft bundle replay stays qualify and is flagged by audit', async () => {
    const lib = ctx.store.createLibrary('bundle-source');
    const text = 'The bank chairman is the legal representative. '.repeat(6);
    const { documentId } = await importText(lib.id, 'source', text, 'source');
    const passage = ctx.store.db.prepare('SELECT id FROM passages WHERE document_id = ? ORDER BY id LIMIT 1')
      .get(documentId) as { id: number };
    const draft = ctx.store.createDraft('bundle draft', '<p>The bank chairman is the legal representative.</p>');
    ctx.store.addEvidenceCard({
      draft_id: draft.id,
      claim: 'The bank chairman is the legal representative.',
      verdict: 'qualify',
      source_document_id: documentId,
      source_path: join(dir, 'source.md'),
      source_file_hash: ctx.store.getDocument(documentId)!.file_hash,
      offset_start: 0, offset_end: 45, page: 1,
      quote: 'The bank chairman is the legal representative.',
      confidence: 0.6, source_kind: 'local', self_reference: true,
      epistemic_status: 'working_hypothesis', conditions: '同源自证',
    });

    const exported = await findTool('export_verification_bundle')!.handler({
      passageIds: [passage.id], draftId: draft.id,
    }, ctx) as Record<string, any>;
    expect(exported.bundle.draftId).toBe(draft.id);
    expect(exported.bundle.historicalCards[0].selfReference).toBe(true);

    const replayed = await findTool('import_verification_bundle')!.handler({
      bundle: exported.json, draftId: draft.id,
    }, ctx) as Record<string, any>;
    expect(replayed.results[0].selfReference).toBe(true);
    expect(replayed.results[0].reVerifiedVerdict).toBe('qualify');
    expect(replayed.results[0].reVerifiedStatus).toBe('working_hypothesis');
    expect(replayed.cards[0].epistemicStatus).toBe('working_hypothesis');
    expect(replayed.cards[0].conditions).toContain('同草稿/同源自证');

    const audit = await findTool('audit_library')!.handler({ draftId: draft.id }, ctx) as Record<string, any>;
    const replayCardId = replayed.cards[0].id as number;
    expect(audit.issues.selfReference.cardIds).toContain(replayCardId);
  });

  it('P1: card heading follows the cited clause, not the passage heading', async () => {
    const lib = ctx.store.createLibrary('charter');
    const text = [
      '第五条 本行注册资本为人民币一百万元。',
      '第十条 董事长为本行的法定代表人。',
      '第十二条 董事会依法召集股东会。',
    ].join('\n');
    const { documentId } = await importText(lib.id, 'charter', text, 'charter');
    const passage = ctx.store.db.prepare('SELECT id FROM passages WHERE document_id = ? ORDER BY id LIMIT 1')
      .get(documentId) as { id: number };
    expect(passage.id).toBeGreaterThan(0);

    const mock = await startMockModel(() => completion(JSON.stringify({
      verdict: 'support', reason: '原文一致', confidence: 0.9,
      evidence: [{ passageId: passage.id, quote: '第十条 董事长为本行的法定代表人。' }],
    })));
    ctx.config.model = { baseUrl: mock.baseUrl, apiKey: 'sk-test', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 };
    try {
      const result = await findTool('verify_claim')!.handler({
        claim: '董事长为本行的法定代表人', query: '董事长 法定代表人',
      }, ctx) as Record<string, any>;
      expect(result.evidenceCards).toHaveLength(1);
      expect(result.evidenceCards[0].sourceHeading).toBe('第十条');
    } finally {
      await mock.close();
    }
  });

  it('P1: derived bundle copies are counted separately from the general tier', async () => {
    const lib = ctx.store.createLibrary('general');
    await importText(lib.id, 'source', '注册资本 21,142,984,272 元，股东权益保持稳定。'.repeat(8), 'capital');
    const derived = ctx.store.createLibrary('核验包导入', '派生', 'general', null, true);
    ctx.store.markLibraryDerived(derived.id);
    const doc = ctx.store.upsertDocument(derived.id, 'bundle://copy/1.txt', 'copy', '注册资本 21,142,984,272 元。');
    ctx.store.insertPassages(doc.id, [{
      chunk_index: 0, offset_start: 0, offset_end: 20, text: '注册资本 21,142,984,272 元。', heading: '',
    }]);

    const result = await findTool('search_tiered')!.handler({
      query: '注册资本 21,142,984,272', limit: 8, tiers: ['general'],
    }, ctx) as Record<string, any>;
    expect(result.counts.general).toBeGreaterThan(0);
    expect(result.counts.derived).toBeGreaterThan(0);
    expect(result.tiers.general.every((hit: any) => !hit.derived)).toBe(true);
    expect(result.derived.hits.every((hit: any) => hit.libraryId === derived.id && hit.independent === false)).toBe(true);
  });

  it('P2: preview-only OCR passages cannot produce a verified fact', async () => {
    const lib = ctx.store.createLibrary('ocr');
    const doc = ctx.store.upsertDocument(lib.id, join(dir, 'scan.txt'), 'scan', '81810 年度营业收入');
    ctx.store.insertPassages(doc.id, [{
      chunk_index: 0, offset_start: 0, offset_end: 11, text: '81810 年度营业收入', heading: '81810',
      previewOnly: true,
    }]);
    const passage = ctx.store.db.prepare('SELECT id FROM passages WHERE document_id = ? ORDER BY id LIMIT 1')
      .get(doc.id) as { id: number };
    const mock = await startMockModel(() => completion(JSON.stringify({
      verdict: 'support', reason: 'OCR 文本一致', confidence: 0.9,
      evidence: [{ passageId: passage.id, quote: '81810 年度营业收入' }],
    })));
    ctx.config.model = { baseUrl: mock.baseUrl, apiKey: 'sk-test', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 };
    try {
      const result = await findTool('verify_claim')!.handler({
        claim: '81810 年度营业收入', query: '81810 营业收入',
      }, ctx) as Record<string, any>;
      expect(result.verdict).toBe('qualify');
      expect(result.epistemicStatus).toBe('working_hypothesis');
      expect(result.reason).toContain('OCR 预览样本过短');
    } finally {
      await mock.close();
    }
  });
});
