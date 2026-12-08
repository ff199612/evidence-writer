import { useEffect, useState } from 'react';
import { api, post, put } from './api';
import type {
  AskMessage, BatchResult, BibliographyEntry, CacheStats, ConflictAction, ConflictDecision,
  ConflictGroup, EvidenceCardView, EvidenceTier, LibraryView, McpSourceView, SearchHit,
  Status, TieredResult, TierKey, UsageData, Verdict, WebSearchConfigView,
} from './api';

const tierMeta: Array<{ key: TierKey; label: string; hint: string }> = [
  { key: 'project', label: '项目知识库', hint: '仅当前草稿可见' },
  { key: 'general', label: '通用知识库', hint: '跨草稿共享' },
  { key: 'mcp', label: 'MCP 知识库', hint: '实时检索 · 含本机知识库 · 仅作参考' },
  { key: 'web', label: '联网核查', hint: '最低优先级 · 默认关闭' },
];

const verdictMeta: Record<Verdict, { label: string; icon: string; cls: string }> = {
  support: { label: '支持', icon: '✓', cls: 'support' },
  contradict: { label: '不支持', icon: '×', cls: 'contradict' },
  qualify: { label: '部分印证', icon: '~', cls: 'qualify' },
  unclear: { label: '存疑', icon: '?', cls: 'unclear' },
};

/** Objective anchoring of a card, derived from verifiable signals (not model confidence). */
const strengthMeta: Record<NonNullable<EvidenceCardView['strength']>['level'], { label: string; cls: string; hint: string }> = {
  strong: { label: '锚定强', cls: 'strong', hint: '逐字命中且措辞高度相关，非自引、来源可回验' },
  moderate: { label: '锚定中', cls: 'moderate', hint: '部分相关或多源印证，仍受一项客观限制' },
  weak: { label: '锚定弱', cls: 'weak', hint: '措辞重叠弱、本稿自引或外部索引，需人工判断' },
  invalid: { label: '来源失效', cls: 'invalid', hint: '来源变更/不存在或引文未逐字定位' },
};

/** Verdict says how evidence bears on the claim; status says whether the claim is safe to use. */
const epistemicMeta: Record<NonNullable<EvidenceCardView['epistemicStatus']>, { label: string; cls: string }> = {
  verified_fact: { label: '可采信事实', cls: 'fact' },
  working_hypothesis: { label: '研究假设', cls: 'hypothesis' },
  contested: { label: '证据冲突', cls: 'contested' },
  rejected: { label: '已驳回', cls: 'rejected' },
};

