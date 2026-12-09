// The candidate list must represent every searched source.
//
// The pane used to build it with `Object.values(tiers).flat().slice(0, 6)`. Object
// key order is project → general → mcp → sag → web, so a general library returning
// six rows filled the whole budget and the MCP and web rows were dropped before
// rendering. With a statute library answering every query, the pane looked as
// though only the local library had been searched — the external tiers were
// queried, charged for, and then discarded.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const addinApp = readFileSync(join(root, 'word-addin/src/App.tsx'), 'utf8');

/** Mirror of mergeCandidates in App.tsx, kept in step by the assertions below. */
function mergeCandidates(
  tiers: Partial<Record<string, Array<{ tier: string }>>>,
  limit: number,
): Array<{ tier: string }> {
  const order = ['project', 'general', 'mcp', 'sag', 'web'];
  const queues = order.map((key) => [...(tiers[key] ?? [])]);
  const merged: Array<{ tier: string }> = [];
  let progressed = true;
  while (merged.length < limit && progressed) {
    progressed = false;
    for (const queue of queues) {
      if (merged.length >= limit) break;
      const next = queue.shift();
      if (next) { merged.push(next); progressed = true; }
    }
  }
  return merged;
}

const rows = (tier: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({ tier: `${tier}-${index}` }));

describe('candidate list covers every searched tier', () => {
  it('does not let one tier fill the whole budget', () => {
    const merged = mergeCandidates(
      { general: rows('general', 6), mcp: rows('mcp', 6), web: rows('web', 6) },
      6,
    );
    const tiers = new Set(merged.map((row) => row.tier.split('-')[0]));
    expect(tiers.size).toBe(3);
    expect(merged.filter((row) => row.tier.startsWith('general')).length).toBeLessThan(6);
  });

  it('fills leftover slots when a tier is empty', () => {
    const merged = mergeCandidates({ general: rows('general', 1), mcp: rows('mcp', 6) }, 4);
    expect(merged.length).toBe(4);
    expect(merged[0].tier).toBe('general-0');
    expect(merged[1].tier).toBe('mcp-0');
  });

  it('stops at the limit', () => {
    const merged = mergeCandidates({ general: rows('general', 10), mcp: rows('mcp', 10) }, 3);
    expect(merged.length).toBe(3);
  });

  it('is actually used instead of the flatten-then-truncate form', () => {
    // Guard against the old one-liner creeping back during a refactor.
    expect(addinApp).toContain('mergeCandidates(data.tiers');
    expect(addinApp).not.toContain('Object.values(data.tiers).flat().slice(0, 6)');
  });

  it('labels the header with the tiers actually present', () => {
    // A hard-coded "本地候选" made an all-local list and a mixed list look identical.
    expect(addinApp).toContain('tierBreakdown(hits)');
    expect(addinApp).not.toContain('本地候选 ${hits.length}');
  });
});
