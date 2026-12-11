import type { Verdict } from './types';

export const COMMENT_TAG = '[Evidence Writer]';

/**
 * The host editor. The task pane runs unchanged in two shells:
 *  - `word`  — a real Word host via Office.js (production target)
 *  - `plain` — a plain browser / dev sandbox with a contenteditable document
 * Keeping one implementation means the pane shipped to Word is exactly the
 * pane verified in the browser, so nothing regresses in the migration.
 */
export type HostKind = 'word' | 'plain' | 'none';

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
let host: HostKind = 'none';

/**
 * Snapshot hook wired by the app: every AI write is bracketed by a `pre-ai`
 * state and an `ai` state, so version history can attribute the change. Kept at
 * the host layer — not in App's many call sites — so no write path can forget it.
 * The hook receives the phase and must never throw into the write path.
 */
export type WriteSnapshotHook = (phase: 'pre-ai' | 'ai', reason: string) => Promise<void>;
let writeSnapshotHook: WriteSnapshotHook | null = null;

export function setWriteSnapshotHook(hook: WriteSnapshotHook | null): void {
  writeSnapshotHook = hook;
}

/** Snapshots are best-effort: cap their latency so a slow service cannot stall a write. */
const SNAPSHOT_TIMEOUT_MS = 2500;

async function signalWriteSnapshot(phase: 'pre-ai' | 'ai', reason: string): Promise<void> {
  if (!writeSnapshotHook) return;
  try {
    await Promise.race([
      writeSnapshotHook(phase, reason),
      new Promise<void>((resolve) => setTimeout(resolve, SNAPSHOT_TIMEOUT_MS)),
    ]);
  } catch { /* snapshots never block a write */ }
}

/** Query string flag used by the sandbox shell: `?shell=plain`. */
function prefersPlain(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('shell') === 'plain';
  } catch { return false; }
}

export function getHost(): HostKind {
  return host;
}

/**
 * Is an Office host runtime present at all?
 *
 * Deliberately does NOT require the `Word` global: that object is registered by
 * the host-specific script (word-win32-16.01.js), which Office.js loads *after*
 * our bundle starts running. Requiring it here classified a perfectly live Word
 * host as "no host", which disabled every panel in the pane.
 */
function officeAvailable(): boolean {
  return typeof Office !== 'undefined'
    && typeof Office.onReady === 'function';
}

/**
 * Office.onReady can hang forever in an embedded WebView that never finishes
 * bootstrapping Office.js (older Word builds, or a pane whose host frame failed
 * to attach). An unbounded await there leaves the whole pane stuck on a blank
 * shell, so the wait is bounded.
 */
const READY_TIMEOUT_MS = 6000;

function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/**
 * A leaner runtime check that does not depend on the promise-based handshake.
 *
 * Some Word builds inject the document context without ever settling
 * `Office.onReady`. Treating that as "no host" would hide a perfectly usable
 * pane, so the context object itself is the fallback signal.
 */
function hostObjectAvailable(): boolean {
  try {
    return typeof Office !== 'undefined'
      && Boolean(Office.context)
      && Boolean(Office.context.document);
  } catch { return false; }
}

export async function ensureWord(): Promise<HostKind> {
  if (prefersPlain()) {
    host = 'plain';
    bindPlainSelection();
    return host;
  }
  if (!officeAvailable()) {
    host = 'none';
    throw new Error('未检测到 Word 宿主：请从 Word 的「Evidence Writer → 证据核验」打开，或在网址后加 ?shell=plain 使用浏览器沙箱');
  }

  try {
    const info = await withTimeout(
      Office.onReady(),
      READY_TIMEOUT_MS,
      'Office.onReady 超时',
    );
    // `info.host` is typed as HostType but some builds hand back the plain string,
    // so compare the text form rather than relying on identity.
    const hostName = String(info?.host ?? '');
    if (hostName === String(Office.HostType?.Word ?? 'Word')) {
      host = 'word';
      return host;
    }
    // Resolved, but not for Word. If the document context is nevertheless present
    // (some builds report an empty/unknown host name), keep the pane usable.
    if (hostObjectAvailable()) {
      host = 'word';
      return host;
    }
    host = 'none';
    throw new Error(`当前宿主不是 Word（onReady 返回 "${hostName || 'unknown'}"）`);
  } catch (error) {
    // The handshake never settled. If the host object is nevertheless present the
    // pane can still work, so prefer a usable pane over a strict handshake.
    if (hostObjectAvailable()) {
      host = 'word';
      return host;
    }
    host = 'none';
    throw new Error(
      `${(error as Error).message}，且未检测到 Word 文档上下文。`
      + '请确认在桌面版 Word 中通过「Evidence Writer → 证据核验」打开；'
      + '若仍失败，可先访问 /word-addin/taskpane.html?shell=plain 验证服务端是否正常。',
    );
  }
}

