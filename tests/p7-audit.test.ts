import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { findTool } from '../src/tools/registry.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext as Ctx } from '../src/tools/registry.js';

let dir: string;
let ctx: Ctx;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-p7audit-'));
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

describe('P7-5 read-only library audit', () => {
  it('reports duplicate passages, self-reference and low-relevance quotes without changing data', async () => {
    const lib = ctx.store.createLibrary('audit');
    const text = '北京银行发布绿色金融债券，募集资金用于支持清洁能源项目建设与运营。';
    const doc = ctx.store.upsertDocument(lib.id, join(dir, 'a.txt'), 'A', text);
    ctx.store.insertPassages(doc.id, [
      { chunk_index: 0, offset_start: 0, offset_end: text.length, text, heading: '', page: 1 },
    ]);
    const doc2 = ctx.store.upsertDocument(lib.id, join(dir, 'b.txt'), 'B', text);
    ctx.store.insertPassages(doc2.id, [
      { chunk_index: 0, offset_start: 0, offset_end: text.length, text, heading: '', page: 1 },
    ]);
    ctx.store.addEvidenceCard({
      draft_id: null, claim: '北京银行发行绿色金融债券支持清洁能源项目', verdict: 'support',
      source_document_id: doc.id, source_path: join(dir, 'a.txt'), source_file_hash: doc.file_hash,
      offset_start: 0, offset_end: text.length, page: 1, quote: '今天天气很好适合外出散步', confidence: 0.9,
      source_kind: 'local', self_reference: true,
    });
    const before = ctx.store.listEvidenceCards().length;

    const report = await findTool('audit_library')!.handler({}, ctx) as Record<string, any>;
    expect(report.ok).toBe(true);
    expect(report.readonly).toBe(true);
    expect(report.issues.duplicates.length).toBeGreaterThan(0);
    expect(report.issues.selfReference.count).toBe(1);
    expect(report.issues.lowRelevance.length).toBe(1);
    expect(ctx.store.listEvidenceCards().length).toBe(before);
  });

  it('flags cards whose local source document is gone', async () => {
    ctx.store.addEvidenceCard({
      draft_id: null, claim: '某论断', verdict: 'support', source_document_id: null,
      source_path: join(dir, 'missing.txt'), source_file_hash: '',
      offset_start: 0, offset_end: 10, page: 1, quote: '某引文', confidence: 0.5,
      source_kind: 'local',
    });
    const report = await findTool('audit_library')!.handler({}, ctx) as Record<string, any>;
    expect(report.issues.unsourced.length).toBe(1);
    expect(report.issues.unsourced[0].suggestion).toContain('不得作为结论依据');
  });
});