export function LibraryPanel({
  libraries, mcpSources, activeLibraryId, projectLibraryId,
  onSelect, query, onQuery, onSearch, tiered,
  selected, onToggle, onImportPdf, onImportText, onUploadProject, onManageSources, busy,
  mode = 'full', onManageLibraries, activeTiers, onToggleTier,
}: {
  libraries: LibraryView[];
  mcpSources: McpSourceView[];
  activeLibraryId: number | null;
  projectLibraryId: number | null;
  onSelect: (id: number) => void;
  query: string;
  onQuery: (value: string) => void;
  onSearch: () => void;
  tiered: TieredResult | null;
  selected: Set<number>;
  onToggle: (id: number) => void;
  onImportPdf: (path: string, options?: { ocrPages?: string; ocrLanguage?: 'chi_sim' | 'chi_tra' | 'eng' }) => void;
  onImportText: () => void;
  onUploadProject: () => void;
  onManageSources: () => void;
  busy: boolean;
  mode?: 'full' | 'recall';
  onManageLibraries?: () => void;
  activeTiers: EvidenceTier[];
  onToggleTier: (tier: EvidenceTier) => void;
}) {
  const [pdfPath, setPdfPath] = useState('');
  const [ocrPages, setOcrPages] = useState('');
  const [ocrLanguage, setOcrLanguage] = useState<'chi_sim' | 'chi_tra' | 'eng'>('chi_sim');
  const recallOnly = mode === 'recall';
  const projectLibraries = libraries.filter((lib) => lib.scope === 'project');
  const generalLibraries = libraries.filter((lib) => lib.scope === 'general');

  const hitCard = (hit: SearchHit, tier: TierKey) => {
    const selectable = tier !== 'mcp' && typeof hit.passageId === 'number';
    const label = hit.tierLabel ?? (tier === 'project' ? '项目' : tier === 'general' ? '通用' : 'MCP');
    const meta = hit.page && hit.page > 1
      ? `p.${hit.page}`
      : hit.lineStart ? `L${hit.lineStart}–${hit.lineEnd ?? hit.lineStart}` : '文本';
    const sourceName = hit.libraryName || hit.mcpSourceName || hit.heading || hit.title
      || hit.path?.split(/[\\/]/).pop() || '片段';
    const body = (
      <div className="hit-body">
        <div className="hit-meta">
          <span className={`pill tier-${tier}`}>{label}</span>
          <span className="pill">{meta}</span>
          <span className="mono small">{sourceName}</span>
        </div>
        <p>{hit.text.slice(0, 180)}{hit.text.length > 180 ? '…' : ''}</p>
        {tier === 'mcp' && <small className="hit-warning">{hit.warning ?? '外部来源，仅供比对'}</small>}
      </div>
    );
    if (!selectable) {
      return <div key={`${tier}-${hit.passageId ?? hit.path}`} className="hit-card reference-only">{body}</div>;
    }
    const id = hit.passageId!;
    return (
      <label key={`${tier}-${id}`} className="hit-card">
        <input type="checkbox" checked={selected.has(id)} onChange={() => onToggle(id)} />
        {body}
      </label>
    );
  };

  return (
    <aside className="panel library-panel">
      <div className="panel-head">
        <span className="eyebrow">{recallOnly ? 'RECALL PASSAGES' : 'TIERED EVIDENCE'}</span>
        <h2>{recallOnly ? '证据召回' : '分级知识库'}</h2>
        {recallOnly && onManageLibraries && (
          <button type="button" className="action-btn small subtle full" onClick={onManageLibraries}>
            管理证据库
          </button>
        )}
      </div>

      {!recallOnly && <div className="library-list">
        <div className="library-group-head">
          <span>项目知识库 · 仅当前草稿</span>
          <button type="button" className="text-link" onClick={onUploadProject} disabled={!projectLibraryId || busy}>＋上传</button>
        </div>
        {projectLibraries.length === 0 && <p className="muted small">尚未创建项目库</p>}
        {projectLibraries.map((lib) => (
          <button
            key={lib.id}
            type="button"
            className={`library-item project ${activeLibraryId === lib.id ? 'active' : ''}`}
            onClick={() => onSelect(lib.id)}
          >
            <span className="doc-icon">▣</span>
            <span className="library-name">{lib.name}</span>
            <span className="library-id">#{lib.id}</span>
          </button>
        ))}

        <div className="library-group-head">
          <span>通用知识库 · 跨草稿共享</span>
          <span className="library-count">{generalLibraries.length}</span>
        </div>
        {generalLibraries.length === 0 && <p className="muted small">尚无通用库</p>}
        {generalLibraries.map((lib) => (
          <button
            key={lib.id}
            type="button"
            className={`library-item general ${activeLibraryId === lib.id ? 'active' : ''}`}
            onClick={() => onSelect(lib.id)}
          >
            <span className="doc-icon">▤</span>
            <span className="library-name">{lib.name}</span>
            <span className="library-id">#{lib.id}</span>
          </button>
        ))}

        <div className="library-group-head">
          <span>MCP 知识库 · 实时检索</span>
          <button type="button" className="text-link" onClick={onManageSources}>管理</button>
        </div>
        {mcpSources.length === 0 && <p className="muted small">尚未配置外部知识库</p>}
        {mcpSources.map((source) => (
          <button
            key={source.id}
            type="button"
            className={`library-item mcp ${source.enabled ? '' : 'off'}`}
            onClick={onManageSources}
          >
            <span className="doc-icon">◇</span>
            <span className="library-name">{source.name}</span>
            <span className="library-id">{source.enabled ? 'ON' : 'OFF'}</span>
          </button>
        ))}
      </div>}

      <div className="search-block">
        <span className="eyebrow">RECALL PASSAGES</span>
        <div className="tier-chips" aria-label="参与比对的证据维度">
          {(['project', 'general', 'mcp', 'web'] as EvidenceTier[]).map((tier) => (
            <button
              key={tier}
              type="button"
              className={`tier-chip tier-${tier} ${activeTiers.includes(tier) ? 'active' : ''}`}
              aria-pressed={activeTiers.includes(tier)}
              title={tierMeta.find((item) => item.key === tier)?.hint}
              onClick={() => onToggleTier(tier)}
            >
              {tier === 'project' ? '项目库' : tier === 'general' ? '通用库' : tier === 'mcp' ? 'MCP 参考' : '联网'}
            </button>
          ))}
        </div>
        <div className="search-row">
          <input
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') onSearch(); }}
            placeholder="检索关键词…"
          />
          <button type="button" className="action-btn small" onClick={onSearch} disabled={busy || !query.trim()}>检索</button>
        </div>
        <div className="hint">三级比对：项目 / 通用 可勾选，MCP 与联网仅作参考{recallOnly ? '；库的增删导入请到「管理证据库」' : ''}</div>
      </div>

      <div className="hit-list">
        {!tiered && <p className="muted">检索后按项目 / 通用 / MCP 分类显示候选片段</p>}
        {tiered && tierMeta.map((meta) => {
          // SAG Wiki is reached through MCP now; fold any legacy SAG hits into the MCP group.
          const hits = [
            ...(tiered.tiers[meta.key] ?? []),
            ...(meta.key === 'mcp' ? (tiered.tiers.sag ?? []) : []),
          ];
          return (
            <div key={meta.key} className={`hit-tier tier-${meta.key}`}>
              <div className="hit-group-label">
                {meta.label} · {hits.length} 条
                <span className="tier-hint">{meta.hint}</span>
              </div>
              {hits.length === 0 && <p className="muted small">无命中</p>}
              {hits.map((hit) => hitCard(hit, meta.key))}
            </div>
          );
        })}
        {tiered && (tiered.derived?.count ?? 0) > 0 && (
          <details className="hit-tier tier-derived">
            <summary className="hit-group-label">
              派生副本 · {tiered.derived!.count} 条（默认折叠，不计入独立证据）
              <span className="tier-hint">核验包回放副本</span>
            </summary>
            {tiered.derived!.hits.map((hit) => hitCard(hit, 'general'))}
          </details>
        )}
        {tiered?.warnings.map((warning, index) => (
          <p key={index} className="warning">{warning}</p>
        ))}
      </div>

      {!recallOnly && <div className="import-block">
        <span className="eyebrow">IMPORT</span>
        <div className="search-row">
          <input value={pdfPath} onChange={(e) => setPdfPath(e.target.value)} placeholder="本机 PDF 绝对路径" />
          <button type="button" className="action-btn small subtle" disabled={busy || !pdfPath.trim() || !activeLibraryId}
            onClick={() => onImportPdf(pdfPath, { ocrPages: ocrPages.trim() || undefined, ocrLanguage })}>导入</button>
        </div>
        <div className="search-row">
          <input value={ocrPages} onChange={(e) => setOcrPages(e.target.value)} placeholder="可选 OCR 页码，如 1-5,9" />
          <select value={ocrLanguage} onChange={(e) => setOcrLanguage(e.target.value as 'chi_sim' | 'chi_tra' | 'eng')} aria-label="OCR 语言">
            <option value="chi_sim">简体 OCR</option>
            <option value="chi_tra">繁体 OCR</option>
            <option value="eng">英文 OCR</option>
          </select>
        </div>
        <button type="button" className="text-link" onClick={onImportText} disabled={busy || !activeLibraryId}>＋ 导入示例文本</button>
        <button type="button" className="action-btn small subtle full" onClick={onUploadProject} disabled={busy || !projectLibraryId}>
          ＋ 上传参考文件到项目库
        </button>
      </div>}
    </aside>
  );
}

