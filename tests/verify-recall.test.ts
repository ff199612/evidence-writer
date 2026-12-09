// Verification must reach the passage that contains the claim.
//
// Three defects combined to keep 核验 from working on a real manuscript:
//
//   1. LIKE retrieval used one OR group with ORDER BY p.id, so a ubiquitous token
//      filled the window. For "杠杆率 商业银行 4%" the library holds 10 / 178 / 221
//      rows respectively; the pool was the lowest ids matching 4%, and the passage
//      holding all three (id 292) never entered it at any window size.
//   2. Terms were counted equally, so a generic word outranked the one that
//      identifies the passage.
//   3. 百分之四 and 4% are the same number spelled differently, and nothing connected
//      them — verifying "杠杆率不得低于百分之四" against the statute that says exactly
//      that returned unclear with "未载明百分之四".

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { numericVariants } from '../src/tools/retrieval.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('numeric variants', () => {
  it('converts a written percentage to digits', () => {
    expect(numericVariants('杠杆率不得低于百分之四')).toContain('4%');
  });

  it('converts digits back to the written form', () => {
    expect(numericVariants('资本充足率不得低于8%')).toContain('百分之八');
  });

  it('keeps decimals intact', () => {
    // 百分之二点五 must become 2.5%, not 2% — the wrong value would match a
    // different requirement and drop the passage that agrees.
    const variants = numericVariants('储备资本要求为百分之二点五');
    expect(variants).toContain('2.5%');
    expect(variants).not.toContain('2%');
  });

  it('handles the teens', () => {
    expect(numericVariants('百分之十')).toContain('10%');
    expect(numericVariants('12%')).toContain('百分之十二');
  });
});

describe('LIKE retrieval is per-term', () => {
  it('does not OR every term into one id-ordered window', () => {
    const source = readFileSync(join(ROOT, 'src/db.ts'), 'utf8');
    // The per-term loop is what lets a rare term reach the pool.
    expect(source).toContain('perTermLimit');
    expect(source).toContain('for (const term of terms)');
    expect(source).not.toContain('const poolSize = Math.max(limit * 6, 60)');
  });
});
