import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { createWebApp } from '../src/web/api.js';
import type { AppConfig } from '../src/config.js';
import {
  startMockModel, completion, userContent, firstPassageId, firstQuote, type MockModel,
} from './mock-model.js';

describe('P5-5 verification cache and tier-scoped evidence', () => {
  let dir: string;
  let store: Store;
  let config: AppConfig;
  let mock: MockModel;
  let server: ReturnType<ReturnType<typeof createWebApp>['listen']>;
  let base: string;
  let passageId: number;
  let draftId: number;
  let projectLibraryId: number;
  let generalLibraryId: number;

  const post = (path: string, body: unknown): RequestInit => ({
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  async function json(path: string, init?: RequestInit) {
    const response = await fetch(`${base}${path}`, init);
    return { status: response.status, body: await response.json() as Record<string, any> };
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ew-p55-'));
    mock = await startMockModel((req) => {
      const content = userContent(req);
      const id = firstPassageId(content);
      const quote = firstQuote(content);
      return completion(JSON.stringify({
        verdict: 'support', reason: '证据支持该论断', confidence: 0.92,
        evidence: [{ passageId: id, quote }],
      }));
    });
    config = {
      dataDir: dir,
      dbPath: join(dir, 'test.sqlite'),
      sag: { cliPath: 'nonexistent-sag-cli', directory: '', mode: 'auto', timeoutMs: 1000 },
      pdf: { pythonPath: '', timeoutMs: 30000 },
      model: {
        baseUrl: mock.baseUrl, apiKey: 'sk-test', model: 'mock-model',
        timeoutMs: 5000, maxRetries: 0,
      },
      usage: { monthlyTokenQuota: 0 },
    };
    store = new Store(config);
    const app = createWebApp(store, config);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const project = await json('/api/projects', post('/api/projects', { title: 'P5-5 项目' }));
    draftId = project.body.project.id;
    projectLibraryId = project.body.project.libraryId;

    const general = await json('/api/libraries', post('/api/libraries', {
      name: 'P5-5 通用库', scope: 'general',
    }));
    generalLibraryId = general.body.id;

    const text = '证据锚定写作要求每个论断都能回溯到原始文献，并通过逐字引文与来源指针完成回验。';
    const doc = store.upsertDocument(generalLibraryId, join(dir, 'general.txt'), '通用证据', text);
    store.insertPassages(doc.id, [{
      chunk_index: 0, offset_start: 0, offset_end: text.length, text, heading: '', page: 1,
    }]);
    passageId = store.searchPassages('证据锚定', 5)[0].id;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await mock.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('caches verify_claim and does not call the model or duplicate cards on a cache hit', async () => {
    const body = {
      claim: '证据锚定写作要求论断可回溯。',
      passageIds: [passageId], draftId, tiers: ['general'],
    };
    const first = await json('/api/verify', post('/api/verify', body));
    expect(first.body.cache?.hit).toBe(false);
    expect(first.body.verdict).toBe('support');
    const modelCalls = mock.requests.filter((req) => !req.url?.endsWith('/models')).length;
    expect(modelCalls).toBe(1);

    const second = await json('/api/verify', post('/api/verify', body));
    expect(second.body.cache?.hit).toBe(true);
    expect(second.body.evidenceCards.length).toBe(first.body.evidenceCards.length);
    expect(mock.requests.filter((req) => !req.url?.endsWith('/models')).length).toBe(modelCalls);

    const cards = await json(`/api/cards?draftId=${draftId}`);
    expect(cards.body.cards.length).toBe(first.body.evidenceCards.length);
    expect(cards.body.cards[0].tier).toBe('general');
    expect(cards.body.cards[0].libraryId).toBe(generalLibraryId);

    const stats = await json('/api/cache');
    expect(stats.body.cache.entries).toBe(1);
    expect(stats.body.cache.hits).toBeGreaterThanOrEqual(1);

    const cleared = await json('/api/cache', { method: 'DELETE' });
    expect(cleared.body.cleared).toBe(1);
    const third = await json('/api/verify', post('/api/verify', body));
    expect(third.body.cache?.hit).toBe(false);
    expect(mock.requests.filter((req) => !req.url?.endsWith('/models')).length).toBe(modelCalls + 1);
  });

  it('caches full-document verification and skips every paragraph model call', async () => {
    const body = {
      text: '证据锚定写作要求论断可回溯。\n\n逐字引文与来源指针共同完成回验。',
      passageIds: [passageId], draftId, tiers: ['general'],
    };
    const first = await json('/api/verify-document', post('/api/verify-document', body));
    expect(first.body.ok).toBe(true);
    expect(first.body.cache?.hit).toBe(false);
    const calls = mock.requests.filter((req) => !req.url?.endsWith('/models')).length;
    expect(calls).toBeGreaterThan(0);

    const second = await json('/api/verify-document', post('/api/verify-document', body));
    expect(second.body.cache?.hit).toBe(true);
    expect(second.body.paragraphs.length).toBe(first.body.paragraphs.length);
    expect(mock.requests.filter((req) => !req.url?.endsWith('/models')).length).toBe(calls);
  });

  it('differentiates tier scopes in recall and tiered search', async () => {
    const projectText = '项目专属材料说明本项目采用分级索引。';
    const doc = store.upsertDocument(projectLibraryId, join(dir, 'project.txt'), '项目证据', projectText);
    store.insertPassages(doc.id, [{
      chunk_index: 0, offset_start: 0, offset_end: projectText.length, text: projectText, heading: '', page: 1,
    }]);

    const generalOnly = await json('/api/recall', post('/api/recall', {
      text: '分级索引', tiers: ['general'], draftId,
    }));
    expect(generalOnly.body.suggestions.every((hit: any) => hit.tier === 'general')).toBe(true);
    expect(generalOnly.body.suggestions.length).toBe(0);

    const projectOnly = await json('/api/recall', post('/api/recall', {
      text: '分级索引', tiers: ['project'], draftId,
    }));
    expect(projectOnly.body.suggestions.length).toBeGreaterThan(0);
    expect(projectOnly.body.suggestions.every((hit: any) => hit.tier === 'project' && hit.libraryId === projectLibraryId)).toBe(true);

    const tiered = await json(`/api/search/tiered?q=${encodeURIComponent('分级索引')}&draftId=${draftId}&tiers=project`);
    expect(tiered.body.counts.project).toBeGreaterThan(0);
    expect(tiered.body.counts.general).toBe(0);
    expect(tiered.body.counts.mcp).toBe(0);
    expect(tiered.body.counts.sag).toBe(0);
  });

  it('invalidates the cache when evidence text changes', async () => {
    const body = {
      claim: '证据锚定写作要求论断可回溯。',
      passageIds: [passageId], draftId, tiers: ['general'],
    };
    await json('/api/verify', post('/api/verify', body));
    expect((await json('/api/verify', post('/api/verify', body))).body.cache?.hit).toBe(true);

    const changed = `${store.readPassage(passageId)!.text} 增补句。`;
    store.db.prepare('UPDATE passages SET text = ? WHERE id = ?').run(changed, passageId);

    const afterChange = await json('/api/verify', post('/api/verify', body));
    expect(afterChange.body.cache?.hit).toBe(false);
  });
});
