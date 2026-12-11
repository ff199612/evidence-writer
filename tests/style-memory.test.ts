import { describe, it, expect } from 'vitest';
import { learnFromDraft, learnFromDiffs, buildStyleBrief } from '../src/style-memory.js';

const DRAFT = [
  '党的二十大报告提出高质量发展是全面建设社会主义现代化国家的首要任务。',
  '北京银行坚持服务实体经济，持续加大对科技金融领域的信贷投放力度。',
  '科技金融是北京银行的重点方向，科技金融业务保持较快增长。',
  '本行完善科技金融产品体系，科技金融服务能力稳步提升。',
  '因此，需要进一步优化科技金融资源配置，提升科技金融质效。',
  '因此，全行上下要把科技金融摆在更加突出的位置。',
  '同时，加强风险防控，确保各项业务稳健运行。',
  '同时，完善协同机制，推动各项举措落地见效。',
  '为此，建立了覆盖全流程的管理机制，压实各方责任。',
  '总体来看，各项工作取得积极进展，为下一步工作奠定基础。',
].join('\n');

describe('learnFromDraft', () => {
  it('extracts recurring terminology with frequency', () => {
    const out = learnFromDraft(DRAFT, '测试稿');
    const terms = out.filter((e) => e.category === 'term');
    expect(terms.length).toBeGreaterThan(0);
    expect(terms.some((e) => e.surface.includes('科技金融'))).toBe(true);
    expect(terms.every((e) => e.source === 'draft' && e.sourceLabel === '测试稿')).toBe(true);
  });

  it('records sentence length and used connectives', () => {
    const out = learnFromDraft(DRAFT);
    const sentences = out.filter((e) => e.category === 'sentence');
    expect(sentences.some((e) => e.surface === '平均句长')).toBe(true);
    expect(sentences.some((e) => e.surface === '因此')).toBe(true);
    expect(sentences.some((e) => e.surface === '同时')).toBe(true);
  });

  it('marks absent stock phrases as banned only for long drafts', () => {
    expect(learnFromDraft('短文本').filter((e) => e.category === 'banned')).toHaveLength(0);
    const long = DRAFT.repeat(3);
    const banned = learnFromDraft(long).filter((e) => e.category === 'banned');
    expect(banned.length).toBeGreaterThan(0);
    expect(banned.some((e) => e.surface === '赋能')).toBe(true);
  });

  it('returns nothing for very short input', () => {
    expect(learnFromDraft('一句话。')).toHaveLength(0);
  });
});

describe('learnFromDiffs', () => {
  it('turns short delete/insert pairs into from-to replacement rules', () => {
    const out = learnFromDiffs([{
      by: 'human',
      segments: [
        { op: 'equal', text: '本行' },
        { op: 'delete', text: '进行了深入研究' },
        { op: 'insert', text: '深入研究' },
        { op: 'equal', text: '。' },
      ],
    }]);
    const pair = out.find((e) => e.category === 'term' && e.surface === '进行了深入研究');
    expect(pair).toBeDefined();
    expect(pair?.value).toBe('深入研究');
    expect(pair?.source).toBe('diff');
    expect(pair?.weight).toBe(2.5);
  });

  it('ignores AI-authored hops', () => {
    const out = learnFromDiffs([{
      by: 'ai',
      segments: [{ op: 'delete', text: '甲' }, { op: 'insert', text: '乙' }],
    }]);
    expect(out).toHaveLength(0);
  });

  it('records standalone deletions as banned', () => {
    const out = learnFromDiffs([{
      by: 'human',
      segments: [{ op: 'delete', text: '众所周知' }, { op: 'equal', text: '，' }],
    }]);
    expect(out.some((e) => e.category === 'banned' && e.surface === '众所周知')).toBe(true);
  });
});

describe('buildStyleBrief', () => {
  it('assembles an advisory brief with all four knowledge kinds', () => {
    const brief = buildStyleBrief([
      { category: 'term', surface: '谋篇定策', value: '作者改作谋篇布局', weight: 3 },
      { category: 'banned', surface: '赋能', value: '', weight: 2 },
      { category: 'sentence', surface: '平均句长', value: '28 字', weight: 1 },
      { category: 'example', surface: '本行坚持服务实体经济。', value: '', weight: 1 },
    ]);
    expect(brief.empty).toBe(false);
    expect(brief.terms[0].to).toContain('谋篇布局');
    expect(brief.banned).toContain('赋能');
    expect(brief.text).toContain('作者不使用的套话');
    expect(brief.text).toContain('代表句例');
  });

  it('reports empty for no entries', () => {
    expect(buildStyleBrief([]).empty).toBe(true);
  });

  it('respects caps', () => {
    const entries = Array.from({ length: 30 }, (_, i) => ({
      category: 'term' as const, surface: `词${i}`, value: '替', weight: 1,
    }));
    expect(buildStyleBrief(entries, { terms: 5 }).terms).toHaveLength(5);
  });
});
