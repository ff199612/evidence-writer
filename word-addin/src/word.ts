import type { Verdict } from './types';

export const COMMENT_TAG = '[Evidence Writer]';

export interface MarkupRecord {
  bookmark: string;
}

export interface SelectionContext {
  selection: string;
  before: string;
  after: string;
}

export type WriteMode = 'replace' | 'insert_after' | 'insert_before' | 'append';

let sequence = 0;

export async function ensureWord(): Promise<void> {
  const info = await Office.onReady();
  if (info.host !== Office.HostType.Word) {
    throw new Error('请在桌面版 Word 中打开此插件');
  }
}

export async function getSelectionText(): Promise<string> {
  return Word.run(async (context) => {
    const range = context.document.getSelection();
    range.load('text');
    await context.sync();
    return (range.text || '').trim();
  });
}

/** Read the selection plus surrounding read-only context, for co-writing. */
export async function getSelectionContext(chars = 3000): Promise<SelectionContext> {
  return Word.run(async (context) => {
    const selection = context.document.getSelection();
    selection.load('text');
    let before = '';
    let after = '';
    const selected = (selection.text || '').trim();
    try {
      // 'Whole' is the selection's containing paragraph. Splitting it around the
      // selection gives read-only context without pulling in the entire document.
      const paragraph = selection.getRange('Whole');
      paragraph.load('text');
      await context.sync();
      const whole = paragraph.text || '';
      const at = whole.indexOf(selected) >= 0
        ? whole.indexOf(selected)
        : whole.indexOf((selection.text || '').trim());
      if (at >= 0) {
        before = whole.slice(Math.max(0, at - chars), at);
        after = whole.slice(at + selected.length, at + selected.length + chars);
      }
    } catch {
      // Paragraph context is optional; co-writing still works without it.
      await context.sync();
    }
    return { selection: selected, before, after };
  });
}

function insertLocation(mode: WriteMode): Word.InsertLocation {
  if (mode === 'insert_after') return Word.InsertLocation.after;
  if (mode === 'insert_before') return Word.InsertLocation.before;
  return Word.InsertLocation.replace;
}

/** Apply generated text to Word. Only `replace` touches the selected region. */
export async function applyWrite(text: string, mode: WriteMode): Promise<void> {
  await Word.run(async (context) => {
    if (mode === 'append') {
      context.document.body.insertText(text, Word.InsertLocation.end);
    } else {
      const selection = context.document.getSelection();
      selection.insertText(text, insertLocation(mode));
    }
    await context.sync();
  });
}

export async function replaceSelection(text: string): Promise<void> {
  await applyWrite(text, 'replace');
}

/**
 * Replace the selection but verify it has not moved since it was read.
 * Prevents a stale AI result from overwriting text the author just edited.
 */
export async function replaceSelectionIfUnchanged(
  text: string,
  expected: string,
): Promise<void> {
  const current = await getSelectionText();
  if (current.replace(/\s/g, '') !== expected.replace(/\s/g, '')) {
    throw new Error('选区已变化，请重新生成后再采纳');
  }
  await replaceSelection(text);
}

function highlightColor(verdict: Verdict): string {
  if (verdict === 'support') return '#C6EFCE';
  if (verdict === 'contradict') return '#FFC7CE';
  return '#FFEB9C';
}

export async function markSelection(verdict: Verdict, comment: string): Promise<MarkupRecord> {
  const bookmark = `EW_${Date.now().toString(36)}_${sequence++}`;
  await Word.run(async (context) => {
    const range = context.document.getSelection();
    range.insertBookmark(bookmark);
    (range.font as unknown as { highlightColor: string }).highlightColor = highlightColor(verdict);
    try {
      range.insertComment(`${COMMENT_TAG} ${comment}`);
    } catch {
      // Older Word versions may not expose the comments API.
    }
    await context.sync();
  });
  return { bookmark };
}

export async function clearMarks(records: MarkupRecord[]): Promise<void> {
  await Word.run(async (context) => {
    const names = new Set(records.map((record) => record.bookmark));
    try {
      const bookmarks = context.document.bookmarks;
      bookmarks.load('items/name');
      await context.sync();
      for (const bookmark of bookmarks.items) {
        if (!names.has(bookmark.name)) continue;
        (bookmark.range.font as unknown as { highlightColor: string }).highlightColor = 'auto';
        bookmark.delete();
      }
    } catch {
      // The bookmark was removed manually in Word.
    }
    try {
      const comments = context.document.comments;
      comments.load('items/content');
      await context.sync();
      for (const comment of comments.items) {
        if ((comment.content || '').startsWith(COMMENT_TAG)) comment.delete();
      }
    } catch {
      // Comments API unavailable: bookmarks are still cleared above.
    }
    await context.sync();
  });
}
