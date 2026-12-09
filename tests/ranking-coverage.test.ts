// Ranking must favour the passage that covers the query, not the shortest one.
//
// Measured on the statute library before this fix, a 372-character page of chart
// captions ranked above the 477-character passage containing all three query terms
// (银行 + 金融 + 科技金融). Verification then quoted the captions and rejected the
// real evidence, so a claim the library answers directly came back "unclear".

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rankPassagesByCoverage } from '../src/db.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const passage = (text: string, rank: number, heading = '') => ({ heading, text, rank });

describe('coverage dominates bm25', () => {
  it('ranks a three-term passage above a short one-term passage', () => {
    const rows = [
      passage('图2—28　台湾的WPI和分类CPI 资料来源：CEIC 金融', 0.4),   // short, one term
      passage('科技金融（第一特色）：贷款余额 4,489.97 亿元，本行金融业务与银行体系', 1.9), // long, three terms
    ];
    const ranked = rankPassagesByCoverage(rows, ['银行', '金融', '科技金融']);
    expect(ranked[0].rank).toBe(1.9);
  });

  it('keeps bm25 as a real signal at equal coverage', () => {
    const rows = [
      passage('附录 提到金融 一次', 40),
      passage('金融', 1),
    ];
    const ranked = rankPassagesByCoverage(rows, ['金融']);
    expect(ranked[0].rank).toBe(1);
  });

  it('does not let the bm25 bonus overturn a full coverage deficit', () => {
    // A two-term deficit cannot be closed by bm25, or the original bug returns.
    const rows = [
      passage('甲 乙 丙 三项俱全', 50),
      passage('甲', 0.01),
    ];
    const ranked = rankPassagesByCoverage(rows, ['甲', '乙', '丙']);
    expect(ranked[0].rank).toBe(50);
  });
});

describe('recall width honours the caller', () => {
  it('does not slice every response to the hard cap', () => {
    // `limit: 6` used to return twelve passages; six of them noise went to the model,
    // which then cited ids outside the set.
    const source = readFileSync(join(ROOT, 'src/tools/retrieval.ts'), 'utf8');
    expect(source).toContain('const take = Math.min(recallWidth, POINTER_LIMIT)');
    expect(source).not.toContain('getEvidencePointers([...finalIds, ...externalIds]).slice(0, POINTER_LIMIT)');
  });
});
