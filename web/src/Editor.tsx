import { useEffect, useMemo, useRef, useState } from 'react';
import 'katex/dist/katex.min.css';
import { useEditor, EditorContent } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import Underline from '@tiptap/extension-underline';
import Highlight from '@tiptap/extension-highlight';
import Link from '@tiptap/extension-link';
import { TableKit } from '@tiptap/extension-table';
import Mathematics from '@tiptap/extension-mathematics';
import type {
  BibliographyEntry, CardAdoptionRequest, EditorInsertion, EditorRange, Suggestion,
} from './api';
import { EvidenceRef } from './EvidenceRef';
import type { ParagraphMark } from './decoration-data';
import { editorDecorations, editorDecorationsKey } from './decorations';
import { escapeHtmlText, locateTextRange } from './text-range';

interface EditorProps {
  content: string;
  onChange: (html: string) => void;
  onCitationClick: (passageId: number) => void;
  onVerifySelection: (text: string) => void;
  onVerifyFull: (text: string) => void;
  onGenerate: (text: string) => void;
  onRecall: (text: string) => void;
  onAsk: (text: string, question?: string) => void;
  onReferences: (text: string) => void;
  onMentionOpen: (text: string) => void;
  onMentionInsert: (entry: BibliographyEntry, range: EditorRange) => void;
  references: BibliographyEntry[];
  onPolish: (text: string, range: EditorRange) => void;
  onContinue: (before: string, after: string, range: EditorRange) => void;
  onAutocomplete: (before: string, after: string, range: EditorRange) => void;
  onAcceptSuggestion: () => void;
  onDismissSuggestion: () => void;
  suggestion: Suggestion | null;
  insertion: EditorInsertion | null;
  onInserted: () => void;
  busy: boolean;
  jumpTo?: number | null;
  verifyMarks: ParagraphMark[];
  highlightKeywords: string[];
  onVerifyGutterClick: (index: number) => void;
  onClearHighlights: () => void;
  cardAdoption: CardAdoptionRequest | null;
  onCardAdopted: (cardId: number, applied: boolean) => void;
}

interface MentionState {
  query: string;
  from: number;
  to: number;
  left: number;
  top: number;
}

function ToolButton({
  label, title, active, onClick, disabled, flow,
}: {
  label: string;
  title?: string;
  active?: boolean;
  onClick: () => void;
  disabled?: boolean;
  flow?: boolean;
}) {
  return (
    <button
      type="button"
      className={`tool-btn ${active ? 'active' : ''} ${flow ? 'flow' : ''}`}
      title={title ?? label}
      onClick={onClick}
      disabled={disabled}
    >
      {label}
    </button>
  );
}

