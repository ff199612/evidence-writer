import { describe, it, expect } from 'vitest';
import {
  extractProperNouns,
  claimQuoteAlignment,
  splitClaimClauses,
} from '../src/evidence.js';

const COMPLEX_CLAIM = '司马昭亦念及钟会少时尝至于太学，曾与嵇康、山涛、阮籍等名士同游；望其网罗天下贤才，以备日后共谋国家大事。';
const SIMPLE_CLAIM = '中平六年，董卓率兵进入洛阳，废汉少帝，立陈留王刘协为帝，自为相国，独揽朝政。';

describe('complex-claim proper-noun retrieval', () => {
  it('surfaces the identifying names for a multi-clause narrative claim', () => {
    const nouns = extractProperNouns(COMPLEX_CLAIM, 8);
    for (const name of ['司马昭', '钟会', '太学', '嵇康', '山涛', '阮籍']) {
      expect(nouns).toContain(name);
    }
  });

  it('drops cross-word fragments that buried the names before', () => {
    const nouns = extractProperNouns(COMPLEX_CLAIM, 12);
    expect(nouns.some((term) => /马昭亦念|昭亦念及|念及钟会/.test(term))).toBe(false);
  });

  it('still extracts era/office terms for a shorter historical claim', () => {
    const nouns = extractProperNouns(SIMPLE_CLAIM, 8);
    expect(nouns).toContain('中平六年');
    expect(nouns).toContain('董卓');
  });

  it('splits a compound claim into independent clauses', () => {
    const clauses = splitClaimClauses(COMPLEX_CLAIM);
    expect(clauses.length).toBe(2);
    expect(clauses[0]).toContain('钟会');
    expect(clauses[1]).toContain('网罗天下贤才');
  });
});

describe('clause-level citation alignment', () => {
  it('accepts an excerpt that corroborates one clause of a long claim', () => {
    // Whole-claim bigram overlap is only 0.089 (below the 0.09 relaxed floor),
    // but the excerpt states the 嵇康/阮籍/山涛 clause almost verbatim.
    const excerpt = '嵇康是谯郡人，娶了曹家的女儿，做过曹魏的中散大夫。司马氏专权后，他不肯合作，跑到山阳竹林里，跟阮籍、山涛、向秀一帮人喝酒清谈，史称竹林七贤';
    const result = claimQuoteAlignment(COMPLEX_CLAIM, excerpt, true);
    expect(result.aligned).toBe(true);
  });

  it('accepts the near-verbatim hint for the 钟会/太学 clause', () => {
    const excerpt = '钟会少时尝至于太学，曾与嵇康、山涛、阮籍等名士同游';
    const result = claimQuoteAlignment(COMPLEX_CLAIM, excerpt, true);
    expect(result.aligned).toBe(true);
    expect(result.relevance).toBeGreaterThan(0.9);
  });

  it('still rejects unrelated text for the complex claim', () => {
    const result = claimQuoteAlignment(
      COMPLEX_CLAIM,
      '今天的天气很好，我们适合出去散步和喝茶聊天。',
      true,
    );
    expect(result.aligned).toBe(false);
  });

  it('does not weaken the guard for a single-clause claim', () => {
    const result = claimQuoteAlignment(SIMPLE_CLAIM, '今天适合出去散步和喝茶聊天。', true);
    expect(result.aligned).toBe(false);
  });

  it('accepts an external snippet naming two key entities as partial corroboration', () => {
    // Bigram overlap is only 0.047 but the snippet verbatim covers 钟会 + 嵇康,
    // both identifying entities of the claim's "与嵇康…同游" clause.
    const snippet = '钟会得重用后，因崇拜嵇康，前去拜访。当时嵇康正与向秀锻铁，旁若无人，钟会等了许久不见有人作答，故拂袖而去。';
    const result = claimQuoteAlignment(COMPLEX_CLAIM, snippet, true);
    expect(result.aligned).toBe(true);
  });

  it('still rejects an external snippet with no key entity even if long', () => {
    const snippet = '曹操挟天子以令诸侯，后来统一北方。' + '这是一段无关的历史叙述。'.repeat(3);
    const result = claimQuoteAlignment(COMPLEX_CLAIM, snippet, true);
    expect(result.aligned).toBe(false);
  });

  it('does not apply the entity anchor to local (non-relaxed) evidence', () => {
    const snippet = '钟会得重用后，因崇拜嵇康，前去拜访。当时嵇康正与向秀锻铁，旁若无人，钟会等了许久不见有人作答，故拂袖而去。';
    const result = claimQuoteAlignment(COMPLEX_CLAIM, snippet, false);
    expect(result.aligned).toBe(false);
  });
});
