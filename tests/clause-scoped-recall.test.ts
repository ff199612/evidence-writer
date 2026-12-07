import { describe, it, expect } from 'vitest';
import { clauseScopedFts } from '../src/tools/registry.js';

const COMPLEX_CLAIM = '司马昭亦念及钟会少时尝至于太学，曾与嵇康、山涛、阮籍等名士同游；望其网罗天下贤才，以备日后共谋国家大事。';

describe('clause-scoped retrieval for long multi-proposition claims', () => {
  it('emits one FTS query per clause so secondary propositions can recall their own evidence', () => {
    const queries = clauseScopedFts(COMPLEX_CLAIM);
    expect(queries.length).toBeGreaterThanOrEqual(2);
    // The joined OR queries must cover entities from BOTH clauses. The first
    // clause carries the names; the second carries 网罗/贤才/共谋/国事 wording.
    const all = queries.join(' ');
    expect(all).toContain('钟会');
    expect(/稽康|嵇康/.test(all)).toBe(true);
    expect(/网罗|贤才|国事|国家/.test(all)).toBe(true);
  });

  it('returns no clause queries for a single-clause claim', () => {
    expect(clauseScopedFts('中平六年董卓率兵进入洛阳废汉少帝立刘协')).toEqual([]);
  });

  it('produces valid FTS OR syntax with quoted tokens', () => {
    for (const q of clauseScopedFts(COMPLEX_CLAIM)) {
      expect(q).toMatch(/"[^"]+"/);
      expect(q).not.toContain('""');
    }
  });
});
