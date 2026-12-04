import { describe, it, expect } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { Document, Packer } from 'docx';
import type { Draft } from '../src/db.js';
import { htmlToDocxChildren, parseHtmlFragments } from '../src/html-docx.js';
import { buildDocx, htmlToParagraphs } from '../src/export.js';

function documentXml(buffer: Buffer): string {
  const files = unzipSync(new Uint8Array(buffer));
  const xml = files['word/document.xml'];
  expect(xml).toBeDefined();
  return strFromU8(xml);
}

function draft(content: string): Draft {
  return {
    id: 7,
    title: '富文本草稿',
    content,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

describe('rich text HTML to DOCX', () => {
  it('parses nested table structure tolerantly', () => {
    const nodes = parseHtmlFragments(
      '<p>前文</p><table><colgroup><col></colgroup><tbody><tr><th><p>表头</p></th></tr></tbody></table>'
    );
    expect(nodes.length).toBe(2);
    expect(nodes[0]).toMatchObject({ tag: 'p' });
    expect(nodes[1]).toMatchObject({ tag: 'table' });
  });

  it('keeps tables as real Word tables with header row', async () => {
    const html = '<p>表格前后正文</p>'
      + '<table><tbody><tr><th><p>项目</p></th><th><p>数值</p></th></tr>'
      + '<tr><td><p>甲</p></td><td><p>12</p></td></tr></tbody></table>';
    const blocks = htmlToDocxChildren(html);
    expect(blocks.length).toBe(2);
    const xml = documentXml(await Packer.toBuffer(new Document({
      sections: [{ children: blocks }],
    })));
    expect(xml).toContain('<w:tbl>');
    expect(xml).toContain('项目');
    expect(xml).toContain('数值');
    expect(xml).toContain('<w:tblHeader');
  });

  it('keeps hyperlinks as external relationships with safe protocols only', async () => {
    const html = '<p>参见 <a href="https://example.com/a?b=1&amp;c=2">原文</a> 与 '
      + '<a href="javascript:alert(1)">危险链接</a></p>';
    const xml = documentXml(await buildDocx(draft(html), [], { includeEvidence: false }));
    expect(xml).toContain('<w:hyperlink');
    expect(xml).toContain('原文');
    // Unsafe scheme is downgraded to plain text (never becomes a relationship).
    expect(xml).not.toContain('javascript:');
    expect(xml).toContain('危险链接');
  });

  it('preserves bold, list, math and citation markers in exported text', async () => {
    const html = '<p><strong>重点</strong>与<span data-evidence-ref="" data-passage-id="5">[1]</span></p>'
      + '<ul><li><p>第一项</p></li><li><p>第二项</p></li></ul>'
      + '<div data-latex="E=mc^2"><span>katex markup</span></div>';
    const xml = documentXml(await buildDocx(draft(html), [], { includeEvidence: false }));
    expect(xml).toContain('重点');
    expect(xml).toContain('[1]');
    expect(xml).toContain('第一项');
    expect(xml).toContain('第二项');
    expect(xml).toContain('$E=mc^2$');
    expect(xml).not.toContain('katex markup');
  });

  it('retains plain-text extraction for verification workflows', () => {
    expect(htmlToParagraphs('<p>甲</p><table><tr><td>乙</td></tr></table>'))
      .toEqual(['甲', '乙']);
  });
});
