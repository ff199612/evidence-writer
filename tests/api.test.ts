import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { createWebApp } from '../src/web/api.js';
import { makeConfig, startMockModel, completion, userContent, firstPassageId, firstQuote } from './mock-model.js';

describe('web API', () => {
  let dir: string;
  let store: Store;
  let config: ReturnType<typeof makeConfig>;
  let server: ReturnType<ReturnType<typeof createWebApp>['listen']>;
  let base: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ew-api-'));
    config = makeConfig({ dataDir: dir, dbPath: join(dir, 'test.sqlite') });
    store = new Store(config);
    const app = createWebApp(store, config);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function json(path: string, init?: RequestInit) {
    const response = await fetch(`${base}${path}`, init);
    return { status: response.status, body: await response.json() as Record<string, any> };
  }

  function post(path: string, body: unknown): RequestInit {
    return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  }

  it('serves health, status and library CRUD', async () => {
    expect((await json('/api/health')).body.ok).toBe(true);
    const status = await json('/api/status');
    expect(status.body.model.available).toBe(false);
    expect(status.body.sag).toHaveProperty('available');

    const created = await json('/api/libraries', post('/api/libraries', { name: 'api-lib' }));
    expect(created.body.id).toBeGreaterThan(0);
    const list = await json('/api/libraries');
    expect(list.body.libraries.some((lib: any) => lib.name === 'api-lib')).toBe(true);
  });

  it('reports library stats and supports rename/delete', async () => {
    const created = await json('/api/libraries', post('/api/libraries', {
      name: 'manage-lib', description: 'old', scope: 'general',
    }));
    const id = created.body.id;
    await json('/api/import/text', post('/api/import/text', {
      libraryId: id,
      title: 'Managed doc',
      text: 'Evidence anchors keep every claim verifiable. '.repeat(10),
      sourcePath: '/data/managed.txt',
    }));

    const before = await json('/api/libraries');
    const row = before.body.libraries.find((lib: any) => lib.id === id);
    expect(row.documentCount).toBe(1);
    expect(row.passageCount).toBeGreaterThan(0);

    const renamed = await json(`/api/libraries/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'manage-lib-2', description: 'new' }),
    });
    expect(renamed.body.library.name).toBe('manage-lib-2');

    const deleted = await json(`/api/libraries/${id}`, { method: 'DELETE' });
    expect(deleted.body.ok).toBe(true);
    const after = await json('/api/libraries');
    expect(after.body.libraries.some((lib: any) => lib.id === id)).toBe(false);
  });

  it('keeps project documents and project libraries one-to-one', async () => {
    const created = await json('/api/projects', post('/api/projects', { title: '项目A' }));
    const project = created.body.project;
    expect(project.libraryId).toBeGreaterThan(0);

    const listed = await json('/api/projects');
    expect(listed.body.projects.some((item: any) => item.id === project.id && item.libraryId === project.libraryId)).toBe(true);

    const libraries = await json('/api/libraries');
    expect(libraries.body.libraries.filter((lib: any) => lib.draftId === project.id).length).toBe(1);

    const renamed = await json(`/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '项目A-改名' }),
    });
    expect(renamed.body.project.title).toBe('项目A-改名');
    const afterRename = await json('/api/libraries');
    expect(afterRename.body.libraries.find((lib: any) => lib.id === project.libraryId).name).toContain('项目A-改名');

    const deleted = await json(`/api/projects/${project.id}`, { method: 'DELETE' });
    expect(deleted.body.ok).toBe(true);
    const afterDelete = await json('/api/projects');
    expect(afterDelete.body.projects.some((item: any) => item.id === project.id)).toBe(false);
    const librariesAfter = await json('/api/libraries');
    expect(librariesAfter.body.libraries.some((lib: any) => lib.id === project.libraryId)).toBe(false);
  });

  it('turns an uploaded local document into an editable project with a bound evidence library', async () => {
    const content = '本地文档正文。证据锚定写作要求每个论断都能回溯到原始文献。';
    const imported = await json('/api/projects/import', post('/api/projects/import', {
      files: [{ name: 'uploaded-manuscript.txt', dataBase64: Buffer.from(content, 'utf8').toString('base64') }],
      indexSource: true,
    }));
    expect(imported.body.created).toBe(1);
    const project = imported.body.items[0].project;
    expect(project.title).toBe('uploaded-manuscript');
    expect(project.documentCount).toBe(1);
    expect(project.passageCount).toBeGreaterThan(0);

    const draft = await json(`/api/drafts/${project.id}`);
    expect(draft.body.draft.content).toContain('本地文档正文');
    const found = await json('/api/search?q=锚定&source=local&limit=5');
    expect(found.body.results.some((hit: any) => hit.path.includes('uploaded-manuscript.txt'))).toBe(true);
  });

  it('imports text and returns searchable passages over HTTP', async () => {
    const lib = await json('/api/libraries', post('/api/libraries', { name: 'papers' }));
    await json('/api/import/text', post('/api/import/text', {
      libraryId: lib.body.id,
      title: 'API doc',
      text: 'Stable source pointers make every claim verifiable. '.repeat(20),
      sourcePath: '/data/api.txt',
    }));
    const found = await json('/api/search?q=verifiable&source=local&limit=3');
    expect(found.body.results.length).toBeGreaterThan(0);
    const passageId = found.body.results[0].passageId;
    const read = await json(`/api/passage/${passageId}`);
    expect(read.body.path).toBe('/data/api.txt');
  });

  it('saves model settings at runtime and exposes drafts CRUD', async () => {
    const saved = await json('/api/model', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'http://127.0.0.1:9/v1', model: 'local-model', apiKey: 'sk-test' }),
    });
    expect(saved.body.ok).toBe(true);
    const current = await json('/api/model');
    expect(current.body.model).toBe('local-model');
    expect(current.body.apiKeySet).toBe(true);
    expect(current.body.configuredInUi).toBe(true);

    const created = await json('/api/drafts', post('/api/drafts', { title: '草稿A' }));
    const id = created.body.draft.id;
    const updated = await json(`/api/drafts/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '<p>正文</p>', title: '草稿B' }),
    });
    expect(updated.body.draft.title).toBe('草稿B');
    const fetched = await json(`/api/drafts/${id}`);
    expect(fetched.body.draft.content).toBe('<p>正文</p>');
  });

  it('runs verify and draft through the HTTP API with a mock model', async () => {
    const mock = await startMockModel((req) => {
      const content = userContent(req);
      const passageId = firstPassageId(content);
      const quote = firstQuote(content);
      const system = (req.body.messages as Array<{ role: string; content: string }>)[0]?.content ?? '';
      if (system.includes('evidence verifier')) {
        return completion(JSON.stringify({
          verdict: 'support', reason: 'HTTP 核验通过', confidence: 0.8,
          evidence: [{ passageId, quote }],
        }));
      }
      return completion(JSON.stringify({
        paragraphs: [{ text: '带引用的段落。', evidence: [{ passageId, quote }] }],
      }));
    });
    try {
      await json('/api/model', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl: mock.baseUrl, model: 'mock-model' }),
      });
      const lib = await json('/api/libraries', post('/api/libraries', { name: 'http-evidence' }));
      await json('/api/import/text', post('/api/import/text', {
        libraryId: lib.body.id, title: 'Doc',
        text: 'Verifiable source pointers support academic writing. '.repeat(20),
        sourcePath: '/data/http.txt',
      }));
      const found = await json('/api/search?q=verifiable&source=local&limit=2');
      const passageIds = found.body.results.map((hit: any) => hit.passageId);

      const verified = await json('/api/verify', post('/api/verify', {
        claim: '论断需要出处。', passageIds,
      }));
      expect(verified.body.verdict).toBe('support');
      expect(verified.body.evidenceCards[0].fileHash).toBeTruthy();

      const drafted = await json('/api/draft', post('/api/draft', {
        topic: '证据写作', passageIds,
      }));
      expect(drafted.body.draftId).toBeGreaterThan(0);
      expect(drafted.body.markerMap).toHaveProperty('[EP1.1]');
      expect(drafted.body.cards.length).toBeGreaterThan(0);

      const cards = await json('/api/cards');
      expect(cards.body.cards.length).toBeGreaterThan(0);
    } finally {
      await mock.close();
    }
  });
});
