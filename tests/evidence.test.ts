import { describe, it, expect } from 'vitest';
import {
  validateCitations,
  validateParagraphs,
  renderDraft,
  normalizeText,
  type EvidencePointer,
} from '../src/evidence.js';

function pointer(id: number, text: string, page = 1): EvidencePointer {
  return {
    passageId: id,
    documentId: 1,
    path: `/data/doc-${id}.pdf`,
    fileHash: `hash-${id}`,
    title: 'Doc',
    heading: 'Chapter 1',
    page,
    offsetStart: 100,
    offsetEnd: 100 + text.length,
    lineStart: 0,
    lineEnd: 0,
    text,
    sourceKind: 'local',
  };
}

describe('evidence validation', () => {
  it('normalizes text for quote comparison', () => {
    expect(normalizeText('Hello,  世界！')).toBe('hello世界');
  });

  it('accepts real citations and rejects invented ones', () => {
    const pointers = [
      pointer(1, 'Retrieval augmented generation reduces hallucination.', 3),
      pointer(4, 'A different passage about evaluation.', 4),
    ];
    const result = validateCitations([
      { passageId: 1, quote: 'reduces hallucination' },
      { passageId: 999, quote: 'made up' },
      { passageId: 4, quote: 'a sentence that never appeared' },
      { passageId: '1', quote: 'bad type' },
    ], pointers);

    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0].quoteExact).toBe(true);
    expect(result.rejected).toHaveLength(3);
    expect(result.rejected.map((r) => r.reason)).toContain('passageId not in the supplied evidence set');
    expect(result.rejected.map((r) => r.reason)).toContain('quote does not appear in the source passage');
  });

  it('rejects a real quote that is unrelated to a Chinese claim', () => {
    const pointers = [pointer(10, '咖啡豆的烘焙温度会影响香气层次。')];
    const result = validateCitations(
      [{ passageId: 10, quote: '咖啡豆的烘焙温度会影响香气层次。' }],
      pointers,
      '黄仁勋认为未来三年最稀缺的能力是判断力。'
    );
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected[0].reason).toContain('not related to the claim');
  });

  it('accepts an empty quote but marks it as non-verbatim', () => {
    const pointers = [pointer(2, 'Evidence must be traceable.')];
    const result = validateCitations([{ passageId: 2 }], pointers);
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0].quoteExact).toBe(false);
    expect(result.accepted[0].quote).toBe('Evidence must be traceable.');
  });

  it('drops paragraphs without verifiable evidence', () => {
    const pointers = [pointer(7, 'Stable offsets allow jumping back to the source.', 5)];
    const result = validateParagraphs([
      { text: '有出处的段落。', evidence: [{ passageId: 7, quote: 'Stable offsets' }] },
      { text: '这段没有出处，应被丢弃。', evidence: [] },
      { text: '引用了伪造 ID。', evidence: [{ passageId: 12345, quote: 'x' }] },
    ], pointers);

    expect(result.paragraphs).toHaveLength(1);
    expect(result.dropped).toHaveLength(2);
    expect(result.paragraphs[0].markers).toBe('[EP1.1]');
  });

  it('renders markers that match the evidence legend', () => {
    const pointers = [pointer(3, 'The method indexes passages.', 2)];
    const validated = validateParagraphs([
      { text: '方法部分建立了索引。', evidence: [{ passageId: 3, quote: 'indexes passages' }] },
    ], pointers);
    const rendered = renderDraft(validated.paragraphs);
    expect(rendered).toContain('[EP1.1]');
    expect(rendered).toContain('/data/doc-3.pdf | p.2 · offset 100-');
    expect(rendered).toContain('offset 100-');
  });
});
