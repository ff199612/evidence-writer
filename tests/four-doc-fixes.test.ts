import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { findTool } from '../src/tools/registry.js';
import { paragraphizeMarkdown, paragraphsToHtml } from '../src/importer.js';
import { assessTextQuality, normalizePdfPageText } from '../src/pdf-text.js';
import { redactText } from '../src/export.js';
import type { AppConfig } from '../src/config.js';
import type { ToolContext as Ctx } from '../src/tools/registry.js';
import { completion, firstPassageId, firstQuote, startMockModel, userContent } from './mock-model.js';

let dir: string;
let ctx: Ctx;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ew-four-fixes-'));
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

describe('four-document trial fixes', () => {
  it('P0-1 splits a single 40k-character block with no blank lines', async () => {
    const lib = ctx.store.createLibrary('charter');
    const clause = '第%d条 本行法定代表人由董事长担任，董事会依法行使职权。';
    const text = Array.from({ length: 1500 }, (_, index) => clause.replace('%d', String(index + 1))).join('');
    expect(text.length).toBeGreaterThan(40_000);
    expect(text).not.toContain('\n');

    const imported = await findTool('import_text')!.handler({
      libraryId: lib.id, title: 'Charter', text, sourcePath: join(dir, 'charter.md'), chunkSize: 700,
    }, ctx) as { chunks: number };
    expect(imported.chunks).toBeGreaterThan(20);
    const passages = ctx.store.db.prepare('SELECT text FROM passages').all() as Array<{ text: string }>;
    expect(passages.every((passage) => passage.text.length <= 900)).toBe(true);
  });

  it('P1-1 keeps Markdown headings, tables, code fences, lists and quotes', () => {
    const markdown = [
      '# 开发需求',
      '',
      '## 数据模型',
      '',
      '| 字段 | 类型 |',
      '| --- | --- |',
      '| role_type | int |',
      '',
      '```ts',
      'const role = 10000;',
      '```',
      '',
      '- 本地知识库',
      '- 共享知识库',
      '',
      '> 结论须可回验',
      '',
      '正文段落 **加粗**。',
    ].join('\n');
    const paragraphs = paragraphizeMarkdown(markdown);
    const html = paragraphsToHtml(paragraphs);
    expect(html).toContain('<h1>开发需求</h1>');
    expect(html).toContain('<h2>数据模型</h2>');
    expect(html).toContain('<table>');
    expect(html).toContain('<pre><code class="language-ts">');
    expect(html).toContain('<ul>');
    expect(html).toContain('<blockquote>');
    expect(html).toContain('<strong>加粗</strong>');
    expect(paragraphs.some((paragraph) => typeof paragraph.offset === 'number')).toBe(true);
  });

  it('P1-2 merges hard wraps and filters page-number / dotted-TOC noise', () => {
    const normalized = normalizePdfPageText([
      '第一章 总则',
      '本行法定代表人',
      '由董事长担任。',
      '1',
      '第一章 总则 ........ 1',
      '第二条 注册资本',
      '为人民币。',
    ].join('\n'));
    expect(normalized).toContain('本行法定代表人由董事长担任。');
    expect(normalized).toContain('第二条 注册资本为人民币。');
    expect(normalized).not.toContain('........');
    expect(normalized.split('\n\n').filter((line) => /^\d{1,4}$/.test(line))).toHaveLength(0);
  });

  it('P0-2 detects a broken CJK font CMap and refuses to index it', () => {
    const garbled = '㛮⸶⹨⟳␌灭劳㕉⎌ᷯ '.repeat(200);
    const quality = assessTextQuality(garbled);
    expect(quality.readable).toBe(false);
    expect(quality.garbledRatio).toBeGreaterThan(0.3);
    expect(assessTextQuality('公司章程规定法定代表人由董事长担任。'.repeat(50)).readable).toBe(true);

    const pdfPath = join(dir, 'garbled.pdf');
    execFileSync('python', ['-c', [
      'import pymupdf as fitz',
      'doc=fitz.open(); page=doc.new_page()',
      `page.insert_text((72,72), ${JSON.stringify(garbled.slice(0, 900))}, fontsize=9)`,
      `doc.save(${JSON.stringify(pdfPath)})`,
    ].join('; ')], { stdio: 'pipe' });
    const lib = ctx.store.createLibrary('xiao');
    return expect(findTool('import_pdf')!.handler({
      libraryId: lib.id, path: pdfPath,
    }, ctx)).rejects.toThrow(/文本层不可读/);
  });

  it('P1-3 redacts custom terms, student IDs and institution branches locally', () => {
    const text = '冯国政 学号 3015207252，化工学院；电话 15822299116；联系人：张三。';
    const redacted = redactText(text, ['冯国政', '化工学院']);
    expect(redacted).not.toContain('冯国政');
    expect(redacted).not.toContain('3015207252');
    expect(redacted).not.toContain('化工学院');
    expect(redacted).toContain('[手机号已脱敏]');
    expect(redacted).toContain('[自定义词已脱敏]');
  });

  it('P1-4 replay keeps the rebuilt source path and flags citation mismatch', async () => {
    const lib = ctx.store.createLibrary('bundle-src');
    const imported = await findTool('import_text')!.handler({
      libraryId: lib.id, title: 'source',
      text: 'Evidence based writing requires verifiable citations and stable source pointers. '.repeat(5),
      sourcePath: join(dir, 'source.txt'),
    }, ctx) as { documentId: number };
    const passage = ctx.store.db.prepare(
      'SELECT id FROM passages WHERE document_id = ? ORDER BY id LIMIT 1'
    ).get(imported.documentId) as { id: number };
    const exported = await findTool('export_verification_bundle')!.handler({
      passageIds: [passage.id], claim: 'verifiable citations',
    }, ctx) as Record<string, any>;
    const bundle = JSON.parse(exported.json);
    bundle.historicalCards = [{
      passageId: passage.id, claim: '不存在的论断', quote: '完全没有出现过的文字',
      verdict: 'support', epistemicStatus: 'verified_fact',
    }];
    const replayed = await findTool('import_verification_bundle')!.handler({
      bundle: JSON.stringify(bundle),
    }, ctx) as Record<string, any>;

    expect(replayed.ok).toBe(true);
    expect(replayed.results[0].citationInvalid).toBe(true);
    expect(replayed.results[0].sourceMissing).toBe(false);
    expect(replayed.cards[0].path).toMatch(/^bundle:\/\//);
    expect(replayed.cards[0].path).not.toBe('bundle://missing');
    expect(replayed.cards[0].citationInvalid).toBe(true);
    const derived = ctx.store.getLibrary(replayed.libraryId)!;
    expect(derived.derived).toBe(1);
    const card = ctx.store.listEvidenceCards().find((item) => item.claim === '不存在的论断')!;
    expect(card.citation_invalid).toBe(1);
    expect(ctx.store.listEvidenceCardsWithStatus().find((item) => item.id === card.id)!.staleReason)
      .toContain('引文与重建原文不匹配');
  });

  it('P2-1 retries a full Chinese sentence with extracted keywords', async () => {
    const mock = await startMockModel((req) => {
      const content = userContent(req);
      const passageId = firstPassageId(content);
      const quote = firstQuote(content);
      return completion(JSON.stringify({
        verdict: 'support', reason: 'mock', confidence: 0.8,
        evidence: quote ? [{ passageId, quote }] : [],
      }));
    });
    try {
      ctx.config.model = { baseUrl: mock.baseUrl, apiKey: 'test', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 };
      const lib = ctx.store.createLibrary('keyword-lib');
      await findTool('import_text')!.handler({
        libraryId: lib.id, title: 'charter',
        text: '公司章程规定，本行的法定代表人为董事长，董事长依法召集董事会。'.repeat(4),
        sourcePath: join(dir, 'charter.md'), chunkSize: 700,
      }, ctx);
      const result = await findTool('verify_claim')!.handler({
        claim: '董事长为本行的法定代表人', draftId: undefined,
      }, ctx) as Record<string, any>;

      expect(result.search.keywords.length).toBeGreaterThan(0);
      expect(result.passagesConsidered.length).toBeGreaterThan(0);
      expect(result.passagesConsidered[0].path).toContain('charter.md');
    } finally {
      await mock.close();
    }
  });

  it('keeps source offsets aligned after Markdown markers are stripped', async () => {
    const lib = ctx.store.createLibrary('offset-lib');
    const raw = ['# Title', '', '## Section', '', 'Body sentence with **bold** text.', '', '---', '', 'Another paragraph.'].join('\n');
    const imported = await findTool('import_text')!.handler({
      libraryId: lib.id, title: 'md', text: raw,
      sourcePath: join(dir, 'md.md'), chunkSize: 1000,
    }, ctx) as { documentId: number };
    const passages = ctx.store.db.prepare(
      'SELECT offset_start, offset_end, text FROM passages WHERE document_id = ? ORDER BY id'
    ).all(imported.documentId) as Array<{ offset_start: number; offset_end: number; text: string }>;
    const clean = (value: string) => value.split('\n')
      .map((line) => line
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s*>\s?/, '')
        .replace(/\*\*([^*\n]+)\*\*/g, '$1')
        .replace(/__([^_\n]+)__/g, '$1')
        .replace(/~~([^~\n]+)~~/g, '$1')
        .replace(/`([^`\n]+)`/g, '$1')
        .replace(/\*([^*\n]+)\*/g, '$1'))
      .filter((line) => !/^\s*(?:---+|\*{3,}|_{3,})\s*$/.test(line))
      .join('\n')
      .trim();

    expect(passages.length).toBeGreaterThan(0);
    for (const passage of passages) {
      expect(passage.text).not.toContain('**');
      expect(clean(raw.slice(passage.offset_start, passage.offset_end))).toBe(passage.text);
    }
  });
});
