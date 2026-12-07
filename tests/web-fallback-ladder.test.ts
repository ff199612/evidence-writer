import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { findTool } from '../src/tools/registry.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext as Ctx } from '../src/tools/registry.js';
import { startMockModel, completion } from './mock-model.js';

const CLAIM = '司马昭亦念及钟会少时尝至于太学，曾与嵇康、山涛、阮籍等名士同游；望其网罗天下贤才，以备日后共谋国家大事。';

function htmlResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

function baiduHtml(): string {
  return `<html><body>${[
    '钟会少时尝至于太学 与嵇康山涛阮籍同游',
    '司马昭 望钟会网罗天下贤才',
  ].map((title, i) => `
    <div class="result c-container">
      <h3 class="t"><a href="https://history.example/r/${i}">${title}</a></h3>
      <span class="c-abstract">${title} 史料记载节选内容</span>
    </div>`).join('')}</body></html>`;
}

let dir: string;
let ctx: Ctx;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-webfallback-'));
  const config: AppConfig = {
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    sag: { cliPath: 'none', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: '', timeoutMs: 30000 },
    model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 5000, maxRetries: 0 },
    web: { enabled: true, provider: 'baidu', apiKey: '', timeoutMs: 3000, maxResults: 6 },
  };
  ctx = { store: new Store(config), config };
  const realFetch = globalThis.fetch;
  fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('baidu.com')) return htmlResponse(baiduHtml());
    // Let the mock model's own HTTP server respond normally.
    if (u.includes('127.0.0.1')) return realFetch(url, init);
    return htmlResponse('');
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  ctx.store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function importSource(text: string, sourcePath: string): Promise<number> {
  const lib = ctx.store.createLibrary('project-lib', '项目库', 'project');
  const { documentId } = await findTool('import_text')!.handler({
    libraryId: lib.id, title: 'draft source', text, sourcePath, chunkSize: 700,
  }, ctx) as { documentId: number };
  return documentId;
}

describe('web fallback when the tier ladder short-circuits on self-reference', () => {
  it('still consults the web when includeWeb=true and local hits are only the draft itself', async () => {
    const sourcePath = join(dir, '七星宝刀.docx');
    await importSource(CLAIM, sourcePath);
    // A draft whose source_path points at the same file: markSelfReference will
    // flag the project-library hit as self-reference, formerly suppressing web.
    const draft = ctx.store.createDraft('七星宝刀', `<p>${CLAIM}</p>`, { path: sourcePath, hash: 'hash-self' });

    const mock = await startMockModel(() => completion(JSON.stringify({
      verdict: 'unclear', reason: '暂无独立证据', confidence: 0,
      evidence: [{ passageId: -1, quote: '' }],
    })));
    ctx.config.model = { baseUrl: mock.baseUrl, apiKey: 'sk-test', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 };

    try {
      const result = await findTool('verify_claim')!.handler({
        claim: CLAIM, draftId: draft.id, includeWeb: true,
      }, ctx) as Record<string, any>;

      // The web engine must actually have been called.
      const urls = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(urls.some((url) => url.includes('baidu.com'))).toBe(true);
      // Web passages must appear in what was considered.
      const kinds = (result.passagesConsidered as Array<{ sourceKind: string }>).map((p) => p.sourceKind);
      expect(kinds).toContain('web');
      // The query sent must use identifying proper nouns, not bridge fragments.
      const keywords = (result.search as { keywords: string[] }).keywords;
      expect(keywords).toContain('司马昭');
      expect(keywords).toContain('钟会');
      expect(keywords.some((k) => /景元元|至景元|及至景/.test(k))).toBe(false);
    } finally {
      await mock.close();
    }
  });

  it('does not hit the web when includeWeb=false (opt-in preserved)', async () => {
    const sourcePath = join(dir, 'doc.docx');
    await importSource(CLAIM, sourcePath);
    const draft = ctx.store.createDraft('doc', `<p>${CLAIM}</p>`, { path: sourcePath, hash: 'hash-self' });

    const mock = await startMockModel(() => completion(JSON.stringify({
      verdict: 'unclear', reason: '无独立证据', evidence: [],
    })));
    ctx.config.model = { baseUrl: mock.baseUrl, apiKey: 'sk-test', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 };

    try {
      await findTool('verify_claim')!.handler({
        claim: CLAIM, draftId: draft.id, includeWeb: false,
      }, ctx);
      const urls = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(urls.some((url) => url.includes('baidu.com'))).toBe(false);
    } finally {
      await mock.close();
    }
  });
});
