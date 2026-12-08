import { useCallback, useEffect, useRef, useState } from 'react';
import {
  askQuestion, checkHealth, cowrite, generateDraft, getApiBase, getStatus,
  getWebSearchStatus, polishText, searchTiered, setApiBase, setSuggestionStatus,
  verifyClaim, continueText,
  type VerifyOptions,
} from './api';
import {
  applyWrite, clearMarks, ensureWord, getSelectionContext, getSelectionText,
  markSelection, replaceSelectionIfUnchanged,
  type MarkupRecord, type WriteMode,
} from './word';
import type {
  AskMessage, EvidenceCardView, SearchHit, TierKey, Verdict, VerifyResponse, WebSearchStatus,
} from './types';
import './styles.css';

const VERDICT_LABEL: Record<Verdict, string> = {
  support: '支持',
  contradict: '不支持',
  qualify: '部分印证',
  unclear: '存疑',
};

const TIER_LABEL: Record<string, string> = {
  project: '项目库', general: '通用库', mcp: 'MCP', sag: 'SAG', web: '联网',
};

const ACTIONS: Array<{ key: Action; label: string; title: string }> = [
  { key: 'verify', label: '核验', title: '调用完整核验，给出判定与理由' },
  { key: 'polish', label: '改写', title: '在不超出证据的前提下润色改写' },
  { key: 'continue', label: '续写', title: '基于证据续写当前段落' },
  { key: 'ask', label: '问AI', title: '就选中内容带证据提问' },
  { key: 'cowrite', label: '人机双写', title: '按指令改写，只动选中区域' },
  { key: 'draft', label: '生成段落', title: '按选中主题生成带出处的段落' },
];

type Action = 'verify' | 'polish' | 'continue' | 'ask' | 'cowrite' | 'draft';

/** Derive a readable source name from a path: the file, never the software. */
function sourceName(path: string): string {
  const clean = (path || '').split(/[\\/]/).filter(Boolean).pop() || path || '未知来源';
  return clean.replace(/\.(pdf|docx?|md|markdown|txt)$/i, '');
}

function cardSource(card: EvidenceCardView): string {
  if (card.sourceKind === 'web') return `联网 · ${card.url ? '查看原文' : sourceName(card.path)}`;
  if (card.sourceKind === 'sag' || card.sourceKind === 'mcp') {
    const at = card.lineStart ? ` · 行 ${card.lineStart}${card.lineEnd && card.lineEnd !== card.lineStart ? `-${card.lineEnd}` : ''}` : '';
    return `${sourceName(card.path)}${at}`;
  }
  const page = card.page > 1 ? ` · 第 ${card.page} 页` : '';
  return `${sourceName(card.path)}${page}`;
}

function hitSource(hit: SearchHit): string {
  const at = hit.lineStart ? ` · 行 ${hit.lineStart}${hit.lineEnd && hit.lineEnd !== hit.lineStart ? `-${hit.lineEnd}` : ''}` : '';
  const page = hit.page && hit.page > 1 ? ` · 第 ${hit.page} 页` : '';
  return `${sourceName(hit.path)}${at || page}`;
}

function sourceStrength(card: EvidenceCardView): { label: string; className: string } | null {
  if (!card.strength) return null;
  return { label: card.strength.label, className: `strength-${card.strength.level}` };
}

