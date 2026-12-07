import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, fileHash } from '../src/db.js';
import { findTool } from '../src/tools/registry.js';
import { startMockModel, completion, userContent, firstPassageId, firstQuote } from './mock-model.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext as Ctx } from '../src/tools/registry.js';
import type { MockModel } from './mock-model.js';

let dir: string;
let ctx: Ctx;
let mock: MockModel | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-p8cowrite-'));
  const config: AppConfig = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'nonexistent-sag-cli', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: '', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: 'super-secret', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 },
  };
  ctx = { store: new Store(config), config };
});

afterEach(async () => {
  await mock?.close();
  mock = undefined;
  ctx.store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function seed(text = 'Evidence based writing requires verifiable citations and stable source pointers. '.repeat(4)) {
  const lib = ctx.store.createLibrary('cowrite-source');
  const sourcePath = join(dir, 'source.txt');
  const imported = await findTool('import_text')!.handler({
    libraryId: lib.id, title: 'Cowrite source', text, sourcePath,
  }, ctx) as { documentId: number };
  const passage = ctx.store.db.prepare(
    'SELECT id FROM passages WHERE document_id = ? ORDER BY id LIMIT 1'
  ).get(imported.documentId) as { id: number };
  const draft = ctx.store.createDraft('Cowrite draft', '<p>Evidence based writing.</p>', {
    path: join(dir, 'other.txt'), hash: fileHash('unrelated source'),
  });
  return { lib, passageId: passage.id, draft, sourcePath, imported };
}

async function startWith(handler: Parameters<typeof startMockModel>[0]) {
  mock = await startMockModel(handler);
  ctx.config.model.baseUrl = mock.baseUrl;
}

describe('P8 human-AI co-writing', () => {
  it('rewrites only the selected text and records an audit entry with the evidence', async () => {
    const { passageId, draft } = await seed();
    let prompt = '';
    await startWith((req) => {
      prompt = userContent(req);
      const quote = firstQuote(prompt);
      const id = firstPassageId(prompt);
      return completion(JSON.stringify({
        text: '证据写作必须保留可回验的来源指针。',
        evidence: [{ passageId: id, quote }],
        conditions: '仅依据本地一手材料',
        note: '压缩了原句',
      }));
    });

    const result = await findTool('cowrite')!.handler({
      instruction: '压缩成一句',
      selection: 'Evidence based writing requires verifiable citations.',
      contextBefore: '第一节 背景（只读）',
      contextAfter: '下一节（只读）',
      mode: 'replace',
      draftId: draft.id,
      libraryIds: [ctx.store.listLibraries('general')[0].id],
    }, ctx) as Record<string, any>;

    expect(result.ok).toBe(true);
    expect(result.applied).toBe(true);
    expect(result.text).toBe('证据写作必须保留可回验的来源指针。');
    expect(result.mode).toBe('replace');
    expect(result.auditId).toBeGreaterThan(0);
    expect(result.evidenceCards).toHaveLength(1);
    expect(result.evidenceCards[0].passageId).toBe(passageId);
    expect(result.evidenceCards[0].epistemicStatus).toBe('verified_fact');
    expect(result.warning).toBe('');
    expect(prompt).toContain('READ-ONLY');
    expect(prompt).toContain('this is the ONLY region you may rewrite');

    const log = ctx.store.listCowriteLog(draft.id);
    expect(log).toHaveLength(1);
    expect(log[0].instruction).toBe('压缩成一句');
    expect(log[0].result).toBe(result.text);
    expect(log[0].evidence_count).toBe(1);
    expect(log[0].model).toBe('mock-model');
  });

  it('refuses replace mode without a selection before calling the model', async () => {
    await startWith(() => completion('{}'));
    const result = await findTool('cowrite')!.handler({
      instruction: '补一段总结', selection: '', mode: 'replace',
    }, ctx) as Record<string, any>;
    expect(result.ok).toBe(false);
    expect(result.error).toContain('替换模式需要选中文字');
    expect(mock!.requests.filter((r) => r.url?.endsWith('/chat/completions'))).toHaveLength(0);
  });

  it('flags a forged citation as a hypothesis instead of silently trusting it', async () => {
    const { passageId, draft } = await seed();
    await startWith(() => completion(JSON.stringify({
      text: '该结论已被权威机构证实。',
      evidence: [{ passageId: 999_999, quote: '不存在的原文' }],
      conditions: '',
    })));

    const result = await findTool('cowrite')!.handler({
      instruction: '补充一句',
      selection: 'Evidence based writing requires verifiable citations.',
      mode: 'replace',
      draftId: draft.id,
      passageIds: [passageId],
    }, ctx) as Record<string, any>;

    expect(result.ok).toBe(true);
    expect(result.applied).toBe(true);
    expect(result.evidenceCards).toHaveLength(0);
    expect(result.epistemicStatus).toBe('rejected');
    expect(result.warning).toContain('研究假设');
    expect(ctx.store.listCowriteLog(draft.id)[0].epistemic_status).toBe('rejected');
  });

  it('supports append without a selection and never leaks the API key in the log', async () => {
    await startWith((req) => {
      const prompt = userContent(req);
      expect(prompt).toContain('append at the document end');
      return completion(JSON.stringify({ text: '结论：需人工复核。', evidence: [] }));
    });
    const result = await findTool('cowrite')!.handler({
      instruction: '在文末补一句结论', selection: '', mode: 'append',
    }, ctx) as Record<string, any>;
    expect(result.ok).toBe(true);
    expect(result.mode).toBe('append');
    expect(result.epistemicStatus).toBe('working_hypothesis');

    const listed = await findTool('list_cowrite_log')!.handler({ limit: 10 }, ctx) as Record<string, any>;
    expect(listed.ok).toBe(true);
    expect(JSON.stringify(listed.entries)).not.toContain('super-secret');
    expect(listed.entries[0].instruction).toBe('在文末补一句结论');
  });

  it('downgrades self-referential evidence from the draft source', async () => {
    const text = 'Evidence based writing requires verifiable citations and stable source pointers. '.repeat(4);
    const { lib, passageId } = await seed(text);
    const draft = ctx.store.createDraft('Self source draft', '<p>Evidence based writing.</p>', {
      path: join(dir, 'source.txt'), hash: fileHash(text),
    });
    await startWith((req) => {
      const prompt = userContent(req);
      return completion(JSON.stringify({
        text: '证据写作需要可回验引文。',
        evidence: [{ passageId: firstPassageId(prompt), quote: firstQuote(prompt) }],
      }));
    });

    const result = await findTool('cowrite')!.handler({
      instruction: '改写这句',
      selection: 'Evidence based writing requires verifiable citations.',
      mode: 'replace',
      draftId: draft.id,
      libraryIds: [lib.id],
    }, ctx) as Record<string, any>;

    expect(result.selfReference).toBe(true);
    expect(result.epistemicStatus).toBe('working_hypothesis');
    expect(result.warning).toContain('研究假设');
    expect(passageId).toBeGreaterThan(0);
  });
});
