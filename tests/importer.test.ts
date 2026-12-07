import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { Store } from '../src/db.js';
import { createWebApp } from '../src/web/api.js';
import { makeConfig } from './mock-model.js';
import {
  paragraphize, paragraphizePlainText, looksLikeMarkdown,
  parseDocxParagraphs, paragraphsToHtml, planImport, splitReferences,
} from '../src/importer.js';

function docxBuffer(paragraphs: Array<{ text: string; heading?: boolean }>): Buffer {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
${paragraphs.map((p) => `<w:p>${p.heading ? '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' : ''}<w:r><w:t xml:space="preserve">${p.text}</w:t></w:r></w:p>`).join('\n')}
<w:sectPr/></w:body></w:document>`;
  return Buffer.from(zipSync({ 'word/document.xml': strToU8(xml) }));
}

describe('batch importer', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ew-import-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('reads DOCX paragraphs, headings and XML entities', () => {
    const buffer = docxBuffer([
      { text: 'Evidence &amp; grounding', heading: true },
      { text: '稳定指针使每条论断可回验。' },
      { text: '&lt;结论&gt; 需要引用' },
    ]);
    const paragraphs = parseDocxParagraphs(buffer);
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs[0]).toEqual({ text: 'Evidence & grounding', heading: true, level: 1 });
    expect(paragraphs[1].heading).toBe(false);
    expect(paragraphs[2].text).toBe('<结论> 需要引用');
  });

  it('splits clause-style plain text into chapter headings and article paragraphs', () => {
    const charter = [
      '《示范银行股份有限公司章程》',
      '第一章 总 则',
      '第一条 为规范本行的组织和行为，制定本章程。本行坚持依法合规经营。',
      '第二条 本行注册名称为示范银行股份有限公司。',
      '第八条 本行注册资本为人民币21,142,984,272元。',
      '第十条 董事长为本行的法定代表人。',
    ].join('\r\n');
    expect(looksLikeMarkdown(charter)).toBe(false);
    // A stray heading plus a few numbered TOC rows must not hijack the parser.
    expect(looksLikeMarkdown('# 章程\n1. 总则\n2. 股东\n3. 董事\n4. 附则')).toBe(false);
    const paragraphs = paragraphizePlainText(charter);
    expect(paragraphs.filter((p) => p.heading).map((p) => p.text)).toContain('第一章 总 则');
    expect(paragraphs.length).toBeGreaterThanOrEqual(4);
    const html = paragraphsToHtml(paragraphs);
    expect(html).toContain('<h3>第一章 总 则</h3>');
    expect(html.match(/<p>/g)!.length).toBeGreaterThanOrEqual(3);
  });

  it('balances Markdown bold markers split across DOCX paragraphs', () => {
    const html = paragraphsToHtml([
      { text: '**AI替代工具层，人类掌控系统层；' },
      { text: '工具由算力驱动，演化由三大序参量驱动。' },
      { text: '引导复杂巨系统持续正向涌现。**' },
    ]);
    expect(html).toContain('<strong>AI替代工具层，人类掌控系统层；</strong>');
    expect(html).toContain('<strong>工具由算力驱动，演化由三大序参量驱动。</strong>');
    expect(html).toContain('<strong>引导复杂巨系统持续正向涌现。</strong>');
    expect(html).not.toContain('**');
  });

  it('rejects files without a document.xml', () => {
    const buffer = Buffer.from(zipSync({ 'readme.txt': strToU8('not a docx') }));
    expect(() => parseDocxParagraphs(buffer)).toThrow(/document\.xml/);
  });

  it('plans directories recursively and skips hidden / Office temp files', () => {
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'a.txt'), 'body');
    writeFileSync(join(dir, 'b.pdf'), 'pdf');
    writeFileSync(join(dir, '~$draft.docx'), 'temp');
    writeFileSync(join(dir, '.hidden.md'), 'hidden');
    writeFileSync(join(dir, 'sub', 'nested.md'), 'nested');
    writeFileSync(join(dir, 'notes.doc'), 'old format');

    const recursive = planImport([dir], true);
    expect(recursive.map((f) => f.name).sort()).toEqual(['a.txt', 'b.pdf', 'nested.md', 'notes.doc']);
    expect(recursive.find((f) => f.name === 'notes.doc')?.type).toBe('unsupported');
    const flat = planImport([dir], false);
    expect(flat.map((f) => f.name).sort()).toEqual(['a.txt', 'b.pdf', 'notes.doc']);
    expect(planImport(['/definitely/missing.pdf'])[0].type).toBe('missing');
  });

  it('paragraphizes long blocks and separates bibliographies', () => {
    const long = Array.from({ length: 100 }, (_, i) => `第${i + 1}个论断需要可回验证据。`).join('');
    const paragraphs = paragraphize(long);
    expect(paragraphs.length).toBeGreaterThan(1);
    expect(paragraphs.every((p) => p.text.length <= 900)).toBe(true);

    const withHeading = paragraphize('正文论断一。\n\n参考文献\n[1] Smith J. Evidence. 2024.\n[2] Lee A. Pointers. 2023.');
    const split = splitReferences(withHeading);
    expect(split.body).toHaveLength(1);
    expect(split.references).toHaveLength(2);

    const trailing = paragraphize('正文论断一。\n\n[1] Smith J. Evidence. 2024.\n[2] Lee A. Pointers. 2023.');
    expect(splitReferences(trailing).references).toHaveLength(2);
    expect(splitReferences(paragraphize('只有正文。')).references).toHaveLength(0);
  });

  describe('web API', () => {
    let store: Store;
    let config: ReturnType<typeof makeConfig>;
    let server: ReturnType<ReturnType<typeof createWebApp>['listen']>;
    let base: string;

    beforeEach(async () => {
      config = makeConfig({ dataDir: dir, dbPath: join(dir, 'test.sqlite') });
      store = new Store(config);
      server = createWebApp(store, config).listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server.once('listening', resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    });

    const post = (path: string, body: unknown): RequestInit => ({
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const json = async (path: string, init?: RequestInit) => {
      const response = await fetch(`${base}${path}`, init);
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    async function waitJob(jobId: string) {
      for (let i = 0; i < 150; i += 1) {
        const result = await json(`/api/import/jobs/${jobId}`);
        if (result.body.job?.status !== 'running') return result.body.job;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('import job timed out');
    }

    it('uploads, scans and indexes a DOCX batch into the evidence library', async () => {
      const lib = await json('/api/libraries', post('/api/libraries', { name: 'batch-lib' }));
      const buffer = docxBuffer([
        { text: 'Method chapter', heading: true },
        { text: 'Stable source pointers make every claim verifiable. '.repeat(12) },
      ]);
      const uploaded = await json('/api/import/upload', post('/api/import/upload', {
        files: [{ name: '../../paper.docx', dataBase64: buffer.toString('base64') }],
      }));
      expect(uploaded.status).toBe(200);
      expect(uploaded.body.paths[0]).not.toContain('..');

      const scanned = await json('/api/import/scan', post('/api/import/scan', { paths: uploaded.body.paths }));
      expect(scanned.body.supported).toBe(1);
      expect(scanned.body.files[0].type).toBe('docx');

      const started = await json('/api/import/batch', post('/api/import/batch', {
        paths: uploaded.body.paths, mode: 'evidence', libraryId: lib.body.id,
      }));
      expect(started.body.total).toBe(1);
      const job = await waitJob(started.body.jobId);
      expect(job.status).toBe('done');
      expect(job.items[0]).toMatchObject({ status: 'ok', chunks: expect.any(Number) });

      const found = await json('/api/search?q=verifiable&source=local&limit=3');
      expect(found.body.results.length).toBeGreaterThan(0);
      expect(found.body.results[0].path).toBe(uploaded.body.paths[0]);
    });

    it('imports an existing manuscript as a draft and strips its references', async () => {
      const lib = await json('/api/libraries', post('/api/libraries', { name: 'manuscript-lib' }));
      const buffer = docxBuffer([
        { text: '研究结论', heading: true },
        { text: '证据锚定写作要求每个论断都能回溯到原始文献。' },
        { text: '参考文献' },
        { text: '[1] Smith J. Evidence writing. 2024.' },
        { text: '[2] Lee A. Stable pointers. 2023.' },
      ]);
      const uploaded = await json('/api/import/upload', post('/api/import/upload', {
        files: [{ name: 'manuscript.docx', dataBase64: buffer.toString('base64') }],
      }));
      const started = await json('/api/import/batch', post('/api/import/batch', {
        paths: uploaded.body.paths, mode: 'draft', libraryId: lib.body.id, alsoImport: true,
      }));
      const job = await waitJob(started.body.jobId);
      expect(job.status).toBe('done');
      const draftId = job.items[0].draftId;
      expect(draftId).toBeGreaterThan(0);

      const draft = await json(`/api/drafts/${draftId}`);
      expect(draft.body.draft.content).toContain('证据锚定写作要求');
      expect(draft.body.draft.content).not.toContain('参考文献');
      expect(job.items[0].documentId).toBeGreaterThan(0);
      const found = await json('/api/search?q=Smith&source=local&limit=3');
      expect(found.body.results.length).toBeGreaterThan(0);
      expect(found.body.results[0].text).toContain('Smith');
    });

    it('isolates per-file failures and reports skipped files', async () => {
      const lib = await json('/api/libraries', post('/api/libraries', { name: 'mixed-lib' }));
      writeFileSync(join(dir, 'broken.docx'), 'not a zip');
      writeFileSync(join(dir, 'ok.txt'), 'valid text '.repeat(60));
      const started = await json('/api/import/batch', post('/api/import/batch', {
        paths: [join(dir, 'broken.docx'), join(dir, 'ok.txt'), join(dir, 'missing.pdf')],
        mode: 'evidence', libraryId: lib.body.id,
      }));
      const job = await waitJob(started.body.jobId);
      expect(job.total).toBe(3);
      expect(job.status).toBe('done');
      expect(job.items.map((item: any) => item.status)).toEqual(['error', 'ok', 'skipped']);
    });
  });
});
