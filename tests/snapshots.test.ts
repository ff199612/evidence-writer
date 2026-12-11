import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { createWebApp } from '../src/web/api.js';
import { makeConfig } from './mock-model.js';

describe('document snapshots API', () => {
  let dir: string;
  let store: Store;
  let config: ReturnType<typeof makeConfig>;
  let server: ReturnType<ReturnType<typeof createWebApp>['listen']>;
  let base: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ew-snap-'));
    config = makeConfig({ dataDir: dir, dbPath: join(dir, 'test.sqlite') });
    store = new Store(config);
    const app = createWebApp(store, config);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function post(path: string, body: unknown) {
    return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  }
  async function json(path: string, init?: RequestInit) {
    const r = await fetch(`${base}${path}`, init);
    return { status: r.status, body: await r.json() as any };
  }
  const snap = (content: string, origin: string, reason = '') =>
    post('/api/snapshots', { docKey: '/doc/a.docx', title: 'a', content, origin, reason });

  it('records snapshots and deduplicates identical consecutive content', async () => {
    const r1 = await json('/api/snapshots', snap('正文第一版', 'human', 'open'));
    expect(r1.body.recorded).toBe(true);
    expect(r1.body.snapshot.id).toBeGreaterThan(0);

    const r2 = await json('/api/snapshots', snap('正文第一版', 'pre-ai', 'pre-write'));
    expect(r2.body.recorded).toBe(false); // same content as last → no-op

    const r3 = await json('/api/snapshots', snap('正文第二版', 'ai', 'post-write'));
    expect(r3.body.recorded).toBe(true);

    const list = await json('/api/snapshots?docKey=%2Fdoc%2Fa.docx');
    expect(list.body.snapshots).toHaveLength(2);
    expect(list.body.snapshots[0].origin).toBe('ai'); // newest first
  });

  it('requires docKey and a valid origin', async () => {
    const noKey = await json('/api/snapshots', post('/api/snapshots', { content: 'x', origin: 'ai' }));
    expect(noKey.status).toBe(400);
    const badOrigin = await json('/api/snapshots', post('/api/snapshots', { docKey: 'k', content: 'x', origin: 'robot' }));
    expect(badOrigin.status).toBe(400);
  });

  /**
   * The core acceptance: AI write is bracketed by pre-ai/ai snapshots (green),
   * then the author hand-edits the live body (red). The timeline must attribute
   * each hop to the right author.
   */
  it('attributes AI writes to ai and hand edits to human', async () => {
    const baseText = '第一条。\n第二条。\n第三条。';
    await json('/api/snapshots', snap(baseText, 'human', 'open'));
    // AI rewrites 第二条
    await json('/api/snapshots', snap(baseText, 'pre-ai', 'pre-write'));
    const aiText = '第一条。\n第二条经 AI 润色。\n第三条。';
    await json('/api/snapshots', snap(aiText, 'ai', 'post-write'));

    const timeline = await json('/api/snapshots/timeline', post('/api/snapshots/timeline', {
      docKey: '/doc/a.docx',
    }));
    expect(timeline.body.ok).toBe(true);
    const aiHops = timeline.body.changes.filter((c: any) => c.by === 'ai');
    expect(aiHops).toHaveLength(1);
    expect(aiHops[0].stats.added).toBeGreaterThan(0);
    expect(timeline.body.changes.some((c: any) => c.by === 'human')).toBe(false);

    // Author hand-edits 第三条 in the live body (not snapshotted).
    const liveText = '第一条。\n第二条经 AI 润色。\n第三条由我手改。';
    const withLive = await json('/api/snapshots/timeline', post('/api/snapshots/timeline', {
      docKey: '/doc/a.docx', currentText: liveText,
    }));
    const liveHops = withLive.body.changes.filter((c: any) => c.reason === 'live');
    expect(liveHops).toHaveLength(1);
    expect(liveHops[0].by).toBe('human');
    expect(liveHops[0].stats.added).toBeGreaterThan(0);
  });

  it('two-arg diff endpoint returns segments and attribution', async () => {
    const a = await json('/api/snapshots', snap('原文。', 'human', 'open'));
    const b = await json('/api/snapshots', snap('原文加字。', 'ai', 'post-write'));
    const diff = await json('/api/snapshots/diff', post('/api/snapshots/diff', {
      docKey: '/doc/a.docx', fromId: a.body.snapshot.id, toId: b.body.snapshot.id,
    }));
    expect(diff.body.ok).toBe(true);
    expect(diff.body.by).toBe('ai');
    expect(diff.body.segments.some((s: any) => s.op === 'insert')).toBe(true);
  });

  it('rejects a snapshot id from a different document', async () => {
    const a = await json('/api/snapshots', snap('甲文档', 'human', 'open'));
    const other = await json('/api/snapshots', post('/api/snapshots', {
      docKey: '/doc/b.docx', content: '乙文档', origin: 'human',
    }));
    const diff = await json('/api/snapshots/diff', post('/api/snapshots/diff', {
      docKey: '/doc/a.docx', fromId: a.body.snapshot.id, toId: other.body.snapshot.id,
    }));
    expect(diff.status).toBe(404);
  });
});
