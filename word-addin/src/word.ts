import type { Verdict } from './types';

export const COMMENT_TAG = '[Evidence Writer]';

export interface MarkupRecord {
  bookmark: string;
}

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

export async function replaceSelection(text: string): Promise<void> {
  await Word.run(async (context) => {
    const selection = context.document.getSelection();
    selection.insertText(text, Word.InsertLocation.replace);
    await context.sync();
  });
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