export function Editor({
  content, onChange, onCitationClick, onVerifySelection, onVerifyFull, onGenerate,
  onRecall, onAsk, onReferences, onMentionOpen, onMentionInsert, references,
  onPolish, onContinue, onAutocomplete,
  onAcceptSuggestion, onDismissSuggestion, suggestion, insertion, onInserted, busy, jumpTo,
  verifyMarks, highlightKeywords, onVerifyGutterClick, onClearHighlights,
  cardAdoption, onCardAdopted,
}: EditorProps) {
  const shellRef = useRef<HTMLElement | null>(null);
  const suggestionRef = useRef(suggestion);
  const acceptRef = useRef(onAcceptSuggestion);
  const mentionRef = useRef<MentionState | null>(null);
  const mentionIndexRef = useRef(0);
  const mentionOpenRef = useRef(onMentionOpen);
  const mentionInsertRef = useRef(onMentionInsert);
  const gutterClickRef = useRef(onVerifyGutterClick);
  const cardAdoptedRef = useRef(onCardAdopted);
  const richMenuRef = useRef<'link' | 'table' | null>(null);
  const [mention, setMention] = useState<MentionState | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [richMenu, setRichMenu] = useState<'link' | 'table' | null>(null);
  const [linkRange, setLinkRange] = useState<EditorRange>({ from: 0, to: 0 });
  const [linkUrl, setLinkUrl] = useState('');
  const [linkText, setLinkText] = useState('');
  const [tableRows, setTableRows] = useState(3);
  const [tableCols, setTableCols] = useState(3);
  const [tableHeader, setTableHeader] = useState(true);

  useEffect(() => { suggestionRef.current = suggestion; }, [suggestion]);
  useEffect(() => { acceptRef.current = onAcceptSuggestion; }, [onAcceptSuggestion]);
  useEffect(() => { mentionRef.current = mention; }, [mention]);
  useEffect(() => { mentionIndexRef.current = mentionIndex; }, [mentionIndex]);
  useEffect(() => { mentionOpenRef.current = onMentionOpen; }, [onMentionOpen]);
  useEffect(() => { mentionInsertRef.current = onMentionInsert; }, [onMentionInsert]);
  useEffect(() => { gutterClickRef.current = onVerifyGutterClick; }, [onVerifyGutterClick]);
  useEffect(() => { cardAdoptedRef.current = onCardAdopted; }, [onCardAdopted]);
  useEffect(() => { richMenuRef.current = richMenu; }, [richMenu]);
  useEffect(() => { setMentionIndex(0); }, [mention?.query, references]);

  const mentionEntries = useMemo(() => {
    const query = mention?.query.trim().toLowerCase() ?? '';
    if (!query) return references.slice(0, 8);
    return references.filter((entry) => [entry.key, entry.label, entry.authors, entry.year, entry.raw]
      .some((value) => value?.toLowerCase().includes(query))).slice(0, 8);
  }, [mention?.query, references]);
  const mentionEntriesRef = useRef(mentionEntries);
  mentionEntriesRef.current = mentionEntries;

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ heading: { levels: [1, 2, 3] } }),
      Underline,
      Highlight,
      Link.configure({
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        protocols: ['http', 'https', 'mailto'],
        HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: '_blank' },
      }),
      TableKit.configure({ table: { resizable: true, renderWrapper: true } }),
      Placeholder.configure({ placeholder: '在此撰写。输入 @ 插入参考文献，选中句子核验，或按 Tab 预览证据补全…' }),
      Mathematics.configure({ katexOptions: { throwOnError: false } }),
      EvidenceRef,
      editorDecorations,
    ],
    content,
    editorProps: {
      attributes: { class: 'manuscript' },
      handleClick: (_view, _pos, event) => {
        const target = event.target as HTMLElement | null;
        const gutter = target?.closest?.('[data-verify-index]') as HTMLElement | null;
        if (gutter) {
          const index = Number(gutter.getAttribute('data-verify-index'));
          if (Number.isInteger(index) && index > 0) {
            gutterClickRef.current(index);
            return true;
          }
        }
        const ref = target?.closest?.('[data-evidence-ref]') as HTMLElement | null;
        if (ref) {
          const id = Number(ref.getAttribute('data-passage-id'));
          if (Number.isFinite(id) && id > 0) {
            onCitationClick(id);
            return true;
          }
        }
        return false;
      },
      handleKeyDown: (view, event) => {
        const active = mentionRef.current;
        if (active) {
          const entries = mentionEntriesRef.current;
          if (event.key === 'ArrowDown' && entries.length) {
            setMentionIndex((index) => (index + 1) % entries.length);
            return true;
          }
          if (event.key === 'ArrowUp' && entries.length) {
            setMentionIndex((index) => (index - 1 + entries.length) % entries.length);
            return true;
          }
          if (event.key === 'Enter' && entries.length) {
            const entry = entries[Math.min(mentionIndexRef.current, entries.length - 1)];
            mentionInsertRef.current(entry, { from: active.from, to: active.to });
            setMention(null);
            return true;
          }
          if (event.key === 'Escape') {
            setMention(null);
            return true;
          }
        }
        if (event.key === 'Escape' && richMenuRef.current) {
          setRichMenu(null);
          return true;
        }
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
          const { state } = view;
          const { from, to } = state.selection;
          const href = state.doc.rangeHasMark(from, to, state.schema.marks.link)
            ? state.doc.resolve(from).marks().find((mark) => mark.type.name === 'link')?.attrs.href
            : undefined;
          setLinkRange({ from, to });
          setLinkUrl(typeof href === 'string' ? href : '');
          setLinkText(state.doc.textBetween(from, to, ' '));
          setRichMenu('link');
          return true;
        }
        if (event.key === 'Tab' && suggestionRef.current?.text) {
          acceptRef.current();
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor: instance }) => {
      onChange(instance.getHTML());
      const { selection } = instance.state;
      if (!selection.empty) {
        if (mentionRef.current) setMention(null);
        return;
      }
      const caret = selection.from;
      const before = instance.state.doc.textBetween(0, caret, '\n');
      const match = before.match(/(^|[^A-Za-z0-9@])@([^\s@]{0,80})$/);
      if (!match) {
        if (mentionRef.current) setMention(null);
        return;
      }
      const query = match[2];
      const from = caret - query.length - 1;
      const wasInactive = mentionRef.current === null;
      const rect = shellRef.current?.getBoundingClientRect();
      const coords = instance.view.coordsAtPos(caret);
      const left = rect ? Math.max(8, Math.min(coords.left - rect.left, rect.width - 330)) : 0;
      const top = rect ? coords.bottom - rect.top + 6 : 0;
      setMention({ query, from, to: caret, left, top });
      if (wasInactive) mentionOpenRef.current(instance.getText());
    },
  });

  useEffect(() => {
    if (!editor) return;
    editor.view.dispatch(editor.state.tr.setMeta(editorDecorationsKey, {
      marks: verifyMarks,
      keywords: highlightKeywords,
    }));
  }, [editor, verifyMarks, highlightKeywords]);

  useEffect(() => {
    if (!editor || !jumpTo) return;
    let count = 0;
    editor.state.doc.descendants((node, position) => {
      if (node.type.name !== 'paragraph' || !node.textContent.trim()) return true;
      count += 1;
      if (count !== jumpTo) return true;
      const dom = editor.view.domAtPos(position).node;
      const element = dom instanceof HTMLElement ? dom : dom.parentElement;
      element?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return false;
    });
  }, [editor, jumpTo]);

  useEffect(() => {
    if (!editor || !insertion) return;
    const from = insertion.mode === 'replace' && insertion.from !== undefined
      ? insertion.from
      : editor.state.selection.from;
    const to = insertion.mode === 'replace' && insertion.to !== undefined
      ? insertion.to
      : from;
    editor.chain().focus().insertContentAt({ from, to }, insertion.html).run();
    onInserted();
  }, [editor, insertion, onInserted]);

  /** Card "one-click adopt": replace only the matched manuscript text, keeping citation marks. */
  useEffect(() => {
    if (!editor || !cardAdoption) return;
    const range = locateTextRange(editor, cardAdoption.target);
    if (!range) {
      cardAdoptedRef.current(cardAdoption.cardId, false);
      return;
    }
    editor.chain().focus().insertContentAt(range, escapeHtmlText(cardAdoption.replacement)).run();
    cardAdoptedRef.current(cardAdoption.cardId, true);
  }, [editor, cardAdoption]);

  if (!editor) return <div className="editor-shell">正在载入编辑器…</div>;

  const selection = () => editor.state.doc.textBetween(
    editor.state.selection.from,
    editor.state.selection.to,
    ' '
  ).trim();

  const range = (): EditorRange => ({
    from: editor.state.selection.from,
    to: editor.state.selection.to,
  });

  const contextBefore = () => editor.state.doc.textBetween(0, editor.state.selection.from, '\n');
  const contextThroughSelection = () => editor.state.doc.textBetween(0, editor.state.selection.to, '\n');
  const contextAfter = () => editor.state.doc.textBetween(
    editor.state.selection.to,
    editor.state.doc.content.size,
    '\n'
  );

  /** Keep the ProseMirror selection alive while a bubble-menu button is clicked. */
  const keepSelection = (event: React.MouseEvent) => event.preventDefault();

  const run = (fn: () => void) => () => {
    fn();
    editor.commands.focus();
  };

  const normalizeLinkUrl = (value: string): string => {
    const url = value.trim();
    if (!url) return '';
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(url)) {
      return /^(https?|mailto):/i.test(url) ? url : '';
    }
    return `https://${url}`;
  };

  const applyLink = () => {
    const href = normalizeLinkUrl(linkUrl);
    if (!href) return;
    const { from, to } = linkRange;
    const hasSelection = to > from;
    const chain = editor.chain().focus().setTextSelection({ from, to });
    if (hasSelection) {
      chain.extendMarkRange('link').setLink({ href }).run();
    } else {
      const text = linkText.trim() || href;
      chain.insertContent(`<a href="${href.replace(/"/g, '&quot;')}">${escapeHtmlText(text)}</a>`).run();
    }
    setRichMenu(null);
  };

  const pickMention = (entry: BibliographyEntry) => {
    if (!mentionRef.current) return;
    onMentionInsert(entry, { from: mentionRef.current.from, to: mentionRef.current.to });
    setMention(null);
  };

  return (
    <section className="editor-shell" ref={shellRef}>
      <div className="toolbar">
        <div className="toolbar-row toolbar-primary">
          <ToolButton label="H1" title="一级标题" active={editor.isActive('heading', { level: 1 })} onClick={run(() => editor.chain().focus().toggleHeading({ level: 1 }).run())} />
          <ToolButton label="H2" title="二级标题" active={editor.isActive('heading', { level: 2 })} onClick={run(() => editor.chain().focus().toggleHeading({ level: 2 }).run())} />
          <span className="tool-sep" />
          <ToolButton label="B" title="粗体" active={editor.isActive('bold')} onClick={run(() => editor.chain().focus().toggleBold().run())} />
          <ToolButton label="I" title="斜体" active={editor.isActive('italic')} onClick={run(() => editor.chain().focus().toggleItalic().run())} />
          <ToolButton label="U" title="下划线" active={editor.isActive('underline')} onClick={run(() => editor.chain().focus().toggleUnderline().run())} />
          <ToolButton label="高亮" active={editor.isActive('highlight')} onClick={run(() => editor.chain().focus().toggleHighlight().run())} />
          <span className="tool-sep" />
          <ToolButton label="• 列表" active={editor.isActive('bulletList')} onClick={run(() => editor.chain().focus().toggleBulletList().run())} />
          <ToolButton label="1. 列表" active={editor.isActive('orderedList')} onClick={run(() => editor.chain().focus().toggleOrderedList().run())} />
          <ToolButton label="❝" title="引用块" active={editor.isActive('blockquote')} onClick={run(() => editor.chain().focus().toggleBlockquote().run())} />
          <ToolButton label="∑ 公式" title="插入 LaTeX 公式" onClick={run(() => {
            editor.chain().focus().insertBlockMath({ latex: 'E = mc^2' }).run();
          })} />
          <span className="tool-sep" />
          <ToolButton
            label="🔗 链接"
            title="插入或编辑超链接（Ctrl/Cmd+K）"
            active={editor.isActive('link')}
            onClick={() => {
              const linkAttrs = editor.getAttributes('link');
              setLinkRange({ from: editor.state.selection.from, to: editor.state.selection.to });
              setLinkUrl(typeof linkAttrs.href === 'string' ? linkAttrs.href : '');
              setLinkText(editor.state.doc.textBetween(
                editor.state.selection.from, editor.state.selection.to, ' '
              ));
              setRichMenu(richMenu === 'link' ? null : 'link');
            }}
          />
          <ToolButton
            label="▦ 表格"
            title="插入表格"
            active={editor.isActive('table')}
            onClick={() => setRichMenu(richMenu === 'table' ? null : 'table')}
          />
          {editor.isActive('table') && (
            <>
              <ToolButton label="行+" title="在下方插入行" onClick={run(() => editor.chain().focus().addRowAfter().run())} />
              <ToolButton label="行−" title="删除当前行" onClick={run(() => editor.chain().focus().deleteRow().run())} />
              <ToolButton label="列+" title="在右侧插入列" onClick={run(() => editor.chain().focus().addColumnAfter().run())} />
              <ToolButton label="列−" title="删除当前列" onClick={run(() => editor.chain().focus().deleteColumn().run())} />
              <ToolButton label="表头" title="切换表头行" active={editor.isActive('tableHeader')} onClick={run(() => editor.chain().focus().toggleHeaderRow().run())} />
              <ToolButton label="删表" title="删除整个表格" onClick={run(() => editor.chain().focus().deleteTable().run())} />
            </>
          )}
          <span className="tool-sep" />
          <ToolButton label="召回" title="根据正文上下文召回证据片段" flow onClick={() => onRecall(editor.getText())} disabled={busy} />
          {highlightKeywords.length > 0 && (
            <ToolButton label="清除高亮" title="清除正文召回关键词高亮" onClick={onClearHighlights} />
          )}
          <ToolButton label="提问" title="带证据上下文提问" flow onClick={() => onAsk('')} disabled={busy} />
          <ToolButton label="引用" title="解析参考文献并插入引用" flow onClick={() => onReferences(editor.getText())} disabled={busy} />
        </div>
        <div className="toolbar-row toolbar-actions">
          <button type="button" className="action-btn subtle" disabled={busy} onClick={() => onVerifySelection(selection())}>
            核验选中句
          </button>
          <button type="button" className="action-btn subtle" disabled={busy} onClick={() => onVerifyFull(editor.getText())}>
            全文核验
          </button>
          <button type="button" className="action-btn subtle" disabled={busy} onClick={() => onPolish(selection(), range())}>
            证据润色
          </button>
          <button type="button" className="action-btn subtle" disabled={busy} onClick={() => onAutocomplete(contextBefore(), contextAfter(), range())}>
            Tab 补全
          </button>
          <button type="button" className="action-btn" disabled={busy} onClick={() => onContinue(contextBefore(), contextAfter(), range())}>
            续写
          </button>
          <button type="button" className="action-btn" disabled={busy} onClick={() => onGenerate(selection())}>
            生成带出处段落
          </button>
        </div>
      </div>

      {mention && (
        <div className="mention-popover" style={{ left: mention.left, top: mention.top }}>
          <div className="mention-head">
            <span className="eyebrow">REFERENCES · @{mention.query || '全部'}</span>
            <span className="hint">↑↓ 选择 · Enter 插入 · Esc 关闭</span>
          </div>
          {mentionEntries.length === 0 && (
            <p className="muted">无匹配文献。先在正文写入「参考文献」段落，或点工具栏「引用」解析。</p>
          )}
          {mentionEntries.map((entry, index) => (
            <button
              key={`${entry.key}-${entry.label}`}
              type="button"
              className={`mention-item ${index === mentionIndex ? 'active' : ''}`}
              onMouseEnter={() => setMentionIndex(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pickMention(entry)}
            >
              <span className="pill">[{entry.label}]</span>
              <span className="mention-raw">{entry.raw.slice(0, 160)}</span>
            </button>
          ))}
        </div>
      )}

      {suggestion && (
        <div className={`suggestion-preview ${suggestion.evidenceBacked ? '' : 'unverified'}`}>
          <span className="eyebrow">AUTOCOMPLETE · {suggestion.evidenceBacked ? '证据已回验' : '未回验'}</span>
          <span className="suggestion-text">{suggestion.text || suggestion.warning || '无可用补全'}</span>
          <button type="button" className="action-btn small" disabled={!suggestion.text} onClick={onAcceptSuggestion}>插入 · Tab</button>
          <button type="button" className="action-btn small subtle" onClick={onDismissSuggestion}>忽略</button>
        </div>
      )}

      <BubbleMenu
        editor={editor}
        options={{ placement: 'top', offset: 8 }}
        shouldShow={({ from, to, state }) => from !== to && state.doc.textBetween(from, to, ' ').trim().length > 0}
      >
        <div className="bubble-menu" role="toolbar" aria-label="划词操作">
          <button type="button" onMouseDown={keepSelection} disabled={busy} onClick={() => onAsk(selection())}>
            问AI
          </button>
          <button type="button" onMouseDown={keepSelection} disabled={busy} onClick={() => onPolish(selection(), range())}>
            润色
          </button>
          <button type="button" onMouseDown={keepSelection} disabled={busy} onClick={() => onContinue(contextThroughSelection(), contextAfter(), range())}>
            续写
          </button>
          <span className="bubble-sep" />
          <button type="button" onMouseDown={keepSelection} disabled={busy} onClick={() => onVerifySelection(selection())}>
            核验
          </button>
          <button type="button" onMouseDown={keepSelection} disabled={busy} onClick={() => onRecall(selection())}>
            召回
          </button>
          <span className="bubble-sep" />
          <button
            type="button"
            onMouseDown={keepSelection}
            onClick={() => {
              const linkAttrs = editor.getAttributes('link');
              setLinkRange({ from: editor.state.selection.from, to: editor.state.selection.to });
              setLinkUrl(typeof linkAttrs.href === 'string' ? linkAttrs.href : '');
              setLinkText(selection());
              setRichMenu('link');
            }}
          >
            链接
          </button>
        </div>
      </BubbleMenu>

      {richMenu === 'link' && (
        <div className="rich-popover" role="dialog" aria-label="超链接设置">
          <div className="mention-head">
            <span className="eyebrow">LINK · 插入或编辑超链接</span>
            <button type="button" className="popover-close" onClick={() => setRichMenu(null)} aria-label="关闭">×</button>
          </div>
          <label className="field">
            <span>显示文字</span>
            <input
              value={linkText}
              onChange={(event) => setLinkText(event.target.value)}
              placeholder="选中文字后自动填入"
            />
          </label>
          <label className="field">
            <span>链接地址</span>
            <input
              value={linkUrl}
              onChange={(event) => setLinkUrl(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') { event.preventDefault(); applyLink(); }
              }}
              placeholder="https://example.com"
            />
          </label>
          <div className="popover-actions">
            <button type="button" className="action-btn small" disabled={!normalizeLinkUrl(linkUrl)} onClick={applyLink}>应用</button>
            <button
              type="button"
              className="action-btn small subtle"
              disabled={!editor.isActive('link')}
              onClick={() => {
                editor.chain().focus().setTextSelection(linkRange).unsetLink().run();
                setRichMenu(null);
              }}
            >
              移除链接
            </button>
          </div>
        </div>
      )}

      {richMenu === 'table' && (
        <div className="rich-popover" role="dialog" aria-label="插入表格">
          <div className="mention-head">
            <span className="eyebrow">TABLE · 插入表格</span>
            <button type="button" className="popover-close" onClick={() => setRichMenu(null)} aria-label="关闭">×</button>
          </div>
          <div className="table-fields">
            <label className="field"><span>行数</span>
              <input type="number" min={1} max={30} value={tableRows}
                onChange={(event) => setTableRows(Math.max(1, Math.min(30, Number(event.target.value) || 1)))} />
            </label>
            <label className="field"><span>列数</span>
              <input type="number" min={1} max={12} value={tableCols}
                onChange={(event) => setTableCols(Math.max(1, Math.min(12, Number(event.target.value) || 1)))} />
            </label>
          </div>
          <label className="check-line">
            <input type="checkbox" checked={tableHeader} onChange={(event) => setTableHeader(event.target.checked)} />
            首行作为表头
          </label>
          <div className="popover-actions">
            <button type="button" className="action-btn small" onClick={() => {
              editor.chain().focus().insertTable({ rows: tableRows, cols: tableCols, withHeaderRow: tableHeader }).run();
              setRichMenu(null);
            }}>插入</button>
          </div>
        </div>
      )}

      <EditorContent editor={editor} className="editor-content" />
      <div className="editor-footer">
        <span>{editor.getText().length} 字符</span>
        <span>输入 @ 插入参考文献 · 点击段首标记看核验对照 · 点击文中引用标记跳回原文 · 修改自动保存</span>
      </div>
    </section>
  );
}
