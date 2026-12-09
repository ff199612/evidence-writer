// Short Chinese compound queries must retrieve.
//
// Chinese has no word delimiters, so quoting a whole query as one FTS phrase only
// matches a document containing it verbatim. Measured against the statute library:
//
//   "资本充足率要求"        0 passages
//   "资本充足率"            2 passages
//   "资本充足率" OR "要求"  4 passages
//
// A 7-character query used to skip tokenisation entirely (the cutoff was > 8) and
// returned zero, which ask_with_context then reported as "current evidence is
// insufficient" — over a library that answers it in four places.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { queryKeywords } from '../src/tools/retrieval.js';

const RETRIEVAL_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'src/tools/retrieval.ts');

describe('queryKeywords on short compound queries', () => {
  it('splits a compound term into retrievable pieces', () => {
    const keywords = queryKeywords('资本充足率要求');
    expect(keywords).toContain('资本充足率');
    // The whole term stays first so an exact match still wins when one exists.
    expect(keywords[0]).toBe('资本充足率要求');
  });

  it('strips an interrogative tail', () => {
    const keywords = queryKeywords('最低资本要求是多少');
    expect(keywords).toContain('最低资本要求');
    expect(keywords).toContain('是多少');
    // Windows over the head do emit pieces that straddle a word boundary ("低资本要").
    // They are harmless — measured against the FTS table they match 0 passages, so
    // they add no noise to the result — and keeping them is what lets an unexpected
    // compound still find its middle ("资本要求" matches 1). The guarantee asserted
    // here is that the useful pieces are present, not that no fragment is.
    expect(keywords).toContain('资本要求');
  });

  it('leaves a single short term alone', () => {
    const keywords = queryKeywords('资本充足率');
    expect(keywords[0]).toBe('资本充足率');
  });

  it('never emits one-character terms', () => {
    for (const query of ['资本充足率要求', '杠杆率规定', '不良贷款率标准']) {
      for (const term of queryKeywords(query)) {
        expect(term.length).toBeGreaterThanOrEqual(2);
      }
    }
  });
});

describe('cjk tokenisation cutoff', () => {
  it('tokenises anything longer than a single term', () => {
    // Guards the regression directly: the cutoff must admit a 7-character query.
    const source = readFileSync(RETRIEVAL_PATH, 'utf8');
    expect(source).toContain('query.length > 4');
    expect(source).not.toContain('query.length > 8');
  });
});
