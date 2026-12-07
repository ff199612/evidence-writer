import { useMemo, useState } from 'react';
import type { Draft, LibraryView, McpSourceView, SearchHit } from './api';
import { post } from './api';
import SourcesPanel from './SourcesPanel';

interface AuditIssue {
  cardId?: number;
  passageA?: number;
  passageB?: number;
  similarity?: number;
  reason?: string;
  claim?: string;
  suggestion: string;
}
interface AuditReport {
  ok: boolean;
  readonly: boolean;
  issueCount: number;
  scope: { passagesScanned: number; cardsScanned: number };
  issues: {
    duplicates: AuditIssue[];
    selfReference: { count: number; ratio: number; cardIds: number[]; suggestion: string };
    lowRelevance: AuditIssue[];
    stale: AuditIssue[];
    unsourced: AuditIssue[];
  };
  note: string;
}

type ManagerTab = 'project' | 'general' | 'mcp';

interface LibraryManagerProps {
  initialTab?: ManagerTab;
  libraries: LibraryView[];
  mcpSources: McpSourceView[];
  drafts: Draft[];
  activeLibraryId: number | null;
  activeDraftId: number | null;
  projectLibraryId: number | null;
  sagAvailable: boolean;
  onBack: () => void;
  onSelectLibrary: (id: number) => void;
  onCreateLibrary: (name: string, description: string) => Promise<void>;
  onRenameLibrary: (id: number, name: string, description: string) => Promise<void>;
  onDeleteLibrary: (id: number) => Promise<void>;
  onOpenImport: (libraryId: number) => void;
  onOpenProject?: (draftId: number) => void;
  onMcpAdd: (body: Record<string, unknown>) => Promise<void>;
  onMcpRemove: (id: number) => Promise<void>;
  onMcpToggle: (id: number, enabled: boolean) => Promise<void>;
  onMcpTest: (body: Record<string, unknown>) => Promise<{ hits: SearchHit[] }>;
}

const tabMeta: Array<{ key: ManagerTab; label: string; eyebrow: string; hint: string }> = [
  { key: 'project', label: '项目知识库', eyebrow: 'PROJECT SCOPE', hint: '绑定单篇草稿，参考文件只参与该文比对' },
  { key: 'general', label: '通用知识库', eyebrow: 'GENERAL SCOPE', hint: '跨草稿共享，适合长期积累的公共资料' },
  { key: 'mcp', label: 'MCP 知识库', eyebrow: 'LIVE SOURCES', hint: '外部知识源实时检索，结果仅作比对参考' },
];

