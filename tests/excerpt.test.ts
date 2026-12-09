// Candidate excerpts must be short enough to scan and still be verbatim.
//
// A statute library returns whole articles — 300 to 430 characters, sometimes with
// several articles joined by blank lines. Rendered as-is, a candidate card reads as
// a wall of text and the matched clause is invisible, so a list containing the right
// provision still looks irrelevant.

import { describe, expect, it } from 'vitest';
import { trimToRelevantExcerpt } from '../src/excerpt.js';

const QUERY = '商业银行应当按照资本管理办法计算资本充足率';

const LONG_PASSAGE = [
  '商业银行应从各级资本中对应扣除对有前款规定情形的被投资金融机构的资本投资。',
  '若被投资金融机构存在资本缺口，还应扣除相应的资本缺口。',
  '第十六条　商业银行计算未并表资本监管指标，应从各级资本中对应扣除其对各项未并表金融机构的资本投资。',
  '第十七条　商业银行应当按照《商业银行资本管理办法》的规定计算资本充足率，并在季度报告中披露。',
  '第十八条　商业银行的杠杆率不得低于百分之四。',
].join('\n\n');

describe('trimToRelevantExcerpt', () => {
  it('shortens a long passage and keeps the sentence that matched', () => {
    const out = trimToRelevantExcerpt(QUERY, LONG_PASSAGE);
    expect(out.length).toBeLessThan(LONG_PASSAGE.length);
    expect(out.length).toBeLessThanOrEqual(200);
    // The provision about 资本充足率 must survive; the 杠杆率 clause must not.
    expect(out).toContain('资本充足率');
    expect(out).not.toContain('杠杆率不得低于');
  });

  it('returns short text untouched', () => {
    const short = '本办法自2024年1月1日起施行。';
    expect(trimToRelevantExcerpt(QUERY, short)).toBe(short);
  });

  it('never invents or reorders text', () => {
    const out = trimToRelevantExcerpt(QUERY, LONG_PASSAGE);
    const withoutEllipsis = out.replace(/…$/, '');
    expect(LONG_PASSAGE).toContain(withoutEllipsis);
  });

  it('honours a small budget by clipping at a sentence boundary', () => {
    const out = trimToRelevantExcerpt(QUERY, LONG_PASSAGE, 60);
    expect(out.length).toBeLessThanOrEqual(61);
    // Either it ends at punctuation or it is explicitly marked as clipped.
    expect(/[。；！？]$|…$/.test(out)).toBe(true);
  });
});
