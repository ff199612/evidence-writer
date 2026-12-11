// Proofreading must never hand back a suggestion that cannot be applied.
//
// The whole value of the feature is that the author can accept a fix without
// hunting for the span themselves, which means every issue must carry an exact
// `original` and a resolvable offset. These tests pin the three ways that can
// break: a model that paraphrases, a model that "fixes" something by repeating
// it, and an issue whose span simply is not in the text.

import { describe, expect, it } from 'vitest';
import { normalizeIssues, splitParagraphs } from '../src/tools/defs/proofread.js';
import { PROOFREAD_KIND_LABEL } from '../src/tools/defs/proofread.js';

const TEXT = '本次股东大会的召开，符合《公司法》及本公司章程的规订。会议审议通过了关于利润分配的的议案。';

describe('proofread issues are anchored to the manuscript', () => {
  it('keeps an issue whose span appears verbatim and records its offset', () => {
    const { issues, dropped } = normalizeIssues({
      issues: [{ kind: 'typo', severity: 'high', original: '规订', suggestion: '规定', reason: '应为“规定”' }],
    }, TEXT);

    expect(dropped).toBe(0);
    expect(issues).toHaveLength(1);
    expect(issues[0].offset).toBe(TEXT.indexOf('规订'));
    expect(TEXT.slice(issues[0].offset, issues[0].offset + issues[0].original.length)).toBe('规订');
  });

  it('drops an issue the model paraphrased instead of copying', () => {
    // "规订" is in the text; "规定" as the ORIGINAL is not. Applying this at a
    // guessed offset would overwrite the wrong characters.
    const { issues, dropped } = normalizeIssues({
      issues: [{ kind: 'typo', original: '规定', suggestion: '规章', reason: 'x' }],
    }, TEXT);

    expect(issues).toHaveLength(0);
    expect(dropped).toBe(1);
  });

  it('drops a "fix" that is identical to the original', () => {
    const { issues, dropped } = normalizeIssues({
      issues: [{ kind: 'wording', original: '规订', suggestion: '规订', reason: 'no-op' }],
    }, TEXT);

    expect(issues).toHaveLength(0);
    expect(dropped).toBe(1);
  });

  it('drops an unknown kind rather than inventing a label for it', () => {
    const { issues, dropped } = normalizeIssues({
      issues: [{ kind: 'not_a_real_kind', original: '规订', suggestion: '规定' }],
    }, TEXT);

    expect(issues).toHaveLength(0);
    expect(dropped).toBe(1);
  });

  it('orders issues by position so the column reads top to bottom', () => {
    const { issues } = normalizeIssues({
      issues: [
        { kind: 'typo', original: '的的议案', suggestion: '的议案', reason: 'b' },
        { kind: 'typo', original: '规订', suggestion: '规定', reason: 'a' },
      ],
    }, TEXT);

    expect(issues.map((i) => i.original)).toEqual(['规订', '的的议案']);
    expect(issues[0].offset).toBeLessThan(issues[1].offset);
  });

  it('locates a repeated phrase at successive occurrences', () => {
    const text = '试行办法试行办法';
    const { issues } = normalizeIssues({
      issues: [
        { kind: 'wording', original: '试行办法', suggestion: '试行规定' },
        { kind: 'wording', original: '试行办法', suggestion: '试行细则' },
      ],
    }, text);

    expect(issues).toHaveLength(2);
    expect(issues[0].offset).toBe(0);
    expect(issues[1].offset).toBe(4);
  });

  it('tolerates full-width punctuation drift when locating a span', () => {
    // Models routinely normalise ，to , — the span must still be found, at the
    // position of the original character.
    const text = '公司应当及时披露，不得延迟。';
    const { issues } = normalizeIssues({
      issues: [{ kind: 'punct', original: '及时披露,不得', suggestion: '及时披露、不得' }],
    }, text);

    expect(issues).toHaveLength(1);
    expect(issues[0].offset).toBeGreaterThanOrEqual(0);
  });
});

describe('document proofreading keeps document-level offsets', () => {
  it('splits on blank lines and reports each paragraph start', () => {
    const doc = '第一章 总则\n本制度适用全体员工。\n\n第二章 职责\n各部门应当执行。';
    const parts = splitParagraphs(doc, 10);

    expect(parts.length).toBe(2);
    expect(doc.slice(parts[0].offset, parts[0].offset + parts[0].text.length)).toBe('第一章 总则\n本制度适用全体员工。');
    expect(parts[1].offset).toBe(doc.indexOf('第二章'));
  });

  it('marks each issue with its paragraph index', () => {
    const { issues } = normalizeIssues({
      issues: [{ kind: 'typo', original: '规订', suggestion: '规定' }],
    }, '本制度的规订如下', 3);

    expect(issues[0].paragraph).toBe(3);
  });
});

describe('proofreading only reports defects', () => {
  it('accepts an empty list as a valid answer for clean text', () => {
    const { issues, dropped } = normalizeIssues({ issues: [] }, TEXT);
    expect(issues).toHaveLength(0);
    expect(dropped).toBe(0);
  });

  it('labels every kind the schema allows, so no card renders an enum', () => {
    const labelValues = Object.values(PROOFREAD_KIND_LABEL);
    expect(labelValues).toHaveLength(10); // 7 hard defects + filler + redundancy + style
    for (const label of labelValues) expect(label).not.toMatch(/^[a-z]+$/);
  });
});

describe('misfiled kinds are re-filed by cause', () => {
  it('re-files a quote-mark style fix from quote to punct', async () => {
    const { refileKinds } = await import('../src/tools/defs/proofread.js');
    // Only the marks changed: this is a punctuation problem, not a quotation
    // that disagrees with its source.
    const [issue] = refileKinds([{
      kind: 'quote', severity: 'low', original: '「锚定', suggestion: '"锚定',
      reason: 'x', offset: 0, paragraph: 0,
    }]);
    expect(issue.kind).toBe('punct');
  });

  it('keeps quote when the wording itself differs', async () => {
    const { refileKinds } = await import('../src/tools/defs/proofread.js');
    const [issue] = refileKinds([{
      kind: 'quote', severity: 'high', original: '治国必先治党，党兴才能国强',
      suggestion: '治国必先治党，党强才能国兴', reason: 'x', offset: 0, paragraph: 0,
    }]);
    expect(issue.kind).toBe('quote');
  });
});
