// Co-write and ask must match the web app's contract, not just its looks.
//
// The web editor applies a co-write as a tracked revision: the author sees exactly
// what changes before it lands and can reject it. Word has no equivalent mark layer
// here, so the pane reproduces the same guarantee with a proposal step — original and
// replacement side by side, the replacement editable, accept or discard — plus a guard
// that refuses to rewrite text the author has since edited.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(root, 'word-addin/src/App.tsx'), 'utf8');

describe('co-write parity with the web panel', () => {
  it('offers the same four presets', () => {
    for (const preset of ['压缩成一句', '补充证据支撑', '改成公文语体', '纠正错别字并统一术语']) {
      expect(app).toContain(preset);
    }
  });

  it('shows the selection before asking for an instruction', () => {
    // The author has to see what the AI will read before deciding what to ask.
    expect(app).toContain('cowrite-selection');
    expect(app).toContain('只能追加到文末');
  });

  it('offers all four write modes with unusable ones disabled', () => {
    for (const mode of ['replace', 'insert_after', 'insert_before', 'append']) {
      expect(app).toContain(`value="${mode}"`);
    }
    // Replace/insert are meaningless without a selection.
    expect(app).toContain('<option value="replace" disabled={!selection}>');
  });

  it('refuses to rewrite text that changed after the panel opened', () => {
    expect(app).toContain('cowriteSnapshot');
    expect(app).toContain('选中的文字已变化，请重新选中后再改写');
  });

  it('never applies a result without a review step', () => {
    // runCowrite must not call applyWrite directly; acceptance goes through
    // acceptPendingEdit so the author always sees the diff first.
    const runBlock = app.slice(app.indexOf('const runCowrite'), app.indexOf('const acceptPendingEdit'));
    expect(runBlock).not.toContain('await applyWrite');
    expect(runBlock).not.toContain('replaceSelectionIfUnchanged');
    expect(app).toContain('acceptPendingEdit');
  });

  it('labels the proposal by evidence status', () => {
    expect(app).toContain('研究假设 · 未通过独立证据回验');
    expect(app).toContain('可采信事实 · 已通过');
  });
});

describe('ask parity with the web panel', () => {
  it('works without a selection', () => {
    // The web app opens its ask panel from the top bar with nothing selected.
    expect(app).toContain("item.key === 'ask' ? false : !selection");
  });

  it('merges evidence instead of replacing it', () => {
    expect(app).toContain('...(current?.evidenceCards ?? [])');
  });
});
