import { describe, it, expect } from 'vitest';
import { diffTexts, diffStats } from '../src/snapshot-diff.js';

describe('diffTexts', () => {
  it('returns one equal segment for identical bodies', () => {
    const out = diffTexts('第一章\n第一节', '第一章\n第一节');
    expect(out).toEqual([{ op: 'equal', text: '第一章\n第一节' }]);
  });

  it('refines a one-word change inside a paragraph to char level', () => {
    const out = diffTexts('我们要谋篇定策，推进改革。\n', '我们要谋篇布局，推进改革。\n');
    const joined = out.map((s) => `${s.op}:${s.text}`).join('');
    expect(joined).toContain('delete:定策');
    expect(joined).toContain('insert:布局');
    expect(out.some((s) => s.op === 'equal' && s.text.includes('谋篇'))).toBe(true);
  });

  it('treats a whole inserted paragraph as insert', () => {
    const before = '甲段。\n乙段。';
    const after = '甲段。\n新段落在此。\n乙段。';
    const out = diffTexts(before, after);
    expect(out.some((s) => s.op === 'insert' && s.text.includes('新段落在此'))).toBe(true);
    expect(out.some((s) => s.op === 'delete')).toBe(false);
  });

  it('treats a deleted paragraph as delete', () => {
    const out = diffTexts('甲。\n删掉。\n乙。', '甲。\n乙。');
    expect(out.some((s) => s.op === 'delete' && s.text.includes('删掉'))).toBe(true);
    expect(out.some((s) => s.op === 'insert')).toBe(false);
  });

  it('handles empty to full and full to empty', () => {
    expect(diffTexts('', '全新正文')).toEqual([{ op: 'insert', text: '全新正文' }]);
    expect(diffTexts('旧正文', '')).toEqual([{ op: 'delete', text: '旧正文' }]);
  });

  it('diffStats counts characters on changed segments only', () => {
    const out = diffTexts('谋篇定策', '谋篇布局');
    const stats = diffStats(out);
    expect(stats.added).toBe(2);
    expect(stats.removed).toBe(2);
  });

  it('is lossless: equal+insert reproduce the after body', () => {
    const before = '第一段内容。\n第二段内容，含数字2025年。\n第三段。';
    const after = '第一段内容。\n第二段内容，含数字2026年，并补充一句。\n第三段。\n新增末段。';
    const out = diffTexts(before, after);
    const rebuilt = out.filter((s) => s.op !== 'delete').map((s) => s.text).join('');
    expect(rebuilt).toBe(after);
  });
});
