import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const app = readFileSync(join(root, 'word-addin/src/App.tsx'), 'utf8');
const api = readFileSync(join(root, 'word-addin/src/api.ts'), 'utf8');
const types = readFileSync(join(root, 'word-addin/src/types.ts'), 'utf8');

describe('add-in style memory contract', () => {
  it('exposes a document type selector but no separate style action entry', () => {
    expect(app).toContain('id="doc-type-select"');
    expect(app).toContain('（不套用风格）');
    expect(app).toContain('DEFAULT_DOC_TYPES');
    // Style lives only inside the project panel, never in the ACTIONS bar.
    const actionsStart = app.indexOf('const ACTIONS');
    const actionsEnd = app.indexOf('];', actionsStart);
    expect(app.slice(actionsStart, actionsEnd)).not.toContain('style');
  });

  it('persists the selected type and sends it to the web service', () => {
    expect(app).toContain("'evidence-writer.docType'");
    expect(app).toContain('...(docType ? { docType } : {})');
    // All writing/proofreading entry points carry docType.
    expect(app).toContain('proofreadText(target, {');
    expect(app).toContain('proofreadDocument(text, {');
    expect(app).toContain('askQuestion(question, {');
  });

  it('renders style issues as advisory, folded by default', () => {
    expect(types).toContain("'filler' | 'redundancy' | 'style'");
    expect(app).toContain("style:       { label: '文风建议'");
    // Style is a soft kind, so it lands in the folded "建议" column and is
    // never selected by the hard-defect "全选必改".
    expect(types).toContain("isSoftProofKind");
  });

  it('appends styleNote to an answer without rewriting it', () => {
    expect(app).toContain('data.styleNote');
    expect(app).toContain('文风参考');
    expect(types).toContain('styleNote?: string');
  });

  it('learns only from an explicitly pasted manuscript, never scans disk', () => {
    expect(app).toContain('learnFromCurrentDocument');
    expect(app).toContain('styleDraftText');
    expect(app).toContain('学习');
    // No filesystem-style path input in the style panel.
    expect(app).not.toContain('readStyleFolder');
  });

  it('keeps the add-in a thin client: style data comes from web APIs', () => {
    expect(api).toContain("'/api/style-memories/learn'");
    expect(api).toContain("'/api/style-memories/brief'");
    expect(api).toContain("'/api/style-memories'");
    expect(app).toContain('listStyleMemories');
  });

  /**
   * One-click conversion of hand edits. The guard that matters is the split:
   * only `by: 'human'` hops may become rules, never AI hops.
   */
  it('converts only the author hand-edit hops into style rules', () => {
    expect(app).toContain('learnFromHandEdits');
    expect(app).toContain("c.by === 'human'");
    expect(app).toContain('learnStyleFromEdits');
    expect(api).toContain("'/api/style-memories/learn-edits'");
    // Requires a document type before writing: an untyped rule would be
    // injected into every later document.
    expect(app).toMatch(/if \(!docType\) \{ setHandLearnNote/);
  });
});
