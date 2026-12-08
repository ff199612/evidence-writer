import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const editor = readFileSync(join(root, 'web/src/Editor.tsx'), 'utf8');

/**
 * The top toolbar once carried a second "human x AI" row whose two buttons
 * were already reachable from the bubble menu (框选改写/文末续写) or redundant
 * (双写记录). Keep them from creeping back in.
 */
describe('editor toolbar keeps only non-redundant actions', () => {
  it('does not render the duplicated top-row co-write button', () => {
    expect(editor).not.toContain('框选改写 / 文末续写');
    expect(editor).not.toContain('toolbar-cowrite');
  });

  it('does not render the cowrite log button or its popover', () => {
    expect(editor).not.toContain('双写记录');
    expect(editor).not.toContain('cowrite-log-popover');
    expect(editor).not.toContain('COWRITING AUDIT');
  });

  it('has no orphaned cowrite-log state or imports', () => {
    expect(editor).not.toContain('cowriteLog');
    expect(editor).not.toContain('CowriteLogView');
    expect(editor).not.toContain('countAiRevisions');
  });

  it('keeps co-write reachable from the bubble menu', () => {
    // The bubble menu owns 框选改写 now; its button must stay functional.
    expect(editor).toContain('改写…');
    expect(editor).toContain('openCowrite(range())');
    expect(editor).toContain('人机双写：下达自由指令');
  });

  it('keeps the distinct 续写 and generation actions', () => {
    expect(editor).toContain('onContinue(contextThroughSelection()');
    expect(editor).toContain('生成带出处段落');
  });

  it('does not render the Tab autocomplete button or preview', () => {
    expect(editor).not.toContain('Tab 补全');
    expect(editor).not.toContain('suggestion-preview');
    expect(editor).not.toContain('AUTOCOMPLETE');
    expect(editor).not.toContain('onAutocomplete');
    expect(editor).not.toContain('suggestionRef');
  });

  it('has no orphaned autocomplete props, state or Tab key handler', () => {
    expect(editor).not.toContain('onAcceptSuggestion');
    expect(editor).not.toContain('onDismissSuggestion');
    expect(editor).not.toContain('acceptRef');
    expect(editor).not.toContain("event.key === 'Tab' && suggestionRef");
  });

  it('removes autocomplete handler and state from App', () => {
    const app = readFileSync(join(root, 'web/src/App.tsx'), 'utf8');
    expect(app).not.toContain("'/api/autocomplete'");
    expect(app).not.toContain('const autocomplete =');
    expect(app).not.toContain('const acceptSuggestion =');
    expect(app).not.toContain('useState<Suggestion | null>');
    expect(app).not.toContain('onAutocomplete={autocomplete}');
  });
});
