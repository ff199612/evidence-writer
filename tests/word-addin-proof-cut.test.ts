// The Word pane's optional-cut and structural-advice surfaces.
//
// These are UI contracts, asserted against source rather than a rendered DOM:
// the pane is a classic IIFE for Word WebView, so there is no jsdom harness. What
// matters is that the two kinds of card cannot be confused — one is adoptable,
// the other is read-only — and that Word writes land in Track Changes.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const app = read('word-addin/src/App.tsx');
const word = read('word-addin/src/word.ts');
const types = read('word-addin/src/types.ts');

describe('optional cuts are separated from real defects', () => {
  it('splits hard defects from optional cuts before rendering or batch-selecting', () => {
    expect(app).toContain('isSoftProofKind(issue.kind)');
    expect(app).toContain('const hardIssues = useMemo(');
    expect(app).toContain('const softIssues = useMemo(');
    // The hard batch bar is scoped to hardIssues — "全选必改" never touches cuts.
    const labelAt = app.indexOf("'全选必改'");
    expect(labelAt).toBeGreaterThan(0);
    // The batch bar is built inside an IIFE whose `live` list comes from
    // hardIssues, so assert on the enclosing block rather than the JSX alone.
    const blockStart = app.lastIndexOf('{hardIssues.length > 0 && (() => {', labelAt);
    const barEnd = app.indexOf('一键采纳', labelAt);
    expect(app.slice(blockStart, barEnd)).toContain('hardIssues.filter');
  });

  it('folds the cut column by default', () => {
    expect(types).toContain('isSoftProofKind');
    expect(app).toContain('const [showSoftProof, setShowSoftProof] = useState(false)');
    expect(app).toContain('aria-expanded={showSoftProof}');
    expect(app).toContain('建议删 · {softIssues.length} 处可选精简');
  });

  it('keeps the optional-cut kinds in the client type map', () => {
    expect(types).toContain("| 'filler' | 'redundancy'");
    expect(app).toContain("filler:      { label: '套话空转'");
    expect(app).toContain("redundancy:  { label: '冗余重复'");
  });
});

describe('structural advice is read-only', () => {
  it('renders structure cards without a checkbox or apply button', () => {
    const start = app.indexOf('{structures.length > 0 && (');
    expect(start).toBeGreaterThan(0);
    const end = app.indexOf('{formulations.length > 0 && (', start);
    const section = app.slice(start, end);
    expect(section).toContain('仅建议');
    expect(section).not.toContain('proof-tick');
    expect(section).not.toContain('applySelectedIssues');
    expect(section).not.toContain('onClick={() => void applyProofIssue');
  });

  it('asks the model for instructions, not replacement text', () => {
    expect(app).toContain('建议动作');
    expect(app).toContain('STRUCTURE_META');
    expect(app).toContain('setStructures([])');
  });

  it('registers all five structure kinds on both sides', () => {
    const kinds = ['reorder', 'merge', 'split', 'move', 'cut'];
    for (const kind of kinds) {
      expect(app).toContain(`${kind}: { label:`);
      expect(types).toContain(`'${kind}'`);
    }
  });
});

describe('AI text writes are tracked in Word', () => {
  it('wraps both write paths in Track Changes', () => {
    // A card that says "已采纳" while the body shows no revision is an illusion
    // of control: the author must be able to reject the edit inside Word.
    expect(word).toContain('async function withTrackedChanges');
    const writes = word.match(/withTrackedChanges\(\(\) => Word\.run/g) ?? [];
    expect(writes.length).toBeGreaterThanOrEqual(2);
    expect(word).toContain("context.document.changeTrackingMode = 'TrackAll'");
  });

  it('restores the author’s original tracking mode', () => {
    expect(word).toContain("context.document.load('changeTrackingMode')");
    expect(word).toContain('changeTrackingMode = previous as Word.ChangeTrackingMode');
  });
});
