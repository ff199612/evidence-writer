// Conflict groups must reach the pane, and must not be confused with per-card state.
//
// A conflict group says the same claim was judged differently across runs — usually
// because the evidence set widened between verifications. It is a property of the
// SET, not of one card, so it is reported at the top of the column and additionally
// marked on the implicated rows.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(root, 'word-addin/src/App.tsx'), 'utf8');

describe('conflict reporting in the evidence column', () => {
  it('loads conflicts after a verification, not on every selection change', () => {
    // Conflicts derive from the accumulated store, so re-fetching them per keystroke
    // would be wasted work and would flicker the banner. Check the debounced
    // selection handler body specifically — the refresher is defined elsewhere.
    const verifyBlock = app.slice(app.indexOf('const runVerify'), app.indexOf('const runPolish'));
    expect(verifyBlock).toContain('refreshConflicts');

    const handlerStart = app.indexOf('localTimer.current = setTimeout');
    const handlerBody = app.slice(handlerStart, handlerStart + 1200);
    expect(handlerBody).toContain('searchTiered');
    expect(handlerBody).not.toContain('refreshConflicts');
  });

  it('treats conflict detection as advisory', () => {
    // A failed conflict check must not blank the cards.
    const refresher = app.slice(app.indexOf('const refreshConflicts'), app.indexOf('const runVerify'));
    expect(refresher).toContain('catch');
    expect(refresher).toContain('setConflicts([])');
  });

  it('marks implicated cards as well as showing the banner', () => {
    expect(app).toContain('conflictedCardIds');
    expect(app).toContain('判定冲突');
    expect(app).toContain('conflict-banner');
  });

  it('does not offer a verdict-overwriting ruling in the narrow pane', () => {
    // "accept_support" would discard the contradicting evidence with one tap.
    expect(app).not.toContain("'accept_support'");
    expect(app).not.toContain("'accept_contradict'");
    expect(app).toContain("'keep_both'");
  });

  it('refuses to rule without a draft, and says why', () => {
    expect(app).toContain('该项目未绑定文档，无法裁定冲突');
    expect(app).toContain('暂不可裁定');
  });
});
