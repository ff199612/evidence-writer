import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { findTool } from '../src/tools/registry.js';
import type { AppConfig, ToolContext } from '../src/config.js';
import type { ToolContext as Ctx } from '../src/tools/registry.js';
import { startMockModel, completion, userContent, firstPassageId, firstQuote } from './mock-model.js';

let dir: string;
let ctx: Ctx;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-tools-'));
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

describe('MCP tools', () => {
  it('import_text indexes and search_evidence returns citations', async () => {
    const importTool = findTool('import_text')!;
    const searchTool = findTool('search_evidence')!;

    const lib = ctx.store.createLibrary('papers');
    const imported = await importTool.handler({
      libraryId: lib.id,
      title: 'Test paper',
      text: 'Retrieval augmented generation reduces hallucination in academic writing. '.repeat(30),
      sourcePath: '/data/test.pdf',
      chunkSize: 1000,
    }, ctx) as { documentId: number; chunks: number };

    expect(imported.chunks).toBeGreaterThan(0);

    const result = await searchTool.handler({
      query: 'hallucination academic writing',
      limit: 5,
      source: 'local',
    }, ctx) as { count: number; results: Array<Record<string, unknown>> };

    expect(result.count).toBeGreaterThan(0);
    expect(result.results[0].source).toBe('local');
    expect(result.results[0]).toHaveProperty('fileHash');
    expect(result.results[0]).toHaveProperty('offsetStart');
  });

  it('search_evidence degrades gracefully when SAG CLI is missing', async () => {
    const tool = findTool('search_evidence')!;
    const result = await tool.handler({ query: 'test', limit: 5, source: 'sag' }, ctx) as {
      results: Array<Record<string, unknown>>;
    };
    expect(result.results.some((r) => r.warning && String(r.warning).includes('not found'))).toBe(true);
  });

  it('read_passage returns stable source pointers', async () => {
    const importTool = findTool('import_text')!;
    const readTool = findTool('read_passage')!;
    const lib = ctx.store.createLibrary('papers');
    await importTool.handler({
      libraryId: lib.id,
      title: 'Doc',
      text: 'Alpha beta gamma delta. '.repeat(100),
      sourcePath: '/data/doc.txt',
      chunkSize: 500,
    }, ctx);

    const search = findTool('search_evidence')!;
    const found = await search.handler({ query: 'alpha', limit: 1, source: 'local' }, ctx) as {
      results: Array<Record<string, unknown>>;
    };
    const passageId = found.results[0].passageId as number;
    const read = await readTool.handler({ passageId, contextChars: 100 }, ctx) as Record<string, unknown>;
    expect(read.path).toBe('/data/doc.txt');
    expect(read.passageText).toContain('Alpha');
  });

  it('import_pdf extracts a real PDF with page-aware chunks', async () => {
    const { execFileSync } = await import('node:child_process');
    const pdfPath = join(dir, 'fixture.pdf');
    execFileSync('python', [join(process.cwd(), 'scripts', 'python', 'make_fixture.py'), pdfPath], { stdio: 'pipe' });

    const tool = findTool('import_pdf')!;
    const lib = ctx.store.createLibrary('pdf-lib');
    const result = await tool.handler({ libraryId: lib.id, path: pdfPath }, ctx) as {
      documentId: number;
      pageCount: number;
      chunks: number;
      fileHash: string;
      headings: string[];
    };
    expect(result.pageCount).toBe(2);
    expect(result.chunks).toBeGreaterThan(0);
    expect(result.fileHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.headings.some((h) => h.includes('Chapter 1'))).toBe(true);

    const search = findTool('search_evidence')!;
    const found = await search.handler({ query: 'verifiable source passages', limit: 5, source: 'local' }, ctx) as {
      results: Array<Record<string, unknown>>;
    };
    expect(found.results.length).toBeGreaterThan(0);
    expect(found.results[0]).toHaveProperty('page');
  });

  it('list_libraries reports SAG availability', async () => {
    const tool = findTool('list_libraries')!;
    const result = await tool.handler({}, ctx) as { libraries: unknown[]; sag: { available: boolean } };
    expect(result.sag.available).toBe(false);
  });

  it('verify_claim returns a verdict with verifiable evidence cards', async () => {
    const lib = ctx.store.createLibrary('p2-verify');
    await findTool('import_text')!.handler({
      libraryId: lib.id,
      title: 'P2 doc',
      text: 'Evidence based writing requires verifiable citations and stable source pointers. '.repeat(20),
      sourcePath: '/data/p2.txt',
    }, ctx);
    const found = await findTool('search_evidence')!.handler({
      query: 'verifiable citations', limit: 1, source: 'local',
    }, ctx) as { results: Array<{ passageId: number }> };
    const passageId = found.results[0].passageId;

    const mock = await startMockModel(() => completion(JSON.stringify({
      verdict: 'support',
      reason: '原文明确提到可验证引用。',
      confidence: 0.91,
      evidence: [{ passageId, quote: 'verifiable citations' }],
    })));
    ctx.config.model = { baseUrl: mock.baseUrl, apiKey: 'sk-test', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 };
    try {
      const result = await findTool('verify_claim')!.handler({
        claim: '写作需要可验证引用。', query: 'verifiable citations',
      }, ctx) as Record<string, any>;
      expect(result.ok).toBe(true);
      expect(result.verdict).toBe('support');
      expect(result.evidenceCards).toHaveLength(1);
      expect(result.evidenceCards[0]).toHaveProperty('fileHash');
      expect(result.evidenceCards[0].quoteExact).toBe(true);
      expect(result.model.model).toBe('mock-model');
      expect(ctx.store.listEvidenceCards()).toHaveLength(1);
    } finally {
      await mock.close();
    }
  });

  it('verify_claim downgrades self-referential evidence from support to qualify', async () => {
    const text = '黄仁勋认为未来三年最稀缺的能力是判断力、审美与好奇心。';
    const lib = ctx.store.createLibrary('self-reference');
    const imported = await findTool('import_text')!.handler({
      libraryId: lib.id,
      title: '研究札记',
      text: text.repeat(3),
      sourcePath: '/data/manuscript.docx',
    }, ctx) as { fileHash: string };
    const draft = ctx.store.createDraft('研究札记', `<p>${text}</p>`, {
      path: '/data/manuscript.docx',
      hash: imported.fileHash,
    });
    const found = await findTool('search_evidence')!.handler({
      query: '判断力', limit: 1, source: 'local',
    }, ctx) as { results: Array<{ passageId: number }> };
    const passageId = found.results[0].passageId;

    const mock = await startMockModel(() => completion(JSON.stringify({
      verdict: 'support',
      reason: '原文明确提到判断力',
      confidence: 0.95,
      evidence: [{ passageId, quote: text }],
    })));
    ctx.config.model = { baseUrl: mock.baseUrl, apiKey: 'sk-test', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 };
    try {
      const result = await findTool('verify_claim')!.handler({
        claim: '黄仁勋认为未来三年最稀缺的能力包括判断力。',
        query: '判断力',
        draftId: draft.id,
      }, ctx) as Record<string, any>;
      expect(result.verdict).toBe('qualify');
      expect(result.selfReference).toBe(true);
      expect(result.reason).toContain('同源自证');
      expect(result.evidenceCards[0].selfReference).toBe(true);
      expect(ctx.store.listEvidenceCards(draft.id)[0].source_heading).toBeTruthy();
    } finally {
      await mock.close();
    }
  });

  it('verify_claim downgrades to unclear when the model invents citations', async () => {
    const lib = ctx.store.createLibrary('p2-fake');
    await findTool('import_text')!.handler({
      libraryId: lib.id, title: 'Doc', text: 'A verifiable statement about methods. '.repeat(20),
      sourcePath: '/data/fake.txt',
    }, ctx);
    const mock = await startMockModel(() => completion(JSON.stringify({
      verdict: 'support', reason: '编造的出处', confidence: 0.99,
      evidence: [{ passageId: 999999, quote: 'nothing real' }],
    })));
    ctx.config.model = { baseUrl: mock.baseUrl, apiKey: '', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 };
    try {
      const result = await findTool('verify_claim')!.handler({
        claim: 'anything', query: 'verifiable',
      }, ctx) as Record<string, any>;
      expect(result.verdict).toBe('unclear');
      expect(result.evidenceCards).toHaveLength(0);
      expect(result.rejected).toHaveLength(1);
    } finally {
      await mock.close();
    }
  });

  it('draft_with_evidence saves a draft and drops uncited paragraphs', async () => {
    const lib = ctx.store.createLibrary('p2-draft');
    await findTool('import_text')!.handler({
      libraryId: lib.id,
      title: 'Draft doc',
      text: 'Stable source pointers allow every claim to be checked. '.repeat(20),
      sourcePath: '/data/draft.txt',
    }, ctx);

    const mock = await startMockModel((req) => {
      const content = userContent(req);
      const passageId = firstPassageId(content);
      const quote = firstQuote(content);
      return completion(JSON.stringify({
        paragraphs: [
          { text: '每个论断都应可回溯到原文。', evidence: [{ passageId, quote }] },
          { text: '这一段没有任何出处，必须被剔除。', evidence: [] },
        ],
        notes: '已按证据写作。',
      }));
    });
    ctx.config.model = { baseUrl: mock.baseUrl, apiKey: '', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 };
    try {
      const result = await findTool('draft_with_evidence')!.handler({
        topic: '证据写作规范', instruction: '公文风格，简洁', query: 'Stable source pointers',
      }, ctx) as Record<string, any>;
      expect(result.ok).toBe(true);
      expect(result.paragraphCount).toBe(1);
      expect(result.dropped).toHaveLength(1);
      expect(result.content).toContain('[1]');
      expect(result.content).toContain('参考文献');
      expect(result.markerMap).toHaveProperty('[1]');
      expect(result.evidenceCount).toBe(1);
      const draft = ctx.store.getDraft(result.draftId);
      expect(draft?.content).toContain('参考文献');
      expect(ctx.store.listEvidenceCards(result.draftId)).toHaveLength(1);
    } finally {
      await mock.close();
    }
  });

  it('P2 tools report a clear error when no model is configured', async () => {
    const result = await findTool('verify_claim')!.handler({
      claim: 'x', query: 'x',
    }, ctx) as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain('Model not configured');
  });
});
