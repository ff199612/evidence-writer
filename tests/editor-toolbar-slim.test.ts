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

  it('does not render the redundant 召回 / 提问 / 引用 toolbar buttons', () => {
    // 召回/提问 are reachable from the bubble menu (召回 / 问AI) and TopBar;
    // 引用 is handled by typing @ in the editor. No dedicated toolbar buttons.
    expect(editor).not.toContain('label="召回"');
    expect(editor).not.toContain('label="提问"');
    expect(editor).not.toContain('label="引用"');
    expect(editor).not.toContain('onReferences');
    expect(editor).not.toContain('或点工具栏「引用」解析');
  });

  it('keeps 问AI in the bubble menu; 召回 / 清除高亮 are gone with the recall sidebar', () => {
    expect(editor).toContain('onAsk(selection())');
    expect(editor).toContain('问AI');
    expect(editor).not.toContain('onRecall');
    expect(editor).not.toContain('清除高亮');
    expect(editor).not.toContain('highlightKeywords');
  });

  it('has no orphaned ReferencesPanel / loadReferences / insertReference code', () => {
    const app = readFileSync(join(root, 'web/src/App.tsx'), 'utf8');
    const panels = readFileSync(join(root, 'web/src/panels.tsx'), 'utf8');
    expect(app).not.toContain('ReferencesPanel');
    expect(app).not.toContain('referencesOpen');
    expect(app).not.toContain('const loadReferences =');
    expect(app).not.toContain('const insertReference =');
    expect(app).not.toContain('onReferences={loadReferences}');
    expect(panels).not.toContain('export function ReferencesPanel');
    expect(panels).not.toContain('BibliographyEntry');
  });

  it('removes the entire recall sidebar and its recall-from-draft chain', () => {
    // 核验/提问/生成/续写都由后端 collectEvidence 自动检索，勾选证据与候选列表
    // 只是冗余的一跳。整个左侧 LibraryPanel(recall) 与 recallFromDraft 已删除。
    const panels = readFileSync(join(root, 'web/src/panels.tsx'), 'utf8');
    const app = readFileSync(join(root, 'web/src/App.tsx'), 'utf8');
    expect(panels).not.toContain('export function LibraryPanel');
    expect(panels).not.toContain('tierMeta');
    expect(app).not.toContain('<LibraryPanel');
    expect(app).not.toContain('const recallFromDraft =');
    expect(app).not.toContain('/api/recall');
    expect(app).not.toContain('const hits = useMemo');
    // 空转状态清零：候选列表 / 勾选 / 高亮 / 手动检索词。
    expect(app).not.toContain('useState<TieredResult');
    expect(app).not.toContain('useState<Set<number>>');
    expect(app).not.toContain('highlightKeywords');
    expect(app).not.toContain('const runSearch =');
    expect(app).not.toContain('/api/search/tiered');
    expect(app).not.toContain('placeholder="检索关键词…"');
  });

  it('relocates the evidence-tier switch to settings and keeps citation source jump working', () => {
    const app = readFileSync(join(root, 'web/src/App.tsx'), 'utf8');
    const settings = readFileSync(join(root, 'web/src/SettingsCenter.tsx'), 'utf8');
    // activeTiers still drives verify/ask/write/cowrite; its switch lives in settings now.
    expect(app).toContain('activeTiers');
    expect(app).toContain('onToggleTier={toggleTier}');
    expect(settings).toContain('tier-chips');
    expect(settings).toContain('参与的来源');
    // Citation-card source jump no longer depends on the deleted hits list.
    expect(app).toContain('text: card.quote');
    expect(app).not.toContain('hits.find');
  });
});
