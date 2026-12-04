import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { Document, Packer } from 'docx';
import type { AppConfig } from '../src/config.js';
import { saveImage, readImage } from '../src/image-store.js';
import { recognizeImage, closeOcr } from '../src/ocr.js';
import { htmlToDocxChildren, parseHtmlFragments } from '../src/html-docx.js';

function makeConfig(): AppConfig {
  const dataDir = mkdtempSync(join(tmpdir(), 'ew-images-'));
  return {
    dataDir,
    dbPath: join(dataDir, 'test.db'),
    sag: { cliPath: '', directory: '', mode: 'auto', timeoutMs: 1000 },
    pdf: { pythonPath: 'python', timeoutMs: 1000 },
    model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 1000, maxRetries: 0 },
    web: { enabled: false, provider: 'duckduckgo', apiKey: '', timeoutMs: 1000, maxResults: 3 },
  } as AppConfig;
}

function documentXml(buffer: Buffer): string {
  const files = unzipSync(new Uint8Array(buffer));
  return strFromU8(files['word/document.xml']);
}

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

describe('image storage', () => {
  it('saves a data URL and serves it back with the right MIME type', () => {
    const config = makeConfig();
    const saved = saveImage(config, `data:image/png;base64,${PNG_1PX}`, 'shot.png');
    expect(saved.url).toMatch(/^\/api\/image\/[\w-]+\.png$/);
    const loaded = readImage(config, saved.url.split('/').pop()!);
    expect(loaded?.mime).toBe('image/png');
    expect(loaded?.buffer.length).toBeGreaterThan(10);
  });

  it('rejects non-image data URLs and mismatched signatures', () => {
    const config = makeConfig();
    expect(() => saveImage(config, 'data:text/plain;base64,SGVsbG8=')).toThrow(/仅支持图片/);
    const fakePng = Buffer.alloc(64, 0x41).toString('base64');
    expect(() => saveImage(config, `data:image/png;base64,${fakePng}`)).toThrow(/格式不符/);
  });

  it('blocks path traversal', () => {
    const config = makeConfig();
    expect(readImage(config, '../../../etc/passwd')).toBeNull();
  });
});

describe('offline OCR', () => {
  afterAll(async () => { await closeOcr(); });

  it('recognizes a generated image without any network call', async () => {
    // Generate a small PNG with rendered text using PyMuPDF through a fixture.
    const { execFileSync } = await import('node:child_process');
    const fixture = join(tmpdir(), 'ew-ocr-fixture.png');
    execFileSync('python', ['-c', [
      'import pymupdf as f',
      'd=f.open(); p=d.new_page(width=400,height=120)',
      "p.insert_text((20,60),'EVIDENCE 2026',fontsize=28)",
      "p.get_pixmap().save('" + fixture.replace(/\\/g, '/') + "')",
    ].join('; ')]);
    const { readFileSync } = await import('node:fs');
    const base64 = readFileSync(fixture).toString('base64');
    const result = await recognizeImage(`data:image/png;base64,${base64}`);
    expect(result.text).toContain('EVIDENCE');
    expect(result.confidence).toBeGreaterThan(0);
  }, 60_000);

  it('rejects malformed image input before touching the worker', async () => {
    await expect(recognizeImage('not-an-image')).rejects.toThrow(/图片数据格式无效/);
  });
});

describe('P5-8 formatting in DOCX export', () => {
  it('parses text style, alignment and revision nodes', () => {
    const nodes = parseHtmlFragments(
      '<p style="text-align:center"><span style="font-size:16pt;color:C00000">居中</span>'
      + '<sup>上</sup><sub>下</sub>'
      + '<ins data-revision="insertion">新增</ins><del data-revision="deletion">删除</del></p><hr>'
    );
    expect(nodes.length).toBe(2);
    expect(nodes[0]).toMatchObject({ tag: 'p' });
    expect(nodes[1]).toMatchObject({ tag: 'hr' });
  });

  it('emits superscript, subscript, colors, alignment and revision marks', async () => {
    const html = '<p style="text-align:center">'
      + '<span style="font-size:16pt;color:#C00000">重点</span>'
      + '<sup>2</sup><sub>1</sub>'
      + '<ins data-revision="insertion">新增</ins><del data-revision="deletion">删除</del></p><hr>';
    const blocks = htmlToDocxChildren(html);
    const xml = documentXml(await Packer.toBuffer(new Document({ sections: [{ children: blocks }] })));
    expect(xml).toContain('w:vertAlign w:val="superscript"');
    expect(xml).toContain('w:vertAlign w:val="subscript"');
    expect(xml).toContain('C00000');
    expect(xml).toContain('w:jc w:val="center"');
    expect(xml).toContain('新增');
    expect(xml).toContain('删除');
    expect(xml).toContain('w:pBdr');
  });

  it('embeds an image through the resolver', async () => {
    const blocks = htmlToDocxChildren(
      '<p>前文</p><img src="/api/image/abc.png">',
      (src) => src === '/api/image/abc.png'
        ? { data: new Uint8Array(Buffer.from(PNG_1PX, 'base64')), type: 'png' }
        : null
    );
    const buffer = await Packer.toBuffer(new Document({ sections: [{ children: blocks }] }));
    const files = unzipSync(new Uint8Array(buffer));
    expect(files['word/media/image1.png']).toBeDefined();
  });
});