export function BatchPanel({ batch, onJump }: { batch: BatchResult | null; onJump: (index: number) => void }) {
  if (!batch) return null;
  const distribution = batch.distribution ?? { support: 0, contradict: 0, qualify: 0, unclear: 0 };
  return (
    <section className="batch-panel">
      <div className="batch-head">
        <span className="eyebrow">FULL-TEXT VERIFICATION</span>
        <strong>全文核验 · {batch.total} 段</strong>
      </div>
      <div className="batch-strip">
        {(['contradict', 'qualify', 'unclear', 'support'] as Verdict[]).map((verdict) => (
          <span key={verdict} className={`batch-chip ${verdictMeta[verdict].cls}`}>
            {verdictMeta[verdict].icon} {distribution[verdict] ?? 0}
          </span>
        ))}
      </div>
      <div className="batch-list">
        {batch.problemParagraphs.length === 0 && <p className="muted">未发现问题段落</p>}
        {batch.problemParagraphs.map((problem) => (
          <button key={problem.index} type="button" className="problem-row" onClick={() => onJump(problem.index)}>
            <span className={`verdict-dot ${verdictMeta[problem.verdict]?.cls ?? 'unclear'}`} />
            <span className="problem-index">§{problem.index}</span>
            <span className="problem-text">{problem.text}</span>
            <span className="problem-reason">{problem.reason}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

/** Clicking a paragraph gutter marker opens this evidence-by-paragraph dialog. */
export function ParagraphInspectPanel({
  paragraph, onOpenCard, onJump, onClose,
}: {
  paragraph: BatchResult['paragraphs'][number] | null;
  onOpenCard: (card: EvidenceCardView) => void;
  onJump: (index: number) => void;
  onClose: () => void;
}) {
  const meta = paragraph ? verdictMeta[paragraph.verdict] : null;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal inspect-modal" onClick={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <div>
            <span className="eyebrow">PARAGRAPH · EVIDENCE CHECK</span>
            <h3>{paragraph ? `§${paragraph.index} 对照证据检查段落` : '段落核验结果'}</h3>
          </div>
          <button type="button" className="action-btn small" onClick={onClose}>关闭</button>
        </div>
        {!paragraph ? (
          <p className="muted">该段核验结果已失效，请重新执行全文核验。</p>
        ) : (
          <div className="inspect-body">
            <blockquote className="inspect-claim">{paragraph.text}</blockquote>
            <div className="inspect-verdict">
              <span className={`verdict-pill ${meta?.cls ?? 'unclear'}`}>
                {meta?.icon} {meta?.label ?? paragraph.verdict}
              </span>
              <span>{paragraph.reason}</span>
              {typeof paragraph.confidence === 'number' && (
                <span className="muted" title="模型对整句的主观打分，无校准标准，仅供内部参考">模型主观分 {Math.round(paragraph.confidence * 100)}%</span>
              )}
            </div>
            <div className="inspect-cards">
              <span className="eyebrow">可回验证据 · {paragraph.evidenceCards?.length ?? 0}</span>
              {(paragraph.evidenceCards ?? []).length === 0 && <p className="muted">该段没有可回验证据，不应作为定论。</p>}
              {(paragraph.evidenceCards ?? []).map((card) => (
                <button key={card.id} type="button" className="inspect-card" onClick={() => onOpenCard(card)}>
                  <span className={`verdict-dot ${verdictMeta[card.verdict]?.cls ?? 'unclear'}`} />
                  <span className="inspect-card-quote">“{card.quote}”</span>
                  <span className="inspect-card-source">
                    {card.sourceKind === 'web' ? '联网核查' : card.sourceKind === 'mcp' || card.sourceKind === 'sag' ? '外部 MCP' : 'PDF'} · {card.path.split(/[\\/]/).pop()}
                    {card.page ? ` · p.${card.page}` : ''}
                    {card.lineStart ? ` · L${card.lineStart}` : ''}
                  </span>
                </button>
              ))}
            </div>
            {paragraph.rejected?.length ? (
              <p className="muted">已剔除 {paragraph.rejected.length} 条未通过回验的引用。</p>
            ) : null}
            <div className="inspect-actions">
              <button type="button" className="action-btn small subtle" onClick={() => onJump(paragraph.index)}>跳回正文该段</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function EvidencePanel({
  cards, note, onOpenSource, summary, filter, onFilter, conflicts, onConflictClick,
  onExportBundle, onImportBundle, onAdoptSuggestion, onDismissSuggestion,
}: {
  cards: EvidenceCardView[];
  note?: string;
  onOpenSource: (card: EvidenceCardView) => void;
  onAdoptSuggestion: (card: EvidenceCardView) => void;
  onDismissSuggestion: (card: EvidenceCardView) => void;
  summary: Record<Verdict, number>;
  filter: Verdict | 'all';
  onFilter: (value: Verdict | 'all') => void;
  conflicts: ConflictGroup[];
  onConflictClick: () => void;
  onExportBundle: () => void;
  onImportBundle: (file: File) => void;
}) {
  const [expandedCards, setExpandedCards] = useState<number[]>([]);
  // Reset expansion only when the card SET changes. Depending on `cards` collapsed
  // every card on a status update (adopt/dismiss), hiding the result of the click.
  const cardKey = cards.map((card) => card.id).join(',');
  useEffect(() => setExpandedCards([]), [cardKey]);
  const [sourceFilter, setSourceFilter] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('evidence-writer:card-sources') ?? 'null') as string[] | null;
      return saved?.length ? saved.map((t) => t === 'sag' ? 'mcp' : t).filter((t, i, arr) => arr.indexOf(t) === i) : ['project', 'general', 'mcp', 'web'];
    } catch { return ['project', 'general', 'mcp', 'web']; }
  });
  // SAG Wiki is reached through MCP now; legacy SAG cards are presented as MCP.
  const cardTier = (card: EvidenceCardView): string => {
    const tier = card.tier ?? (card.sourceKind === 'sag' ? 'sag' : card.sourceKind === 'mcp' ? 'mcp'
      : card.sourceKind === 'web' ? 'web' : 'general');
    return tier === 'sag' ? 'mcp' : tier;
  };
  // Every located quote becomes a card — including self-referential and weakly
  // related ones — so the author can judge for themselves. They are marked and
  // ordered last instead of hidden; hiding them was how a real counter-example
  // ("only hints at the deposition") ended up looking like "nothing was found".
  const byRelevance = [...cards].sort((a, b) =>
    (b.relevance ?? 0) - (a.relevance ?? 0)
    || Number(Boolean(a.lowRelevance)) - Number(Boolean(b.lowRelevance))
    || Number(Boolean(a.selfReference)) - Number(Boolean(b.selfReference)));
  const independent = byRelevance.filter((card) => !card.selfReference);
  const selfRefCount = byRelevance.length - independent.length;
  const bySource = byRelevance.filter((card) => sourceFilter.includes(cardTier(card)));
  const visible = filter === 'all' ? bySource : bySource.filter((card) => card.verdict === filter);
  const staleCount = byRelevance.filter((card) => card.stale).length;
  const toggleSource = (tier: string) => {
    setSourceFilter((current) => {
      const next = current.includes(tier)
        ? current.filter((item) => item !== tier)
        : [...current, tier];
      // Never allow an empty selection: that silently hides every card.
      const final = next.length > 0 ? next : [tier];
      localStorage.setItem('evidence-writer:card-sources', JSON.stringify(final));
      return final;
    });
  };
  const collapsible = visible.length >= 2;
  const isExpanded = (id: number) => !collapsible || expandedCards.includes(id);
  const toggleCard = (id: number) => setExpandedCards((current) => (
    current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
  ));
  // Prefer the Chinese heading/title supplied by the source; fall back to a
  // readable file name or the web host instead of a raw path/URL.
  const sourceLabel = (card: EvidenceCardView): string => {
    // MCP/SAG hits may store the tool name ("SAG Wiki") as sourceHeading. The
    // real document lives in path — cite 《三国演义》, never the software.
    if (card.sourceKind === 'mcp' || card.sourceKind === 'sag' || card.tier === 'mcp') {
      const base = card.path.split(/[\\/]/).pop() ?? card.path;
      if (base && !/^mcp:\/\//i.test(base)) {
        const file = base.replace(/\.(pdf|md|markdown|docx?|txt|epub)$/i, '').trim();
        if (file) return file;
      }
    }
    if (card.sourceHeading?.trim()) return card.sourceHeading.trim();
    if (card.sourceKind === 'web' && card.url) {
      try { return new URL(card.url).hostname; } catch { return card.url; }
    }
    const base = card.path.split(/[\\/]/).pop() ?? card.path;
    const readable = base.replace(/\.(pdf|md|markdown|docx?|txt|epub)$/i, '');
    return card.libraryName ? `${card.libraryName} · ${readable}` : readable;
  };

  return (
    <aside className="panel evidence-panel">
      <div className="panel-head evidence-head">
        <div className="head-title">
          <span className="eyebrow">EVIDENCE CARDS</span>
          <h2>证据卡片 <span className="head-count">{byRelevance.length}</span></h2>
        </div>
        <div className="bundle-actions">
          <button type="button" className="action-btn small subtle" onClick={onExportBundle} disabled={cards.length === 0}>
            导出核验包
          </button>
          <label className="action-btn small subtle bundle-import">
            导入核验包
            <input
              type="file" accept="application/json,.json" hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) onImportBundle(file);
                event.target.value = '';
              }}
            />
          </label>
        </div>
      </div>

      {note && <div className="verify-note">{note}</div>}

      <div className="source-filter-strip" role="group" aria-label="证据来源筛选">
        <span className="source-filter-label">来源</span>
        {([
          ['project', '项目库'], ['general', '通用库'], ['mcp', 'MCP'],
          ['web', '联网'],
        ] as const).map(([tier, label]) => (
          <button
            key={tier}
            type="button"
            className={`source-chip ${sourceFilter.includes(tier) ? 'active' : ''}`}
            aria-pressed={sourceFilter.includes(tier)}
            onClick={() => toggleSource(tier)}
          >
            {label}
          </button>
        ))}
      </div>
      {selfRefCount > 0 && (
        <div className="selfref-kept-note">其中 {selfRefCount} 条为本稿自引，仅供比对</div>
      )}

      {conflicts.length > 0 && (
        <button
          type="button"
          className="conflict-banner"
          onClick={onConflictClick}
          title="同一论断出现不一致判定，需人工复核"
        >
          <span className="conflict-icon">!</span>
          <strong>检测到 {conflicts.length} 组判定冲突</strong>
          <small>需人工复核</small>
          <span className="arrow">›</span>
        </button>
      )}
      {staleCount > 0 && (
        <div className="stale-banner">⚠ {staleCount} 条引用的来源已变更，建议重新核验</div>
      )}

      <div className="summary-strip">
        {(['contradict', 'support', 'qualify', 'unclear'] as Verdict[]).map((verdict) => (
          <button
            key={verdict}
            type="button"
            className={`summary-chip ${verdictMeta[verdict].cls} ${filter === verdict ? 'selected' : ''}`}
            onClick={() => onFilter(filter === verdict ? 'all' : verdict)}
          >
            <span className="chip-icon">{verdictMeta[verdict].icon}</span>
            <span className="chip-count">{summary[verdict]}</span>
            <span className="chip-label">{verdictMeta[verdict].label.toLowerCase()}</span>
          </button>
        ))}
      </div>

      <div className="card-list">
        {visible.length === 0 && (
          <div className="empty-state">
            <span className="empty-glyph">◇</span>
            <p>还没有证据卡片</p>
            <small>检索片段 → 选中一句话 → 点击「核验选中句」</small>
          </div>
        )}
        {visible.map((card) => {
          const meta = verdictMeta[card.verdict] ?? verdictMeta.unclear;
          const isSag = card.sourceKind === 'sag' || card.documentId === null;
          const location = isSag
            ? `L${card.lineStart ?? 0}–${card.lineEnd ?? 0}`
            : card.page > 1 ? `p.${card.page}` : '文本';
          const expanded = isExpanded(card.id);
          return (
            <article key={card.id} className={`evidence-card ${meta.cls} ${card.stale ? 'stale' : ''} ${card.lowRelevance ? 'weak' : ''} ${expanded ? '' : 'collapsed'}`}>
              <div
                className={`card-top ${collapsible ? 'clickable' : ''}`}
                role={collapsible ? 'button' : undefined}
                tabIndex={collapsible ? 0 : undefined}
                aria-expanded={collapsible ? expanded : undefined}
                onClick={() => collapsible && toggleCard(card.id)}
                onKeyDown={(event) => {
                  if (collapsible && (event.key === 'Enter' || event.key === ' ')) {
                    event.preventDefault();
                    toggleCard(card.id);
                  }
                }}
              >
                <span className={`verdict-badge ${meta.cls}`}>
                  <span className="badge-icon">{meta.icon}</span>{meta.label}
                </span>
                <span className={`pill tier-${cardTier(card)}`}>
                  {cardTier(card) === 'project' ? '项目库' : cardTier(card) === 'general' ? '通用库' : cardTier(card) === 'mcp' ? '外部 MCP' : cardTier(card) === 'web' ? '联网核查' : '外部 MCP'}
                </span>
                {(() => {
                  // Old cards predate the strength field: derive a conservative
                  // fallback from the same objective signals, never from confidence.
                  const strength = card.strength ?? {
                    level: card.stale ? 'invalid' as const
                      : card.lowRelevance || card.selfReference ? 'weak' as const
                      : 'moderate' as const,
                    label: '', reasons: [] as string[],
                  };
                  const sm = strengthMeta[strength.level] ?? strengthMeta.moderate;
                  const tip = strength.reasons.length
                    ? `证据强度：${sm.label}\n依据：${strength.reasons.join('；')}`
                    : `证据强度：${sm.label}（${sm.hint}）`;
                  return (
                    <span className={`strength-badge strength-${sm.cls}`} title={tip}>
                      <span className="strength-label">锚定</span>{sm.label}
                    </span>
                  );
                })()}
                {card.lowRelevance && (
                  <span className="pill low-relevance" title="引文逐字存在，但与本句措辞重叠较弱；请自行判断是否采信">弱相关</span>
                )}
                {card.selfReference && (
                  <span className="pill self-ref" title="证据来自本稿自身，不能独立佐证，仅供比对">本稿自引</span>
                )}
                {(card.alsoSeenIn?.length ?? 0) > 0 && (
                  <span
                    className="pill also-seen"
                    title={card.alsoSeenIn!.map((entry) => `${entry.name}${entry.locator ? ` · ${entry.locator}` : ''}`).join('\n')}
                  >
                    {card.alsoSeenIn!.length + 1} 源印证
                  </span>
                )}
                {card.epistemicStatus && (
                  <span className={`epistemic-pill ${epistemicMeta[card.epistemicStatus].cls}`}>
                    {epistemicMeta[card.epistemicStatus].label}
                  </span>
                )}
                {card.reviewStatus && card.reviewStatus !== 'pending' && (
                  <span className={`review-pill ${card.reviewStatus}`}>
                    {card.reviewStatus === 'accepted' ? '已采纳' : card.reviewStatus === 'superseded' ? '已排除' : '已复核'}
                  </span>
                )}
                {collapsible && <span className="card-caret">{expanded ? '▾' : '▸'}</span>}
              </div>
              {expanded && (
                <>
                  {card.selfReference && (
                    <p className="self-ref-warning">本稿自引 · 仅供比对，不能独立佐证</p>
                  )}
                  <h3>{card.claim}</h3>
                  <blockquote>“{card.quote}”</blockquote>
                  {card.stanceNote && (
                    <p className="stance-note"><span className="eyebrow">本条证据说明</span>{card.stanceNote}</p>
                  )}
                  {card.strength && card.strength.reasons.length > 0 && (
                    <p className="strength-reasons">
                      <span className="eyebrow">证据强度依据 · {card.strength.label}</span>
                      {card.strength.reasons.join('；')}
                    </p>
                  )}
                  <button
                    type="button"
                    className="source-link"
                    title={card.url ?? card.path}
                    onClick={() => onOpenSource(card)}
                  >
                    <span className="doc-icon">▤</span>
                    <span className="source-label">{sourceLabel(card)}</span>
                    <span className="pill">{location}</span>
                    <span className="arrow">↗</span>
                  </button>
                  {(card.alsoSeenIn?.length ?? 0) > 0 && (
                    <div className="also-seen-list">
                      <span className="eyebrow">另有 {card.alsoSeenIn!.length} 源返回同一段原文</span>
                      {card.alsoSeenIn!.map((entry) => (
                        <div key={`${entry.name}-${entry.path}`} className="also-seen-row">
                          <span className="also-seen-name">{entry.name}</span>
                          <span className="also-seen-locator" title={entry.path}>
                            {entry.locator || entry.path}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  {card.suggestion && (
                    <div className="card-suggestion">
                      <div className="card-suggestion-head">
                        <span className="eyebrow">改写建议</span>
                        {card.suggestionStatus === 'accepted' && <span className="review-pill accepted">已采纳</span>}
                        {card.suggestionStatus === 'dismissed' && <span className="review-pill muted">已忽略</span>}
                      </div>
                      <p>{card.suggestion}</p>
                      <div className="card-suggestion-actions">
                        <button
                          type="button"
                          className="action-btn small"
                          onClick={() => onAdoptSuggestion(card)}
                        >
                          采纳到正文
                        </button>
                        <button
                          type="button"
                          className="action-btn small subtle"
                          onClick={() => onDismissSuggestion(card)}
                        >
                          {card.suggestionStatus === 'dismissed' ? '取消忽略' : '忽略'}
                        </button>
                      </div>
                    </div>
                  )}
                  <div className="card-foot">
                    <span>{isSag ? `MCP 行号引用 L${card.lineStart ?? 0}–${card.lineEnd ?? 0}` : `offset ${card.offsetStart}–${card.offsetEnd}`}</span>
                    <span>{card.stale ? card.staleReason : card.quoteExact ? '逐字引用' : '片段兜底'}</span>
                  </div>
                </>
              )}
            </article>
          );
        })}
      </div>
    </aside>
  );
}

export function SagPreview({ path, text, startLine, endLine, onClose }: {
  path: string;
  text: string;
  startLine?: number;
  endLine?: number;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal settings-modal" onClick={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <div>
            <span className="eyebrow">MCP 来源 · LINES {startLine ?? 1}–{endLine ?? 1}</span>
            <h3>{path.split(/[\\/]/).pop()}</h3>
          </div>
          <button type="button" className="action-btn small" onClick={onClose}>关闭</button>
        </div>
        <div className="sag-preview-body">
          <p className="mono">{path}</p>
          <pre>{text}</pre>
        </div>
      </div>
    </div>
  );
}

const conflictActionMeta: Record<ConflictAction, { label: string; hint: string }> = {
  accept_support: { label: '采纳支持', hint: '支持卡片标记为已采纳，其余标记为已排除' },
  accept_contradict: { label: '采纳矛盾', hint: '矛盾卡片标记为已采纳，其余标记为已排除' },
  accept_qualify: { label: '采纳限定', hint: '限定卡片标记为已采纳，其余标记为已排除' },
  keep_both: { label: '保留双方', hint: '全部卡片标记为已复核，冲突不再提醒' },
  dismiss: { label: '标记忽略', hint: '全部卡片标记为已复核，不改动判定' },
};

export function ConflictPanel({
  conflicts, decisions, busy, onResolve, onReopen, onClose,
}: {
  conflicts: ConflictGroup[];
  decisions: ConflictDecision[];
  busy: boolean;
  onResolve: (group: ConflictGroup, action: ConflictAction, note: string) => void;
  onReopen: (key: string) => void;
  onClose: () => void;
}) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const available = (group: ConflictGroup, verdict: string) => group.cards.some((card) => card.verdict === verdict);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal settings-modal conflict-modal" onClick={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <div>
            <span className="eyebrow">CONFLICT REVIEW</span>
            <h3>判定冲突 · {conflicts.length} 组待裁定 · {decisions.length} 组已裁定</h3>
          </div>
          <button type="button" className="action-btn small" onClick={onClose}>关闭</button>
        </div>
        <div className="conflict-list">
          {conflicts.map((group) => (
            <article key={group.key} className={`conflict-item ${group.severity}`}>
              <div className="conflict-item-head">
                <span className={`severity ${group.severity}`}>{group.severity === 'high' ? '高' : '中'}</span>
                <strong>{group.claim}</strong>
              </div>
              <p>{group.reason}</p>
              <div className="conflict-verdicts">
                {group.verdicts.map((verdict) => (
                  <span key={verdict} className={`pill ${verdict}`}>
                    {verdictMeta[verdict as Verdict]?.label ?? verdict} × {group.counts[verdict]}
                  </span>
                ))}
              </div>
              <div className="conflict-cards">
                {group.cards.map((card) => (
                  <div key={card.id} className="conflict-card-row">
                    <span className={`verdict-dot ${verdictMeta[card.verdict as Verdict]?.cls ?? 'unclear'}`} />
                    <span className={`pill ${card.verdict}`}>{verdictMeta[card.verdict as Verdict]?.label ?? card.verdict}</span>
                    <span className="mono small">#{card.id} {card.path?.split(/[\\/]/).pop()}</span>
                    <span className="conflict-quote">“{(card.quote ?? '').slice(0, 90)}”</span>
                  </div>
                ))}
              </div>
              <div className="conflict-rationale">
                <input
                  value={notes[group.key] ?? ''}
                  placeholder="裁定理由（可选，随证据集保存）"
                  onChange={(event) => setNotes((current) => ({ ...current, [group.key]: event.target.value }))}
                />
              </div>
              <div className="conflict-actions">
                {(['accept_support', 'accept_contradict', 'accept_qualify'] as ConflictAction[]).map((action) => {
                  const target = action.replace('accept_', '');
                  const enabled = available(group, target);
                  return (
                    <button
                      key={action}
                      type="button"
                      className="action-btn small subtle"
                      disabled={busy || !enabled}
                      title={enabled ? conflictActionMeta[action].hint : `本组没有 ${target} 卡片`}
                      onClick={() => onResolve(group, action, (notes[group.key] ?? '').trim())}
                    >
                      {conflictActionMeta[action].label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  className="action-btn small subtle"
                  disabled={busy}
                  onClick={() => onResolve(group, 'keep_both', (notes[group.key] ?? '').trim())}
                >保留双方</button>
                <button
                  type="button"
                  className="action-btn small subtle"
                  disabled={busy}
                  onClick={() => onResolve(group, 'dismiss', (notes[group.key] ?? '').trim())}
                >标记忽略</button>
              </div>
            </article>
          ))}
          {conflicts.length === 0 && <p className="muted">当前没有待裁定冲突</p>}
        </div>

        {decisions.length > 0 && (
          <div className="conflict-decided">
            <span className="eyebrow">DECIDED · 已写回证据集</span>
            {decisions.map((decision) => (
              <div key={decision.id} className="decision-row">
                <div>
                  <span className="pill">{conflictActionMeta[decision.action]?.label ?? decision.action}</span>
                  <strong>{decision.claim}</strong>
                  {decision.note && <p className="hint">{decision.note}</p>}
                </div>
                <button
                  type="button"
                  className="action-btn small subtle"
                  disabled={busy}
                  onClick={() => onReopen(decision.claim_key)}
                >重新打开</button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function AskPanel({ messages, busy, contextCount, selectionText, onAsk, onClearSelection, onClose }: {
  messages: AskMessage[];
  busy: boolean;
  contextCount: number;
  selectionText?: string;
  onAsk: (question: string) => void;
  onClearSelection: () => void;
  onClose: () => void;
}) {
  const [question, setQuestion] = useState('');
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal ask-modal" onClick={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <div><span className="eyebrow">ASK WITH CONTEXT</span><h3>就稿件提问 · {contextCount} 条证据上下文</h3></div>
          <button type="button" className="action-btn small" onClick={onClose}>关闭</button>
        </div>
        {selectionText && (
          <div className="ask-selection">
            <span className="eyebrow">SELECTED PASSAGE · 仅作背景，不作引用</span>
            <p>{selectionText}</p>
            <button type="button" className="text-link" onClick={onClearSelection}>清除选段</button>
          </div>
        )}
        <div className="ask-thread">
          {messages.length === 0 && <p className="muted">问题会连同当前勾选的证据一起发送；回答必须挂可回验的引用。</p>}
          {messages.map((message, index) => (
            <div key={`${message.role}-${index}`} className={`ask-message ${message.role}`}>
              <span className="ask-role">{message.role === 'user' ? '你' : '证据助手'}</span>
              <p>{message.content}</p>
            </div>
          ))}
        </div>
        <div className="ask-compose">
          <textarea
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && question.trim()) {
                onAsk(question.trim());
                setQuestion('');
              }
            }}
            placeholder="例如：这段关于合规风险的表述，证据是否充分？"
          />
          <button
            type="button"
            className="action-btn"
            disabled={busy || !question.trim()}
            onClick={() => { onAsk(question.trim()); setQuestion(''); }}
          >提问</button>
        </div>
      </div>
    </div>
  );
}

export function ReferencesPanel({ entries, onInsert, onClose }: {
  entries: BibliographyEntry[];
  onInsert: (entry: BibliographyEntry) => void;
  onClose: () => void;
}) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal references-modal" onClick={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <div><span className="eyebrow">REFERENCES</span><h3>参考文献 · {entries.length} 条</h3></div>
          <button type="button" className="action-btn small" onClick={onClose}>关闭</button>
        </div>
        <div className="reference-list">
          {entries.length === 0 && <p className="muted">未在稿件中找到 References / Bibliography / 参考文献 段落。</p>}
          {entries.map((entry) => (
            <article key={`${entry.key}-${entry.label}`} className="reference-card">
              <div className="reference-meta"><span className="pill">[{entry.label}]</span>{entry.year && <span className="pill">{entry.year}</span>}</div>
              <p>{entry.raw}</p>
              <button type="button" className="text-link" onClick={() => onInsert(entry)}>在光标处插入 [{entry.label}]</button>
            </article>
          ))}
        </div>
      </div>
    </div>
  );
}

export function UsagePanel({ data, cache, onRefresh, onClearCache, onClose }: {
  data: UsageData | null;
  cache: CacheStats | null;
  onRefresh: () => void;
  onClearCache: () => void;
  onClose: () => void;
}) {
  const used = data?.summary.totalTokens ?? 0;
  const quota = data?.account.quota ?? 0;
  const percent = quota > 0 ? Math.min(100, (used / quota) * 100) : 0;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal usage-modal" onClick={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <div><span className="eyebrow">LOCAL USAGE</span><h3>用量与本地额度</h3></div>
          <button type="button" className="action-btn small" onClick={onClose}>关闭</button>
        </div>
        {!data ? <p className="muted">正在读取用量…</p> : (
          <div className="usage-body">
            <div className="usage-total">
              <strong>{used.toLocaleString()}</strong> tokens · {data.summary.calls} 次模型调用
            </div>
            <div className="usage-bar"><span style={{ width: `${percent}%` }} /></div>
            <p className="hint">
              {quota > 0
                ? `本月额度 ${quota.toLocaleString()} tokens，剩余 ${data.account.remaining?.toLocaleString() ?? '—'}`
                : '未设额度（不限量）。可通过 EVIDENCE_WRITER_MONTHLY_TOKEN_QUOTA 设置本地上限。'}
            </p>
            <div className="usage-columns">
              <section>
                <h4>按工具</h4>
                {data.summary.byTool.map((bucket) => (
                  <div key={bucket.name} className="usage-row"><span>{bucket.name}</span><span>{bucket.calls} · {bucket.totalTokens}</span></div>
                ))}
                {data.summary.byTool.length === 0 && <p className="muted">暂无记录</p>}
              </section>
              <section>
                <h4>按模型</h4>
                {data.summary.byModel.map((bucket) => (
                  <div key={bucket.name} className="usage-row"><span>{bucket.name}</span><span>{bucket.calls} · {bucket.totalTokens}</span></div>
                ))}
                {data.summary.byModel.length === 0 && <p className="muted">暂无记录</p>}
              </section>
            </div>
            <div className="cache-block">
              <span className="eyebrow">VERIFICATION CACHE</span>
              <p className="hint">
                {cache
                  ? `${cache.entries} 条缓存 · 命中 ${cache.hits} 次（命中不再调用模型、不消耗 token）`
                  : '正在读取缓存统计…'}
              </p>
              <button type="button" className="action-btn small subtle" onClick={onClearCache} disabled={!cache?.entries}>
                清空核验缓存
              </button>
            </div>
            <button type="button" className="action-btn small subtle" onClick={onRefresh}>刷新</button>
          </div>
        )}
      </div>
    </div>
  );
}

export function ModelSettings({ status, onSave, embedded = false }: {
  status: Status | null;
  onSave: (patch: { baseUrl: string; model: string; apiKey?: string }) => Promise<void>;
  embedded?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!status) return;
    setBaseUrl(status.model.endpoint.replace(/\/chat\/completions$/, ''));
    setModel(status.model.model);
  }, [status]);

  const body = (
    <div className="settings-body">
      <label>Base URL<input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="http://127.0.0.1:11434/v1" /></label>
      <label>Model ID<input value={model} onChange={(e) => setModel(e.target.value)} placeholder="qwen2.5:14b-instruct" /></label>
      <label>API Key（本地模型可留空）<input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={status?.model.apiKeySet ? '已设置，留空则不修改' : 'sk-…'} /></label>
      <p className="hint">
        {status?.modelProbe
          ? `探测：${status.modelProbe.ok ? '可达' : '不可达'} · ${status.modelProbe.message}`
          : '保存后立即生效，无需重启。内网请填本地 Ollama / vLLM 地址。'}
      </p>
      {message && <p className="hint">{message}</p>}
      <button type="button" className="action-btn" onClick={async () => {
        try {
          const patch: { baseUrl: string; model: string; apiKey?: string } = { baseUrl, model };
          if (apiKey) patch.apiKey = apiKey;
          await onSave(patch);
          setMessage('已保存');
          setApiKey('');
        } catch (error) {
          setMessage(String(error));
        }
      }}>保存配置</button>
    </div>
  );

  if (embedded) return body;
  return (
    <>
      <button type="button" className={`model-pill ${status?.model.available ? 'ready' : ''}`} onClick={() => setOpen(true)}>
        <span className="dot" />
        {status?.model.available ? `${status.model.model}` : '未配置模型'}
      </button>
      {open && (
        <div className="modal-backdrop" onClick={() => setOpen(false)}>
          <div className="modal settings-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-head">
              <div><span className="eyebrow">MODEL SETTINGS</span><h3>模型端点</h3></div>
              <button type="button" className="action-btn small" onClick={() => setOpen(false)}>关闭</button>
            </div>
            {body}
          </div>
        </div>
      )}
    </>
  );
}

/** Live web verification is opt-in: enabling it allows claims/queries to reach a search provider. */
export function WebSearchSettings({ status, onChanged, embedded = false }: {
  status: Status | null;
  onChanged: () => void;
  embedded?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [provider, setProvider] = useState<WebSearchConfigView['provider']>('auto');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [apiKeySet, setApiKeySet] = useState(false);
  const [maxResults, setMaxResults] = useState(6);
  const [testQuery, setTestQuery] = useState('证据核查 测试');
  const [message, setMessage] = useState('');
  const [hits, setHits] = useState<Array<{ title: string; url: string; snippet: string }>>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open && !embedded) return;
    api<WebSearchConfigView & { ok: boolean }>('/api/web-search')
      .then((config) => {
        setEnabled(config.enabled);
        setProvider(config.provider);
        setApiKeySet(config.apiKeySet);
        setMaxResults(config.maxResults);
      })
      .catch((error: Error) => setMessage(error.message));
  }, [open, embedded]);

  const save = async (nextEnabled: boolean) => {
    setBusy(true);
    setMessage('');
    try {
      const patch: Record<string, unknown> = { enabled: nextEnabled, provider, maxResults };
      if (apiKey) patch.apiKey = apiKey;
      await put('/api/web-search', patch);
      setEnabled(nextEnabled);
      setApiKey('');
      setApiKeySet(Boolean(apiKey) || apiKeySet);
      setMessage(nextEnabled ? '联网核查已启用（最低优先级）' : '联网核查已关闭');
      onChanged();
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setBusy(true);
    setMessage('');
    setHits([]);
    try {
      const result = await post<{
        hits: Array<{ title: string; url: string; snippet: string }>;
        warning: string;
      }>('/api/web-search/test', { query: testQuery, enabled: true, provider, apiKey, maxResults: 3 });
      setHits(result.hits);
      setMessage(result.warning || `找到 ${result.hits.length} 条结果`);
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  const active = status?.web?.enabled ?? enabled;
  const body = (
    <div className="settings-body">
      <p className="hint">
        核查顺序：项目知识库 ＞ 通用知识库 ＞ 外部 MCP 知识库 ＞ 联网核查。
        仅在前面来源证据不足时才联网；联网结果标注来源与抓取时间，需人工复核。
      </p>
      <p className="hint warn-text">
        启用后，核验用的检索词会发送给搜索服务；涉密正文请先关闭。
      </p>
      <p className="hint auto-explain">
        <strong>自动模式</strong>：无需选择引擎。系统会并行调用知乎全网搜索与百度，结果不足时自动补充 Bing、DuckDuckGo，
        再按来源可信度、摘要质量与关键词覆盖度去重排序，只返回最靠谱的结果。单个引擎失败不影响整体。
      </p>
      <button type="button" className="action-btn small subtle" onClick={() => setAdvancedOpen((value) => !value)}>
        {advancedOpen ? '收起高级设置' : '高级设置（手动指定引擎 / API Key / 结果数）'}
      </button>
      {advancedOpen && (
        <div className="advanced-settings">
          <label>
            搜索服务（默认自动；手动指定仅用于调试或特殊网络）
            <select value={provider} onChange={(event) => setProvider(event.target.value as WebSearchConfigView['provider'])}>
              <option value="auto">自动聚合（推荐，无需选择）</option>
              <option value="zhihu">知乎全网搜索（质量最高，需 Access Secret）</option>
              <option value="baidu">百度（无需 Key，中文检索）</option>
              <option value="bing">Bing（无需 Key，中文长词会退化）</option>
              <option value="duckduckgo">DuckDuckGo（无需 Key）</option>
              <option value="tavily">Tavily</option>
              <option value="serper">Serper</option>
              <option value="brave">Brave Search</option>
            </select>
          </label>
          <p className="hint">
            自动模式下的知乎全网搜索优先读环境变量 ZHIHU_ACCESS_SECRET（不落盘，最安全）；也可在下方填写。
            返回知乎专栏、门户与政府网站等全网来源，摘要更长、比百科更适合回验。
          </p>
          <label>
            API Key（知乎可留空，走环境变量；DuckDuckGo/百度/Bing 无需）
            <input type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)}
              placeholder={apiKeySet ? '已设置，留空则不修改' : '粘贴搜索服务 Key'} />
          </label>
          <label>
            单次结果数
            <input type="number" min={1} max={20} value={maxResults}
              onChange={(event) => setMaxResults(Number(event.target.value))} />
          </label>
        </div>
      )}
      <label>
        测试检索词
        <input value={testQuery} onChange={(event) => setTestQuery(event.target.value)} />
      </label>
      {message && <p className="hint">{message}</p>}
      {hits.map((hit) => (
        <p className="hint" key={hit.url}>
          <a href={hit.url} target="_blank" rel="noreferrer">{hit.title || hit.url}</a>
          {' — '}{hit.snippet.slice(0, 160)}
        </p>
      ))}
      <div className="row-actions">
        <button type="button" className="action-btn" disabled={busy} onClick={() => void save(!enabled)}>
          {enabled ? '关闭联网核查' : '启用联网核查'}
        </button>
        <button type="button" className="action-btn small subtle" disabled={busy} onClick={() => void test()}>
          测试检索
        </button>
      </div>
    </div>
  );

  if (embedded) return body;
  return (
    <>
      <button
        type="button"
        className={`status-chip ${active ? 'on' : ''}`}
        title="联网核查设置（最低优先级，默认关闭）"
        onClick={() => setOpen(true)}
      >
        联网 {active ? 'ON' : 'OFF'}
      </button>
      {open && (
        <div className="modal-backdrop" onClick={() => setOpen(false)}>
          <div className="modal settings-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-head">
              <div><span className="eyebrow">LIVE WEB CHECK</span><h3>联网核查</h3></div>
              <button type="button" className="action-btn small" onClick={() => setOpen(false)}>关闭</button>
            </div>
            {body}
          </div>
        </div>
      )}
    </>
  );
}
