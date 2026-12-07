import { useMemo, useRef, useState } from 'react';
import { post, type ProjectView } from './api';

interface ProjectManagerProps {
  projects: ProjectView[];
  activeDraftId: number | null;
  onOpenProject: (id: number) => void | Promise<void>;
  onCreate: (title: string) => Promise<void>;
  onRename: (id: number, title: string) => Promise<void>;
  onDelete: (id: number) => Promise<void>;
  onAddReference: (libraryId: number) => void;
  onOpenEvidence: (libraryId: number) => void;
  onChanged: () => void | Promise<unknown>;
}

/** Six-stage workflow derived from local data; each step jumps to the relevant surface. */
function workflowSteps(
  project: ProjectView,
  openWriter: () => void,
  openEvidence: () => void,
  addReference: () => void,
): Array<{ key: string; label: string; done: boolean; hint: string; onClick: () => void }> {
  return [
    { key: 'topic', label: '选题', done: Boolean(project.title?.trim()), hint: project.title, onClick: openWriter },
    {
      key: 'retrieve', label: '检索', done: project.passageCount > 0,
      hint: `${project.passageCount} 个可回验片段`, onClick: addReference,
    },
    {
      key: 'claim', label: '论断', done: project.cardCount > 0,
      hint: `${project.cardCount} 张证据卡片`, onClick: openWriter,
    },
    {
      key: 'verify', label: '核验', done: project.verifiedCount > 0,
      hint: `${project.verifiedCount} 条可采信事实`, onClick: openWriter,
    },
    {
      key: 'write', label: '写作', done: project.contentLength >= 80,
      hint: `${project.contentLength} 字正文`, onClick: openWriter,
    },
    {
      key: 'export', label: '导出', done: Boolean(project.exportedAt),
      hint: project.exportedAt ? `导出于 ${whenLabel(project.exportedAt)}` : '尚未导出 DOCX', onClick: openWriter,
    },
  ];
}

function whenLabel(value: string): string {
  const time = new Date(value.replace(' ', 'T'));
  return Number.isNaN(time.getTime()) ? value : time.toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
}

