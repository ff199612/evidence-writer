import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError, api, del, download, downloadWithMeta, patch, post, put,
  type AskMessage, type BatchResult, type BibliographyEntry, type CacheStats, type ConflictAction,
  type ConflictDecision, type ConflictGroup,
  type CardAdoptionRequest, type CowriteResult, type Draft, type EditorInsertion, type EditorRange, type EvidenceCardView, type EvidenceTier,
  type LibraryView, type McpSourceView, type ProjectView, type SearchHit, type Status,
  type Suggestion, type TieredResult, type UsageData, type Verdict,
} from './api';
import {
  AskPanel, BatchPanel, ConflictPanel, EvidencePanel, LibraryPanel,
  ParagraphInspectPanel, ReferencesPanel, SagPreview,
} from './panels';
import { paragraphMarksFromBatch, type ParagraphMark } from './decoration-data';
import { NoticeBar, TopBar } from './TopBar';
import { DraftSaver } from './draft-save';
import { htmlToPlainText, planAdoption } from './card-adopt';
import type { SettingsTab } from './SettingsCenter';

const Editor = lazy(() => import('./Editor').then((module) => ({ default: module.Editor })));
const PdfPreview = lazy(() => import('./PdfPreview'));
const ImportPanel = lazy(() => import('./ImportPanel'));
const SettingsCenter = lazy(() => import('./SettingsCenter'));
const LibraryManager = lazy(() => import('./LibraryManager'));
const ProjectManager = lazy(() => import('./ProjectManager'));

const DEFAULT_HTML = '<h1>证据写作台</h1><p>检索左侧文献片段，选中一句话即可核验；或者生成一段自带出处的草稿。</p>';
const EXAMPLE_TEXT = `证据锚定写作要求每个论断都能回溯到原始文献。本研究采用本地索引与逐字引文回验相结合的方法：先对参考文献建立带页码和字符偏移的索引，再由模型生成带有来源指针的段落，最后对每条引文做机器校验。校验不通过的引用会被直接丢弃，而不是标注后保留。`;

type Preview =
  | { kind: 'pdf'; docId: number; page: number; path: string; quote?: string; offsetStart?: number; offsetEnd?: number }
  | { kind: 'sag'; path: string; text: string; startLine?: number; endLine?: number };

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch] ?? ch);
}

function plainToHtml(text: string, markerMap: Record<string, number>): string {
  let html = escapeHtml(text);
  for (const [marker, passageId] of Object.entries(markerMap)) {
    const escapedMarker = escapeHtml(marker);
    html = html.split(escapedMarker).join(
      `<span data-evidence-ref="" class="evidence-ref" data-passage-id="${passageId}">${escapedMarker}</span>`
    );
  }
  return html.split(/\n{2,}/).map((paragraph) => `<p>${paragraph.replace(/\n/g, '<br>')}</p>`).join('');
}

