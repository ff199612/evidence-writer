import { useEffect, useRef, useState } from 'react';
import { api, post, type Draft } from './api';

interface PlannedFile {
  path: string;
  name: string;
  type: 'pdf' | 'docx' | 'text' | 'unsupported' | 'missing';
  size: number;
  reason?: string;
}

interface JobItem {
  path: string;
  title: string;
  status: 'ok' | 'error' | 'skipped';
  error?: string;
  draftId?: number;
  documentId?: number;
  chunks?: number;
}

interface ImportJobView {
  id: string;
  mode: 'evidence' | 'draft';
  status: 'running' | 'done' | 'failed';
  total: number;
  done: number;
  current: string;
  items: JobItem[];
  createdAt: string;
  finishedAt?: string;
}

type Mode = 'evidence' | 'draft';

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const typeLabel: Record<PlannedFile['type'], string> = {
  pdf: 'PDF', docx: 'DOCX', text: '文本', unsupported: '不支持', missing: '不存在',
};

export default function ImportPanel({
  libraries, activeLibraryId, lockedLibraryId, initialMode, onOpenDraft, onImported, onClose,
}: {
  libraries: Array<{ id: number; name: string }>;
  activeLibraryId: number | null;
  lockedLibraryId?: number | null;
  initialMode?: Mode;
  onOpenDraft: (draft: Draft) => void;
  onImported: () => void;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<Mode>(initialMode ?? 'draft');
  const [libraryId, setLibraryId] = useState<number | ''>(lockedLibraryId ?? activeLibraryId ?? libraries[0]?.id ?? '');
  const [pathsText, setPathsText] = useState('');
  const [recursive, setRecursive] = useState(true);
  const [alsoImport, setAlsoImport] = useState(false);
  const [indexOnly, setIndexOnly] = useState(false);
  const [planned, setPlanned] = useState<PlannedFile[] | null>(null);
  const [job, setJob] = useState<ImportJobView | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [message, setMessage] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const dirRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // Chrome/Edge expose directory picking through a non-standard attribute.
    dirRef.current?.setAttribute('webkitdirectory', '');
  }, []);

  useEffect(() => {
    if (job?.status !== 'running') return;
    const timer = window.setInterval(() => {
      api<{ job: ImportJobView }>(`/api/import/jobs/${job.id}`)
        .then((result) => {
          setJob(result.job);
          if (result.job.status !== 'running') onImported();
        })
        .catch((error) => setMessage(String(error)));
    }, 600);
    return () => window.clearInterval(timer);
  }, [job?.id, job?.status, onImported]);

  const paths = () => pathsText.split(/[\r\n,，]+/).map((item) => item.trim()).filter(Boolean);

  const uploadFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    setUploading(true);
    setMessage(`正在上传 ${list.length} 个文件…`);
    try {
      const encoded = await Promise.all(list.map((file) => new Promise<{ name: string; dataBase64: string }>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({
          name: file.name,
          dataBase64: String(reader.result ?? '').split(',')[1] ?? '',
        });
        reader.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
        reader.readAsDataURL(file);
      })));
      const result = await post<{ paths: string[]; directory: string }>('/api/import/upload', { files: encoded });
      setPathsText((current) => [current.trim(), ...result.paths].filter(Boolean).join('\n'));
      setPlanned(null);
      setMessage(`已上传 ${result.paths.length} 个文件（副本保存在 ${result.directory}），可扫描后导入`);
    } catch (error) {
      setMessage(String(error));
    } finally {
      setUploading(false);
    }
  };

  const scan = async () => {
    const list = paths();
    if (list.length === 0) { setMessage('请先选择文件、目录或输入路径'); return; }
    setBusy(true);
    try {
      const result = await post<{ files: PlannedFile[]; supported: number }>('/api/import/scan', {
        paths: list, recursive,
      });
      setPlanned(result.files);
      setMessage(result.supported
        ? `扫描到 ${result.files.length} 项，其中 ${result.supported} 项可导入`
        : '没有可导入的文件（支持 PDF / DOCX / MD / TXT）');
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    const list = paths();
    if (list.length === 0) { setMessage('请先选择文件、目录或输入路径'); return; }
    if ((mode === 'evidence' || alsoImport) && !libraryId) {
      setMessage('请先选择证据库');
      return;
    }
    setBusy(true);
    try {
      const result = await post<{ jobId: string; total: number }>('/api/import/batch', {
        paths: list, mode, libraryId: libraryId || undefined, recursive, alsoImport, indexOnly,
      });
      setJob({
        id: result.jobId, mode, status: 'running', total: result.total, done: 0,
        current: '', items: [], createdAt: new Date().toISOString(),
      });
      setMessage(`后台导入已启动，共 ${result.total} 项`);
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  const openDraft = async (draftId: number) => {
    try {
      const result = await api<{ draft: Draft }>(`/api/drafts/${draftId}`);
      onOpenDraft(result.draft);
      onClose();
    } catch (error) {
      setMessage(String(error));
    }
  };

  const percent = job?.total ? Math.round((job.done / job.total) * 100) : 0;

  return (
    <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="modal import-modal" role="dialog" aria-label="批量导入">
        <div className="modal-head">
          <div>
            <span className="eyebrow">BATCH IMPORT</span>
            <h2>批量导入文献 / 稿件</h2>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">×</button>
        </div>

        <div className="import-mode-row">
          <button
            type="button"
            className={`mode-tab ${mode === 'draft' ? 'active' : ''}`}
            onClick={() => setMode('draft')}
          >
            既有稿件 → 继续写
            <small>正文转为草稿，自动剥离参考文献</small>
          </button>
          <button
            type="button"
            className={`mode-tab ${mode === 'evidence' ? 'active' : ''}`}
            onClick={() => setMode('evidence')}
          >
            批量文献 → 证据库
            <small>逐件索引，保留页码与字符偏移</small>
          </button>
        </div>

        <div className="import-source">
          <div
            className={`drop-zone ${dragging ? 'dragging' : ''}`}
            onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              void uploadFiles(event.dataTransfer.files);
            }}
          >
            <strong>{uploading ? '上传中…' : '拖入 PDF / DOCX / MD / TXT 文件'}</strong>
            <span>或点击下方按钮选择文件 / 整个文件夹（自动递归）</span>
            <div className="drop-actions">
              <button type="button" className="action-btn small subtle" onClick={() => fileRef.current?.click()} disabled={uploading}>选择文件</button>
              <button type="button" className="action-btn small subtle" onClick={() => dirRef.current?.click()} disabled={uploading}>选择文件夹</button>
            </div>
            <input
              ref={fileRef} type="file" multiple hidden
              onChange={(event) => { if (event.target.files) void uploadFiles(event.target.files); event.target.value = ''; }}
            />
            <input
              ref={dirRef} type="file" multiple hidden
              onChange={(event) => { if (event.target.files) void uploadFiles(event.target.files); event.target.value = ''; }}
            />
          </div>

          <label className="import-field">
            <span>本机路径（每行一个，可填目录；可直接粘贴服务端路径）</span>
            <textarea
              value={pathsText}
              onChange={(event) => { setPathsText(event.target.value); setPlanned(null); }}
              placeholder={'C:\\research\\paper.docx\nD:\\docs\\papers'}
              rows={3}
            />
          </label>

          <div className="import-options">
            <label><input type="checkbox" checked={recursive} onChange={(e) => setRecursive(e.target.checked)} /> 递归子目录</label>
            {(mode === 'evidence' || alsoImport) && (
              <label className="library-select">
                证据库
                <select value={libraryId} onChange={(e) => setLibraryId(Number(e.target.value) || '')} disabled={Boolean(lockedLibraryId)}>
                  {libraries.map((lib) => <option key={lib.id} value={lib.id}>{lib.name}</option>)}
                </select>
              </label>
            )}
            {mode === 'draft' && (
              <label><input type="checkbox" checked={alsoImport} onChange={(e) => setAlsoImport(e.target.checked)} /> 同时把参考文献导入证据库</label>
            )}
            <label title="长文档仅建立证据索引，不载入编辑器正文">
              <input type="checkbox" checked={indexOnly} onChange={(e) => setIndexOnly(e.target.checked)} /> 只索引不载入正文
            </label>
          </div>

          <div className="import-actions">
            <button type="button" className="action-btn small subtle" onClick={() => void scan()} disabled={busy || uploading}>扫描文件</button>
            <button type="button" className="action-btn small" onClick={() => void start()} disabled={busy || uploading || paths().length === 0}>开始导入</button>
          </div>
          {message && <p className="import-message">{message}</p>}
        </div>

        {planned && (
          <div className="plan-list">
            {planned.map((file) => (
              <div key={file.path} className={`plan-row ${file.type === 'pdf' || file.type === 'docx' || file.type === 'text' ? '' : 'muted'}`}>
                <span className="plan-type">{typeLabel[file.type]}</span>
                <span className="plan-name" title={file.path}>{file.name}</span>
                <span className="plan-size">{file.reason ?? sizeLabel(file.size)}</span>
              </div>
            ))}
          </div>
        )}

        {job && (
          <div className="job-block">
            <div className="job-head">
              <strong>{job.mode === 'draft' ? '稿件解析' : '文献索引'}</strong>
              <span className="mono small">{job.done}/{job.total} · {job.status === 'running' ? `处理中 ${job.current}` : '已完成'}</span>
            </div>
            <div className="progress-track"><div className="progress-fill" style={{ width: `${percent}%` }} /></div>
            <div className="job-items">
              {job.items.map((item) => (
                <div key={`${item.path}-${item.title}`} className={`job-item ${item.status}`}>
                  <span className="job-icon">{item.status === 'ok' ? '✓' : item.status === 'error' ? '×' : '—'}</span>
                  <span className="job-title">{item.title}</span>
                  <span className="job-detail">
                    {item.error ?? (item.draftId ? `草稿 #${item.draftId}` : '')}
                    {item.chunks ? ` · ${item.chunks} 块` : ''}
                  </span>
                  {mode === 'draft' && item.status === 'ok' && item.draftId && (
                    <button type="button" className="text-link" onClick={() => void openDraft(item.draftId!)}>打开继续写</button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        <p className="import-footnote">
          本地解析，不调用模型；扫描版 PDF 需要文字层（OCR 后即可导入）。隐藏文件与 Office 临时文件（~$）自动跳过。
        </p>
      </div>
    </div>
  );
}
