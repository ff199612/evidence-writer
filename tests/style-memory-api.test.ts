import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { createWebApp } from '../src/web/api.js';
import { makeConfig } from './mock-model.js';
import { styleAdvisoryBlock } from '../src/tools/prompting.js';

const DRAFT = [
  '党的二十大报告提出高质量发展是全面建设社会主义现代化国家的首要任务。',
  '北京银行坚持服务实体经济，持续加大对科技金融领域的信贷投放力度。',
  '科技金融是北京银行的重点方向，科技金融业务保持较快增长。',
  '本行完善科技金融产品体系，科技金融服务能力稳步提升。',
  '因此，需要进一步优化科技金融资源配置，提升科技金融质效。',
  '因此，全行上下要把科技金融摆在更加突出的位置。',
  '同时，加强风险防控，确保各项业务稳健运行。',
  '同时，完善协同机制，推动各项举措落地见效。',
].join('\n');

describe('style memory API', () => {
  let dir: string;
  let store: Store;
  let config: ReturnType<typeof makeConfig>;
  let server: ReturnType<ReturnType<typeof createWebApp>['listen']>;
  let base: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ew-style-'));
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

  function post(body: unknown) {
    return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  }
  async function json(path: string, init?: RequestInit) {
    const r = await fetch(`${base}${path}`, init);
    return { status: r.status, body: await r.json() as any };
  }

  it('learns a style from a finished manuscript and lists it by type', async () => {
    const learned = await json('/api/style-memories/learn', post({
      docType: '工作报告', text: DRAFT, label: '年度报告',
    }));
    expect(learned.body.ok).toBe(true);
    expect(learned.body.written).toBeGreaterThan(0);
    expect(learned.body.sample.some((e: any) => e.category === 'term')).toBe(true);

    const list = await json('/api/style-memories?docType=' + encodeURIComponent('工作报告'));
    expect(list.body.entries.length).toBe(learned.body.written);
    expect(list.body.types.some((t: any) => t.doc_type === '工作报告')).toBe(true);
    // Style memory must never appear as an evidence library.
    const libs = await json('/api/libraries');
    expect(libs.body.libraries.some((l: any) => String(l.name).includes('风格'))).toBe(false);
  });

  it('rejects too-short manuscripts and missing docType', async () => {
    const short = await json('/api/style-memories/learn', post({ docType: '公文', text: '太短' }));
    expect(short.status).toBe(400);
    const noType = await json('/api/style-memories/learn', post({ text: DRAFT }));
    expect(noType.status).toBe(400);
  });

  it('learns from the author edits and manual rules, with manual taking precedence', async () => {
    const edits = await json('/api/style-memories/learn-edits', post({
      docType: '信息简报',
      changes: [{
        by: 'human',
        segments: [
          { op: 'delete', text: '进行了深入研究' },
          { op: 'insert', text: '深入研究' },
        ],
      }],
      label: '手改',
    }));
    expect(edits.body.written).toBeGreaterThan(0);
    const diffEntry = edits.body.sample.find((e: any) => e.surface === '进行了深入研究');
    expect(diffEntry?.source).toBe('diff');

    // A manual rule on the same surface overrides the learned one.
    const manual = await json('/api/style-memories', post({
      docType: '信息简报', category: 'term', surface: '进行了深入研究', value: '研究',
    }));
    expect(manual.body.entry.source).toBe('manual');

    // Re-learning the same edit must NOT downgrade the manual rule.
    await json('/api/style-memories/learn-edits', post({
      docType: '信息简报',
      changes: [{ by: 'human', segments: [
        { op: 'delete', text: '进行了深入研究' }, { op: 'insert', text: '深入研究' },
      ] }],
    }));
    const list = await json('/api/style-memories?docType=' + encodeURIComponent('信息简报'));
    const kept = list.body.entries.find((e: any) => e.surface === '进行了深入研究');
    expect(kept.source).toBe('manual');
    expect(kept.value).toBe('研究');
  });

  it('builds a brief and deletes entries', async () => {
    await json('/api/style-memories', post({
      docType: '领导讲话', category: 'banned', surface: '赋能', value: '',
    }));
    const brief = await json('/api/style-memories/brief', post({ docType: '领导讲话' }));
    expect(brief.body.brief.empty).toBe(false);
    expect(brief.body.brief.banned).toContain('赋能');

    const list = await json('/api/style-memories?docType=' + encodeURIComponent('领导讲话'));
    const id = list.body.entries[0].id;
    const del = await json(`/api/style-memories/${id}`, { method: 'DELETE' });
    expect(del.body.deleted).toBe(true);
    const after = await json('/api/style-memories/brief', post({ docType: '领导讲话' }));
    expect(after.body.brief.empty).toBe(true);
  });

  it('empty docType returns an empty brief rather than an error', async () => {
    const brief = await json('/api/style-memories/brief', post({}));
    expect(brief.body.ok).toBe(true);
    expect(brief.body.brief.empty).toBe(true);
  });
});

describe('style advisory prompt', () => {
  it('is empty when no type is selected', () => {
    expect(styleAdvisoryBlock(undefined)).toBe('');
    expect(styleAdvisoryBlock({ docType: '公文', text: '' })).toBe('');
  });

  it('frames memory as advisory and mentions the style kind', () => {
    const block = styleAdvisoryBlock({
      docType: '公文', text: '作者惯用的表述：科技金融',
      terms: [{ from: '科技金融', to: '科技金融' }], banned: ['赋能'],
    });
    expect(block).toContain('ADVISORY, not a rule');
    expect(block).toContain('kind="style"');
    expect(block).toContain('author decides');
    expect(block).toContain('公文');
  });
});