export default function App() {
  const [apiInput, setApiInput] = useState(getApiBase());
  const [connected, setConnected] = useState<boolean | null>(null);
  const [connectionNote, setConnectionNote] = useState('');
  const [ready, setReady] = useState(false);
  const [selection, setSelection] = useState('');
  const [result, setResult] = useState<VerifyResponse | null>(null);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [busy, setBusy] = useState<Action | 'write' | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [marks, setMarks] = useState<MarkupRecord[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [action, setAction] = useState<Action | 'write' | null>(null);
  const [instruction, setInstruction] = useState('');
  const [messages, setMessages] = useState<AskMessage[]>([]);
  const [draftId, setDraftId] = useState<number | undefined>(undefined);
  const [webEnabled, setWebEnabled] = useState(() => localStorage.getItem('evidence-writer.webVerify') === '1');
  const [webService, setWebService] = useState<WebSearchStatus | null>(null);
  const [tiers, setTiers] = useState<TierKey[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('evidence-writer:tiers:v2') || '[]') as TierKey[];
      return saved.length ? saved : ['project', 'general', 'mcp'];
    } catch { return ['project', 'general', 'mcp']; }
  });
  const localTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectionRef = useRef('');
  const requestSeq = useRef(0);

  const verifyOptions = useCallback((): VerifyOptions => ({
    includeWeb: webEnabled,
    tiers: [...tiers, ...(webEnabled && !tiers.includes('web') ? ['web' as TierKey] : [])],
    ...(draftId ? { draftId } : {}),
  }), [webEnabled, tiers, draftId]);

  const testConnection = useCallback(async (base?: string) => {
    if (base) {
      setApiBase(base);
      setApiInput(base);
    }
    try {
      const health = await checkHealth();
      const status = await getStatus().catch(() => null);
      setConnected(true);
      setConnectionNote(`已连接 v${health.version ?? '?'}${status?.model?.available === false ? ' · 模型未配置' : ''}`);
      void getWebSearchStatus().then(setWebService).catch(() => setWebService(null));
    } catch (cause) {
      setConnected(false);
      setConnectionNote((cause as Error).message);
      setWebService(null);
    }
  }, []);

  useEffect(() => {
    void testConnection();
    void ensureWord()
      .then(() => setReady(true))
      .catch((cause: Error) => setError(cause.message));
  }, [testConnection]);

  /** Local, model-free retrieval fires as soon as the selection settles. */
  const refreshSelection = useCallback(async () => {
    try {
      const text = await getSelectionText();
      selectionRef.current = text;
      setSelection(text);
      if (localTimer.current) clearTimeout(localTimer.current);
      if (!text) { setHits([]); return; }
      localTimer.current = setTimeout(async () => {
        const seq = ++requestSeq.current;
        try {
          const data = await searchTiered(text, { tiers: [...tiers, ...(webEnabled ? ['web' as TierKey] : [])], limit: 6 });
          if (seq !== requestSeq.current || selectionRef.current !== text) return;
          setHits(Object.values(data.tiers).flat().slice(0, 6));
        } catch {
          if (seq === requestSeq.current) setHits([]);
        }
      }, 400);
    } catch (cause) {
      setError((cause as Error).message);
    }
  }, [tiers, webEnabled]);

  useEffect(() => {
    if (!ready) return;
    void refreshSelection();
    const handler = () => { void refreshSelection(); };
    try {
      Office.context.document.addHandlerAsync(Office.EventType.DocumentSelectionChanged, handler);
      return () => {
        try { Office.context.document.removeHandlerAsync(Office.EventType.DocumentSelectionChanged, handler); } catch { /* ignore */ }
      };
    } catch { return; }
  }, [ready, refreshSelection]);

  const toggleTier = (tier: TierKey) => {
    setTiers((current) => {
      const next = current.includes(tier) ? current.filter((item) => item !== tier) : [...current, tier];
      localStorage.setItem('evidence-writer:tiers:v2', JSON.stringify(next));
      return next;
    });
  };

  const runVerify = async () => {
    if (!selection) { setError('请先在 Word 中选中要核验的句子'); return; }
    setBusy('verify');
    setError(''); setMessage(''); setResult(null);
    try {
      const response = await verifyClaim(selection, verifyOptions());
      setResult(response);
      const cacheTag = response.cache?.hit ? '命中核验缓存' : '核验完成';
      const webUsed = response.passagesConsidered?.some((item) => item.sourceKind === 'web') ?? false;
      setMessage(`${cacheTag}${webUsed ? ' · 已使用联网核查，需人工复核' : ''}`);
    } catch (cause) {
      setError((cause as Error).message);
    } finally { setBusy(null); }
  };

  const runPolish = async () => {
    if (!selection) { setError('请先选中要改写的段落'); return; }
    setBusy('polish'); setError(''); setMessage('');
    try {
      const data = await polishText(selection, { instruction: instruction || undefined, ...(draftId ? { draftId } : {}) });
      const text = data.text || '';
      if (!text) { setError(data.error || data.warning || '改写结果为空'); return; }
      setResult({ ok: true, claim: selection, verdict: 'qualify', evidenceCards: data.evidenceCards ?? [] });
      setMessage(`改写完成：${text.slice(0, 120)}${text.length > 120 ? '…' : ''}（请在下方回填）`);
      setAction('write');
      setInstruction(text);
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const runContinue = async () => {
    if (!selection) { setError('请先选中续写位置附近的文字'); return; }
    setBusy('continue'); setError(''); setMessage('');
    try {
      const ctx = await getSelectionContext();
      const data = await continueText(ctx.before || ctx.selection, ctx.after, draftId ? { draftId } : {});
      if (!data.applied || !data.text) { setError(data.warning || data.error || '续写未通过证据回验，未生成'); return; }
      setResult({ ok: true, claim: ctx.selection, verdict: 'qualify', evidenceCards: data.evidenceCards ?? [] });
      setMessage('续写已生成，请在下方选择插入位置');
      setAction('write');
      setInstruction(data.text);
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const runAsk = async (question: string) => {
    if (!question.trim()) return;
    setBusy('ask'); setError('');
    setMessages((current) => [...current, { role: 'user', content: question }]);
    try {
      const data = await askQuestion(question, {
        selectionText: selection || undefined,
        messages: messages.slice(-6),
        ...verifyOptions(),
      });
      setMessages((current) => [...current, { role: 'assistant', content: data.answer || data.warning || '（无答案）' }]);
      if (data.evidenceCards?.length) {
        setResult({ ok: true, claim: selection, verdict: 'qualify', evidenceCards: data.evidenceCards });
      }
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const runCowrite = async (mode: WriteMode = 'replace') => {
    if (!instruction.trim()) { setError('请先填写改写指令'); return; }
    setBusy('cowrite'); setError(''); setMessage('');
    try {
      const ctx = await getSelectionContext();
      if (mode === 'replace' && !ctx.selection) { setError('替换模式需要选中文字'); return; }
      const data = await cowrite({
        instruction: instruction.trim(),
        selection: ctx.selection,
        contextBefore: ctx.before,
        contextAfter: ctx.after,
        mode,
        ...verifyOptions(),
      });
      if (!data.ok || !data.text) { setError(data.error || data.refusal || data.warning || '人机双写未生成内容'); return; }
      setResult({ ok: true, claim: ctx.selection, verdict: 'qualify', evidenceCards: data.evidenceCards ?? [] });
      setInstruction(data.text);
      setMessage('生成完成，请在下方回填（保留原文可对照）');
      setAction('write');
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const runDraft = async () => {
    if (!selection) { setError('请先选中一个写作主题'); return; }
    setBusy('draft'); setError(''); setMessage('');
    try {
      const data = await generateDraft(selection, { ...(draftId ? { draftId } : {}) });
      if (!data.ok || !data.content) { setError(data.error || '生成失败'); return; }
      if (data.draftId) setDraftId(data.draftId);
      setResult({ ok: true, claim: selection, verdict: 'qualify', evidenceCards: data.cards ?? [] });
      setInstruction(data.content);
      setMessage(`已生成 ${data.cards?.length ?? 0} 条证据的段落，请在下方回填`);
      setAction('write');
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const writeBackText = async (mode: WriteMode) => {
    const text = instruction.trim();
    if (!text) { setError('没有可回填的文字'); return; }
    setBusy('write'); setError(''); setMessage('');
    try {
      if (mode === 'replace') {
        await replaceSelectionIfUnchanged(text, selection);
      } else {
        await applyWrite(text, mode);
      }
      setMessage('已写入 Word 文档');
      setAction(null);
      setInstruction('');
      await refreshSelection();
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const writeBackVerdict = async () => {
    if (!result?.verdict) return;
    setBusy('write'); setError('');
    try {
      const lines = [
        `判定：${VERDICT_LABEL[result.verdict]}`,
        result.reason ? `理由：${result.reason}` : '',
        ...(result.evidenceCards ?? []).map((card, index) => {
          const caveat = card.sourceKind === 'web' ? '【联网·需人工复核】' : card.sourceKind === 'mcp' ? '【外部MCP·仅供比对】' : '';
          return `${caveat}证据 ${index + 1}：${card.path} · ${cardSource(card)} · “${card.quote.slice(0, 160)}”`;
        }),
      ].filter(Boolean);
      const record = await markSelection(result.verdict, lines.join('\n'));
      setMarks((previous) => [...previous, record]);
      setMessage('已写入高亮与批注');
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const clear = async () => {
    if (marks.length === 0) return;
    setBusy('write');
    try {
      await clearMarks(marks);
      setMarks([]);
      setMessage('已清除本插件写入的高亮与批注');
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const adopt = async (card: EvidenceCardView) => {
    const replacement = card.suggestion || result?.suggestion?.text || '';
    if (!replacement) { setError('这条证据没有可用的修改建议'); return; }
    setBusy('write'); setError('');
    try {
      await replaceSelectionIfUnchanged(replacement, selection);
      await setSuggestionStatus(card.id, 'accepted').catch(() => undefined);
      setMessage('已采纳该证据的修改建议');
      await refreshSelection();
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const runAction = (key: Action) => {
    setError(''); setMessage('');
    if (key === 'verify') { setAction(null); void runVerify(); return; }
    setAction((current) => current === key ? null : key);
    if (key === 'ask') setMessages([]);
    if (key === 'cowrite' || key === 'draft') setInstruction('');
  };

  return (
    <main className="app">
      <header className="header">
        <div>
          <h1>Evidence Writer</h1>
          <p className="subtitle">在 Word 中核验与改写 · 证据来自本机服务</p>
        </div>
        <span className={`dot ${connected === true ? 'on' : connected === false ? 'off' : ''}`} />
      </header>

      <section className="panel">
        <button className="link" onClick={() => setShowSettings((value) => !value)}>
          {showSettings ? '收起设置' : '连接与检索设置'}
        </button>
        {showSettings && (
          <div className="settings">
            <label htmlFor="apiBase">Evidence Writer 服务地址</label>
            <input id="apiBase" value={apiInput} onChange={(event) => setApiInput(event.target.value)} />
            <button onClick={() => void testConnection(apiInput.trim())}>测试连接</button>
            <p className={connected ? 'note' : 'note warn'}>{connectionNote || '尚未测试连接'}</p>
            <label className="setting-label">参与的来源（影响核验与检索）</label>
            <div className="tier-chips">
              {(['project', 'general', 'mcp', 'sag', 'web'] as TierKey[]).map((tier) => (
                <button
                  key={tier}
                  type="button"
                  className={`tier-chip ${tiers.includes(tier) ? 'active' : ''}`}
                  onClick={() => toggleTier(tier)}
                >{TIER_LABEL[tier]}</button>
              ))}
            </div>
            <label className="checkbox-row" htmlFor="webVerify">
              <input
                id="webVerify" type="checkbox" checked={webEnabled}
                onChange={(event) => {
                  setWebEnabled(event.target.checked);
                  localStorage.setItem('evidence-writer.webVerify', event.target.checked ? '1' : '0');
                }}
              />
              允许联网核查兜底（最低优先级）
            </label>
            <p className="note">
              服务端搜索：{webService ? (webService.enabled ? `已启用 · ${webService.provider}` : '未启用') : '未探测'}
            </p>
            <p className="note">出处显示真实文件名；MCP 与联网仅作参考，需人工复核。</p>
          </div>
        )}
      </section>

      <section className="panel selection-panel">
        <div className="row">
          <h2>选中文字</h2>
          <button className="ghost" onClick={() => void refreshSelection()}>刷新选区</button>
        </div>
        <div className="selection">{selection || '请在 Word 中选中一段文字'}</div>
        <div className="action-bar">
          {ACTIONS.map((item) => (
            <button
              key={item.key}
              type="button"
              title={item.title}
              className={`action-chip ${action === item.key ? 'active' : ''}`}
              disabled={busy !== null || !selection}
              onClick={() => runAction(item.key)}
            >{item.label}</button>
          ))}
        </div>
      </section>

      {action === 'cowrite' && (
        <section className="panel">
          <h2>人机双写 · 改写指令</h2>
          <textarea
            className="instruction-input"
            placeholder="例如：压缩成一句 / 补一段证据支撑 / 改成公文语体"
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
          />
          <div className="actions wrap">
            <button disabled={busy !== null || !instruction.trim()} onClick={() => void runCowrite('replace')}>改写选中区</button>
            <button disabled={busy !== null || !instruction.trim()} onClick={() => void runCowrite('insert_after')}>插到选中后</button>
            <button disabled={busy !== null || !instruction.trim()} onClick={() => void runCowrite('insert_before')}>插到选中前</button>
            <button disabled={busy !== null || !instruction.trim()} onClick={() => void runCowrite('append')}>追加文末</button>
          </div>
        </section>
      )}

      {action === 'ask' && (
        <section className="panel">
          <h2>就选中内容提问</h2>
          <AskBox busy={busy === 'ask'} onSubmit={(question) => void runAsk(question)} />
          <div className="ask-log">
            {messages.map((item, index) => (
              <div key={index} className={`ask-bubble ${item.role}`}>{item.content}</div>
            ))}
          </div>
        </section>
      )}

      {action === 'write' && instruction && (
        <section className="panel">
          <h2>生成结果 · 回填到 Word</h2>
          <textarea
            className="instruction-input result-input"
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
          />
          <div className="actions wrap">
            <button disabled={busy !== null} onClick={() => void writeBackText('replace')}>替换选中区</button>
            <button disabled={busy !== null} onClick={() => void writeBackText('insert_after')}>插到选中后</button>
            <button disabled={busy !== null} onClick={() => void writeBackText('insert_before')}>插到选中前</button>
            <button disabled={busy !== null} onClick={() => void writeBackText('append')}>追加文末</button>
          </div>
          <p className="note">替换前会核对选区未变化；若你在 Word 中改动过文字，请重新生成。</p>
        </section>
      )}

      {result && (
        <section className="panel">
          <div className="row">
            <h2>核验结果</h2>
            <span className={`badge ${result.verdict ?? 'unclear'}`}>
              {VERDICT_LABEL[result.verdict ?? 'unclear']}
            </span>
          </div>
          {result.reason && <p className="reason">{result.reason}</p>}
          <div className="actions">
            <button disabled={busy !== null} onClick={() => void writeBackVerdict()}>高亮并写入批注</button>
            <button className="ghost" disabled={busy !== null || marks.length === 0} onClick={() => void clear()}>清除标记</button>
          </div>
        </section>
      )}

      <section className="panel">
        <div className="row">
          <h2>证据卡片</h2>
          <span className="source">{hits.length ? `本地候选 ${hits.length}` : '选中即检索'}</span>
        </div>
        {!result?.evidenceCards?.length && hits.length > 0 && (
          <p className="note">下方为本地检索候选（未调用模型）。点「核验」获取判定与理由。</p>
        )}
        {result?.evidenceCards?.length ? (
          result.evidenceCards.map((card) => (
            <article key={`card-${card.id}`} className="card">
              <div className="row">
                <span className={`badge ${card.verdict}`}>{VERDICT_LABEL[card.verdict]}</span>
                {sourceStrength(card) && <span className={`strength ${sourceStrength(card)!.className}`}>{sourceStrength(card)!.label}</span>}
              </div>
              <p className="path" title={card.path}>{cardSource(card)}</p>
              {card.stanceNote && <p className="note">{card.stanceNote}</p>}
              {card.sourceKind === 'web' && card.url && (
                <p><a href={card.url} target="_blank" rel="noreferrer">打开联网原文 ↗</a></p>
              )}
              <blockquote>{card.quote}</blockquote>
              {!card.quoteExact && <p className="note warn">原文已变化，引用可能不再精确</p>}
              {card.suggestion && (
                <div className="suggestion">
                  <span className="tag">{card.suggestionSource === 'model' ? '模型建议' : card.suggestionSource === 'rule' ? '规则建议' : '建议'}</span>
                  <p>{card.suggestion}</p>
                  <button disabled={busy !== null} onClick={() => void adopt(card)}>一键采纳</button>
                </div>
              )}
            </article>
          ))
        ) : hits.length > 0 ? (
          hits.map((hit, index) => (
            <article key={`hit-${hit.passageId ?? index}`} className="card local">
              <div className="row">
                <span className="pill">{TIER_LABEL[hit.tier ?? hit.source] ?? hit.source}</span>
                {hit.derived && <span className="note">派生副本</span>}
              </div>
              <p className="path" title={hit.path}>{hitSource(hit)}</p>
              <blockquote>{hit.text}</blockquote>
            </article>
          ))
        ) : (
          <p className="note">选中文字后会自动检索本地证据，无需点击。</p>
        )}
      </section>

      {message && <p className="notice ok">{message}</p>}
      {error && <p className="notice err">{error}</p>}
      {ready === false && <p className="note">正在等待 Word 就绪…</p>}
    </main>
  );
}

function AskBox({ busy, onSubmit }: { busy: boolean; onSubmit: (question: string) => void }) {
  const [value, setValue] = useState('');
  return (
    <div className="ask-box">
      <input
        value={value}
        placeholder="输入问题…"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && value.trim() && !busy) { onSubmit(value.trim()); setValue(''); }
        }}
      />
      <button disabled={busy || !value.trim()} onClick={() => { onSubmit(value.trim()); setValue(''); }}>提问</button>
    </div>
  );
}
