// Two defects that produced the same symptom: an empty or wrong-looking card column.
//
// 1. The backend reports local-library hits as sourceKind 'local'. The source filter
//    only knows project / general / mcp / web, so every such card failed includes()
//    and the column rendered empty while the summary above it counted six. That is
//    why "the cards look wrong" kept recurring — they were not being drawn at all.
// 2. `selection.load('text')` queues a request; the property stays undefined until
//    `context.sync()` completes. getSelectionContext read it before any sync, so
//    Word threw "属性 text 不可用" and 人机双写 failed before producing anything.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = readFileSync(join(ROOT, 'word-addin/src/App.tsx'), 'utf8');
const WORD = readFileSync(join(ROOT, 'word-addin/src/word.ts'), 'utf8');

describe('card tier mapping', () => {
  it('maps local hits into a filter bucket', () => {
    // The exact expression the component uses.
    expect(APP).toContain("if (tier === 'local') return card.tier === 'project' ? 'project' : 'general';");
  });

  it('labels local as a real tier rather than leaking the raw value', () => {
    expect(APP).toMatch(/local:\s*'通用库'/);
  });

  it('paints the card edge by verdict', () => {
    // Every card used to carry the same accent stripe, so a contradiction was
    // indistinguishable from an agreement at a glance.
    expect(APP).toContain('v-${card.verdict}');
  });
});

describe('Office.js load/sync ordering', () => {
  it('syncs before reading selection.text in getSelectionContext', () => {
    const start = WORD.indexOf('export async function getSelectionContext');
    expect(start).toBeGreaterThan(-1);
    const body = WORD.slice(start, start + 2200);
    const syncAt = body.indexOf('await context.sync()');
    const readAt = body.indexOf('selected = (selection.text');
    expect(syncAt).toBeGreaterThan(-1);
    expect(readAt).toBeGreaterThan(-1);
    // Any read of selection.text must come after the sync that loaded it.
    expect(readAt).toBeGreaterThan(syncAt);
  });

  it('never reads a loaded proxy on the line before its sync', () => {
    // Guards the specific shape that shipped: load(), then an immediate read.
    expect(WORD).not.toMatch(/selection\.load\('text'\);\s*\n\s*let before = '';\s*\n\s*let after = '';\s*\n\s*const selected = \(selection\.text/);
  });
});
