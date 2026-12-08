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

  it('keeps a weak-but-verbatim counter-quote when verification opts in', () => {
    // The model quotes "已怀废立之意" to show a claim about an actual deposition
    // is NOT fully supported. Dropping it produced "0 cards" for a real finding.
    const pointers = [pointer(11, '卓暗奇之，已怀废立之意。')];
    const evidence = [{ passageId: 11, quote: '已怀废立之意' }];
    const claim = '中平六年，董卓废汉少帝，立陈留王刘协为帝，自为相国。';
    const strict = validateCitations(evidence, pointers, claim);
    expect(strict.accepted).toHaveLength(0);

    const forCards = validateCitations(evidence, pointers, claim, { keepLowRelevance: true });
    expect(forCards.accepted).toHaveLength(1);
    expect(forCards.accepted[0].lowRelevance).toBe(true);
    expect(forCards.accepted[0].quoteExact).toBe(true);
  });

  it('still rejects a fabricated quote even with weak-relevance kept', () => {
    const pointers = [pointer(12, '卓暗奇之，已怀废立之意。')];
    const result = validateCitations(
      [{ passageId: 12, quote: '这句话从未出现在原文中' }],
      pointers,
      '任意论断',
      { keepLowRelevance: true },
    );
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected[0].reason).toContain('does not appear in the source passage');
  });

  it('rejects an opening-sentence quote that never states the Chinese claim', () => {
    const opening = '本行于1996年1月29日在北京市工商行政管理局注册登记领取《企业法人营业执照》。';
    const pointers = [
      pointer(42, '第八条 本行注册资本为人民币21,142,984,272元。第十条 董事长为本行的法定代表人。'),
      pointer(43, opening),
    ];
    const cases = [
      { claim: '董事长为本行的法定代表人。', id: 43, quote: opening },
      { claim: '本行注册资本为人民币21,142,984,272元。', id: 43, quote: opening },
      {
        claim: '钟会与姜维入府时，邓艾父子已被缚。', id: 44,
        quote: '司马昭见了邓艾表章，大怒，即遣人到钟会军前，令会。',
      },
    ];
    for (const item of cases) {
      const result = validateCitations(
        [{ passageId: item.id, quote: item.quote }],
        [...pointers, pointer(item.id, item.quote)],
        item.claim
      );
      expect(result.accepted).toHaveLength(0);
      expect(result.rejected[0].reason).toContain('not related to the claim');
    }
  });

  it('still accepts a quote that carries the decisive number and closing assertion', () => {
    const text = '系统必须同时支持三种知识库形态，对应本地（MINE）/ 共享（SHARED）/ 订阅（SUBSCRIBED）。';
    const result = validateCitations(
      [{ passageId: 5, quote: text }],
      [pointer(5, text)],
      '系统必须同时支持本地、共享、订阅三种知识库形态。'
    );
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0].quoteExact).toBe(true);
  });

  it('accepts a partial corroboration from a web snippet but still rejects it locally', () => {
    const claim = '中平六年，董卓率兵进入洛阳，废汉少帝，立陈留王刘协为帝，自为相国，独揽朝政。';
    const quote = '东汉中平六年董卓率兵进入洛阳后，废汉少帝，立下列哪位为帝？';
    const local = pointer(60, quote);
    const web = { ...pointer(61, quote), sourceKind: 'web' as const };

    // Same words from the draft's own source: strict guard still rejects it.
    expect(validateCitations([{ passageId: 60, quote }], [local], claim).accepted).toHaveLength(0);
    // External web snippet corroborating part of the claim is admitted as low-priority evidence.
    const result = validateCitations([{ passageId: 61, quote }], [web], claim);
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0].passageId).toBe(61);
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
    expect(result.paragraphs[0].markers).toBe('[1]');
  });

  it('renders sequential markers with a paper-style reference list', () => {
    const pointers = [pointer(3, 'The method indexes passages.', 2)];
    const validated = validateParagraphs([
      { text: '方法部分建立了索引。', evidence: [{ passageId: 3, quote: 'indexes passages' }] },
    ], pointers);
    const rendered = renderDraft(validated.paragraphs);
    expect(rendered).toContain('[1]');
    expect(rendered).toContain('参考文献');
    expect(rendered).toContain('doc-3 · p.2 · offset 100-');
    expect(rendered).toContain('“indexes passages”');
  });

  it('numbers passages globally and reuses a number for the same source', () => {
    const pointers = [
      pointer(3, 'The method indexes passages.', 2),
      pointer(8, 'Offsets allow jumping back.', 4),
    ];
    const validated = validateParagraphs([
      { text: '第一段。', evidence: [{ passageId: 3, quote: 'indexes passages' }, { passageId: 8, quote: 'jumping back' }] },
      { text: '第二段再次引用同一来源。', evidence: [{ passageId: 3, quote: 'indexes passages' }] },
    ], pointers);
    expect(validated.paragraphs[0].markers).toBe('[1][2]');
    expect(validated.paragraphs[1].markers).toBe('[1]');
    const rendered = renderDraft(validated.paragraphs);
    // The same source appears once in the reference list even though cited twice.
    expect(rendered.match(/^\[1\] /gm)).toHaveLength(1);
    expect(rendered).toContain('[2] doc-8');
  });
});
