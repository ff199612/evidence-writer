// Grade decides what a web source can and cannot do.
//
// The failure this prevents is subtle and expensive: a 知乎 answer saying "谋篇
// 定策" would otherwise count as evidence that the phrase exists, and a page that
// merely discusses a document would count as evidence that its title is wrong.
// Only central Party/state channels and regulators get to settle a formulation.

import { describe, expect, it } from 'vitest';
import { gradeSource, isAuthoritative } from '../src/source-grade.js';

describe('source grading', () => {
  it('grades central Party and state channels as official', () => {
    expect(gradeSource('https://www.gov.cn/yaowen/liebiao/202611/content_7084714.htm')).toBe('official');
    expect(gradeSource('http://qstheory.cn/20261031/2aeba9d77a5845f2b05ed236281d6ff8/c.html')).toBe('official');
    expect(gradeSource('https://dangjian.people.com.cn/n1/2026/1103/c117092-40826947.html')).toBe('official');
    expect(gradeSource('https://www.12371.cn/2026/11/01/ARTI1.shtml')).toBe('official');
  });

  it('grades regulators as regulator, including their subdomains', () => {
    expect(gradeSource('http://beijing.pbc.gov.cn/beijing/4410875/5600310/index.html')).toBe('regulator');
    expect(gradeSource('https://www1.pbc.gov.cn/x.html')).toBe('regulator');
    expect(gradeSource('https://www.nfra.gov.cn/cn/view/pages/index.html')).toBe('regulator');
  });

  it('grades news organisations as media, never official', () => {
    expect(gradeSource('https://www.cs.com.cn/ssgs/gsxl/202603/t20260310_6540563.html')).toBe('media');
    expect(gradeSource('https://www.yicai.com/news/1.html')).toBe('media');
    expect(isAuthoritative(gradeSource('https://www.cs.com.cn/x.html'))).toBe(false);
  });

  it('treats user-generated and unknown hosts as other', () => {
    expect(gradeSource('https://zhuanlan.zhihu.com/p/2099201636518436942')).toBe('other');
    expect(gradeSource('https://baike.baidu.com/item/%E8%B0%8B')).toBe('other');
    expect(gradeSource('https://some-random-blog.example/x')).toBe('other');
  });

  it('does not grade a lookalike domain as official', () => {
    // A suffix match on a dot boundary only: `fakegov.cn` and `gov.cn.evil.com`
    // are exactly what an unreliable page would be hosted on.
    expect(gradeSource('https://fakegov.cn/x')).toBe('other');
    expect(gradeSource('https://gov.cn.evil.com/x')).toBe('other');
    expect(gradeSource('https://notpeople.com.cn/x')).toBe('other');
  });

  it('survives URLs without a scheme', () => {
    expect(gradeSource('www.gov.cn/yaowen/1.htm')).toBe('official');
  });

  it('only official and regulator are authoritative', () => {
    expect(isAuthoritative('official')).toBe(true);
    expect(isAuthoritative('regulator')).toBe(true);
    expect(isAuthoritative('media')).toBe(false);
    expect(isAuthoritative('other')).toBe(false);
  });
});

describe('formulation extraction', () => {
  it('finds document titles, meeting names and leader assertions', async () => {
    const { extractFormulations } = await import('../src/tools/formulation.js');
    const text = '党的二十届五中全会审议通过《中共中央关于持之以恒推进全面从严治党若干重大问题的决定》。习近平总书记深刻指出，治国必先治党，党兴才能国强。';
    const found = extractFormulations(text);

    const kinds = found.map((f) => f.kind);
    expect(kinds).toContain('meeting');
    expect(kinds).toContain('document_title');
    expect(kinds).toContain('quotation');
  });

  it('ignores short bracketed section names that are not documents', async () => {
    const { extractFormulations } = await import('../src/tools/formulation.js');
    const found = extractFormulations('本制度分为《总则》《附则》两部分。');
    expect(found.filter((f) => f.kind === 'document_title')).toHaveLength(0);
  });

  it('records a document title without the guillemets', async () => {
    const { extractFormulations } = await import('../src/tools/formulation.js');
    const title = '中共中央关于持之以恒推进全面从严治党若干重大问题的决定';
    const found = extractFormulations(`审议通过《${title}》。`);
    const doc = found.find((f) => f.kind === 'document_title');
    expect(doc?.text).toBe(title);
  });
});


describe('contradiction is narrow by design', () => {
  it('does not treat a category page that omits the ordinal as a contradiction', async () => {
    const { disagreements } = await import('../src/tools/formulation.js').then((m) => ({
      // The function is exported for this test; see formulation.ts.
      disagreements: (m as unknown as { disagreesWith: (s: string, f: unknown) => boolean }).disagreesWith,
    }));
    // gov.cn lists "二十届中央委员会全体会议" — the same thing, less specific.
    // Reporting this as 表述不一致 put a warning on a correct meeting name.
    const meeting = { kind: 'meeting' as const, text: '二十届五中全会', offset: 0 };
    expect(disagreements('二十届 中央委员会全体会议', meeting)).toBe(false);
  });

  it('does flag a genuinely different plenum', async () => {
    const { disagreements } = await import('../src/tools/formulation.js').then((m) => ({
      disagreements: (m as unknown as { disagreesWith: (s: string, f: unknown) => boolean }).disagreesWith,
    }));
    const meeting = { kind: 'meeting' as const, text: '二十届五中全会', offset: 0 };
    expect(disagreements('二十届四中全会公报', meeting)).toBe(true);
  });

  it('confirms an exact match instead of flagging anything', async () => {
    const { disagreements } = await import('../src/tools/formulation.js').then((m) => ({
      disagreements: (m as unknown as { disagreesWith: (s: string, f: unknown) => boolean }).disagreesWith,
    }));
    const meeting = { kind: 'meeting' as const, text: '二十届五中全会', offset: 0 };
    expect(disagreements('党的二十届五中全会在京举行', meeting)).toBe(false);
  });
});