/* ------------------------------------------------------------------ */
/* Plain shell: a contenteditable document standing in for Word        */
/* ------------------------------------------------------------------ */

const PLAIN_ID = 'ew-plain-doc';
let plainBound = false;
const plainListeners = new Set<() => void>();

export function mountPlainDocument(container: HTMLElement, initialText: string): void {
  const existing = document.getElementById(PLAIN_ID);
  if (existing) return;
  const doc = document.createElement('div');
  doc.id = PLAIN_ID;
  doc.className = 'plain-doc-editor';
  doc.contentEditable = 'true';
  doc.spellcheck = false;
  doc.textContent = initialText;
  doc.addEventListener('keyup', notifyPlain);
  doc.addEventListener('mouseup', notifyPlain);
  doc.addEventListener('blur', notifyPlain);
  container.prepend(doc);
  notifyPlain();
}

function notifyPlain(): void {
  for (const listener of plainListeners) listener();
}

/**
 * Sandbox only: select a phrase in the stand-in document and notify the pane.
 *
 * Reviewing the card layout by hand means drag-selecting a sentence on every
 * reload, because the selection lives in the page and cannot be set from the
 * outside. This makes the same sentence reproducible from a console, which is
 * what makes a layout regression visible at all. Called from the browser
 * devtools against the plain shell; the Word host never reaches this code.
 */
export function selectPlainPhrase(needle: string): boolean {
  const doc = plainDoc();
  if (!doc) return false;
  const full = doc.textContent ?? '';
  const at = full.indexOf(needle);
  if (at < 0) return false;
  const walker = document.createTreeWalker(doc, NodeFilter.SHOW_TEXT);
  let consumed = 0;
  let startNode: Text | null = null;
  let startOffset = 0;
  let endNode: Text | null = null;
  let endOffset = 0;
  let node = walker.nextNode() as Text | null;
  while (node) {
    const len = node.data.length;
    if (!startNode && at < consumed + len) {
      startNode = node;
      startOffset = at - consumed;
    }
    if (startNode && at + needle.length <= consumed + len) {
      endNode = node;
      endOffset = at + needle.length - consumed;
      break;
    }
    consumed += len;
    node = walker.nextNode() as Text | null;
  }
  if (!startNode || !endNode) return false;
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const sel = window.getSelection();
  if (!sel) return false;
  sel.removeAllRanges();
  sel.addRange(range);
  lastPlainRange = range.cloneRange();
  notifyPlain();
  return true;
}

function bindPlainSelection(): void {
  if (plainBound) return;
  plainBound = true;
  document.addEventListener('selectionchange', () => {
    const doc = document.getElementById(PLAIN_ID);
    if (!doc) return;
    const active = document.activeElement;
    if (active === doc) notifyPlain();
  });
}

/** Subscribe to selection changes in the plain shell. Returns an unsubscribe. */
export function onPlainSelectionChange(listener: () => void): () => void {
  plainListeners.add(listener);
  return () => { plainListeners.delete(listener); };
}

function plainDoc(): HTMLElement | null {
  return document.getElementById(PLAIN_ID);
}

/**
 * The pane is a separate region of the page, so a real selection lives in the
 * document. But the sandbox buttons steal focus the moment they are pressed,
 * collapsing the selection first. Remembering the last range read out of the
 * document keeps write-back working after a button click.
 */
let lastPlainRange: Range | null = null;

function plainRange(): Range | null {
  const doc = plainDoc();
  if (!doc) return null;
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0) {
    const live = sel.getRangeAt(0);
    if (doc.contains(live.commonAncestorContainer) && !live.collapsed) {
      lastPlainRange = live.cloneRange();
      return live;
    }
  }
  if (lastPlainRange && doc.contains(lastPlainRange.commonAncestorContainer)) {
    return lastPlainRange;
  }
  return null;
}

