import { useEffect, useMemo, useRef, useState } from 'react';
import 'katex/dist/katex.min.css';
import { useEditor, useEditorState, EditorContent } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import Underline from '@tiptap/extension-underline';
import Highlight from '@tiptap/extension-highlight';
import Link from '@tiptap/extension-link';
import { TableKit } from '@tiptap/extension-table';
import Mathematics from '@tiptap/extension-mathematics';
import Image from '@tiptap/extension-image';
import { TextStyle } from '@tiptap/extension-text-style';
import FontFamily from '@tiptap/extension-font-family';
import Color from '@tiptap/extension-color';
import TextAlign from '@tiptap/extension-text-align';
import Superscript from '@tiptap/extension-superscript';
import Subscript from '@tiptap/extension-subscript';
import { FontSize, FindHighlight, findHighlightKey, findMatches, setFontSize, clearInlineFormat } from './editor-extensions';
import {
  TrackChanges, InsertionMark, DeletionMark, collectRevisions, setRevisionMode,
  acceptRevision, rejectRevision, acceptAllRevisions, rejectAllRevisions,
  setRevisionAuthor, getRevisionAuthor, applyCowriteRevision, countAiRevisions,
  type Revision,
} from './revisions';
import { api, post } from './api';
import type {
  BibliographyEntry, CardAdoptionRequest, EditorInsertion, EditorRange, Suggestion,
  TierKey, CowriteMode, CowriteResult, CowriteLogView,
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
  /** Human-AI co-writing: project scope and evidence tiers come from the app state. */
  draftId: number | null;
  tiers: TierKey[];
  onCowriteApplied: (result: CowriteResult) => void;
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
  cardAdoption, onCardAdopted, draftId, tiers, onCowriteApplied,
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
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [findIndex, setFindIndex] = useState(0);
  const [revisionsOpen, setRevisionsOpen] = useState(false);
  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [revisionOn, setRevisionOn] = useState(false);
  const [revisionAuthor, setRevisionAuthorState] = useState(() => getRevisionAuthor());
  const [ocrOpen, setOcrOpen] = useState(false);
  const [ocrSource, setOcrSource] = useState('');
  const [ocrBusy, setOcrBusy] = useState(false);
  const [ocrText, setOcrText] = useState('');
  const [ocrError, setOcrError] = useState('');
  const [ocrRect, setOcrRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [notice, setNotice] = useState('');
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  // Human-AI co-writing: the selection is captured once, but the text is re-read from the
  // live editor at submit time so edits the human makes in between are never overwritten.
  const [cowriteOpen, setCowriteOpen] = useState(false);
  const [cowriteInstruction, setCowriteInstruction] = useState('');
  const [cowriteMode, setCowriteMode] = useState<CowriteMode>('replace');
  const [cowriteRange, setCowriteRange] = useState<EditorRange>({ from: 0, to: 0 });
  const [cowriteSnapshot, setCowriteSnapshot] = useState('');
  const [cowriteBusy, setCowriteBusy] = useState(false);
  const [cowriteResultNote, setCowriteResultNote] = useState('');
  const [cowriteLogOpen, setCowriteLogOpen] = useState(false);
  const [cowriteLog, setCowriteLog] = useState<CowriteLogView[]>([]);
  const cowriteInputRef = useRef<HTMLTextAreaElement | null>(null);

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
      StarterKit.configure({ heading: { levels: [1, 2, 3, 4] } }),
      Underline,
      Highlight,
      TextStyle,
      FontFamily.configure({ types: ['textStyle'] }),
      Color.configure({ types: ['textStyle'] }),
      FontSize,
      TextAlign.configure({ types: ['heading', 'paragraph'] }),
      Superscript,
      Subscript,
      Link.configure({
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        protocols: ['http', 'https', 'mailto'],
        HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: '_blank' },
      }),
      TableKit.configure({ table: { resizable: true, renderWrapper: true } }),
      Image.configure({ inline: false, allowBase64: true, HTMLAttributes: { class: 'draft-image' } }),
      Placeholder.configure({ placeholder: '在此撰写。输入 @ 插入参考文献，选中句子核验，或按 Tab 预览证据补全…' }),
      Mathematics.configure({ katexOptions: { throwOnError: false } }),
      InsertionMark,
      DeletionMark,
      TrackChanges,
      FindHighlight,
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
        const image = target?.closest?.('img.draft-image') as HTMLImageElement | null;
        if (image) {
          setOcrSource(image.src);
          setOcrText('');
          setOcrError('');
          setOcrRect(null);
          setOcrOpen(true);
          return true;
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
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
          setFindOpen(true);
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

  // Undo/redo availability must be read from a reactive editor-state selector.
  // Calling editor.can().undo() directly during render does not re-run when a
  // transaction changes the history, which left the buttons permanently disabled.
  const { canUndo, canRedo } = useEditorState({
    editor,
    selector: ({ editor: instance }) => ({
      canUndo: instance?.can().undo() ?? false,
      canRedo: instance?.can().redo() ?? false,
    }),
  }) ?? { canUndo: false, canRedo: false };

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

  const cowriteAt = (target: EditorRange) => {
    const size = editor.state.doc.content.size;
    const from = Math.max(0, Math.min(target.from, size));
    const to = Math.max(from, Math.min(target.to, size));
    return {
      from,
      to,
      text: editor.state.doc.textBetween(from, to, ' ').trim(),
      before: editor.state.doc.textBetween(0, from, '\n'),
      after: editor.state.doc.textBetween(to, size, '\n'),
    };
  };

  const openCowrite = (target?: EditorRange) => {
    const { from, to } = target ?? editor.state.selection;
    const hasSelection = to > from;
    const current = cowriteAt({ from, to });
    setCowriteRange({ from: current.from, to: current.to });
    setCowriteSnapshot(current.text);
    setCowriteMode(hasSelection ? 'replace' : 'append');
    setCowriteResultNote('');
    setCowriteInstruction('');
    setCowriteOpen(true);
    // Focus the instruction box as soon as the panel mounts, so typing right
    // after clicking "改写…" lands in the box instead of the manuscript.
    queueMicrotask(() => cowriteInputRef.current?.focus());
  };

  const refreshCowriteLog = async () => {
    try {
      const payload = await api<{ entries: CowriteLogView[] }>(
        `/api/cowrite/log${draftId ? `?draftId=${draftId}` : ''}`
      );
      setCowriteLog(payload.entries ?? []);
    } catch {
      setCowriteLog([]);
    }
  };

  const submitCowrite = async () => {
    const instruction = cowriteInstruction.trim();
    if (!instruction) {
      const tip = '请先写下让 AI 做的具体修改（或点上方快捷短语）';
      setCowriteResultNote(tip);
      setNotice(tip);
      cowriteInputRef.current?.focus();
      return;
    }
    setCowriteBusy(true);
    setCowriteResultNote('');
    try {
      // Re-read the live document: anything the human typed after opening the panel is visible here.
      let target = cowriteRange;
      let current = cowriteAt(target);
      if (cowriteMode === 'append') {
        // The caret may be anywhere (often position 0). Append must always target the document end.
        const size = editor.state.doc.content.size;
        current = {
          from: size,
          to: size,
          text: '',
          before: editor.state.doc.textBetween(0, size, '\n'),
          after: '',
        };
        target = { from: size, to: size };
      }
      if (cowriteSnapshot && current.text !== cowriteSnapshot && cowriteMode !== 'append') {
        const relocated = locateTextRange(editor, cowriteSnapshot);
        if (relocated) {
          target = relocated;
          current = cowriteAt(relocated);
          setCowriteRange(relocated);
          setNotice('选区已随手动修改重新定位，AI 按最新版本改写');
        }
      }
      if (cowriteMode === 'replace' && !current.text) {
        setNotice('选区已被手动清空，请重新选中后再改写');
        return;
      }
      const result = await post<CowriteResult>('/api/cowrite', {
        instruction,
        selection: current.text,
        contextBefore: current.before,
        contextAfter: current.after,
        mode: cowriteMode,
        draftId: draftId ?? undefined,
        tiers,
      });
      if (!result.ok || !result.text) {
        setNotice(result.error ?? 'AI 改写未成功，正文未改动');
        return;
      }
      applyCowriteRevision(editor, {
        from: current.from,
        to: current.to,
        text: result.text,
        author: 'AI',
        mode: cowriteMode,
      });
      setCowriteResultNote(result.warning
        ? `${result.epistemicStatus === 'rejected' ? '已驳回' : '研究假设'} · ${result.warning}`
        : `可采信事实 · 已通过 ${result.evidenceCards?.length ?? 0} 条本地证据回验`);
      onCowriteApplied(result);
      setNotice('AI 改写已作为修订插入（署名 AI），可逐条接受或拒绝');
      void refreshCowriteLog();
      setCowriteInstruction('');
    } catch (error) {
      setNotice((error as Error).message);
    } finally {
      setCowriteBusy(false);
    }
  };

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

  const matches = useMemo(() => findMatches(editor, findText), [editor, findText, editor.state.doc]);

  const updateFind = (text: string) => {
    setFindText(text);
    setFindIndex(0);
    editor.view.dispatch(editor.state.tr.setMeta(findHighlightKey, { text }));
  };

  const gotoMatch = (index: number) => {
    if (matches.length === 0) return;
    const target = matches[((index % matches.length) + matches.length) % matches.length];
    setFindIndex(index);
    editor.chain().focus().setTextSelection({ from: target.from, to: target.to }).scrollIntoView().run();
  };

  const replaceCurrent = () => {
    if (matches.length === 0) return;
    const target = matches[findIndex % matches.length];
    editor.chain().focus().insertContentAt(target, replaceText).run();
    updateFind(findText);
  };

  const replaceAll = () => {
    if (matches.length === 0) return;
    const tr = editor.state.tr;
    for (const match of [...matches].reverse()) {
      tr.insertText(replaceText, match.from, match.to);
    }
    editor.view.dispatch(tr);
    updateFind('');
  };

  const refreshRevisions = () => setRevisions(collectRevisions(editor));

  const toggleRevisionMode = () => {
    const next = !revisionOn;
    setRevisionMode(editor, next);
    setRevisionOn(next);
    setNotice(`修订模式已${next ? '开启' : '关闭'}`);
  };

  const uploadImage = async (file: File) => {
    const body = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });
    const result = await post<{ url: string }>('/api/image/upload', { dataUrl: body, name: file.name });
    editor.chain().focus().setImage({ src: result.url, alt: file.name }).run();
    setNotice(`图片已插入：${file.name}`);
  };

  const runOcr = async (rect?: { x: number; y: number; w: number; h: number }) => {
    if (!ocrSource) return;
    setOcrBusy(true);
    setOcrError('');
    try {
      let scaledRect = rect;
      if (rect) {
        const element = document.querySelector('.ocr-image-wrap img') as HTMLImageElement | null;
        if (element?.naturalWidth && element.clientWidth) {
          const scaleX = element.naturalWidth / element.clientWidth;
          const scaleY = element.naturalHeight / element.clientHeight;
          scaledRect = {
            x: Math.round(rect.x * scaleX),
            y: Math.round(rect.y * scaleY),
            w: Math.round(rect.w * scaleX),
            h: Math.round(rect.h * scaleY),
          };
        }
      }
      const result = await post<{ text: string; confidence: number }>('/api/ocr', {
        image: ocrSource,
        rect: scaledRect ?? undefined,
      });
      setOcrText(result.text.trim());
      if (!result.text.trim()) setOcrError('未识别到文字，可尝试框选更清晰的区域');
    } catch (error) {
      setOcrError((error as Error).message);
    } finally {
      setOcrBusy(false);
    }
  };

  return (
    <section className="editor-shell" ref={shellRef}>
      <div className="toolbar">
        <div className="toolbar-row toolbar-format">
          <ToolButton label="↶ 撤销" title="撤销上一步编辑（Ctrl+Z）" disabled={!canUndo} onClick={run(() => editor.chain().focus().undo().run())} />
          <ToolButton label="↷ 重做" title="重做（Ctrl+Shift+Z）" disabled={!canRedo} onClick={run(() => editor.chain().focus().redo().run())} />
          <span className="tool-sep" />
          <select
            className="tool-select"
            title="字体"
            value={editor.getAttributes('textStyle').fontFamily ?? ''}
            onChange={(event) => {
              const value = event.target.value;
              editor.chain().focus().setFontFamily(value).run();
            }}
          >
            <option value="">默认字体</option>
            <option value="仿宋_GB2312">仿宋</option>
            <option value="宋体">宋体</option>
            <option value="黑体">黑体</option>
            <option value="楷体_GB2312">楷体</option>
            <option value="Times New Roman">Times New Roman</option>
          </select>
          <select
            className="tool-select tool-select-sm"
            title="字号"
            value={editor.getAttributes('textStyle').fontSize ?? ''}
            onChange={(event) => setFontSize(editor, event.target.value || null)}
          >
            <option value="">默认</option>
            <option value="12pt">小四</option>
            <option value="14pt">四号</option>
            <option value="16pt">三号</option>
            <option value="18pt">小三</option>
            <option value="22pt">二号</option>
          </select>
          <label className="tool-color" title="字体颜色">
            <span>A</span>
            <input
              type="color"
              value={editor.getAttributes('textStyle').color ?? '#000000'}
              onChange={(event) => editor.chain().focus().setColor(event.target.value).run()}
            />
          </label>
          <span className="tool-sep" />
          <ToolButton label="X²" title="上标" active={editor.isActive('superscript')} onClick={run(() => editor.chain().focus().toggleSuperscript().run())} />
          <ToolButton label="X₂" title="下标" active={editor.isActive('subscript')} onClick={run(() => editor.chain().focus().toggleSubscript().run())} />
          <ToolButton label="S̶" title="删除线" active={editor.isActive('strike')} onClick={run(() => editor.chain().focus().toggleStrike().run())} />
          <ToolButton label="清除格式" title="清除选中文字的所有格式" onClick={run(() => clearInlineFormat(editor))} />
          <span className="tool-sep" />
          <ToolButton label="⬅" title="左对齐" active={editor.isActive({ textAlign: 'left' })} onClick={run(() => editor.chain().focus().setTextAlign('left').run())} />
          <ToolButton label="↔" title="居中" active={editor.isActive({ textAlign: 'center' })} onClick={run(() => editor.chain().focus().setTextAlign('center').run())} />
          <ToolButton label="➡" title="右对齐" active={editor.isActive({ textAlign: 'right' })} onClick={run(() => editor.chain().focus().setTextAlign('right').run())} />
          <ToolButton label="≡" title="两端对齐" active={editor.isActive({ textAlign: 'justify' })} onClick={run(() => editor.chain().focus().setTextAlign('justify').run())} />
          <span className="tool-sep" />
          <ToolButton label="−" title="分割线" onClick={run(() => editor.chain().focus().setHorizontalRule().run())} />
          <ToolButton label="查找" title="查找与替换（Ctrl+F）" active={findOpen} onClick={() => setFindOpen(!findOpen)} />
          <ToolButton label="🖼 图片" title="插入图片并识别图中文字" onClick={() => imageInputRef.current?.click()} />
          <input
            ref={imageInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void uploadImage(file);
              event.target.value = '';
            }}
          />
        </div>
        <div className="toolbar-row toolbar-primary">
          <ToolButton label="H1" title="一级标题" active={editor.isActive('heading', { level: 1 })} onClick={run(() => editor.chain().focus().toggleHeading({ level: 1 }).run())} />
          <ToolButton label="H2" title="二级标题" active={editor.isActive('heading', { level: 2 })} onClick={run(() => editor.chain().focus().toggleHeading({ level: 2 }).run())} />
          <ToolButton label="H3" title="三级标题" active={editor.isActive('heading', { level: 3 })} onClick={run(() => editor.chain().focus().toggleHeading({ level: 3 }).run())} />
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
          <span className="tool-sep" />
          <ToolButton label={revisionOn ? '● 修订中' : '○ 修订'} title="开启后记录所有增删改，可逐条接受或拒绝" active={revisionOn} onClick={toggleRevisionMode} />
          <ToolButton label={`修订 ${revisions.length}`} title="查看修订列表" active={revisionsOpen} onClick={() => { setRevisionsOpen(!revisionsOpen); refreshRevisions(); }} />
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
        <div className="toolbar-row toolbar-cowrite">
          <span className="eyebrow">人机双写</span>
          <button
            type="button"
            className="action-btn small"
            disabled={busy || cowriteBusy}
            onClick={() => openCowrite()}
            title="选中文字后下达指令，AI 只改选区；未选中则追加到文末"
          >
            ✎ 框选改写 / 文末续写
          </button>
          <button
            type="button"
            className="action-btn small subtle"
            disabled={busy || cowriteBusy}
            onClick={() => { setCowriteLogOpen(!cowriteLogOpen); if (!cowriteLogOpen) void refreshCowriteLog(); }}
            title="查看每次 AI 改写的指令、证据与认知状态"
          >
            双写记录 · {countAiRevisions(editor)} 处 AI 修订
          </button>
          <span className="hint">手动输入零 Token；AI 改动一律署名 AI，可逐条接受或拒绝</span>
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
          <button
            type="button"
            onMouseDown={keepSelection}
            disabled={busy || cowriteBusy}
            onClick={() => openCowrite(range())}
            title="用人机双写下达自由指令，AI 只改选区"
          >
            改写…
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

      {findOpen && (
        <div className="rich-popover find-popover" role="dialog" aria-label="查找与替换">
          <div className="mention-head">
            <span className="eyebrow">FIND & REPLACE</span>
            <button type="button" className="popover-close" onClick={() => { setFindOpen(false); updateFind(''); }} aria-label="关闭">×</button>
          </div>
          <label className="field"><span>查找</span>
            <input value={findText} onChange={(event) => updateFind(event.target.value)} placeholder="输入要查找的文字" />
          </label>
          <div className="find-nav">
            <span>{findText ? `${matches.length ? findIndex + 1 : 0} / ${matches.length}` : '—'}</span>
            <button type="button" onClick={() => gotoMatch(findIndex - 1)} disabled={!matches.length}>上一个</button>
            <button type="button" onClick={() => gotoMatch(findIndex + 1)} disabled={!matches.length}>下一个</button>
          </div>
          <label className="field"><span>替换为</span>
            <input value={replaceText} onChange={(event) => setReplaceText(event.target.value)} placeholder="留空则删除" />
          </label>
          <div className="popover-actions">
            <button type="button" className="action-btn small" disabled={!matches.length} onClick={replaceCurrent}>替换</button>
            <button type="button" className="action-btn small subtle" disabled={!matches.length} onClick={replaceAll}>全部替换</button>
          </div>
        </div>
      )}

      {revisionsOpen && (
        <div className="rich-popover revision-popover" role="dialog" aria-label="修订列表">
          <div className="mention-head">
            <span className="eyebrow">TRACK CHANGES · {revisions.length} 处修订</span>
            <button type="button" className="popover-close" onClick={() => setRevisionsOpen(false)} aria-label="关闭">×</button>
          </div>
          <div className="revision-author">
            <label>署名</label>
            <input value={revisionAuthor} onChange={(event) => {
              setRevisionAuthorState(event.target.value);
              setRevisionAuthor(event.target.value);
            }} />
          </div>
          {revisions.length === 0 && <p className="muted">暂无修订。开启「修订」后再编辑即可记录。</p>}
          <div className="revision-list">
            {revisions.map((revision) => (
              <div key={revision.id} className={`revision-item revision-${revision.type}`}>
                <div className="revision-item-head">
                  <span className="pill">{revision.type === 'insertion' ? '新增' : '删除'}</span>
                  <span>{revision.author} · {new Date(revision.time).toLocaleString()}</span>
                </div>
                <div className="revision-item-text">{revision.text || '(空)'}</div>
                <div className="revision-item-actions">
                  <button type="button" onClick={() => { acceptRevision(editor, revision); refreshRevisions(); }}>接受</button>
                  <button type="button" onClick={() => { rejectRevision(editor, revision); refreshRevisions(); }}>拒绝</button>
                  <button type="button" onClick={() => {
                    editor.chain().focus().setTextSelection({ from: revision.from, to: revision.to }).scrollIntoView().run();
                  }}>定位</button>
                </div>
              </div>
            ))}
          </div>
          {revisions.length > 0 && (
            <div className="popover-actions">
              <button type="button" className="action-btn small" onClick={() => { acceptAllRevisions(editor); refreshRevisions(); }}>全部接受</button>
              <button type="button" className="action-btn small subtle" onClick={() => { rejectAllRevisions(editor); refreshRevisions(); }}>全部拒绝</button>
            </div>
          )}
        </div>
      )}

      {cowriteOpen && (
        <div className="cowrite-panel" role="dialog" aria-label="人机双写指令">
          <div className="mention-head">
            <span className="eyebrow">HUMAN × AI · 人机双写</span>
            <button type="button" className="popover-close" onClick={() => setCowriteOpen(false)} aria-label="关闭">×</button>
          </div>
          <p className="hint">① 在下方写指令（或点快捷短语）→ ② 点「让 AI 改」或按 Ctrl+Enter。AI 只改选区，选区外一律不动；手动修改被实时读取且不消耗 Token。</p>
          {cowriteSnapshot ? (
            <div className="cowrite-selection">
              <span className="pill">选区</span>
              <span>{cowriteSnapshot.length > 200 ? `${cowriteSnapshot.slice(0, 200)}…` : cowriteSnapshot}</span>
            </div>
          ) : (
            <div className="cowrite-selection muted"><span className="pill">未选中</span>AI 将追加到文末</div>
          )}
          <div className="cowrite-chips">
            {['压缩成一句', '补充证据支撑', '改成公文语体', '纠正错别字并统一术语'].map((chip) => (
              <button key={chip} type="button" onClick={() => { setCowriteInstruction(chip); cowriteInputRef.current?.focus(); }}>{chip}</button>
            ))}
          </div>
          <textarea
            ref={cowriteInputRef}
            value={cowriteInstruction}
            onChange={(event) => setCowriteInstruction(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                void submitCowrite();
              }
            }}
            rows={2}
            placeholder="例如：把这段压缩成一句，并保留可回验的出处"
          />
          <div className="popover-actions">
            <select
              className="tool-select"
              value={cowriteMode}
              onChange={(event) => setCowriteMode(event.target.value as CowriteMode)}
            >
              <option value="replace" disabled={!cowriteSnapshot}>替换选中文字</option>
              <option value="insert_after" disabled={!cowriteSnapshot}>插到选区之后</option>
              <option value="insert_before" disabled={!cowriteSnapshot}>插到选区之前</option>
              <option value="append">追加到文末</option>
            </select>
            <button
              type="button"
              className="action-btn small"
              disabled={cowriteBusy || busy}
              onClick={() => void submitCowrite()}
            >
              {cowriteBusy ? 'AI 改写中…' : '让 AI 改（Ctrl+Enter）'}
            </button>
            <button type="button" className="action-btn small subtle" onClick={() => setCowriteOpen(false)}>关闭</button>
          </div>
          {cowriteResultNote && <p className="cowrite-result">{cowriteResultNote}</p>}
          <p className="hint">AI 产出默认按「研究假设」处理；只有独立本地一手证据回验通过才可能标为可采信事实。</p>
        </div>
      )}

      {cowriteLogOpen && (
        <div className="rich-popover cowrite-log-popover" role="dialog" aria-label="人机双写记录">
          <div className="mention-head">
            <span className="eyebrow">COWRITING AUDIT · {cowriteLog.length} 条</span>
            <button type="button" className="popover-close" onClick={() => setCowriteLogOpen(false)} aria-label="关闭">×</button>
          </div>
          {cowriteLog.length === 0 && <p className="muted">暂无双写记录。选中文字点「改写…」即可开始。</p>}
          <div className="cowrite-log-list">
            {cowriteLog.map((entry) => (
              <div key={entry.id} className="cowrite-log-item">
                <div className="revision-item-head">
                  <span className="pill">{entry.mode}</span>
                  <span>{entry.evidence_count} 条证据 · {entry.epistemic_status}</span>
                </div>
                <div className="cowrite-log-instruction">指令：{entry.instruction}</div>
                <div className="cowrite-log-result">{entry.result.slice(0, 160)}</div>
                {entry.warning && <div className="cowrite-log-warning">{entry.warning}</div>}
              </div>
            ))}
          </div>
        </div>
      )}

      {ocrOpen && (
        <div className="modal-backdrop" onClick={() => setOcrOpen(false)}>
          <div className="ocr-modal" onClick={(event) => event.stopPropagation()}>
            <div className="mention-head">
              <span className="eyebrow">IMAGE OCR · 框选图中文字核查</span>
              <button type="button" className="popover-close" onClick={() => setOcrOpen(false)} aria-label="关闭">×</button>
            </div>
            <p className="hint">点击图片查看 · 拖拽框选需要核查的区域，或直接识别整张图片</p>
            <div
              className="ocr-image-wrap"
              onMouseDown={(event) => {
                const wrap = event.currentTarget;
                const rect = wrap.getBoundingClientRect();
                const x = event.clientX - rect.left;
                const y = event.clientY - rect.top;
                const start = { x, y };
                const move = (moveEvent: MouseEvent) => {
                  const cx = Math.max(0, Math.min(moveEvent.clientX - rect.left, rect.width));
                  const cy = Math.max(0, Math.min(moveEvent.clientY - rect.top, rect.height));
                  setOcrRect({
                    x: Math.min(start.x, cx),
                    y: Math.min(start.y, cy),
                    w: Math.abs(cx - start.x),
                    h: Math.abs(cy - start.y),
                  });
                };
                const up = () => {
                  window.removeEventListener('mousemove', move);
                  window.removeEventListener('mouseup', up);
                };
                window.addEventListener('mousemove', move);
                window.addEventListener('mouseup', up);
              }}
            >
              <img src={ocrSource} alt="待识别" draggable={false} />
              {ocrRect && ocrRect.w > 4 && ocrRect.h > 4 && (
                <div
                  className="ocr-rect"
                  style={{ left: ocrRect.x, top: ocrRect.y, width: ocrRect.w, height: ocrRect.h }}
                />
              )}
            </div>
            <div className="ocr-actions">
              <button type="button" className="action-btn small" disabled={ocrBusy} onClick={() => void runOcr(ocrRect ?? undefined)}>
                {ocrBusy ? '识别中…' : ocrRect ? '识别框选区域' : '识别整张图片'}
              </button>
              <button type="button" className="action-btn small subtle" disabled={!ocrRect} onClick={() => setOcrRect(null)}>清除框选</button>
            </div>
            {ocrError && <p className="notice err">{ocrError}</p>}
            {ocrText && (
              <div className="ocr-result">
                <label>识别文字</label>
                <textarea value={ocrText} onChange={(event) => setOcrText(event.target.value)} rows={3} />
                <div className="ocr-actions">
                  <button type="button" className="action-btn small" disabled={busy} onClick={() => {
                    onVerifySelection(ocrText);
                    setOcrOpen(false);
                  }}>核查这段文字</button>
                  <button type="button" className="action-btn small subtle" onClick={() => {
                    editor.chain().focus().insertContent(`<p>${escapeHtmlText(ocrText)}</p>`).run();
                    setOcrOpen(false);
                  }}>插入正文</button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <EditorContent editor={editor} className="editor-content" />
      <div className="editor-footer">
        <span>{editor.getText().length} 字符</span>
        <span>输入 @ 插入参考文献 · 点击段首标记看核验对照 · 点击文中引用标记跳回原文 · 修改自动保存</span>
      </div>
      {notice && <div className="editor-notice">{notice}</div>}
    </section>
  );
}
