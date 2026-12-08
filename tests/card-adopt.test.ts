import { describe, expect, it } from 'vitest';
import { countOccurrences, htmlToPlainText, planAdoption } from '../web/src/card-adopt.js';

/**
 * "采纳到正文" is the one action that rewrites the manuscript. These cases pin
 * down when it replaces, when it inserts a paragraph instead, and how it flags a
 * target that appears more than once (the editor only replaces the first hit).
 */

describe('htmlToPlainText', () => {
  it('去掉标签只留正文', () => {
    expect(htmlToPlainText('<p>甲<strong>乙</strong>丙</p>')).toBe('甲乙丙');
  });

  it('实体折成空格，与编辑器里的纯文本比较保持一致', () => {
    expect(htmlToPlainText('<p>甲&amp;乙</p>')).toBe('甲 乙');
  });

  it('保留换行，跨段引文仍可匹配', () => {
    expect(htmlToPlainText('<p>第一句</p><p>第二句</p>')).toBe('第一句第二句');
  });
});

describe('countOccurrences', () => {
  it('统计非重叠出现次数', () => {
    expect(countOccurrences('甲乙甲乙甲', '甲乙')).toBe(2);
  });

  it('不重叠计数，避免短串自我重叠放大', () => {
    expect(countOccurrences('aaaa', 'aa')).toBe(2);
  });

  it('找不到时为 0，空针不计', () => {
    expect(countOccurrences('甲乙', '丙')).toBe(0);
    expect(countOccurrences('甲乙', '')).toBe(0);
  });
});

describe('planAdoption', () => {
  it('论断在正文中唯一出现时给出替换方案', () => {
    const plan = planAdoption({ suggestion: '改后的说法', suggestionTarget: '原来的论断' }, '前文原来的论断后文');
    expect(plan).toEqual({ kind: 'replace', target: '原来的论断', replacement: '改后的说法', occurrences: 1 });
  });

  it('论断在正文中出现两次时也走替换，但把次数报出来（编辑器只替换第一处）', () => {
    const plan = planAdoption({ suggestion: '改', suggestionTarget: '论断' }, '论断……又一处论断');
    expect(plan.kind).toBe('replace');
    if (plan.kind !== 'replace') throw new Error('unreachable');
    expect(plan.occurrences).toBe(2);
  });

  it('论断不在正文里时改为插入新段落，并转义 HTML', () => {
    const plan = planAdoption({ suggestion: '增长 <5% 的说法', suggestionTarget: '正文里没有的句子' }, '完全不相关的正文');
    expect(plan).toEqual({ kind: 'insert', html: '<p>增长 &lt;5% 的说法</p>' });
  });

  it('没有建议或没有目标时不做任何改动', () => {
    expect(planAdoption({ suggestion: '', suggestionTarget: '论断' }, '论断').kind).toBe('none');
    expect(planAdoption({ suggestion: '改', suggestionTarget: '' }, '论断').kind).toBe('none');
    expect(planAdoption({ suggestion: '   ', suggestionTarget: '论断' }, '论断').kind).toBe('none');
  });

  it('空草稿一律插入，不会误报替换成功', () => {
    const plan = planAdoption({ suggestion: '新段落', suggestionTarget: '某句' }, '');
    expect(plan.kind).toBe('insert');
  });

  it('目标首尾空白被忽略，避免因空格差异误判为“正文中不存在”', () => {
    const plan = planAdoption({ suggestion: '改', suggestionTarget: '  论断  ' }, '论断在这里');
    expect(plan.kind).toBe('replace');
  });
});