function plainSelectionText(): string {
  const range = plainRange();
  if (!range) return '';
  return (range.toString() || '').trim();
}

/**
 * The sentence or paragraph the caret is sitting in, used when nothing is
 * selected.
 *
 * Reaching for the caret is the difference between "select a sentence and press
 * verify" working and the button appearing dead: a click that lands inside text
 * collapses the selection to a caret, and the author reasonably expects that to
 * be enough. Word reports a collapsed selection's text as '', so this is only
 * needed for the plain shell, where the DOM can be walked.
 */
export function caretParagraphText(): string {
  if (host !== 'plain') return '';
  const doc = plainDoc();
  const range = plainRange();
  if (!doc || !range) return '';
  if ((range.toString() || '').trim()) return '';   // a real selection wins
  let node: Node | null = range.startContainer;
  if (node && node.nodeType === Node.TEXT_NODE) node = node.parentNode;
  // Climb to the nearest block, then return its own text. Stopping at the
  // editable root would return the whole document.
  while (node && node !== doc) {
    const el = node as HTMLElement;
    if (el.nodeType === Node.ELEMENT_NODE && /^(P|DIV|LI|H[1-6]|BLOCKQUOTE)$/.test(el.tagName)) {
      const text = (el.textContent || '').trim();
      if (text) return text;
    }
    node = node.parentNode;
  }
  return '';
}

/* ------------------------------------------------------------------ */
/* Shared public API                                                   */
/* ------------------------------------------------------------------ */

export interface DocumentIdentity {
  /** Full path or URL of the open document; empty for an unsaved document. */
  path: string;
  /** File name without extension, used as the default project title. */
  title: string;
}

/**
 * Identify the open document so it can be bound to a project.
 *
 * Uses `getFilePropertiesAsync`, which returns an absolute path on the desktop
 * host (the plain `document.url` property is not in every @types/office-js
 * release). A never-saved document has no path, so callers must treat an empty
 * path as "cannot bind yet" rather than inventing one.
 */
