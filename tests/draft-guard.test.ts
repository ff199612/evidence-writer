import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { createWebApp } from '../src/web/api.js';
import {
  plainTextLength, assessOverwrite, shouldSnapshot, listSnapshots,
  recordDraftSnapshot, SNAPSHOT_INTERVAL_MS, DraftShrinkError,
} from '../src/draft-guard.js';
import { makeConfig } from './mock-model.js';

/**
 * The guard exists because a rename shipped `'<p></p>'` over a 9,597-character
 * manuscript through a perfectly valid PUT. These tests pin the two behaviours
 * that would have prevented it: the write is refused, and the outgoing body is
 * already on disk before anyone decides.
 */

const LONG = '<p>' + '北京银行'.repeat(300) + '</p>'; // 1200 visible chars

describe('draft guard · text length', () => {
  it('按可见文字计数，标记不算内容', () => {
    expect(plainTextLength('<p></p>')).toBe(0);
    expect(plainTextLength('<p>abc</p>')).toBe(3);
    expect(plainTextLength('<p>a</p><p>b</p>')).toBe(2);
    expect(plainTextLength('')).toBe(0);
  });

  it('实体解码后再计数，空白不计', () => {
    expect(plainTextLength('<p>a&nbsp;b</p>')).toBe(2);
    expect(plainTextLength('<p>&amp;&lt;&gt;</p>')).toBe(3);
    expect(plainTextLength('<p>\n  a\n  b\n</p>')).toBe(2);
  });

  it('脚本与注释不算正文', () => {
    expect(plainTextLength('<script>var x = 1;</script><p>a</p>')).toBe(1);
    expect(plainTextLength('<!-- 隐藏 --><p>ab</p>')).toBe(2);
  });
});

describe('draft guard · overwrite verdict', () => {
  it('正常增删不拦', () => {
    const verdict = assessOverwrite(LONG, LONG.replace('北京银行', '上海银行'));
    expect(verdict.blocked).toBe(false);
    expect(verdict.previousChars).toBe(1200);
  });

  it('长稿换成占位稿：拦截', () => {
    const verdict = assessOverwrite(LONG, '<p></p>');
    expect(verdict.blocked).toBe(true);
    expect(verdict.reason).toBe('empty');
    expect(verdict.nextChars).toBe(0);
  });

  it('长稿缩到 5% 以下：按缩水拦截', () => {
    const verdict = assessOverwrite(LONG, '<p>' + '北京银行'.repeat(10) + '</p>');
    expect(verdict.blocked).toBe(true);
    expect(verdict.reason).toBe('shrink');
    expect(verdict.retainedRatio).toBeCloseTo(40 / 1200, 6);
  });

  it('短稿随便改，不值得保护', () => {
    expect(assessOverwrite('<p>草稿</p>', '').blocked).toBe(false);
    expect(assessOverwrite('', '<p>新</p>').blocked).toBe(false);
  });

  it('恰好压到 15% 的下侧才拦', () => {
    const body = 'x'.repeat(1000);
    expect(assessOverwrite(body, 'y'.repeat(150)).blocked).toBe(false);
    expect(assessOverwrite(body, 'y'.repeat(149)).blocked).toBe(true);
  });
});

describe('draft guard · snapshots', () => {
  let dir: string;

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ew-guard-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('首次保存前先归档旧正文', () => {
    const outcome = recordDraftSnapshot({
      dataDir: dir, draftId: 3, previousContent: LONG, nextContent: '<p>改</p>', title: '七星宝刀',
    });
    expect(outcome.written).not.toBeNull();
    const history = listSnapshots(dir, 3);
    expect(history).toHaveLength(1);
    expect(readFileSync(history[0].path, 'utf8')).toBe(LONG);
    expect(history[0].chars).toBe(1200);
    const meta = JSON.parse(readFileSync(history[0].path.replace(/\.html$/, '.json'), 'utf8'));
    expect(meta.title).toBe('七星宝刀');
    expect(meta.chars).toBe(1200);
  });

  it('同一份内容不重复归档', () => {
    recordDraftSnapshot({ dataDir: dir, draftId: 3, previousContent: LONG, nextContent: '<p>a</p>', title: 't' });
    const second = recordDraftSnapshot({ dataDir: dir, draftId: 3, previousContent: LONG, nextContent: '<p>b</p>', title: 't' });
    expect(second.written).toBeNull();
    expect(second.reason).toBe('identical');
    expect(listSnapshots(dir, 3)).toHaveLength(1);
  });

  it('窗口内的普通编辑不再归档，避免把历史刷成“最近二十次按键”', () => {
    const now = new Date('2026-12-08T03:00:00Z');
    recordDraftSnapshot({ dataDir: dir, draftId: 3, previousContent: LONG, nextContent: LONG + '<p>1</p>', title: 't', now });
    const within = recordDraftSnapshot({
      dataDir: dir, draftId: 3,
      previousContent: LONG + '<p>1</p>', nextContent: LONG + '<p>2</p>',
      title: 't', now: new Date(now.getTime() + 60_000),
    });
    expect(within.written).toBeNull();
    expect(within.reason).toBeUndefined();
    const later = recordDraftSnapshot({
      dataDir: dir, draftId: 3,
      previousContent: LONG + '<p>2</p>', nextContent: LONG + '<p>3</p>',
      title: 't', now: new Date(now.getTime() + SNAPSHOT_INTERVAL_MS + 1),
    });
    expect(later.written).not.toBeNull();
    expect(later.reason).toBe('interval');
  });

  it('正文大幅缩水时立刻归档，不受时间窗限制', () => {
    const now = new Date('2026-12-08T03:00:00Z');
    const v0 = LONG;
    const v1 = LONG + '<p>续写</p>';
    recordDraftSnapshot({ dataDir: dir, draftId: 3, previousContent: v0, nextContent: v1, title: 't', now });
    const shrunk = recordDraftSnapshot({
      dataDir: dir, draftId: 3,
      previousContent: v1, nextContent: '<p>只剩一句</p>',
      title: 't', now: new Date(now.getTime() + 1000),
    });
    expect(shrunk.reason).toBe('shrink');
    expect(listSnapshots(dir, 3)).toHaveLength(2);
  });

  it('超出保留上限的旧快照移进 .trash，而不是删除', () => {
    for (let i = 0; i < 4; i += 1) {
      recordDraftSnapshot({
        dataDir: dir, draftId: 9,
        previousContent: `<p>v${i}</p>` + 'x'.repeat(10),
        nextContent: `<p>v${i + 1}</p>`,
        title: 't', keep: 2,
        now: new Date(Date.UTC(2026, 11, 8, 3, i, 0)),
      });
    }
    const kept = listSnapshots(dir, 9);
    expect(kept).toHaveLength(2);
    const trash = readdirSync(join(dir, 'draft-backups', '9', '.trash'));
    expect(trash.filter((name) => name.endsWith('.html'))).toHaveLength(2);
  });
});

