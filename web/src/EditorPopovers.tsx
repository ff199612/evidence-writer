import type { Editor } from '@tiptap/react';
import {
  acceptAllRevisions, acceptRevision, rejectAllRevisions, rejectRevision,
  setRevisionAuthor, type Revision,
} from './revisions';

/**
 * Find/replace and track-changes popovers.
 *
 * Extracted from Editor.tsx: both are self-contained dialogs that only need
 * plain props, so the editor component can stay about editing rather than
 * markup for panels that appear a few times a session.
 */

export function FindReplacePopover({
  findText, replaceText, matchCount, findIndex,
  onFind, onPrev, onNext, onReplaceText, onReplace, onReplaceAll, onClose,
}: {
  findText: string;
  replaceText: string;
  matchCount: number;
  findIndex: number;
  onFind: (text: string) => void;
  onPrev: () => void;
  onNext: () => void;
  onReplaceText: (text: string) => void;
  onReplace: () => void;
  onReplaceAll: () => void;
  onClose: () => void;
}) {
  return (
    <div className="rich-popover find-popover" role="dialog" aria-label="查找与替换">
      <div className="mention-head">
        <span className="eyebrow">FIND &amp; REPLACE</span>
        <button type="button" className="popover-close" onClick={onClose} aria-label="关闭">×</button>
      </div>
      <label className="field"><span>查找</span>
        <input value={findText} onChange={(event) => onFind(event.target.value)} placeholder="输入要查找的文字" />
      </label>
      <div className="find-nav">
        <span>{findText ? `${matchCount ? findIndex + 1 : 0} / ${matchCount}` : '—'}</span>
        <button type="button" onClick={onPrev} disabled={!matchCount}>上一个</button>
        <button type="button" onClick={onNext} disabled={!matchCount}>下一个</button>
      </div>
      <label className="field"><span>替换为</span>
        <input value={replaceText} onChange={(event) => onReplaceText(event.target.value)} placeholder="留空则删除" />
      </label>
      <div className="popover-actions">
        <button type="button" className="action-btn small" disabled={!matchCount} onClick={onReplace}>替换</button>
        <button type="button" className="action-btn small subtle" disabled={!matchCount} onClick={onReplaceAll}>全部替换</button>
      </div>
    </div>
  );
}

export function RevisionPopover({
  editor, revisions, author, onAuthor, onRefresh, onClose,
}: {
  editor: Editor;
  revisions: Revision[];
  author: string;
  onAuthor: (value: string) => void;
  /** Called after every accept/reject so the caller can re-collect revisions. */
  onRefresh: () => void;
  onClose: () => void;
}) {
  const locate = (revision: Revision) => {
    editor.chain().focus().setTextSelection({ from: revision.from, to: revision.to }).scrollIntoView().run();
  };

  return (
    <div className="rich-popover revision-popover" role="dialog" aria-label="修订列表">
      <div className="mention-head">
        <span className="eyebrow">TRACK CHANGES · {revisions.length} 处修订</span>
        <button type="button" className="popover-close" onClick={onClose} aria-label="关闭">×</button>
      </div>
      <div className="revision-author">
        <label>署名</label>
        <input value={author} onChange={(event) => {
          onAuthor(event.target.value);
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
              <button type="button" onClick={() => { acceptRevision(editor, revision); onRefresh(); }}>接受</button>
              <button type="button" onClick={() => { rejectRevision(editor, revision); onRefresh(); }}>拒绝</button>
              <button type="button" onClick={() => locate(revision)}>定位</button>
            </div>
          </div>
        ))}
      </div>
      {revisions.length > 0 && (
        <div className="popover-actions">
          <button type="button" className="action-btn small" onClick={() => { acceptAllRevisions(editor); onRefresh(); }}>全部接受</button>
          <button type="button" className="action-btn small subtle" onClick={() => { rejectAllRevisions(editor); onRefresh(); }}>全部拒绝</button>
        </div>
      )}
    </div>
  );
}
