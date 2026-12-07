import { Extension, Mark, mergeAttributes, type Editor } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state';

/**
 * Word-style track changes, implemented as two ProseMirror marks:
 *   insertion  -> text typed while revision mode is on (underlined green)
 *   deletion   -> text removed while revision mode is on (struck-through red)
 * Deleted text is NOT removed from the document; it is marked and only disappears
 * when the revision is accepted. The draft stays lossless and exportable.
 */

export interface Revision {
  id: string;
  type: 'insertion' | 'deletion';
  from: number;
  to: number;
  text: string;
  author: string;
  time: string;
  /** True when the revision was produced by an AI co-writing action. */
  ai?: boolean;
}

export const trackChangesKey = new PluginKey<boolean>('trackChangesEnabled');

function revisionAuthor(): string {
  return localStorage.getItem('evidence-writer:revision-author') || '我';
}

export function setRevisionAuthor(name: string): void {
  localStorage.setItem('evidence-writer:revision-author', name);
}

export function getRevisionAuthor(): string {
  return revisionAuthor();
}

function attrs(kind: 'insertion' | 'deletion') {
  return {
    'data-revision-id': `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    'data-author': revisionAuthor(),
    'data-time': new Date().toISOString(),
  };
}

function applyMark(tr: Transaction, from: number, to: number, kind: 'insertion' | 'deletion'): void {
  const type = tr.doc.type.schema.marks[kind];
  if (!type || from >= to) return;
  tr.addMark(from, to, type.create(attrs(kind)));
}

function markRange(editor: Editor, id: string, type: 'insertion' | 'deletion'): { from: number; to: number } | null {
  let from = -1;
  let to = -1;
  editor.state.doc.descendants((node, position) => {
    if (!node.isText) return;
    const hit = node.marks.some(
      (m) => m.type.name === type && String(m.attrs['data-revision-id']) === id
    );
    if (hit) {
      if (from < 0) from = position;
      to = position + node.nodeSize;
    }
  });
  return from < 0 ? null : { from, to };
}

export const InsertionMark = Mark.create({
  name: 'insertion',
  inclusive: true,
  addAttributes() {
    return {
      'data-revision-id': { default: null },
      'data-author': { default: '' },
      'data-time': { default: '' },
      'data-ai': { default: '' },
    };
  },
  parseHTML() { return [{ tag: 'ins[data-revision="insertion"]' }]; },
  renderHTML({ HTMLAttributes }) {
    return ['ins', mergeAttributes({ 'data-revision': 'insertion' }, HTMLAttributes), 0];
  },
});

export const DeletionMark = Mark.create({
  name: 'deletion',
  inclusive: false,
  addAttributes() {
    return {
      'data-revision-id': { default: null },
      'data-author': { default: '' },
      'data-time': { default: '' },
      'data-ai': { default: '' },
    };
  },
  parseHTML() { return [{ tag: 'del[data-revision="deletion"]' }]; },
  renderHTML({ HTMLAttributes }) {
    return ['del', mergeAttributes({ 'data-revision': 'deletion' }, HTMLAttributes), 0];
  },
});

/** The plugin intercepts typing/deleting/pasting while revision mode is on. */
export const TrackChanges = Extension.create({
  name: 'trackChanges',

  addProseMirrorPlugins() {
    const editor = this.editor;
    return [new Plugin<boolean>({
      key: trackChangesKey,
      state: {
        init: () => false,
        apply(tr, enabled) {
          const next = tr.getMeta(trackChangesKey) as boolean | undefined;
          return typeof next === 'boolean' ? next : enabled;
        },
      },
      props: {
        handleTextInput(view, from, to, text) {
          if (!trackChangesKey.getState(view.state)) return false;
          const tr = view.state.tr;
          if (to > from) applyMark(tr, from, to, 'deletion');
          const start = tr.mapping.map(from);
          tr.insertText(text, start);
          applyMark(tr, start, start + text.length, 'insertion');
          tr.setSelection(TextSelection.create(tr.doc, start + text.length));
          view.dispatch(tr);
          return true;
        },
        handleKeyDown(view, event) {
          if (!trackChangesKey.getState(view.state)) return false;
          if (event.key !== 'Backspace' && event.key !== 'Delete') return false;
          const { from, to, empty } = view.state.selection;
          let start = from;
          let end = to;
          if (empty) {
            if (event.key === 'Backspace') {
              start = Math.max(0, from - 1);
            } else {
              end = Math.min(view.state.doc.content.size, to + 1);
            }
          }
          if (start >= end) return true;
          const tr = view.state.tr;
          applyMark(tr, start, end, 'deletion');
          tr.setSelection(TextSelection.create(tr.doc, event.key === 'Backspace' ? start : end));
          view.dispatch(tr);
          return true;
        },
        handlePaste(view, _event, slice) {
          if (!trackChangesKey.getState(view.state)) return false;
          const text = slice.content.textBetween(0, slice.content.size, '\n');
          if (!text) return true;
          const { from, to } = view.state.selection;
          const tr = view.state.tr;
          if (to > from) applyMark(tr, from, to, 'deletion');
          const start = tr.mapping.map(from);
          tr.insertText(text, start);
          applyMark(tr, start, start + text.length, 'insertion');
          tr.setSelection(TextSelection.create(tr.doc, start + text.length));
          view.dispatch(tr);
          return true;
        },
      },
    })];
  },
});

export function setRevisionMode(editor: Editor, enabled: boolean): void {
  editor.view.dispatch(editor.state.tr.setMeta(trackChangesKey, enabled));
}

export type CowriteApplyMode = 'replace' | 'insert_after' | 'insert_before' | 'append';

export interface CowriteApply {
  from: number;
  to: number;
  text: string;
  author: string;
  mode: CowriteApplyMode;
}

/**
 * Apply an AI co-writing result inside the saved selection only. The old text is kept as a
 * deletion revision and the new text as an insertion revision, both explicitly attributed to
 * the author string (default "AI"). This works even when manual track-changes mode is off:
 * AI edits must always be visible and reversible.
 */
export function applyCowriteRevision(editor: Editor, edit: CowriteApply): void {
  const tr = editor.state.tr;
  const schema = tr.doc.type.schema;
  const insertionType = schema.marks.insertion;
  const deletionType = schema.marks.deletion;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const attrs = (kind: 'insertion' | 'deletion') => ({
    'data-revision-id': `${kind}-cowrite-${stamp}`,
    'data-author': edit.author || 'AI',
    'data-time': new Date().toISOString(),
    'data-ai': '1',
  });

  const from = Math.max(0, Math.min(edit.from, tr.doc.content.size));
  const to = Math.max(from, Math.min(edit.to, tr.doc.content.size));
  if (edit.mode === 'replace' && to > from && deletionType) {
    tr.addMark(from, to, deletionType.create(attrs('deletion')));
  }

  const insertAt = edit.mode === 'insert_before'
    ? from
    : edit.mode === 'replace'
      ? tr.mapping.map(to)
      : to;
  const blocks = edit.text.split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
  const nodes = blocks.map((block) => {
    const text = insertionType
      ? schema.text(block, [insertionType.create(attrs('insertion'))])
      : schema.text(block);
    return schema.nodes.paragraph.create(null, text);
  });
  if (nodes.length) tr.insert(Math.min(insertAt, tr.doc.content.size), nodes);
  editor.view.dispatch(tr);
}

/** Count AI-authored revision spans currently in the document. */
export function countAiRevisions(editor: Editor): number {
  let count = 0;
  editor.state.doc.descendants((node) => {
    if (!node.isText) return;
    if (node.marks.some((mark) =>
      (mark.type.name === 'insertion' || mark.type.name === 'deletion') &&
      String(mark.attrs['data-ai'] ?? '') === '1')) count += 1;
  });
  return count;
}

export function revisionMode(editor: Editor): boolean {
  return trackChangesKey.getState(editor.state) === true;
}

/** Collect all revision spans currently in the document. */
export function collectRevisions(editor: Editor): Revision[] {
  const result: Revision[] = [];
  editor.state.doc.descendants((node, position) => {
    if (!node.isText || !node.marks.length) return;
    for (const mark of node.marks) {
      if (mark.type.name !== 'insertion' && mark.type.name !== 'deletion') continue;
      result.push({
        id: String(mark.attrs['data-revision-id'] ?? `${mark.type.name}-${position}`),
        type: mark.type.name as 'insertion' | 'deletion',
        from: position,
        to: position + node.nodeSize,
        text: node.text ?? '',
        author: String(mark.attrs['data-author'] ?? ''),
        time: String(mark.attrs['data-time'] ?? ''),
        ai: String(mark.attrs['data-ai'] ?? '') === '1',
      });
    }
  });
  return result.sort((a, b) => a.from - b.from);
}

export function acceptRevision(editor: Editor, revision: Revision): void {
  const range = markRange(editor, revision.id, revision.type);
  if (!range) return;
  const tr = editor.state.tr;
  const type = tr.doc.type.schema.marks[revision.type];
  if (revision.type === 'insertion') tr.removeMark(range.from, range.to, type);
  else tr.delete(range.from, range.to);
  editor.view.dispatch(tr);
}

export function rejectRevision(editor: Editor, revision: Revision): void {
  const range = markRange(editor, revision.id, revision.type);
  if (!range) return;
  const tr = editor.state.tr;
  const type = tr.doc.type.schema.marks[revision.type];
  if (revision.type === 'insertion') tr.delete(range.from, range.to);
  else tr.removeMark(range.from, range.to, type);
  editor.view.dispatch(tr);
}

/**
 * Process from document end so earlier positions remain valid. Each revision is
 * dispatched separately, letting editor.state refresh between operations.
 */
export function acceptAllRevisions(editor: Editor): void {
  const revisions = collectRevisions(editor).sort((a, b) => b.from - a.from);
  for (const revision of revisions) {
    const range = markRange(editor, revision.id, revision.type);
    if (!range) continue;
    const tr = editor.state.tr;
    const type = tr.doc.type.schema.marks[revision.type];
    if (revision.type === 'insertion') tr.removeMark(range.from, range.to, type);
    else tr.delete(range.from, range.to);
    editor.view.dispatch(tr);
  }
}

export function rejectAllRevisions(editor: Editor): void {
  const revisions = collectRevisions(editor).sort((a, b) => b.from - a.from);
  for (const revision of revisions) {
    const range = markRange(editor, revision.id, revision.type);
    if (!range) continue;
    const tr = editor.state.tr;
    const type = tr.doc.type.schema.marks[revision.type];
    if (revision.type === 'insertion') tr.delete(range.from, range.to);
    else tr.removeMark(range.from, range.to, type);
    editor.view.dispatch(tr);
  }
}