describe('draft guard · store and API', () => {
  let dir: string;
  let store: Store;
  let server: ReturnType<ReturnType<typeof createWebApp>['listen']>;
  let base: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ew-guard-api-'));
    const config = makeConfig({ dataDir: dir, dbPath: join(dir, 'test.sqlite') });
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

  async function save(id: number, body: Record<string, unknown>) {
    const response = await fetch(`${base}/api/drafts/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  }

  it('PUT 把长稿压成占位稿 → 409，库里正文一字不动', async () => {
    const draft = store.createDraft('七星宝刀', LONG);
    const result = await save(draft.id, { content: '<p></p>', title: '七星宝刀' });
    expect(result.status).toBe(409);
    expect(result.body.code).toBe('DRAFT_SHRINK_GUARD');
    expect(result.body.previousChars).toBe(1200);
    expect(result.body.nextChars).toBe(0);
    expect(store.getDraft(draft.id)?.content).toBe(LONG);
  });

  it('被拒之后显式 force：先把旧稿落成快照，再写入', async () => {
    const draft = store.createDraft('七星宝刀', LONG);
    await save(draft.id, { content: '<p></p>' });
    expect(listSnapshots(dir, draft.id)).toHaveLength(0); // 没写入就没有可归档的替换

    const forced = await save(draft.id, { content: '<p>重写</p>', force: true });
    expect(forced.status).toBe(200);
    const history = listSnapshots(dir, draft.id);
    expect(history).toHaveLength(1);
    expect(readFileSync(history[0].path, 'utf8')).toBe(LONG);
    expect(history[0].chars).toBe(1200);
  });

  it('显式 force 才放行', async () => {
    const draft = store.createDraft('七星宝刀', LONG);
    const result = await save(draft.id, { content: '<p>重写</p>', title: '七星宝刀', force: true });
    expect(result.status).toBe(200);
    expect(store.getDraft(draft.id)?.content).toBe('<p>重写</p>');
  });

  it('force 只认布尔 true，字符串不算', async () => {
    const draft = store.createDraft('七星宝刀', LONG);
    const result = await save(draft.id, { content: '<p></p>', force: 'true' });
    expect(result.status).toBe(409);
    expect(store.getDraft(draft.id)?.content).toBe(LONG);
  });

  it('正常编辑与只改标题都不受影响', async () => {
    const draft = store.createDraft('旧名', LONG);
    const edited = await save(draft.id, { content: LONG + '<p>新段落</p>', title: '旧名' });
    expect(edited.status).toBe(200);
    expect(edited.body.draft.content).toContain('新段落');

    const renamed = await save(draft.id, { content: LONG + '<p>新段落</p>', title: '新名' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.draft.title).toBe('新名');
  });

  it('只改标题不会重复归档同一份正文', async () => {
    const draft = store.createDraft('旧名', LONG);
    await save(draft.id, { content: LONG + '<p>新段落</p>', title: '旧名' });
    const afterFirst = listSnapshots(dir, draft.id).length;
    await save(draft.id, { content: LONG + '<p>新段落</p>', title: '新名' });
    expect(listSnapshots(dir, draft.id)).toHaveLength(afterFirst);
  });

  it('不存在的草稿仍然 404，不是 409', async () => {
    const result = await save(9999, { content: '<p></p>' });
    expect(result.status).toBe(404);
  });

  it('store 层同样拦截，绕过 API 的调用方也挡得住', () => {
    const draft = store.createDraft('七星宝刀', LONG);
    expect(() => store.updateDraft(draft.id, '<p></p>')).toThrow(DraftShrinkError);
    expect(store.getDraft(draft.id)?.content).toBe(LONG);

    store.updateDraft(draft.id, '<p>重写</p>', undefined, { force: true });
    const history = listSnapshots(dir, draft.id);
    expect(history).toHaveLength(1);
    expect(readFileSync(history[0].path, 'utf8')).toBe(LONG);
  });
});