export async function getDocumentIdentity(): Promise<DocumentIdentity> {
  if (host === 'plain') {
    const doc = plainDoc();
    const heading = (doc?.innerText ?? '').split('\n').map((line) => line.trim()).find(Boolean) ?? '';
    return { path: '', title: heading || '沙箱文档' };
  }
  const props = await withTimeout(
    new Promise<Office.FileProperties>((resolve, reject) => {
      Office.context.document.getFilePropertiesAsync((result) => {
        if (result.status === Office.AsyncResultStatus.Succeeded) resolve(result.value);
        else reject(new Error(result.error?.message || '无法读取文档属性'));
      });
    }),
    6000,
    '读取文档属性超时',
  );
  const raw = (props.url || '').trim();
  const path = raw.startsWith('file:///')
    ? decodeURIComponent(raw.slice('file:///'.length)).replace(/\//g, '\\')
    : raw;
  const base = path.split(/[\\/]/).filter(Boolean).pop() ?? '';
  const title = base.replace(/\.(docx?|docm|rtf|odt)$/i, '') || '未命名文档';
  return { path, title };
}

export async function getSelectionText(): Promise<string> {
  if (host === 'plain') return plainSelectionText();
  return Word.run(async (context) => {
    const range = context.document.getSelection();
    range.load('text');
    await context.sync();
    return (range.text || '').trim();
  });
}

/**
 * Read the whole document body.
 *
 * Used by full-document verification, which needs every paragraph at once. Word's
 * `body.text` returns paragraphs separated by `\r`, while the verifier splits on
 * blank lines, so the separator is normalised here instead of at the call site.
 * `\r` becomes a newline and runs of blank lines collapse to one blank line.
 */
export async function getDocumentText(): Promise<string> {
  const normalize = (raw: string): string =>
    raw
      .replace(/\r\n?/g, '\n')
      .replace(/\n{2,}/g, '\n\n')
      .trim();
  if (host === 'plain') {
    const doc = plainDoc();
    return normalize(doc?.innerText || '');
  }
  return Word.run(async (context) => {
    const body = context.document.body;
    body.load('text');
    await context.sync();
    return normalize(body.text || '');
  });
}

/** Read the selection plus surrounding read-only context, for co-writing. */
export async function getSelectionContext(chars = 3000): Promise<SelectionContext> {
  if (host === 'plain') {
    const doc = plainDoc();
    const selected = plainSelectionText();
    if (!doc || !selected) return { selection: selected, before: '', after: '' };
    const whole = doc.innerText || '';
    const at = whole.indexOf(selected);
    if (at < 0) return { selection: selected, before: '', after: '' };
    return {
      selection: selected,
      before: whole.slice(Math.max(0, at - chars), at),
      after: whole.slice(at + selected.length, at + selected.length + chars),
    };
  }
  return Word.run(async (context) => {
    const selection = context.document.getSelection();
    selection.load('text');
    let before = '';
    let after = '';
    // `load` only queues the request; `selection.text` stays undefined until a sync
    // completes. Reading it here — before any sync — threw "属性 text 不可用，请先调用
    // load 方法，再调用 context.sync()", which aborted 人机双写 before it produced
    // anything. Both proxies are loaded and both are awaited, so the reads below see
    // real values.
    let selected = '';
    let whole = '';
    try {
      // 'Whole' is the selection's containing paragraph. Splitting it around the
      // selection gives read-only context without pulling in the entire document.
      const paragraph = selection.getRange('Whole');
      paragraph.load('text');
      await context.sync();
      selected = (selection.text || '').trim();
      whole = paragraph.text || '';
    } catch {
      // Paragraph context is optional; co-writing still works without it, but the
      // selection itself is not — retry that on its own so the pane has something.
      await context.sync().catch(() => undefined);
      selected = (selection.text || '').trim();
    }
    const at = selected ? whole.indexOf(selected) : -1;
    if (at >= 0) {
      before = whole.slice(Math.max(0, at - chars), at);
      after = whole.slice(at + selected.length, at + selected.length + chars);
    }
    return { selection: selected, before, after };
  });
}

/**
 * Run a manuscript write under Word's native Track Changes.
 *
 * AI edits must be visible and rejectable in the document itself — a card list
 * that claims "已采纳" while the body shows no revision is an illusion of
 * control. We remember the author's original mode, turn tracking on for the
 * write, and restore it afterwards: if they were not tracking, we do not leave
 * the document in a state they did not choose.
 *
 * Failures are deliberately swallowed. Track Changes is WordApi 1.4 and older
 * perpetual builds may not expose it; losing revision marks is bad, but losing
 * the author's actual edit because a tracking API was unavailable is worse.
 * The plain sandbox has no revisions and simply runs the write.
 */
async function withTrackedChanges<T>(write: () => Promise<T>): Promise<T> {
  if (host !== 'word') return write();
  let previous: Word.ChangeTrackingMode | 'Off' | 'TrackAll' | 'TrackMineOnly' | null = null;
  try {
    await Word.run(async (context) => {
      context.document.load('changeTrackingMode');
      await context.sync();
      previous = context.document.changeTrackingMode;
      if (previous !== 'TrackAll' && previous !== 'TrackMineOnly') {
        context.document.changeTrackingMode = 'TrackAll';
        await context.sync();
      }
    });
  } catch {
    previous = null;
  }
  try {
    return await write();
  } finally {
    if (previous && previous !== 'TrackAll' && previous !== 'TrackMineOnly') {
      try {
        await Word.run(async (context) => {
          context.document.changeTrackingMode = previous as Word.ChangeTrackingMode;
          await context.sync();
        });
      } catch {
        // Restoration is best-effort; never mask the write's own result.
      }
    }
  }
}

function insertLocation(mode: WriteMode): Word.InsertLocation {
  if (mode === 'insert_after') return Word.InsertLocation.after;
  if (mode === 'insert_before') return Word.InsertLocation.before;
  return Word.InsertLocation.replace;
}

/** Apply generated text to the host document. Only `replace` touches the selection. */
export async function applyWrite(text: string, mode: WriteMode): Promise<void> {
  await signalWriteSnapshot('pre-ai', `写入(${mode})`);
  try {
    await applyWriteInner(text, mode);
  } finally {
    await signalWriteSnapshot('ai', `写入(${mode})`);
  }
}

async function applyWriteInner(text: string, mode: WriteMode): Promise<void> {
  if (host === 'plain') {
    const doc = plainDoc();
    if (!doc) throw new Error('未找到沙箱文档');
    const range = mode === 'append' ? null : plainRange();
    if (mode === 'append' || !range) {
      doc.appendChild(document.createTextNode(text));
      notifyPlain();
      return;
    }
    if (mode === 'insert_before') {
      const node = document.createTextNode(text);
      range.insertNode(node);
      range.setStartBefore(node);
    } else if (mode === 'insert_after') {
      const node = document.createTextNode(text);
      range.insertNode(node);
      range.setStartAfter(node);
    } else {
      range.deleteContents();
      const node = document.createTextNode(text);
      range.insertNode(node);
      range.setStartAfter(node);
    }
    notifyPlain();
    return;
  }
  await withTrackedChanges(() => Word.run(async (context) => {
    if (mode === 'append') {
      context.document.body.insertText(text, Word.InsertLocation.end);
    } else {
      const selection = context.document.getSelection();
      selection.insertText(text, insertLocation(mode));
    }
    await context.sync();
  }));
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

/**
 * Replace one occurrence of `original` with `replacement` in the body.
 *
 * Proofreading points at a span inside a paragraph, not at the whole selection,
 * so the selection API cannot be used: replacing the selection would delete the
 * correct words around the typo. Word's `search` finds the span and the found
 * range is overwritten in place.
 *
 * Returns false when the span is not found exactly once — an ambiguous or
 * missing span must not be guessed at, since the wrong match silently edits the
 * wrong sentence.
 */
export async function replaceTextInDocument(original: string, replacement: string): Promise<boolean> {
  if (!original.trim()) return false;
  await signalWriteSnapshot('pre-ai', `替换("${original.slice(0, 12)}")`);
  const done = await replaceTextInDocumentInner(original, replacement);
  if (done) await signalWriteSnapshot('ai', `替换("${original.slice(0, 12)}")`);
  return done;
}

async function replaceTextInDocumentInner(original: string, replacement: string): Promise<boolean> {
  if (host === 'plain') {
    const doc = plainDoc();
    const range = plainRange();
    if (!doc || !range) return false;
    const full = doc.textContent ?? '';
    const at = full.indexOf(original);
    // A second occurrence means the anchor is ambiguous; refuse rather than
    // edit the first one and hope.
    if (at < 0 || full.indexOf(original, at + 1) >= 0) return false;
    // Walk to the text node holding the span, then rewrite just that node's text.
    let consumed = 0;
    const walker = document.createTreeWalker(doc, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode() as Text | null;
    while (node) {
      const len = node.data.length;
      if (consumed + len > at) {
        const start = at - consumed;
        if (start + original.length > len) return false;   // span crosses nodes
        node.data = node.data.slice(0, start) + replacement + node.data.slice(start + original.length);
        return true;
      }
      consumed += len;
      node = walker.nextNode() as Text | null;
    }
    return false;
  }
  return withTrackedChanges(() => Word.run(async (context) => {
    const body = context.document.body;
    const found = body.search(original, { matchCase: true, matchWholeWord: false });
    found.load('items/length');
    await context.sync();
    if (found.items.length !== 1) return false;
    found.items[0].insertText(replacement, Word.InsertLocation.replace);
    await context.sync();
    return true;
  }));
}

function highlightColor(verdict: Verdict): string {
  if (verdict === 'support') return '#C6EFCE';
  if (verdict === 'contradict') return '#FFC7CE';
  return '#FFEB9C';
}

export async function markSelection(verdict: Verdict, comment: string): Promise<MarkupRecord> {
  const bookmark = `EW_${Date.now().toString(36)}_${sequence++}`;
  if (host === 'plain') {
    const range = plainRange();
    if (!range) throw new Error('请先选中要标记的文字');
    const span = document.createElement('span');
    span.dataset.ewBookmark = bookmark;
    span.title = `${COMMENT_TAG} ${comment}`;
    span.style.backgroundColor = highlightColor(verdict);
    span.appendChild(range.extractContents());
    range.insertNode(span);
    notifyPlain();
    return { bookmark };
  }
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
  if (host === 'plain') {
    const doc = plainDoc();
    if (!doc) return;
    for (const record of records) {
      const span = doc.querySelector(`[data-ew-bookmark="${record.bookmark}"]`);
      if (!span) continue;
      const parent = span.parentNode;
      while (span.firstChild) parent?.insertBefore(span.firstChild, span);
      parent?.removeChild(span);
    }
    notifyPlain();
    return;
  }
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