export default function LibraryManager({
  initialTab = 'general', libraries, mcpSources, drafts, activeLibraryId, activeDraftId, projectLibraryId,
  sagAvailable, onBack, onSelectLibrary, onCreateLibrary, onRenameLibrary, onDeleteLibrary,
  onOpenImport, onOpenProject, onMcpAdd, onMcpRemove, onMcpToggle, onMcpTest,
}: LibraryManagerProps) {
  const [tab, setTab] = useState<ManagerTab>(initialTab);
  const [filter, setFilter] = useState('');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [audit, setAudit] = useState<AuditReport | null>(null);

  const counts = useMemo(() => ({
    project: libraries.filter((lib) => lib.scope === 'project').length,
    general: libraries.filter((lib) => lib.scope === 'general').length,
    mcp: mcpSources.length,
    documents: libraries.reduce((sum, lib) => sum + (lib.documentCount ?? 0), 0),
    passages: libraries.reduce((sum, lib) => sum + (lib.passageCount ?? 0), 0),
  }), [libraries, mcpSources]);

  const visibleLibraries = useMemo(() => libraries
    .filter((lib) => lib.scope === tab)
    .filter((lib) => !filter.trim()
      || lib.name.toLowerCase().includes(filter.trim().toLowerCase())
      || (lib.description ?? '').toLowerCase().includes(filter.trim().toLowerCase()))
    .sort((a, b) => a.id - b.id), [libraries, tab, filter]);

  const draftTitle = (lib: LibraryView) => {
    const draft = drafts.find((item) => item.id === lib.draftId);
    return draft?.title || `草稿 #${lib.draftId}`;
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try { await action(); }
    finally { setBusy(false); }
  };

  const submitCreate = async () => {
    if (!newName.trim()) return;
    await run(async () => {
      await onCreateLibrary(newName.trim(), newDescription.trim());
      setNewName('');
      setNewDescription('');
      setCreating(false);
    });
  };

  const submitRename = async (id: number) => {
    if (!editName.trim()) return;
    await run(async () => {
      await onRenameLibrary(id, editName.trim(), editDescription.trim());
      setEditingId(null);
    });
  };

  const confirmDelete = async (lib: LibraryView) => {
    if (!window.confirm(`确认删除证据库「${lib.name}」？该库内的 ${lib.documentCount ?? 0} 份文件索引和 ${lib.passageCount ?? 0} 个片段将被移除，已写入的证据卡片会标记为失效。`)) return;
    await run(async () => { await onDeleteLibrary(lib.id); });
  };

  const runAudit = async () => {
    setBusy(true);
    try {
      const report = await post<AuditReport>('/api/library/audit', {
        libraryId: tab === 'mcp' ? undefined : activeLibraryId ?? undefined,
      });
      setAudit(report);
    } finally {
      setBusy(false);
    }
  };

  const auditGroups = audit ? [
    { label: '高度重合片段', items: audit.issues.duplicates },
    { label: '低相关引文', items: audit.issues.lowRelevance },
    { label: '引用失效', items: audit.issues.stale },
    { label: '无本地来源', items: audit.issues.unsourced },
  ] : [];

  const activeTab = tabMeta.find((item) => item.key === tab)!;

  return (
    <main className="manager-page">
      <div className="manager-hero">
        <div>
          <span className="eyebrow">EVIDENCE LIBRARY · WORKSPACE</span>
          <h2>证据库管理</h2>
          <p>统一管理项目级、通用级与外部 MCP 知识源；写作台只保留召回与勾选，不再承担库管理。</p>
        </div>
        <div className="manager-hero-actions">
          <button type="button" className="action-btn small" disabled={busy} onClick={() => void runAudit()}>
            健康检查
          </button>
          <button type="button" className="action-btn" onClick={onBack}>← 返回写作台</button>
        </div>
      </div>

      <div className="manager-stats">
        <div className="stat-card project">
          <span className="eyebrow">PROJECT</span>
          <strong>{counts.project}</strong>
          <span>项目知识库</span>
        </div>
        <div className="stat-card general">
          <span className="eyebrow">GENERAL</span>
          <strong>{counts.general}</strong>
          <span>通用知识库</span>
        </div>
        <div className="stat-card mcp">
          <span className="eyebrow">MCP</span>
          <strong>{counts.mcp}</strong>
          <span>外部知识源</span>
        </div>
        <div className="stat-card sag">
          <span className="eyebrow">INDEX</span>
          <strong>{counts.documents}</strong>
          <span>份文件 · {counts.passages} 个片段</span>
        </div>
        <div className="stat-card">
          <span className="eyebrow">SAG WIKI</span>
          <strong className={sagAvailable ? 'on' : 'off'}>{sagAvailable ? 'ON' : 'OFF'}</strong>
          <span>本地行号可回验</span>
        </div>
      </div>

      <nav className="manager-tabs" aria-label="证据库分类">
        {tabMeta.map((item) => (
          <button
            key={item.key}
            type="button"
            className={`manager-tab ${tab === item.key ? 'active' : ''}`}
            onClick={() => { setTab(item.key); setEditingId(null); }}
          >
            <span>{item.label}</span>
            <span className="manager-tab-count">{counts[item.key]}</span>
          </button>
        ))}
      </nav>

      <div className="manager-tab-hint">
        <span className={`pill tier-${tab}`}>{activeTab.eyebrow}</span>
        <span>{activeTab.hint}</span>
      </div>

      {audit && (
        <section className="audit-report">
          <header>
            <span className="eyebrow">READ-ONLY HEALTH CHECK</span>
            <strong>健康检查：{audit.issueCount} 项待处理</strong>
            <small>扫描 {audit.scope.passagesScanned} 个片段 / {audit.scope.cardsScanned} 张卡片 · {audit.note}</small>
            <button type="button" className="action-btn small subtle" onClick={() => setAudit(null)}>关闭</button>
          </header>
          <div className="audit-groups">
            {auditGroups.map((group) => (
              <div key={group.label} className="audit-group">
                <strong>{group.label} · {group.items.length}</strong>
                {group.items.length === 0 ? <span className="audit-clean">无</span> : group.items.slice(0, 5).map((item, index) => (
                  <p key={`${group.label}-${item.cardId ?? item.passageA ?? index}`}>
                    {item.claim || item.reason || `片段 #${item.passageA} ↔ #${item.passageB}`}
                    {typeof item.similarity === 'number' ? `（相似度 ${item.similarity}）` : ''}
                    <small>{item.suggestion}</small>
                  </p>
                ))}
              </div>
            ))}
            <div className="audit-group">
              <strong>同源自证 · {audit.issues.selfReference.count}</strong>
              <p>占比 {Math.round(audit.issues.selfReference.ratio * 100)}%<small>{audit.issues.selfReference.suggestion}</small></p>
            </div>
          </div>
        </section>
      )}

      {tab === 'mcp' ? (
        <SourcesPanel
          embedded
          sources={mcpSources}
          onAdd={onMcpAdd}
          onRemove={onMcpRemove}
          onToggle={onMcpToggle}
          onTest={onMcpTest}
          onClose={() => undefined}
        />
      ) : (
        <div className="manager-grid">
          <section className="manager-list">
            <div className="manager-toolbar">
              <input
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="按库名或说明筛选…"
              />
              {tab === 'general' && (
                <button type="button" className="action-btn small" disabled={busy} onClick={() => setCreating(true)}>
                  ＋ 新建通用库
                </button>
              )}
            </div>

            {tab === 'project' && (
              <div className="manager-note">
                项目库与「项目库」页面中的项目一一绑定，一个项目对应一个专属库。当前项目 #{activeDraftId ?? '—'}
                {projectLibraryId ? ` · 项目库 #${projectLibraryId}` : '尚未就绪'}。请在项目库页面新建、重命名或删除项目。
              </div>
            )}

            {creating && tab === 'general' && (
              <div className="manager-editor">
                <span className="eyebrow">NEW GENERAL LIBRARY</span>
                <label>库名<input value={newName} onChange={(event) => setNewName(event.target.value)} placeholder="例如：监管规范库" /></label>
                <label>说明<textarea value={newDescription} onChange={(event) => setNewDescription(event.target.value)} rows={2} placeholder="这个库收录什么材料" /></label>
                <div className="manager-editor-actions">
                  <button type="button" className="action-btn small subtle" onClick={() => setCreating(false)}>取消</button>
                  <button type="button" className="action-btn small" disabled={busy || !newName.trim()} onClick={() => void submitCreate()}>创建</button>
                </div>
              </div>
            )}

            {visibleLibraries.length === 0 && (
              <div className="empty-state">
                <span className="empty-glyph">▤</span>
                <p>{filter ? '没有匹配的证据库' : tab === 'project' ? '尚无项目库' : '尚无通用库'}</p>
                <small>{tab === 'general' ? '点击「新建通用库」开始积累跨草稿资料' : '写作台会自动为当前草稿创建项目库'}</small>
              </div>
            )}

            {visibleLibraries.map((lib) => {
              const active = lib.id === activeLibraryId;
              const isProject = lib.scope === 'project';
              return (
                <article key={lib.id} className={`manager-library ${active ? 'active' : ''}`}>
                  <div className="manager-library-head">
                    <span className={`pill tier-${lib.scope}`}>{isProject ? '项目' : '通用'}</span>
                    {Boolean(lib.derived) && <span className="pill" title="由核验包等来源重建，不可作为独立佐证">派生</span>}
                    <strong>{lib.name}</strong>
                    <span className="mono small">#{lib.id}</span>
                    {active && <span className="status-chip on">当前库</span>}
                  </div>
                  <p className="manager-library-desc">{lib.description || '暂无说明'}</p>
                  <div className="manager-library-meta">
                    <span>{lib.documentCount ?? 0} 份文件</span>
                    <span>{lib.passageCount ?? 0} 个片段</span>
                    {isProject && <span>{draftTitle(lib)}</span>}
                  </div>

                  {editingId === lib.id && (
                    <div className="manager-editor">
                      <label>库名<input value={editName} onChange={(event) => setEditName(event.target.value)} /></label>
                      <label>说明<textarea value={editDescription} onChange={(event) => setEditDescription(event.target.value)} rows={2} /></label>
                      <div className="manager-editor-actions">
                        <button type="button" className="action-btn small subtle" onClick={() => setEditingId(null)}>取消</button>
                        <button type="button" className="action-btn small" disabled={busy || !editName.trim()} onClick={() => void submitRename(lib.id)}>保存</button>
                      </div>
                    </div>
                  )}

                  <div className="manager-library-actions">
                    {isProject && onOpenProject && lib.draftId && (
                      <button type="button" className="action-btn small" onClick={() => onOpenProject(lib.draftId!)}>打开项目</button>
                    )}
                    <button type="button" className="action-btn small subtle" disabled={active || busy} onClick={() => onSelectLibrary(lib.id)}>设为当前库</button>
                    <button type="button" className="action-btn small" disabled={busy} onClick={() => onOpenImport(lib.id)}>导入文件</button>
                    {!isProject && (
                      <>
                        <button type="button" className="action-btn small subtle" disabled={busy}
                          onClick={() => { setEditingId(lib.id); setEditName(lib.name); setEditDescription(lib.description ?? ''); }}>
                          重命名
                        </button>
                        <button type="button" className="action-btn small danger" disabled={busy} onClick={() => void confirmDelete(lib)}>删除</button>
                      </>
                    )}
                    {isProject && <span className="manager-library-hint">项目库随项目创建/删除，名称跟随项目</span>}
                  </div>
                </article>
              );
            })}
          </section>

          <aside className="manager-side">
            <div className="manager-side-card">
              <span className="eyebrow">HOW TIERS WORK</span>
              <h3>三级证据库 + 一个外部源</h3>
              <ol>
                <li><strong>项目库</strong>：只服务当前草稿，适合本次文章的专用参考资料。</li>
                <li><strong>通用库</strong>：跨草稿复用，适合制度、规范、长期主题资料。</li>
                <li><strong>MCP 库</strong>：连接外部知识源实时检索，结果只作比对，不生成可回验引用。</li>
                <li><strong>SAG WIKI</strong>：本机行号可回验，写作台检索时自动并入。</li>
              </ol>
            </div>
            <div className="manager-side-card">
              <span className="eyebrow">EVIDENCE RULE</span>
              <h3>模型不可信，出处要回验</h3>
              <p>导入的每份文件都会建立字符偏移 / 页码索引；核验时模型给出的引文必须在服务端逐字回验，失败即丢弃。</p>
            </div>
          </aside>
        </div>
      )}
    </main>
  );
}