export default function ProjectManager({
  projects, activeDraftId, onOpenProject, onCreate, onRename, onDelete,
  onAddReference, onOpenEvidence, onChanged,
}: ProjectManagerProps) {
  const [title, setTitle] = useState('');
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [indexSource, setIndexSource] = useState(true);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [message, setMessage] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const counts = useMemo(() => ({
    projects: projects.length,
    libraries: new Set(projects.map((project) => project.libraryId)).size,
    documents: projects.reduce((sum, project) => sum + project.documentCount, 0),
    passages: projects.reduce((sum, project) => sum + project.passageCount, 0),
  }), [projects]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try { await action(); }
    finally { setBusy(false); }
  };

  const createProject = async () => {
    const name = title.trim();
    if (!name) return;
    await run(async () => {
      await onCreate(name);
      setTitle('');
      setMessage(`项目「${name}」已创建，并自动生成同名项目知识库`);
      await onChanged();
    });
  };

  const submitRename = async (id: number) => {
    const name = editTitle.trim();
    if (!name) return;
    await run(async () => {
      await onRename(id, name);
      setEditingId(null);
      setMessage('项目已重命名，关联的知识库名称已同步');
      await onChanged();
    });
  };

  const removeProject = async (project: ProjectView) => {
    if (!window.confirm(
      `确认删除项目「${project.title}」？其正文、证据卡片、裁定记录，以及绑定的项目知识库（${project.documentCount} 份文件 / ${project.passageCount} 个片段）都会一并移除。`
    )) return;
    await run(async () => {
      await onDelete(project.id);
      setMessage(`项目「${project.title}」及其绑定知识库已删除`);
      await onChanged();
    });
  };

  const uploadFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    setBusy(true);
    setMessage(`正在读取 ${list.length} 个文件…`);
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
      const result = await post<{
        ok: boolean; created: number; items: Array<{
          ok: boolean; warning?: string; error?: string;
          project?: { title: string };
        }>;
      }>('/api/projects/import', { files: encoded, indexSource });
      const failures = result.items.filter((item) => !item.ok || item.warning);
      setMessage(
        `已创建 ${result.created} 个项目${indexSource ? '，并索引到各自项目知识库' : ''}。` +
        (failures.length ? ` ${failures.length} 项需注意：${failures.map((item) => item.error || item.warning).join('；')}` : '')
      );
      await onChanged();
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="manager-page project-page">
      <div className="manager-hero">
        <div>
          <span className="eyebrow">PROJECT LIBRARY · WORKSPACE</span>
          <h2>项目库</h2>
          <p>一个项目 = 一篇可用写作台编辑的文档 + 一个专属项目知识库；两边一一绑定、同步管理。</p>
        </div>
      </div>

      <div className="manager-stats">
        <div className="stat-card project"><span className="eyebrow">PROJECTS</span><strong>{counts.projects}</strong><span>个项目文档</span></div>
        <div className="stat-card general"><span className="eyebrow">BINDING</span><strong>{counts.libraries}</strong><span>个绑定知识库</span></div>
        <div className="stat-card mcp"><span className="eyebrow">REFERENCES</span><strong>{counts.documents}</strong><span>份项目参考文件</span></div>
        <div className="stat-card sag"><span className="eyebrow">PASSAGES</span><strong>{counts.passages}</strong><span>个可回验片段</span></div>
        <div className="stat-card"><span className="eyebrow">CURRENT</span><strong className="on">#{activeDraftId ?? '—'}</strong><span>写作台当前项目</span></div>
      </div>

      <div className="project-create-row">
        <input
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') void createProject(); }}
          placeholder="新建项目名称，例如：十五五规划调研报告"
        />
        <button type="button" className="action-btn" disabled={busy || !title.trim()} onClick={() => void createProject()}>
          ＋ 新建空白项目
        </button>
      </div>

      <div className="project-upload">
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
          <strong>{busy ? '处理中…' : '上传本地 DOCX / PDF / MD / TXT 作为新项目'}</strong>
          <span>每个文件生成一个可编辑项目，并自动绑定一个专属知识库</span>
          <div className="drop-actions">
            <button type="button" className="action-btn small subtle" disabled={busy} onClick={() => fileRef.current?.click()}>选择文件</button>
            <label className="inline-check">
              <input type="checkbox" checked={indexSource} onChange={(event) => setIndexSource(event.target.checked)} />
              同时把原文索引到对应项目知识库
            </label>
          </div>
          <input
            ref={fileRef} type="file" multiple hidden
            accept=".pdf,.docx,.md,.markdown,.txt"
            onChange={(event) => { if (event.target.files) void uploadFiles(event.target.files); event.target.value = ''; }}
          />
        </div>
        {message && <p className="project-message">{message}</p>}
      </div>

      <div className="manager-tab-hint">
        <span className="pill tier-project">ONE TO ONE</span>
        <span>项目删除会同时清理绑定知识库；项目重命名会同步知识库名称。知识库内的参考文件在「证据库 → 项目知识库」中管理。</span>
      </div>

      {projects.length === 0 ? (
        <div className="empty-state">
          <span className="empty-glyph">▤</span>
          <p>还没有项目</p>
          <small>新建空白项目，或上传本地文档直接生成项目</small>
        </div>
      ) : (
        <section className="project-list">
          {projects.map((project) => {
            const active = project.id === activeDraftId;
            return (
              <article key={project.id} className={`project-card ${active ? 'active' : ''}`}>
                <div className="project-card-head">
                  <span className="eyebrow">PROJECT #{project.id}</span>
                  {active && <span className="status-chip on">写作台当前项目</span>}
                </div>

                {editingId === project.id ? (
                  <div className="project-rename">
                    <input value={editTitle} onChange={(event) => setEditTitle(event.target.value)} />
                    <button type="button" className="action-btn small" disabled={busy || !editTitle.trim()} onClick={() => void submitRename(project.id)}>保存</button>
                    <button type="button" className="action-btn small subtle" onClick={() => setEditingId(null)}>取消</button>
                  </div>
                ) : (
                  <h3>{project.title}</h3>
                )}

                <div className="project-binding">
                  <span className="pill tier-project">绑定知识库 #{project.libraryId}</span>
                  <span className="mono small">{project.libraryName}</span>
                  <span>{project.documentCount} 份参考文件</span>
                  <span>{project.passageCount} 个片段</span>
                  <span>更新于 {whenLabel(project.updated_at)}</span>
                </div>

                <div className="workflow-steps" role="list" aria-label="项目工作流">
                  {workflowSteps(
                    project,
                    () => void onOpenProject(project.id),
                    () => onOpenEvidence(project.libraryId),
                    () => onAddReference(project.libraryId),
                  ).map((step, index) => (
                    <button
                      key={step.key}
                      type="button"
                      role="listitem"
                      className={`workflow-step ${step.done ? 'done' : ''}`}
                      onClick={step.onClick}
                      title={`${step.label}：${step.hint}`}
                    >
                      <span className="step-index">{step.done ? '✓' : index + 1}</span>
                      <span className="step-label">{step.label}</span>
                      <small>{step.hint}</small>
                    </button>
                  ))}
                </div>

                <div className="project-actions">
                  <button type="button" className="action-btn small" onClick={() => void onOpenProject(project.id)}>打开写作台</button>
                  <button type="button" className="action-btn small subtle" onClick={() => onAddReference(project.libraryId)}>添加项目参考资料</button>
                  <button type="button" className="action-btn small subtle" onClick={() => onOpenEvidence(project.libraryId)}>在证据库中查看</button>
                  <button type="button" className="action-btn small subtle" disabled={busy}
                    onClick={() => { setEditingId(project.id); setEditTitle(project.title); }}>
                    重命名
                  </button>
                  <button type="button" className="action-btn small danger" disabled={busy} onClick={() => void removeProject(project)}>删除</button>
                </div>
              </article>
            );
          })}
        </section>
      )}
    </main>
  );
}
