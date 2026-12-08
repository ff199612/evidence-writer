// The card panel must show what was actually found, not silently filter it away.
// These are source-level contracts: a future "cleanup" that re-hides weak or
// self-referential cards would break the author's ability to judge for themselves.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const panels = readFileSync(join(root, 'web/src/panels.tsx'), 'utf8');
const api = readFileSync(join(root, 'web/src/api.ts'), 'utf8');
const styles = readFileSync(join(root, 'web/src/styles.css'), 'utf8');

describe('evidence card presentation contracts', () => {
  it('renders every located card instead of filtering self-reference out', () => {
    // Sort, don't drop: byRelevance is derived from `cards`, not `independent`.
    expect(panels).toMatch(/const byRelevance = \[\.\.\.cards\]\.sort/);
    expect(panels).toMatch(/byRelevance\.filter\(\(card\) => !card\.selfReference\)/);
    expect(panels).not.toMatch(/已隐藏 \$\{selfRefCount\}/);
  });

  it('sorts by relevance descending, with weak and self-referential cards last', () => {
    expect(panels).toMatch(/\(b\.relevance \?\? 0\) - \(a\.relevance \?\? 0\)/);
    expect(panels).toMatch(/Number\(Boolean\(a\.lowRelevance\)\) - Number\(Boolean\(b\.lowRelevance\)\)/);
    expect(panels).toMatch(/Number\(Boolean\(a\.selfReference\)\) - Number\(Boolean\(b\.selfReference\)\)/);
  });

  it('shows weak and self-reference badges rather than hiding the cards', () => {
    expect(panels).toMatch(/className="pill low-relevance"/);
    expect(panels).toMatch(/className="pill self-ref"/);
    expect(styles).toMatch(/\.pill\.low-relevance/);
    expect(styles).toMatch(/\.evidence-card\.weak/);
  });

  it('keeps relevance fields on the wire so ordering survives a reload', () => {
    expect(api).toMatch(/relevance\?: number/);
    expect(api).toMatch(/lowRelevance\?: boolean/);
  });

  it('keeps the retrieval summary strip low-key, not a red banner', () => {
    expect(styles).toMatch(/\.verify-note \{[^}]*background: var\(--paper-2\)/);
    expect(styles).not.toMatch(/\.verify-note \{[^}]*background: var\(--red-soft\)/);
  });
});
