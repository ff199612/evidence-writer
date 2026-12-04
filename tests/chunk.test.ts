import { describe, it, expect } from 'vitest';
import { chunkPdfPages } from '../src/chunk.js';
import type { PdfPage } from '../src/pdf.js';

function makePages(texts: string[]): PdfPage[] {
  return texts.map((text, i) => ({ page: i + 1, text, blocks: [] }));
}

describe('chunkPdfPages', () => {
  it('assigns page numbers to chunks', () => {
    const pages = makePages([
      'Chapter 1 Introduction\n\nEvidence based research requires careful source verification. '.repeat(10),
      'Chapter 2 Methods\n\nWe applied retrieval augmented generation with stable citations. '.repeat(10),
    ]);
    const chunks = chunkPdfPages(pages, { targetSize: 800, maxSize: 1200 });
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.some((c) => c.page === 1)).toBe(true);
    expect(chunks.some((c) => c.page === 2)).toBe(true);
  });

  it('detects Chinese chapter headings', () => {
    const pages = makePages([
      '第一章 绪论\n\n本研究关注证据锚定的学术写作方法。'.repeat(20),
      '第二章 方法\n\n采用检索增强生成技术保证引文可验证。'.repeat(20),
    ]);
    const chunks = chunkPdfPages(pages, { targetSize: 600, maxSize: 1000 });
    expect(chunks.some((c) => c.heading.includes('第一章'))).toBe(true);
    expect(chunks.some((c) => c.heading.includes('第二章'))).toBe(true);
  });

  it('keeps contiguous global offsets', () => {
    const pages = makePages(['Alpha content here. '.repeat(30), 'Beta content here. '.repeat(30)]);
    const chunks = chunkPdfPages(pages, { targetSize: 500, maxSize: 800 });
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i].offset_start).toBeGreaterThanOrEqual(chunks[i - 1].offset_start);
    }
    expect(chunks[0].offset_start).toBe(0);
  });

  it('respects maxSize', () => {
    const pages = makePages(['word '.repeat(2000)]);
    const chunks = chunkPdfPages(pages, { targetSize: 500, maxSize: 800, minSize: 100 });
    expect(chunks.every((c) => c.text.length <= 850)).toBe(true);
  });
});
