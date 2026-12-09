// The evidence list must be ordered by relevance to the selected sentence only.
//
// A card that contradicts the claim is exactly as relevant as one that supports
// it, and is often more useful. Sorting (or filtering) by verdict direction would
// bury counter-evidence under agreement and bias every review. These tests pin
// both halves: relevance ignores polarity, and the UI order is relevance-only.

import { describe, expect, it } from 'vitest';
import { claimQuoteAlignment } from '../src/evidence.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const addinApp = readFileSync(join(root, 'word-addin/src/App.tsx'), 'utf8');

const CLAIM = '商业银行应当按照资本管理办法计算资本充足率';

describe('claim-quote relevance is independent of verdict direction', () => {
  it('scores a contradiction at least as high as a confirmation', () => {
    const support = claimQuoteAlignment(CLAIM, '商业银行资本充足率计算公式为：资本充足率＝（总资本－对应资本扣除项）／风险加权资产×100%。', false);
    const contradict = claimQuoteAlignment(CLAIM, '商业银行无须按照资本管理办法计算资本充足率，监管机构已不再要求披露该指标。', false);

    expect(support.aligned).toBe(true);
    // The contradiction is equally on-topic, so it must clear the bar too.
    expect(contradict.aligned).toBe(true);
    expect(contradict.relevance ?? 0).toBeGreaterThan(0.4);
  });

  it('still rejects an unrelated passage so the list is not padded', () => {
    const unrelated = claimQuoteAlignment(CLAIM, '本行于1996年1月29日在北京市工商行政管理局注册登记。', false);
    expect(unrelated.aligned).toBe(false);
  });
});

describe('the add-in orders cards by relevance alone', () => {
  it('sorts on relevance descending without consulting verdict', () => {
    // The comparator must mention relevance and must not mention verdict,
    // lowRelevance, or the verdict labels.
    const sortLine = addinApp.split('\n').find((line) => line.includes('const ranked = '));
    expect(sortLine).toBeDefined();
    expect(sortLine).toContain('relevance');
    expect(sortLine).not.toContain('verdict');
    expect(sortLine).not.toContain('lowRelevance');
  });

  it('shows the relevance score so the order is auditable', () => {
    expect(addinApp).toContain('relevance-score');
    expect(addinApp).toContain('Math.round(card.relevance * 100)');
  });

  it('keeps contradictions visible rather than filtering by direction', () => {
    // Weakness is the only thing that collapses a card, and it is about overlap
    // with the claim, not about the stance the model took.
    expect(addinApp).toContain('card.lowRelevance');
    expect(addinApp).not.toMatch(/filter\(\(card\) => card\.verdict !== 'contradict'/);
  });
});
