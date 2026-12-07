import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { unzipSync, strFromU8 } from 'fflate';
import { buildFidelityDocx } from '../src/fidelity-export.js';
import type { Draft } from '../src/db.js';
import {
  defaultExportLayout, GOV_LAYOUT, STANDARD_LAYOUT,
  normalizeLayout, presetLayout,
} from '../src/export-layout.js';

const SOURCE = 'C:/Users/93559/WorkBuddy/2026-12-04-09-21-18/evidence-writer/.tmp-real-model/data4/imports/2026-12-07T03-45-49-400Z-6f75b8a0/化工学院2015级冯国政《七星宝刀》.docx';

function draftWith(content: string): Draft {
  return {
    id: 1,
    title: '七星宝刀',
    content,
    updated_at: '',
    source_path: SOURCE,
    source_hash: '',
    exported_at: '',
  } as Draft;
}

describe('fidelity export', () => {
  beforeAll(() => {
    if (!existsSync(SOURCE)) throw new Error(`缺少真实 docx 测试样本: ${SOURCE}`);
  });

  it('uses the original DOCX as template and preserves all non-document parts byte-for-byte', () => {
    const draft = draftWith('<p>这是一段用于测试保真回填的正文文字，内容足够长以便对齐。</p>');
    const result = buildFidelityDocx(draft);
    expect(result).not.toBeNull();
    const before = unzipSync(new Uint8Array(readFileSync(SOURCE)));
    const after = unzipSync(new Uint8Array(result!.buffer));
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    for (const key of Object.keys(before)) {
      if (key === 'word/document.xml') continue;
      expect(Buffer.from(after[key]).equals(Buffer.from(before[key])), `${key} must be identical`).toBe(true);
    }
    expect(result!.report.mode).toBe('fidelity');
    expect(result!.report.originalParagraphs).toBeGreaterThan(100);
  });

  it('rewrites paragraph wording while keeping run/paragraph style properties', () => {
    const marker = '测试替换后的独特措辞甲乙丙丁';
    const draft = draftWith(`<p>${marker}</p>`);
    const result = buildFidelityDocx(draft)!;
    const xml = strFromU8(unzipSync(new Uint8Array(result.buffer))['word/document.xml']);
    expect(xml).toContain(marker);
    // Style machinery is untouched: run properties and section properties still present.
    expect(xml).toContain('<w:rPr>');
    expect(xml).toContain('<w:sectPr');
    expect(xml).toContain('<w:rFonts');
  });

  it('falls back to null when no source docx exists', () => {
    const draft = draftWith('<p>正文</p>');
    draft.source_path = '';
    expect(buildFidelityDocx(draft)).toBeNull();
    draft.source_path = '/nonexistent/file.docx';
    expect(buildFidelityDocx(draft)).toBeNull();
  });

  it('applies redaction to rewritten text', () => {
    const draft = draftWith('<p>联系手机号 13800138000 请核对</p>');
    const result = buildFidelityDocx(draft, { redact: true })!;
    const xml = strFromU8(unzipSync(new Uint8Array(result.buffer))['word/document.xml']);
    expect(xml).toContain('手机号已脱敏');
    expect(xml).not.toContain('13800138000');
  });
});

describe('export layout config', () => {
  it('provides the GB/T 9704 preset as default', () => {
    expect(defaultExportLayout()).toEqual(GOV_LAYOUT);
    expect(defaultExportLayout().titleFont).toBe('方正小标宋简体');
    expect(defaultExportLayout().bodyFont).toBe('仿宋_GB2312');
  });

  it('provides a standard preset with Word-like defaults', () => {
    const layout = presetLayout('standard');
    expect(layout.bodyFont).toBe('宋体');
    expect(layout.firstLineIndent).toBe(0);
    expect(layout.preset).toBe('standard');
  });

  it('repairs invalid/duplicate values on normalize', () => {
    const layout = normalizeLayout({
      preset: 'custom',
      bodySize: 9999,
      firstLineIndent: -50,
      marginTop: 1,
      pageSize: 'B5',
      bodyFont: '',
    });
    expect(layout.bodySize).toBeLessThanOrEqual(72);
    expect(layout.firstLineIndent).toBe(0);
    expect(layout.marginTop).toBeGreaterThanOrEqual(10);
    expect(layout.pageSize).toBe('A4');
    expect(layout.bodyFont).toBe(GOV_LAYOUT.bodyFont);
    expect(layout.preset).toBe('custom');
  });

  it('keeps preset defaults for missing custom fields', () => {
    const layout = normalizeLayout({ preset: 'standard', bodyFont: '楷体' });
    expect(layout.bodyFont).toBe('楷体');
    expect(layout.lineSpacing).toBe(STANDARD_LAYOUT.lineSpacing);
  });
});
