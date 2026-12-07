import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/db.js';
import { createWebApp } from '../src/web/api.js';
import { findTool } from '../src/tools/registry.js';
import { defaultWebSearchConfig, searchWeb, type WebSearchConfig } from '../src/web-search.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext } from '../src/tools/registry.js';
import { makeConfig, startMockModel, completion } from './mock-model.js';

/** Stub only outbound search calls; localhost requests (mock model / API under test) stay real. */
function stubSearchFetch(html: string) {
  const realFetch = globalThis.fetch.bind(globalThis);
  const mock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('127.0.0.1') || url.includes('localhost')) return realFetch(input, init);
    return Promise.resolve(jsonResponse(html));
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status: ok ? status : 500,
    headers: { 'Content-Type': typeof body === 'string' ? 'text/html' : 'application/json' },
  });
}

const DDG_HTML = `
<div class="result results_links">
  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fpaper">Example paper</a>
  <a class="result__snippet">A short excerpt that supports the claim.</a>
</div>
<div class="result results_links">
  <a rel="nofollow" class="result__a" href="https://example.net/note">Another note</a>
  <a class="result__snippet">Second excerpt.</a>
</div>`;

const BING_HTML = `
<li class="b_algo"><h2><a href="https://example.org/a">Bing result A</a></h2>
  <p class="b_lineclamp2">Bing excerpt that can be reviewed.</p></li>
<li class="b_algo"><h2><a href="//example.org/b">Bing result B</a></h2>
  <p class="b_lineclamp2">Second excerpt.</p></li>`;