export default function App() {
  const [status, setStatus] = useState<Status | null>(null);
  const [libraries, setLibraries] = useState<LibraryView[]>([]);
  const [mcpSources, setMcpSources] = useState<McpSourceView[]>([]);
  const [activeLibraryId, setActiveLibraryId] = useState<number | null>(null);
  const [projectLibraryId, setProjectLibraryId] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [tiered, setTiered] = useState<TieredResult | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [draftId, setDraftId] = useState<number | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [draftTitle, setDraftTitle] = useState('未命名草稿');
  const [initialHtml, setInitialHtml] = useState(DEFAULT_HTML);
  const latestHtml = useRef(DEFAULT_HTML);
  const [editorKey, setEditorKey] = useState(0);
  const [cards, setCards] = useState<EvidenceCardView[]>([]);
  const [filter, setFilter] = useState<Verdict | 'all'>('all');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [verifyNote, setVerifyNote] = useState('');
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  /**
   * Set when the server refused a write because it would have thrown away most of
   * the body. The content stays queued in the saver; nothing is written until the
   * user answers.
   */
  const [shrinkGuard, setShrinkGuard] = useState<{ previousChars: number; nextChars: number } | null>(null);
  const [batch, setBatch] = useState<BatchResult | null>(null);
  const [conflicts, setConflicts] = useState<ConflictGroup[]>([]);
  const [decisions, setDecisions] = useState<ConflictDecision[]>([]);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [jumpTo, setJumpTo] = useState<number | null>(null);
  const [askOpen, setAskOpen] = useState(false);
  const [askMessages, setAskMessages] = useState<AskMessage[]>([]);
  const [askSelection, setAskSelection] = useState('');
  const [referencesOpen, setReferencesOpen] = useState(false);
  const [references, setReferences] = useState<BibliographyEntry[]>([]);
  const [usage, setUsage] = useState<UsageData | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('model');
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const [insertion, setInsertion] = useState<EditorInsertion | null>(null);
  const [cardAdoption, setCardAdoption] = useState<CardAdoptionRequest | null>(null);
  const [verifyMarks, setVerifyMarks] = useState<ParagraphMark[]>([]);
  const [highlightKeywords, setHighlightKeywords] = useState<string[]>([]);
  const [inspectParagraph, setInspectParagraph] = useState<number | null>(null);
  const [page, setPage] = useState<'writer' | 'library' | 'projects'>('writer');
  const [libraryTab, setLibraryTab] = useState<'project' | 'general' | 'mcp'>('general');
  const [importOpen, setImportOpen] = useState(false);
  const [importLockedLibrary, setImportLockedLibrary] = useState<number | null>(null);
  const [importMode, setImportMode] = useState<'draft' | 'evidence'>('draft');
  const [activeTiers, setActiveTiers] = useState<EvidenceTier[]>(() => {
    // v2 adds the MCP tier. The v1 whitelist hard-coded ['project','general','web'],
    // so nobody who saved tiers before this fix could ever query SAG from the UI —
    // the verify request silently omitted 'mcp' even though the backend supported it.
    // Migrate the v1 choice by adding mcp once, then honour whatever the user picks.
    const allowed = ['project', 'general', 'mcp', 'web'];
    const defaults: EvidenceTier[] = ['project', 'general', 'mcp'];
    try {
      const current = localStorage.getItem('evidence-writer:tiers:v2');
      if (current !== null) {
        const parsed = JSON.parse(current) as EvidenceTier[];
        const filtered = (parsed ?? []).filter((tier) => allowed.includes(tier));
        return filtered.length ? filtered : defaults;
      }
      const legacy = JSON.parse(localStorage.getItem('evidence-writer:tiers') ?? 'null') as EvidenceTier[] | null;
      const migrated = (legacy ?? []).filter((tier) => allowed.includes(tier));
      if (!migrated.includes('mcp')) migrated.push('mcp');
      localStorage.setItem('evidence-writer:tiers:v2', JSON.stringify(migrated));
      return migrated.length ? migrated : defaults;
    } catch { return defaults; }
  });
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);
  const lastMentionLoad = useRef(0);
  /**
   * Autosave lives in a tested state machine (`draft-save.ts`) rather than in a
   * ref plus a `setTimeout`: the in-flight window and the "content unchanged"
   * check are the parts that silently lose work when they are wrong.
   */
  /**
   * A refused shrink is a question, not an error: the save is well-formed and the
   * body is still queued, so it must not be reported as "保存失败". Every other
   * rejection is a real failure and gets the notice bar.
   */
  const handleSaveError = useCallback((error: unknown) => {
    if (error instanceof ApiError && error.code === 'DRAFT_SHRINK_GUARD') {
      setShrinkGuard({
        previousChars: Number(error.payload.previousChars ?? 0),
        nextChars: Number(error.payload.nextChars ?? 0),
      });
      return;
    }
    setNotice(`保存失败：${error}`);
  }, []);

  const saver = useMemo(() => new DraftSaver({
    save: (snapshot, options) => put(`/api/drafts/${snapshot.draftId}`, {
      content: snapshot.html,
      title: snapshot.title,
      // Only ever true right after the user confirmed losing the text.
      ...(options.force ? { force: true } : {}),
    }),
    onSaved: () => {
      setSavedAt(new Date());
      setShrinkGuard(null);
    },
    onError: handleSaveError,
  }), [handleSaveError]);
  /** Cancels the previous long-running request so a project switch cannot land stale results. */
  const inflight = useRef<AbortController | null>(null);

  /**
   * Overwrite despite the guard. The user has just been shown the before/after, so
   * this is the one place `force` is legitimate — and the server still snapshots
   * the outgoing body first.
   */
  const confirmShrinkOverwrite = useCallback(() => {
    void saver.flushNow({ force: true });
  }, [saver]);

  const dismissShrinkGuard = useCallback(() => {
    setShrinkGuard(null);
    // The text stays in the editor and in the saver's queue; the next edit asks again.
    setNotice('已取消这次保存，改动仍留在编辑器中，尚未写入服务器');
  }, []);

  const refreshStatus = useCallback(() => {
    api<Status>('/api/status').then(setStatus).catch((error) => setNotice(String(error)));
  }, []);

  const refreshLibraries = useCallback(() => api<{ libraries: LibraryView[]; mcpSources: McpSourceView[] }>('/api/libraries')
    .then((result) => {
      setLibraries(result.libraries);
      setMcpSources(result.mcpSources ?? []);
      setActiveLibraryId((current) => current ?? result.libraries[0]?.id ?? null);
    })
    .catch((error) => setNotice(String(error))), []);

  const refreshProjects = useCallback(() => api<{ projects: ProjectView[] }>('/api/projects')
    .then((result) => {
      setProjects(result.projects);
      setDrafts(result.projects.map(({ id, title, content, updated_at }) => ({ id, title, content, updated_at })));
    })
    .catch((error) => setNotice(String(error))), []);

  const refreshProjectLibrary = useCallback((draftId: number | null) => {
    if (!draftId) { setProjectLibraryId(null); return; }
    api<{ library: LibraryView }>(`/api/libraries/project?draftId=${draftId}`)
      .then((result) => {
        setProjectLibraryId(result.library.id);
        setLibraries((current) => current.some((lib) => lib.id === result.library.id)
          ? current : [...current, result.library]);
      })
      .catch(() => setProjectLibraryId(null));
  }, []);

  const refreshCards = useCallback((id: number | null) => {
    if (!id) return;
    api<{ cards: EvidenceCardView[] }>(`/api/cards?draftId=${id}`)
      .then((result) => setCards(result.cards))
      .catch(() => { /* keep existing cards */ });
  }, []);

  const refreshConflicts = useCallback((id: number | null) => {
    const path = id ? `/api/conflicts?draftId=${id}` : '/api/conflicts';
    api<{ conflicts: ConflictGroup[]; decisions?: ConflictDecision[] }>(path)
      .then((result) => {
        setConflicts(result.conflicts);
        setDecisions(result.decisions ?? []);
      })
      .catch(() => { setConflicts([]); setDecisions([]); });
  }, []);

  // Never lose the last edit: warn on unload and flush with keepalive while the page hides.
  useEffect(() => {
    const flush = () => {
      const pending = saver.forUnload();
      if (!pending) return;
      // keepalive lets the request survive the page being torn down. `forUnload`
      // still reports an in-flight write, because that request may never land.
      // Deliberately no `force`: a page-hide is the one moment the server must not
      // let a truncated body through, since nobody can be asked to confirm it.
      fetch(`/api/drafts/${pending.draftId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: pending.html, title: pending.title }),
        keepalive: true,
      }).catch(() => undefined);
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!saver.hasUnsaved) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', flush);
      flush();
      saver.dispose();
      inflight.current?.abort();
    };
  }, [saver]);

  useEffect(() => {
    refreshStatus();
    refreshLibraries();
    refreshProjects();
    api<{ cache: CacheStats }>('/api/cache').then((result) => setCacheStats(result.cache)).catch(() => undefined);
    api<{ drafts: Draft[] }>('/api/drafts')
      .then(async (result) => {
        setDrafts(result.drafts);
        let draft = result.drafts[0];
        if (!draft) {
          const created = await post<{ draft: Draft }>('/api/drafts', { title: '未命名草稿' });
          draft = created.draft;
          setDrafts([draft]);
        }
        const loadedHtml = draft.content || '<p></p>';
        setDraftId(draft.id);
        setDraftTitle(draft.title);
        setInitialHtml(loadedHtml);
        // `latestHtml` starts as the placeholder draft. Saving anything before the
        // first edit reads it, so it must hold the loaded manuscript from here on.
        latestHtml.current = loadedHtml;
        // The editor takes `content` only at mount, so remount once the real
        // manuscript is known. Without this the first screen shows a placeholder
        // whenever the lazily-loaded editor chunk wins the race against the fetch.
        setEditorKey((key) => key + 1);
        saver.openDraft({ draftId: draft.id, html: loadedHtml, title: draft.title });
        refreshProjectLibrary(draft.id);
        refreshCards(draft.id);
        refreshConflicts(draft.id);
        refreshProjects();
      })
      .catch((error) => setNotice(String(error)));
  }, [refreshStatus, refreshLibraries, refreshProjects, refreshProjectLibrary, refreshCards, refreshConflicts, saver]);

  /** Switch the editor to a manuscript created by batch import without leaking a pending autosave. */
  const openImportedDraft = (draft: Draft) => {
    const html = draft.content || '<p></p>';
    // Switching drafts used to clear the debounce timer without writing, so a
    // pending keystroke or a rename on the previous draft vanished.
    const orphan = saver.openDraft({ draftId: draft.id, html, title: draft.title });
    if (orphan) {
      put(`/api/drafts/${orphan.draftId}`, { content: orphan.html, title: orphan.title })
        .catch((error) => setNotice(`上一份稿件的最后修改未保存：${error}`));
    }
    setDraftId(draft.id);
    setDrafts((current) => current.some((item) => item.id === draft.id) ? current : [...current, draft]);
    setDraftTitle(draft.title);
    latestHtml.current = html;
    setInitialHtml(html);
    setEditorKey((key) => key + 1);
    setPage('writer');
    setCards([]);
    setBatch(null);
    setVerifyMarks([]);
    setHighlightKeywords([]);
    setConflicts([]);
    setDecisions([]);
    setInspectParagraph(null);
    setJumpTo(null);
    setSavedAt(null);
    setNotice(`已打开稿件「${draft.title}」，可继续召回证据或核验`);
    refreshProjectLibrary(draft.id);
    refreshCards(draft.id);
    refreshConflicts(draft.id);
  };

  const openProject = async (id: number) => {
    try {
      const result = await api<{ draft: Draft }>(`/api/drafts/${id}`);
      openImportedDraft(result.draft);
    } catch (error) {
      setNotice(String(error));
    }
  };

  const handleChange = (html: string) => {
    latestHtml.current = html;
    // Editing invalidates cached per-paragraph verdicts; re-run full verification.
    setVerifyMarks((current) => (current.length ? [] : current));
    if (draftId) saver.edit({ draftId, html, title: draftTitle });
  };

  /** Abort whatever is still running and hand back a fresh signal. */
  const startRequest = () => {
    inflight.current?.abort();
    const controller = new AbortController();
    inflight.current = controller;
    return controller.signal;
  };

  const isAbort = (error: unknown) => (error as { name?: string } | null)?.name === 'AbortError';

  const runSearch = async () => {
    if (!query.trim()) return;
    const signal = startRequest();
    setBusy(true);
    try {
      const params = new URLSearchParams({
        q: query.trim(), limit: '8', tiers: activeTiers.join(','),
      });
      if (draftId) params.set('draftId', String(draftId));
      const result = await api<TieredResult>(`/api/search/tiered?${params.toString()}`, { signal });
      setTiered(result);
      const auto = (['project', 'general'] as const)
        .flatMap((key) => result.tiers[key] ?? [])
        .filter((hit) => typeof hit.passageId === 'number')
        .slice(0, 8)
        .map((hit) => hit.passageId!);
      setSelected(new Set(auto));
      const counts = result.counts;
      const mcpCount = (counts.mcp ?? 0) + (counts.sag ?? 0);
      setNotice(`分级召回 ${result.count} 条：项目 ${counts.project} / 通用 ${counts.general} / MCP ${mcpCount} / 联网 ${counts.web ?? 0} / 派生副本 ${counts.derived ?? 0}（不计入独立证据），已勾选 ${auto.length} 条证据（外部来源需人工复核）`);
    } catch (error) {
      if (!isAbort(error)) setNotice(String(error));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (id: number) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleTier = (tier: EvidenceTier) => {
    setActiveTiers((current) => {
      const next = current.includes(tier)
        ? (current.length === 1 ? current : current.filter((item) => item !== tier))
        : [...current, tier];
      localStorage.setItem('evidence-writer:tiers:v2', JSON.stringify(next));
      return next;
    });
    setNotice('比对维度已更新，请重新检索或召回');
  };

  const verifySelection = async (text: string) => {
    if (!text) { setNotice('请先在编辑器中选中一句话'); return; }
    setBusy(true);
    // No evidence is required up front: verify_claim auto-retrieves with the claim as query.
    // Explicitly checked passages remain an optional narrowing of that retrieval.
    // Web tier follows the global opt-in switch, never enabled implicitly.
    const webOn = status?.web?.enabled === true;
    const verifyTiers = webOn && !activeTiers.includes('web')
      ? [...activeTiers, 'web' as EvidenceTier]
      : activeTiers;
    setNotice(selected.size === 0
      ? `核验中…自动按选中文字分级召回${webOn ? '（含联网兜底，检索词将发给搜索服务）' : ''}`
      : '核验中…');
    setVerifyNote('');
    const signal = startRequest();
    try {
      const result = await post<{
        verdict: Verdict;
        reason: string;
        evidenceCards: EvidenceCardView[];
        rejected: unknown[];
        passagesConsidered?: Array<{ sourceKind?: string; selfReference?: boolean }>;
        search?: {
          query: string;
          keywords: string[];
          hops?: number;
          rewritten?: string[];
          semanticHits?: number;
          externalGate?: { consulted: boolean; reason: string; independentLocal: number };
          mcp?: Array<{ name: string; hits: number; queries: number; merged?: number; error?: string }>;
        };
        cache?: { hit: boolean };
      }>('/api/verify', {
        claim: text,
        passageIds: selected.size > 0 ? [...selected] : undefined,
        draftId: draftId ?? undefined,
        tiers: verifyTiers,
        includeWeb: webOn,
      }, signal);
      // The panel must show only the cards produced by THIS verification.
      // Re-fetching every card for the draft (refreshCards) leaked in cards
      // from previously verified sentences, which cannot support the new claim.
      setCards(result.evidenceCards);
      refreshConflicts(draftId);
      refreshUsage();
      const independentCount = result.evidenceCards.filter((card) => !card.selfReference).length;
      const considered = result.passagesConsidered ?? [];
      const webHits = considered.filter((p) => p.sourceKind === 'web').length;
      const rewritten = result.search?.rewritten ?? [];
      const gate = result.search?.externalGate;
      const mcpTrace = result.search?.mcp ?? [];
      const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value);
      // Pinned above the cards: compact retrieval summary without raw query terms.
      const parts: string[] = [
        result.verdict,
        `独立证据 ${independentCount}`,
        `丢弃 ${result.rejected?.length ?? 0}`,
      ];
      if (independentCount < result.evidenceCards.length) {
        parts.push(`本稿自引 ${result.evidenceCards.length - independentCount}`);
      }
      if (considered.length) parts.push(`已查 ${considered.length}${webHits ? `（联网 ${webHits}）` : ''}`);
      if (rewritten.length) parts.push(`改写 ${Math.min(rewritten.length, 4)} 角度`);
      if (result.search?.semanticHits) parts.push(`语义召回 ${result.search.semanticHits}`);
      // External tiers are gated: "0 external snippets" may mean "never asked",
      // which is a different problem from "asked and got nothing". Say which.
      if (gate) {
        if (!gate.consulted) parts.push(`未问外部（${clip(gate.reason, 18)}）`);
        else if (mcpTrace.length === 0) parts.push('已问外部 · 无可用来源');
      }
      if (mcpTrace.length) {
        const mcpHits = mcpTrace.reduce((sum, item) => sum + (item.hits ?? 0), 0);
        const deduped = mcpTrace.reduce((sum, item) => sum + (item.merged ?? 0), 0);
        const failures = mcpTrace.filter((item) => item.error).length;
        parts.push(`外部 ${mcpTrace.length} 源 ${mcpHits} 命中${deduped ? `（合并 ${deduped} 源）` : ''}${failures ? ` · ${failures} 源异常` : ''}`);
      }
      if (result.cache?.hit) parts.push('缓存命中');
      setNotice('');
      // Keep this strip short and low-key: the full reasoning lives on the cards
      // themselves. A red banner repeating the verdict drowned out the evidence.
      setVerifyNote(parts.join(' · '));
    } catch (error) {
      if (!isAbort(error)) setNotice(String(error));
    } finally {
      setBusy(false);
    }
  };

  const verifyFull = async (text: string) => {
    if (!text.trim()) { setNotice('正文为空，无法核验'); return; }
    setBusy(true);
    const webOn = status?.web?.enabled === true;
    const verifyTiers = webOn && !activeTiers.includes('web')
      ? [...activeTiers, 'web' as EvidenceTier]
      : activeTiers;
    setNotice('全文逐段核验中，段落较多时需要一点时间…');
    const signal = startRequest();
    try {
      const result = await post<BatchResult & { cache?: { hit: boolean } }>('/api/verify-document', {
        text,
        passageIds: selected.size > 0 ? [...selected] : undefined,
        maxParagraphs: 20, draftId: draftId ?? undefined,
        tiers: verifyTiers,
        includeWeb: webOn,
      }, signal);
      if (!result.ok) { setNotice(result.error ?? '核验失败'); return; }
      setBatch(result);
      setVerifyMarks(paragraphMarksFromBatch(result));
      setConflicts(result.conflicts ?? []);
      // Keep the panel scoped to this run as well: only cards produced by this
      // full-text verification, never leftovers from earlier verifications.
      setCards((result.paragraphs ?? []).flatMap((paragraph) => paragraph.evidenceCards ?? []));
      refreshUsage();
      const distribution = result.distribution ?? {};
      const cacheTag = result.cache?.hit ? ' · 缓存命中，未消耗 token' : '';
      setNotice(`全文核验完成：支持 ${distribution.support ?? 0} · 矛盾 ${distribution.contradict ?? 0} · 限定 ${distribution.qualify ?? 0} · 不明 ${distribution.unclear ?? 0}；问题段落 ${result.problemParagraphs.length} 段${cacheTag}`);
    } catch (error) {
      if (!isAbort(error)) setNotice(String(error));
    } finally {
      setBusy(false);
    }
  };

  const generate = async (text: string) => {
    if (!activeLibraryId) { setNotice('先选择一个证据库'); return; }
    setBusy(true);
    setNotice('生成中…未勾选证据时将按主题自动召回');
    const signal = startRequest();
    try {
      const result = await post<{
        draftId: number;
        content: string;
        cards: EvidenceCardView[];
        markerMap?: Record<string, number>;
        dropped: unknown[];
      }>('/api/draft', {
        topic: text || query || '证据写作',
        instruction: '中文学术写作，简洁严谨，不超出所给证据',
        passageIds: selected.size > 0 ? [...selected] : undefined,
        draftId: draftId ?? undefined,
      }, signal);
      const html = plainToHtml(result.content, result.markerMap ?? {});
      setDraftId(result.draftId);
      latestHtml.current = html;
      setInitialHtml(html);
      setEditorKey((key) => key + 1);
      setVerifyMarks([]);
      setBatch(null);
      setCards(result.cards);
      refreshConflicts(result.draftId);
      setNotice(`生成 ${result.cards.length} 条证据卡片，剔除 ${result.dropped?.length ?? 0} 个无出处段落`);
    } catch (error) {
      if (!isAbort(error)) setNotice(String(error));
    } finally {
      setBusy(false);
    }
  };

  const refreshUsage = useCallback(() => {
    api<UsageData>('/api/usage').then(setUsage).catch((error) => setNotice(String(error)));
    api<{ cache: CacheStats }>('/api/cache').then((result) => setCacheStats(result.cache)).catch(() => undefined);
  }, []);

  const openSettings = useCallback((tab: SettingsTab) => {
    setSettingsTab(tab);
    setSettingsOpen(true);
    if (tab === 'system') refreshUsage();
  }, [refreshUsage]);

  const clearCache = useCallback(async () => {
    try {
      const result = await del<{ cleared: number }>('/api/cache');
      setNotice(`已清空 ${result.cleared} 条核验缓存`);
      refreshUsage();
    } catch (error) { setNotice(String(error)); }
  }, [refreshUsage]);

  /** Flat view of the four tiers, used when jumping from a citation card to its source. */
  const hits = useMemo<SearchHit[]>(() => tiered
    ? [...Object.values(tiered.tiers).flat(), ...(tiered.derived?.hits ?? [])]
    : [], [tiered]);

  const flushDraft = () => {
    void saver.flushNow();
  };

  const switchPage = (next: 'writer' | 'library' | 'projects') => {
    if (next === page) return;
    if (page === 'writer') {
      flushDraft();
      setInitialHtml(latestHtml.current);
      setEditorKey((key) => key + 1);
    }
    if (next === 'projects') {
      refreshProjects();
      refreshLibraries();
    }
    setPage(next);
  };

  const recallFromDraft = async (text: string) => {
    if (!text.trim()) { setNotice('正文为空，无法召回'); return; }
    setBusy(true);
    setNotice('正在从正文提取上下文并召回证据…');
    try {
      const result = await post<{
        ok: boolean;
        keywords: string[];
        query: string;
        suggestions: SearchHit[];
        count: number;
      }>('/api/recall', {
        text, source: 'both', limit: 12,
        tiers: activeTiers, draftId: draftId ?? undefined,
      });
      const suggestions = result.suggestions ?? [];
      const tiers: TieredResult['tiers'] = { project: [], general: [], mcp: [], sag: [], web: [] };
      for (const hit of suggestions) {
        let tier = hit.tier ?? (hit.source === 'sag' ? 'sag' : hit.source === 'mcp' ? 'mcp' : 'general');
        if (tier === 'sag') tier = 'mcp'; // SAG Wiki is reached through MCP now.
        tiers[tier].push(hit);
      }
      setQuery(result.query);
      setTiered({
        query: result.query,
        count: result.count ?? suggestions.length,
        counts: {
          project: tiers.project.length,
          general: tiers.general.length,
          mcp: tiers.mcp.length,
          sag: tiers.sag.length,
          web: tiers.web.length,
        },
        tiers,
        warnings: [],
      });
      setHighlightKeywords(result.keywords ?? []);
      const auto = suggestions
        .filter((hit) => hit.passageId)
        .slice(0, 8)
        .map((hit) => hit.passageId!);
      setSelected(new Set(auto));
      setNotice(`上下文召回：${result.keywords.join(' / ') || '无关键词'} · ${result.count} 条候选，已勾选 ${auto.length} 条`);
    } catch (error) {
      setNotice(String(error));
    } finally {
      setBusy(false);
    }
  };

  const ask = async (question: string) => {
    const prior = askMessages;
    const shownQuestion = askSelection
      ? `针对选段「${askSelection.slice(0, 120)}${askSelection.length > 120 ? '…' : ''}」：${question}`
      : question;
    setAskMessages((current) => [...current, { role: 'user', content: shownQuestion }]);
    setBusy(true);
    try {
      const result = await post<{
        answer: string;
        evidenceCards: EvidenceCardView[];
        warning?: string;
        rejected?: unknown[];
      }>('/api/ask', {
        question,
        messages: prior,
        selectionText: askSelection || undefined,
        passageIds: [...selected],
        draftId: draftId ?? undefined,
        tiers: activeTiers,
        includeWeb: status?.web?.enabled === true,
      });
      const count = result.evidenceCards?.length ?? 0;
      const suffix = count ? `\n\n（可回验证据 ${count} 条${result.rejected?.length ? `，剔除 ${result.rejected.length} 条伪造引用` : ''}）` : '';
      setAskMessages((current) => [...current, {
        role: 'assistant',
        content: `${result.answer}${result.warning ? `\n\n${result.warning}` : ''}${suffix}`,
      }]);
      setCards((current) => [...(result.evidenceCards ?? []), ...current]);
      refreshConflicts(draftId);
      refreshUsage();
    } catch (error) {
      setNotice(String(error));
    } finally {
      setBusy(false);
    }
  };

  const autocomplete = async (before: string, after: string, _range: EditorRange) => {
    setSuggestion(null);
    setBusy(true);
    try {
      const result = await post<{
        suggestion: string;
        evidenceBacked: boolean;
        warning?: string;
      }>('/api/autocomplete', {
        prefix: before,
        suffix: after,
        passageIds: [...selected],
      });
      setSuggestion({
        text: result.suggestion ?? '',
        evidenceBacked: Boolean(result.evidenceBacked),
        warning: result.warning,
      });
      refreshUsage();
    } catch (error) {
      setNotice(String(error));
    } finally {
      setBusy(false);
    }
  };

  const acceptSuggestion = () => {
    if (!suggestion?.text) return;
    setInsertion({ html: escapeHtml(suggestion.text), mode: 'insert', token: Date.now() });
    setSuggestion(null);
    setNotice('补全已插入；可继续核验该段');
  };

  const exportBundle = async () => {
    const passageIds = [...new Set(
      cards.map((card) => card.passageId).filter((id): id is number => typeof id === 'number')
    )].slice(0, 12);
    if (passageIds.length === 0) {
      setNotice('当前卡片没有可回验的 passageId，无法导出核验包');
      return;
    }
    try {
      const result = await post<{ ok: boolean; json?: string; error?: string; passageCount?: number }>(
        '/api/verification-bundle/export',
        { passageIds, claim: cards[0]?.claim, draftId: draftId ?? undefined }
      );
      if (!result.ok || !result.json) {
        setNotice(result.error ?? '核验包导出失败');
        return;
      }
      const url = URL.createObjectURL(new Blob([result.json], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `verification-bundle-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
      setNotice(`核验包已导出：${result.passageCount ?? passageIds.length} 个原文片段；包内结论不会被导入方采信`);
    } catch (error) {
      setNotice(String(error));
    }
  };

  const importBundle = async (file: File) => {
    try {
      const bundle = await file.text();
      const result = await post<{
        ok: boolean; error?: string; rebuiltPassages?: number; replayed?: number; changed?: number;
      }>('/api/verification-bundle/import', { bundle, draftId: draftId ?? undefined });
      if (!result.ok) {
        setNotice(result.error ?? '核验包导入失败');
        return;
      }
      setNotice(
        `核验包已复跑：重建 ${result.rebuiltPassages ?? 0} 个片段、复验 ${result.replayed ?? 0} 张卡片，` +
        `其中 ${result.changed ?? 0} 张结论发生变化（包内 verdict 未被采信）`
      );
      refreshCards(draftId);
      refreshConflicts(draftId);
    } catch (error) {
      setNotice(String(error));
    }
  };

  const adoptCardSuggestion = (card: EvidenceCardView) => {
    const plan = planAdoption(card, htmlToPlainText(latestHtml.current));
    if (plan.kind === 'none') {
      setNotice(plan.reason);
      return;
    }
    if (plan.kind === 'insert') {
      setInsertion({ html: plan.html, mode: 'insert', token: Date.now() });
      post(`/api/cards/${card.id}/suggestion`, { status: 'accepted' })
        .then(() => setCards((current) => current.map((item) => item.id === card.id
          ? { ...item, suggestionStatus: 'accepted' } : item)))
        .catch((error) => setNotice(`建议已插入正文，但采纳状态未保存：${String(error)}`));
      setNotice(card.epistemicStatus === 'verified_fact'
        ? '正文中未找到该论断，建议已作为新段落插入，请人工复核'
        : '该论断尚未被独立证据证实，已作为候选段落插入，请人工复核后再作为结论引用');
      return;
    }
    setCardAdoption({
      cardId: card.id,
      target: plan.target,
      replacement: plan.replacement,
      token: Date.now(),
    });
    // The editor replaces the *first* occurrence, so flag a target that repeats
    // instead of quietly rewriting the wrong paragraph.
    if (plan.occurrences > 1) {
      setNotice(`该论断在正文中出现 ${plan.occurrences} 次，将替换第一处，请核对替换位置`);
    }
  };

  /** Called by the editor once the exact manuscript substring has been replaced. */
  const onCardAdopted = useCallback((cardId: number, applied: boolean) => {
    setCardAdoption(null);
    if (!applied) {
      setNotice('正文该段已变化，建议未采纳；请重新核验该段');
      return;
    }
    setCards((current) => current.map((card) => card.id === cardId
      ? { ...card, suggestionStatus: 'accepted' }
      : card));
    post(`/api/cards/${cardId}/suggestion`, { status: 'accepted' })
      .catch((error) => setNotice(`正文已替换，但采纳状态未保存：${String(error)}`));
    setVerifyMarks([]);
    setBatch(null);
    setInspectParagraph(null);
    refreshConflicts(draftId);
    const adopted = cards.find((card) => card.id === cardId);
    setNotice(adopted?.epistemicStatus === 'verified_fact'
      ? '已采纳建议并替换正文；引文标记保留，建议重新核验该段'
      : '该论断尚未被独立证据证实，已作为候选写入正文，请人工复核后再作为结论引用');
  }, [cards, draftId, refreshConflicts]);

  const dismissCardSuggestion = (card: EvidenceCardView) => {
    const next = card.suggestionStatus === 'dismissed' ? 'pending' : 'dismissed';
    setCards((current) => current.map((item) => item.id === card.id
      ? { ...item, suggestionStatus: next }
      : item));
    post(`/api/cards/${card.id}/suggestion`, { status: next })
      .catch((error) => setNotice(`建议状态未保存：${String(error)}`));
  };

  const continueWriting = async (before: string, after: string, range: EditorRange) => {
    setBusy(true);
    setNotice('正在基于证据续写…');
    try {
      const result = await post<{
        applied: boolean;
        text: string;
        markerMap?: Record<string, number>;
        evidenceCards?: EvidenceCardView[];
        warning?: string;
      }>('/api/continue', {
        contextBefore: before,
        contextAfter: after,
        passageIds: [...selected],
        draftId: draftId ?? undefined,
      });
      if (!result.applied) { setNotice(result.warning ?? '续写未通过证据回验，未插入正文'); return; }
      setInsertion({
        html: plainToHtml(result.text, result.markerMap ?? {}),
        mode: 'replace',
        from: range.to,
        to: range.to,
        token: Date.now(),
      });
      setCards((current) => [...(result.evidenceCards ?? []), ...current]);
      refreshConflicts(draftId);
      refreshUsage();
      setNotice('续写已插入，引用标记来自真实证据片段');
    } catch (error) {
      setNotice(String(error));
    } finally {
      setBusy(false);
    }
  };

  /** AI co-writing returns verified cards; refresh the evidence panel and usage ledger. */
  const onCowriteApplied = useCallback((result: CowriteResult) => {
    if (result.evidenceCards?.length) {
      setCards((current) => [...result.evidenceCards!, ...current]);
    }
    refreshConflicts(draftId);
    refreshUsage();
    if (result.warning) setNotice(result.warning);
  }, [draftId, refreshConflicts, refreshUsage]);

  const loadReferences = async (text: string) => {
    setBusy(true);
    try {
      const result = await post<{ entries: BibliographyEntry[] }>('/api/references', { text });
      setReferences(result.entries ?? []);
      setReferencesOpen(true);
    } catch (error) {
      setNotice(String(error));
    } finally {
      setBusy(false);
    }
  };

  const insertReference = (entry: BibliographyEntry) => {
    setInsertion({ html: `[${entry.label}]`, mode: 'insert', token: Date.now() });
    setNotice(`已在光标处插入 [${entry.label}]`);
  };

  /** Lazy bibliography load when the writer types @; throttled so typing stays responsive. */
  const loadReferencesForMention = (text: string) => {
    if (Date.now() - lastMentionLoad.current < 1500) return;
    lastMentionLoad.current = Date.now();
    post<{ entries: BibliographyEntry[] }>('/api/references', { text })
      .then((result) => setReferences(result.entries ?? []))
      .catch(() => { /* the picker simply stays empty */ });
  };

  const insertMentionReference = (entry: BibliographyEntry, at: EditorRange) => {
    setInsertion({
      html: `[${entry.label}]`,
      mode: 'replace',
      from: at.from,
      to: at.to,
      token: Date.now(),
    });
    setNotice(`已插入文献引用 [${entry.label}]（来自本地参考文献表）`);
  };

  const resolveConflict = async (group: ConflictGroup, action: ConflictAction, note: string) => {
    if (!draftId) { setNotice('请先创建草稿'); return; }
    setBusy(true);
    try {
      const result = await post<{ ok: boolean; affectedCards: Array<{ id: number; status: string }> }>(
        '/api/conflicts/resolve',
        { draftId, key: group.key, action, note }
      );
      refreshConflicts(draftId);
      refreshCards(draftId);
      setNotice(`裁定已写入证据集：${result.affectedCards?.length ?? 0} 张卡片状态更新`);
    } catch (error) {
      setNotice(String(error));
    } finally {
      setBusy(false);
    }
  };

  const reopenConflict = async (key: string) => {
    if (!draftId) { setNotice('请先创建草稿'); return; }
    setBusy(true);
    try {
      await post('/api/conflicts/reopen', { draftId, key });
      refreshConflicts(draftId);
      refreshCards(draftId);
      setNotice('冲突已重新打开，卡片恢复待复核状态');
    } catch (error) {
      setNotice(String(error));
    } finally {
      setBusy(false);
    }
  };

  const openCitation = (passageId: number) => {
    const card = cards.find((item) => item.passageId === passageId);
    if (card) {
      if (card.sourceKind === 'web' && card.url) {
        window.open(card.url, '_blank', 'noopener,noreferrer');
        setNotice('已打开联网原文，请人工复核来源与时效');
        return;
      }
      if (card.sourceKind === 'sag' || card.documentId === null) {
        const hit = hits.find((item) => item.passageId === passageId);
        setPreview({
          kind: 'sag', path: card.path, text: hit?.text ?? card.quote,
          startLine: card.lineStart, endLine: card.lineEnd,
        });
      } else {
        setPreview({
          kind: 'pdf', docId: card.documentId, page: card.page || 1, path: card.path,
          quote: card.quote, offsetStart: card.offsetStart, offsetEnd: card.offsetEnd,
        });
      }
      return;
    }
    const hit = hits.find((item) => item.passageId === passageId);
    if (hit) {
      if (hit.source === 'sag' || hit.documentId === null) {
        setPreview({ kind: 'sag', path: hit.path, text: hit.text, startLine: hit.startLine, endLine: hit.endLine });
      } else {
        setPreview({
          kind: 'pdf', docId: hit.documentId!, page: hit.page || 1, path: hit.path,
          quote: hit.text, offsetStart: hit.offsetStart, offsetEnd: hit.offsetEnd,
        });
      }
      return;
    }
    setNotice(`引用 #${passageId} 的来源不在当前上下文中`);
  };

  const openCardSource = (card: EvidenceCardView) => {
    if (card.sourceKind === 'web' && card.url) {
      window.open(card.url, '_blank', 'noopener,noreferrer');
      setNotice('已打开联网原文，请人工复核来源与时效');
      return;
    }
    if (card.sourceKind === 'sag' || card.documentId === null) {
      const hit = hits.find((item) => item.path === card.path);
      setPreview({
        kind: 'sag', path: card.path, text: hit?.text ?? card.quote,
        startLine: card.lineStart, endLine: card.lineEnd,
      });
    } else {
      setPreview({
        kind: 'pdf', docId: card.documentId, page: card.page || 1, path: card.path,
        quote: card.quote, offsetStart: card.offsetStart, offsetEnd: card.offsetEnd,
      });
    }
  };

  const inspectedParagraph = useMemo(
    () => batch?.paragraphs?.find((paragraph) => paragraph.index === inspectParagraph) ?? null,
    [batch, inspectParagraph]
  );

  const summary = useMemo(() => {
    const value: Record<Verdict, number> = { support: 0, contradict: 0, qualify: 0, unclear: 0 };
    for (const card of cards) {
      if (card.selfReference) continue;
      value[card.verdict] = (value[card.verdict] ?? 0) + 1;
    }
    return value;
  }, [cards]);

  const [redactExport, setRedactExport] = useState(false);
  const [redactTerms, setRedactTerms] = useState('');

  const redactTermsList = redactTerms.split(/[,，;；\n]/).map((term) => term.trim()).filter(Boolean);
  const exportDocx = async (mode: 'fidelity' | 'rebuild' = 'fidelity') => {
    if (!draftId) return;
    try {
      const meta = await downloadWithMeta(
        '/api/export/docx',
        {
          draftId, title: draftTitle, includeEvidence: mode === 'rebuild', mode,
          redact: redactExport, redactTerms: redactTermsList,
        },
        `${draftTitle || 'draft'}.docx`,
        ['X-Evidence-Writer-Fidelity']
      );
      const raw = meta['X-Evidence-Writer-Fidelity'];
      let report: { mode?: string; reason?: string; matched?: number; editedParagraphs?: number; warnings?: string[] } = {};
      try { report = raw ? JSON.parse(decodeURIComponent(raw)) : {}; } catch { /* keep default */ }
      const redactNote = redactExport ? '；已完成本地规则脱敏（不替代保密审查）' : '';
      if (report.mode === 'fidelity') {
        const warn = report.warnings?.length ? `；注意：${report.warnings.join('；')}` : '';
        setNotice(`DOCX 已导出（保真模式，沿用原文件版式，回填 ${report.matched ?? 0}/${report.editedParagraphs ?? 0} 段）${redactNote}${warn}`);
      } else {
        setNotice(`DOCX 已导出（重建版式：${report.reason ?? '按导出版式设置'}）${redactNote}`);
      }
    } catch (error) {
      setNotice(String(error));
    }
  };

  const exportEvidence = async () => {
    if (!draftId) return;
    try {
      await download(
        '/api/export/evidence-docx',
        { draftId, title: draftTitle, redact: redactExport, redactTerms: redactTermsList },
        `${draftTitle || 'draft'}-证据清单.docx`
      );
      setNotice('证据清单已单独导出；正文 docx 版式不受影响');
    } catch (error) {
      setNotice(String(error));
    }
  };

  return (
    <div className="app">
      <TopBar
        page={page}
        onSwitchPage={switchPage}
        status={status}
        onAsk={() => { setAskSelection(''); setAskMessages([]); setAskOpen(true); }}
        redactExport={redactExport}
        onRedactChange={setRedactExport}
        redactTerms={redactTerms}
        onRedactTermsChange={setRedactTerms}
        onExportDocx={(mode) => void exportDocx(mode)}
        onExportEvidence={() => void exportEvidence()}
        onImport={() => { setImportLockedLibrary(null); setImportMode('draft'); setImportOpen(true); }}
        onOpenSettings={() => openSettings('model')}
      />

      <NoticeBar notice={notice} onDismiss={() => setNotice('')} />

      {page === 'writer' ? (
      <main className="workspace">
        <LibraryPanel
          libraries={libraries}
          mcpSources={mcpSources}
          activeLibraryId={activeLibraryId}
          projectLibraryId={projectLibraryId}
          onSelect={setActiveLibraryId}
          query={query}
          onQuery={setQuery}
          onSearch={runSearch}
          tiered={tiered}
          selected={selected}
          onToggle={toggle}
          busy={busy}
          mode="recall"
          onManageLibraries={() => switchPage('library')}
          activeTiers={activeTiers}
          onToggleTier={toggleTier}
          onImportPdf={async (path, options) => {
            if (!activeLibraryId) return;
            setBusy(true);
            try {
              const result = await post<{ chunks: number; pageCount: number; ocrPages?: number[] }>('/api/import/pdf', {
                libraryId: activeLibraryId, path,
                ocrPages: options?.ocrPages,
                ocrLanguage: options?.ocrLanguage,
              });
              setNotice(`已导入 PDF：${result.pageCount} 页 / ${result.chunks} 块${result.ocrPages?.length ? `（OCR ${result.ocrPages.length} 页）` : ''}`);
              refreshLibraries();
            } catch (error) {
              setNotice(String(error));
            } finally {
              setBusy(false);
            }
          }}
          onImportText={async () => {
            if (!activeLibraryId) return;
            setBusy(true);
            try {
              await post('/api/import/text', {
                libraryId: activeLibraryId,
                title: '证据写作示例',
                text: EXAMPLE_TEXT,
                sourcePath: 'local://example.txt',
              });
              setQuery('证据 引用');
              setNotice('示例文本已导入，已填入检索词');
              refreshLibraries();
            } catch (error) {
              setNotice(String(error));
            } finally {
              setBusy(false);
            }
          }}
          onUploadProject={() => {
            if (!projectLibraryId) { setNotice('项目库尚未就绪'); return; }
            setImportLockedLibrary(projectLibraryId);
            setImportMode('evidence');
            setImportOpen(true);
          }}
          onManageSources={() => openSettings('mcp')}
        />

        <section className="center-column">
          <div className="draft-head">
            <div>
              <span className="eyebrow">YOUR DRAFT</span>
              <input
                className="draft-title"
                value={draftTitle}
                onChange={(e) => {
                  const title = e.target.value;
                  setDraftTitle(title);
                  // Renaming used to persist only as a side effect of a later
                  // keystroke in the body; on its own it was never written.
                  // The body comes from the saver's baseline, which is seeded by
                  // `openDraft`, so a rename right after opening cannot write a
                  // stale or empty body over the real manuscript.
                  const current = saver.state.latest;
                  if (draftId && current?.draftId === draftId) {
                    saver.edit({ draftId, html: current.html, title });
                  }
                }}
              />
            </div>
            <div className="draft-meta">
              {savedAt ? `已保存 ${savedAt.toLocaleTimeString()}` : '等待编辑'} · 草稿 #{draftId ?? '—'}
            </div>
          </div>
          <Suspense fallback={<div className="editor-shell">正在载入写作台…</div>}>
            <Editor
              key={editorKey}
              content={initialHtml}
              onChange={handleChange}
              onCitationClick={openCitation}
              onVerifySelection={verifySelection}
              onVerifyFull={verifyFull}
              onGenerate={generate}
              onRecall={recallFromDraft}
              onAsk={(text) => {
                setAskSelection(text ?? '');
                setAskMessages([]);
                setAskOpen(true);
              }}
              onReferences={loadReferences}
              onMentionOpen={loadReferencesForMention}
              onMentionInsert={insertMentionReference}
              references={references}
              onContinue={continueWriting}
              onAutocomplete={autocomplete}
              onAcceptSuggestion={acceptSuggestion}
              onDismissSuggestion={() => setSuggestion(null)}
              suggestion={suggestion}
              insertion={insertion}
              onInserted={() => setInsertion(null)}
              busy={busy}
              jumpTo={jumpTo}
              verifyMarks={verifyMarks}
              highlightKeywords={highlightKeywords}
              onVerifyGutterClick={setInspectParagraph}
              onClearHighlights={() => setHighlightKeywords([])}
              cardAdoption={cardAdoption}
              onCardAdopted={onCardAdopted}
              draftId={draftId}
              tiers={activeTiers}
              onCowriteApplied={onCowriteApplied}
            />
          </Suspense>
          <BatchPanel batch={batch} onJump={(index) => setJumpTo(index)} />
        </section>

        <EvidencePanel
          cards={cards}
          note={verifyNote}
          onOpenSource={openCardSource}
          summary={summary}
          filter={filter}
          onFilter={setFilter}
          conflicts={conflicts}
          onConflictClick={() => setConflictOpen(true)}
          onExportBundle={exportBundle}
          onImportBundle={importBundle}
          onAdoptSuggestion={adoptCardSuggestion}
          onDismissSuggestion={dismissCardSuggestion}
        />
      </main>
      ) : page === 'projects' ? (
        <Suspense fallback={<div className="manager-page">正在载入项目库…</div>}>
          <ProjectManager
            projects={projects}
            activeDraftId={draftId}
            onOpenProject={(id) => void openProject(id)}
            onCreate={async (name) => {
              await post('/api/projects', { title: name });
              await refreshProjects();
              setNotice(`项目「${name}」已创建`);
            }}
            onRename={async (id, name) => {
              await patch(`/api/projects/${id}`, { title: name });
              await Promise.all([refreshProjects(), refreshLibraries(), refreshProjectLibrary(id)]);
            }}
            onDelete={async (id) => {
              const remaining = projects.filter((project) => project.id !== id);
              await api(`/api/projects/${id}`, { method: 'DELETE' });
              if (draftId === id) {
                if (remaining[0]) await openProject(remaining[0].id);
                else {
                  const created = await post<{ project: { id: number } }>('/api/projects', { title: '未命名项目' });
                  await openProject(created.project.id);
                }
                setPage('projects');
              }
              await Promise.all([refreshProjects(), refreshLibraries()]);
            }}
            onAddReference={(libraryId) => {
              setImportLockedLibrary(libraryId);
              setImportMode('evidence');
              setImportOpen(true);
            }}
            onOpenEvidence={(libraryId) => {
              setActiveLibraryId(libraryId);
              setLibraryTab('project');
              switchPage('library');
            }}
            onChanged={() => Promise.all([refreshProjects(), refreshLibraries()])}
          />
        </Suspense>
      ) : (
        <Suspense fallback={<div className="manager-page">正在载入证据库管理…</div>}>
          <LibraryManager
            key={`library-${libraryTab}`}
            initialTab={libraryTab}
            libraries={libraries}
            mcpSources={mcpSources}
            drafts={drafts}
            activeLibraryId={activeLibraryId}
            activeDraftId={draftId}
            projectLibraryId={projectLibraryId}
            onBack={() => switchPage('writer')}
            onSelectLibrary={(id) => { setActiveLibraryId(id); setNotice('已切换当前证据库'); }}
            onCreateLibrary={async (name, description) => {
              const created = await post<{ id: number }>('/api/libraries', { name, description, scope: 'general' });
              await refreshLibraries();
              setActiveLibraryId(created.id);
              setNotice(`通用知识库「${name}」已创建`);
            }}
            onRenameLibrary={async (id, name, description) => {
              await patch(`/api/libraries/${id}`, { name, description });
              await refreshLibraries();
              setNotice('证据库信息已更新');
            }}
            onDeleteLibrary={async (id) => {
              await api(`/api/libraries/${id}`, { method: 'DELETE' });
              if (activeLibraryId === id) setActiveLibraryId(null);
              await refreshLibraries();
              setNotice('证据库已删除，相关索引已移除');
            }}
            onOpenImport={(id) => { setImportLockedLibrary(id); setImportMode('evidence'); setImportOpen(true); }}
            onOpenProject={(id) => void openProject(id)}
            onMcpAdd={async (body) => {
              await post('/api/mcp-sources', body);
              await refreshLibraries();
              setNotice('MCP 知识源已添加');
            }}
            onMcpRemove={async (id) => {
              await api(`/api/mcp-sources/${id}`, { method: 'DELETE' });
              await refreshLibraries();
              setNotice('MCP 知识源已删除');
            }}
            onMcpToggle={async (id, enabled) => {
              await post(`/api/mcp-sources/${id}/toggle`, { enabled });
              await refreshLibraries();
            }}
            onMcpTest={(body) => post<{ hits: SearchHit[]; plan?: { queries: string[]; labels: string[] } | null; capabilities?: Record<string, unknown> | null; ms?: number }>('/api/mcp-sources/test', body)}
            onMcpPolicy={async (id, patch) => {
              await api(`/api/mcp-sources/${id}/policy`, { method: 'PATCH', body: JSON.stringify(patch) });
              await refreshLibraries();
              setNotice('MCP 检索策略已更新');
            }}
          />
        </Suspense>
      )}

      {preview?.kind === 'pdf' && (
        <Suspense fallback={<div className="modal-backdrop"><div className="pdf-overlay">正在载入 PDF 阅读器…</div></div>}>
          <PdfPreview
            docId={preview.docId}
            page={preview.page}
            path={preview.path}
            quote={preview.quote}
            offsetStart={preview.offsetStart}
            offsetEnd={preview.offsetEnd}
            onClose={() => setPreview(null)}
          />
        </Suspense>
      )}
      {preview?.kind === 'sag' && <SagPreview {...preview} onClose={() => setPreview(null)} />}
      {inspectParagraph !== null && (
        <ParagraphInspectPanel
          paragraph={inspectedParagraph}
          onOpenCard={openCardSource}
          onJump={(index) => { setInspectParagraph(null); setJumpTo(index); }}
          onClose={() => setInspectParagraph(null)}
        />
      )}
      {conflictOpen && (
        <ConflictPanel
          conflicts={conflicts}
          decisions={decisions}
          busy={busy}
          onResolve={resolveConflict}
          onReopen={reopenConflict}
          onClose={() => setConflictOpen(false)}
        />
      )}
      {shrinkGuard && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="shrink-guard-title">
          <div className="modal shrink-guard-modal">
            <div className="modal-head">
              <div>
                <span className="eyebrow">SAVE BLOCKED · 保存拦截</span>
                <h3 id="shrink-guard-title">这次保存会丢掉绝大部分正文</h3>
              </div>
            </div>
            <div className="shrink-guard-body">
              <p>
                服务器上现在是 <strong>{shrinkGuard.previousChars.toLocaleString('zh-CN')} 字</strong>，
                这次改动只剩 <strong>{shrinkGuard.nextChars.toLocaleString('zh-CN')} 字</strong>
                {shrinkGuard.nextChars === 0
                  ? '（正文将被清空）'
                  : shrinkGuard.previousChars > 0
                    ? `（保留 ${Math.round((shrinkGuard.nextChars / shrinkGuard.previousChars) * 100)}%）`
                    : ''}。
              </p>
              <p className="muted">
                为了不让一次误操作抹掉稿件，这次写入已被拦下，没有落库。
                确认覆盖时，服务器会先把当前版本存进数据目录的 <code>draft-backups/{draftId ?? '—'}</code>，之后仍可取回。
              </p>
              <p className="muted">如果这正是你想要的结果（比如清空重写），请确认覆盖。</p>
            </div>
            <div className="modal-actions">
              <button type="button" className="action-btn" onClick={dismissShrinkGuard}>先不保存</button>
              <button type="button" className="action-btn danger" onClick={confirmShrinkOverwrite}>
                {shrinkGuard.nextChars === 0
                  ? '确认清空正文'
                  : `确认覆盖为 ${shrinkGuard.nextChars.toLocaleString('zh-CN')} 字`}
              </button>
            </div>
          </div>
        </div>
      )}
      {askOpen && (
        <AskPanel
          messages={askMessages}
          busy={busy}
          contextCount={selected.size}
          selectionText={askSelection}
          onAsk={ask}
          onClearSelection={() => setAskSelection('')}
          onClose={() => setAskOpen(false)}
        />
      )}
      {referencesOpen && <ReferencesPanel entries={references} onInsert={insertReference} onClose={() => setReferencesOpen(false)} />}
      {importOpen && (
        <Suspense fallback={<div className="modal-backdrop"><div className="modal">正在载入导入面板…</div></div>}>
          <ImportPanel
            key={`${importMode}-${importLockedLibrary ?? 'any'}`}
            libraries={libraries}
            activeLibraryId={activeLibraryId}
            lockedLibraryId={importLockedLibrary}
            initialMode={importMode}
            onOpenDraft={openImportedDraft}
            onImported={refreshLibraries}
            onClose={() => setImportOpen(false)}
          />
        </Suspense>
      )}
      {settingsOpen && (
        <Suspense fallback={<div className="modal-backdrop"><div className="modal">正在载入设置…</div></div>}>
          <SettingsCenter
            status={status}
            initialTab={settingsTab}
            onClose={() => setSettingsOpen(false)}
            onModelSave={async (patch) => { await put('/api/model', patch); refreshStatus(); }}
            onWebChanged={refreshStatus}
            onTierOrderChanged={refreshStatus}
            onSemanticChanged={refreshStatus}
            onExportLayoutChanged={refreshStatus}
            mcpSources={mcpSources}
            onAdd={async (body) => { await post('/api/mcp-sources', body); refreshLibraries(); }}
            onRemove={async (id) => { await api(`/api/mcp-sources/${id}`, { method: 'DELETE' }); refreshLibraries(); }}
            onToggle={async (id, enabled) => { await post(`/api/mcp-sources/${id}/toggle`, { enabled }); refreshLibraries(); }}
            onTest={(body) => post<{ hits: SearchHit[]; plan?: { queries: string[]; labels: string[] } | null; capabilities?: Record<string, unknown> | null; ms?: number }>('/api/mcp-sources/test', body)}
            onPolicy={async (id, patch) => {
              await api(`/api/mcp-sources/${id}/policy`, { method: 'PATCH', body: JSON.stringify(patch) });
              await refreshLibraries();
            }}
            usage={usage}
            cacheStats={cacheStats}
            onRefreshUsage={refreshUsage}
            onClearCache={clearCache}
          />
        </Suspense>
      )}
    </div>
  );
}