describe('P5-6 live web verification', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('searchWeb providers', () => {
    it('does not touch the network when disabled', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const result = await searchWeb({ ...defaultWebSearchConfig(), enabled: false }, 'secret claim');
      expect(result.hits).toEqual([]);
      expect(result.warning).toContain('未启用');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('parses DuckDuckGo result pages into citable excerpts', async () => {
      const fetchMock = vi.fn(async () => jsonResponse(DDG_HTML));
      vi.stubGlobal('fetch', fetchMock);
      const config: WebSearchConfig = { ...defaultWebSearchConfig(), enabled: true, provider: 'duckduckgo', maxResults: 5 };
      const result = await searchWeb(config, 'evidence writer', 5);
      expect(result.hits).toHaveLength(2);
      expect(result.hits[0].url).toBe('https://example.org/paper');
      expect(result.hits[0].snippet).toContain('supports the claim');
      expect(result.hits[0].engine).toBe('duckduckgo');
      expect(result.hits[0].fetchedAt).toBeTruthy();
    });

    it('parses Bing HTML without an API key', async () => {
      const fetchMock = vi.fn(async () => jsonResponse(BING_HTML));
      vi.stubGlobal('fetch', fetchMock);
      const config: WebSearchConfig = { ...defaultWebSearchConfig(), enabled: true, provider: 'bing', maxResults: 5 };
      const result = await searchWeb(config, 'query', 5);
      expect(result.hits).toHaveLength(2);
      expect(result.hits[0].engine).toBe('bing');
      expect(result.hits[0].url).toBe('https://example.org/a');
      expect(result.hits[0].snippet).toContain('Bing excerpt');
      expect(result.hits[1].url).toBe('https://example.org/b');
      expect(String(fetchMock.mock.calls[0][0])).toContain('cn.bing.com');
    });

    it('parses Tavily JSON and reports provider failures without throwing', async () => {
      const fetchMock = vi.fn(async () => jsonResponse({
        results: [{ title: 'Tavily hit', url: 'https://tavily.example/a', content: 'Relevant excerpt' }],
      }));
      vi.stubGlobal('fetch', fetchMock);
      const config: WebSearchConfig = {
        ...defaultWebSearchConfig(), enabled: true, provider: 'tavily', apiKey: 'tvly-test',
      };
      const result = await searchWeb(config, 'query', 3);
      expect(result.hits[0].title).toBe('Tavily hit');
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST' });

      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
      const failed = await searchWeb(config, 'query', 3);
      expect(failed.hits).toEqual([]);
      expect(failed.warning).toContain('offline');
    });
  });

  describe('priority ladder', () => {
    let dir: string;
    let config: AppConfig;
    let store: Store;
    let ctx: ToolContext;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'ew-web-ladder-'));
      config = makeConfig({ dataDir: dir, dbPath: join(dir, 'test.sqlite') });
      config.web = { ...defaultWebSearchConfig(), enabled: true, provider: 'duckduckgo' };
      store = new Store(config);
      ctx = { store, config };
    });

    afterEach(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('treats web as a snapshot-backed pointer with URL and fetch time', () => {
      const snippet = store.addExternalSnippet({
        kind: 'web',
        sourcePath: 'https://example.org/a',
        title: 'A',
        url: 'https://example.org/a',
        text: 'The document states a verifiable fact.',
        fetchedAt: '2026-12-04T09:00:00.000Z',
      });
      const pointer = store.getEvidencePointers([3_000_000_000 + snippet.id])[0];
      expect(pointer.sourceKind).toBe('web');
      expect(pointer.url).toBe('https://example.org/a');
      expect(pointer.fetchedAt).toBe('2026-12-04T09:00:00.000Z');
      expect(pointer.text).toContain('verifiable fact');
    });

    it('skips web when local tiers already returned enough evidence', async () => {
      const library = store.createLibrary('local-first');
      await findTool('import_text')!.handler({
        libraryId: library.id,
        title: 'Local doc',
        text: 'Retrieval augmented writing keeps every claim traceable to a source. '.repeat(20),
        sourcePath: '/data/local.txt',
      }, ctx);
      const fetchMock = stubSearchFetch(DDG_HTML);
      const mock = await startMockModel(() => completion(JSON.stringify({
        verdict: 'support', reason: '本地证据已足够。', confidence: 0.9, evidence: [],
      })));
      ctx.config.model = {
        baseUrl: mock.baseUrl, apiKey: 'sk-test', model: 'mock-model', timeoutMs: 5000, maxRetries: 0,
      };
      try {
        const result = await findTool('verify_claim')!.handler({
          claim: 'Every claim must be traceable to a source.',
          query: 'traceable source',
          limit: 3,
        }, ctx) as Record<string, any>;
        expect(result.passagesConsidered.length).toBeGreaterThan(0);
        expect(result.passagesConsidered.every((p: any) => p.sourceKind !== 'web')).toBe(true);
        const outbound = fetchMock.mock.calls.filter(([input]) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          return !url.includes('127.0.0.1') && !url.includes('localhost');
        });
        expect(outbound).toHaveLength(0);
      } finally {
        await mock.close();
      }
    });

    it('exposes the web tier in search_tiered only when requested', async () => {
      const fetchMock = stubSearchFetch(DDG_HTML);
      const tool = findTool('search_tiered')!;

      const localOnly = await tool.handler({ query: 'claim', limit: 3 }, ctx) as {
        counts: Record<string, number>;
      };
      expect(localOnly.counts.web).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();

      const withWeb = await tool.handler({
        query: 'claim', limit: 3, tiers: ['project', 'general', 'mcp', 'sag', 'web'],
      }, ctx) as {
        counts: Record<string, number>;
        tiers: Record<string, Array<{ source: string; passageId?: number; url?: string }>>;
        priority: string;
      };
      expect(withWeb.counts.web).toBe(2);
      expect(withWeb.tiers.web[0].source).toBe('web');
      expect(withWeb.tiers.web[0].passageId).toBeGreaterThanOrEqual(3_000_000_000);
      expect(withWeb.priority).toContain('project > general > mcp > web');
    });
  });

  describe('web settings API', () => {
    let dir: string;
    let store: Store;
    let config: AppConfig;
    let server: ReturnType<ReturnType<typeof createWebApp>['listen']>;
    let base: string;

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), 'ew-web-api-'));
      config = makeConfig({ dataDir: dir, dbPath: join(dir, 'test.sqlite') });
      config.web = { ...defaultWebSearchConfig(), provider: 'duckduckgo' };
      store = new Store(config);
      server = createWebApp(store, config).listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server.once('listening', resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const put = (body: unknown): RequestInit => ({
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });

    it('saves settings without leaking the API key and reflects them in status', async () => {
      const before = await (await fetch(`${base}/api/web-search`)).json() as Record<string, unknown>;
      expect(before.enabled).toBe(false);
      expect(before.apiKeySet).toBe(false);

      const saved = await (await fetch(`${base}/api/web-search`, put({
        enabled: true, provider: 'tavily', apiKey: 'secret-key', maxResults: 4,
      }))).json() as Record<string, unknown>;
      expect(saved.enabled).toBe(true);
      expect(saved.provider).toBe('tavily');
      expect(saved.apiKeySet).toBe(true);
      expect(saved).not.toHaveProperty('apiKey');

      const status = await (await fetch(`${base}/api/status`)).json() as Record<string, any>;
      expect(status.web.enabled).toBe(true);
      expect(status.web.maxResults).toBe(4);
      expect(status.web.apiKey).toBeUndefined();
    });

    it('tests a search without persisting the temporary enable flag', async () => {
      stubSearchFetch(DDG_HTML);
      const result = await (await fetch(`${base}/api/web-search/test`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'claim', enabled: true }),
      })).json() as Record<string, any>;
      expect(result.hits).toHaveLength(2);
      const stored = await (await fetch(`${base}/api/web-search`)).json() as Record<string, unknown>;
      expect(stored.enabled).toBe(false);
    });
  });
});
