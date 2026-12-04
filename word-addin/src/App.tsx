import { useCallback, useEffect, useState } from 'react';
import { checkHealth, getApiBase, getWebSearchStatus, setApiBase, setSuggestionStatus, verifyClaim } from './api';
import {
  clearMarks, ensureWord, getSelectionText, markSelection, replaceSelection,
  type MarkupRecord,
} from './word';
import type { EvidenceCardView, Verdict, VerifyResponse, WebSearchStatus } from './types';
import './styles.css';

const VERDICT_LABEL: Record<Verdict, string> = {
  support: '有证据支持',
  contradict: '与证据冲突',
  qualify: '需要限定表述',
  unclear: '证据不足',
};

function sourceLabel(card: EvidenceCardView): string {
  if (card.sourceKind === 'web') return '联网核查 · 需人工复核';
  if (card.sourceKind === 'mcp') return '外部 MCP · 仅供比对';
  if (card.sourceKind === 'sag') {
    return `SAG Wiki · ${card.lineStart ?? '?'}-${card.lineEnd ?? '?'}`;
  }
  const page = card.page > 1 ? `第 ${card.page} 页` : '首页';
  return `本地证据 · ${page}`;
}

function location(card: EvidenceCardView): string {
  if (card.sourceKind === 'web') return card.url ?? card.path;
  if (card.sourceKind === 'mcp') return card.path;
  if (card.sourceKind === 'sag') return `行 ${card.lineStart ?? '?'}-${card.lineEnd ?? '?'}`;
  return card.page > 1 ? `第 ${card.page} 页` : '正文';
}

export default function App() {
  const [apiInput, setApiInput] = useState(getApiBase());
  const [connected, setConnected] = useState<boolean | null>(null);
  const [connectionNote, setConnectionNote] = useState('');
  const [ready, setReady] = useState(false);
  const [selection, setSelection] = useState('');
  const [result, setResult] = useState<VerifyResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [marks, setMarks] = useState<MarkupRecord[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [webEnabled, setWebEnabled] = useState(() => localStorage.getItem('evidence-writer.webVerify') === '1');
  const [webService, setWebService] = useState<WebSearchStatus | null>(null);

  const refreshSelection = useCallback(async () => {
    try {
      setSelection(await getSelectionText());
    } catch (cause) {
      setError((cause as Error).message);
    }
  }, []);

  const testConnection = useCallback(async (base?: string) => {
    if (base) {
      setApiBase(base);
      setApiInput(base);
    }
    try {
      const health = await checkHealth();
      setConnected(true);
      setConnectionNote(`已连接 v${health.version ?? '?'}`);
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

  useEffect(() => {
    if (!ready) return;
    void refreshSelection();
    const handler = () => { void refreshSelection(); };
    try {
      Office.context.document.addHandlerAsync(
        Office.EventType.DocumentSelectionChanged, handler
      );
      return () => {
        try {
          Office.context.document.removeHandlerAsync(
            Office.EventType.DocumentSelectionChanged, handler
          );
        } catch { /* ignore */ }
      };
    } catch {
      return;
    }
  }, [ready, refreshSelection]);

  const runVerify = async () => {
    if (!selection) {
      setError('请先在 Word 中选中要核验的句子');
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    setResult(null);
    try {
      const response = await verifyClaim(selection, { includeWeb: webEnabled });
      setResult(response);
      const cacheTag = response.cache?.hit ? '命中核验缓存，未重复调用模型' : '核验完成';
      const webUsed = response.passagesConsidered?.some((item) => item.sourceKind === 'web') ?? false;
      setMessage(`${cacheTag}${webUsed ? ' · 已使用联网核查，结果需人工复核' : ''}`);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const writeBack = async () => {
    if (!result?.verdict) return;
    setBusy(true);
    setError('');
    try {
      const lines = [
        `判定：${VERDICT_LABEL[result.verdict]}`,
        result.reason ? `理由：${result.reason}` : '',
        ...(result.evidenceCards ?? []).map((card, index) => {
          const caveat = card.sourceKind === 'web'
            ? '【联网核查·需人工复核】'
            : card.sourceKind === 'mcp' ? '【外部 MCP·仅供比对】' : '';
          return `${caveat}证据 ${index + 1}：${card.path} · ${location(card)} · “${card.quote.slice(0, 160)}”`;
        }),
      ].filter(Boolean);
      const record = await markSelection(result.verdict, lines.join('\n'));
      setMarks((previous) => [...previous, record]);
      setMessage('已写入高亮与批注');
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const adopt = async (card: EvidenceCardView) => {
    const replacement = card.suggestion || result?.suggestion?.text || '';
    if (!replacement) {
      setError('这条证据没有可用的修改建议');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const current = await getSelectionText();
      if (current && current.replace(/\s/g, '') !== selection.replace(/\s/g, '')) {
        throw new Error('选区已变化，请重新核验后再采纳');
      }
      await replaceSelection(replacement);
      await setSuggestionStatus(card.id, 'accepted').catch(() => undefined);
      setSelection(replacement);
      setMessage('已采纳修改建议');
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    if (marks.length === 0) return;
    setBusy(true);
    try {
      await clearMarks(marks);
      setMarks([]);
      setMessage('已清除本插件写入的高亮与批注');
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="app">
      <header className="header">
        <div>
          <h1>Evidence Writer</h1>
          <p className="subtitle">证据锚定写作 · Word 任务窗格</p>
        </div>
        <span className={`dot ${connected === true ? 'on' : connected === false ? 'off' : ''}`} />
      </header>

      <section className="panel">
        <button className="link" onClick={() => setShowSettings((value) => !value)}>
          {showSettings ? '收起设置' : '连接设置'}
        </button>
        {showSettings && (
          <div className="settings">
            <label htmlFor="apiBase">Evidence Writer 服务地址</label>
            <input
              id="apiBase"
              value={apiInput}
              onChange={(event) => setApiInput(event.target.value)}
            />
            <button onClick={() => void testConnection(apiInput.trim())}>测试连接</button>
            <p className={connected ? 'note' : 'note warn'}>{connectionNote || '尚未测试连接'}</p>
            <label className="checkbox-row" htmlFor="webVerify">
              <input
                id="webVerify"
                type="checkbox"
                checked={webEnabled}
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
            {webService?.enabled === false && (
              <p className="note warn">请先在写作台「联网」设置中启用并配置搜索服务</p>
            )}
            <p className="note">优先级：项目知识库 ＞ 通用知识库 ＞ 外部 MCP ＞ 联网核查。启用后检索词会发送给搜索服务。</p>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="row">
          <h2>选中文字</h2>
          <button className="ghost" onClick={() => void refreshSelection()}>刷新选区</button>
        </div>
        <div className="selection">{selection || '请在 Word 中选中一段文字'}</div>
        <button className="primary" disabled={busy || !selection} onClick={() => void runVerify()}>
          {busy ? '处理中…' : '核验选中句'}
        </button>
      </section>

      {result && (
        <section className="panel">
          <div className="row">
            <h2>核验结果</h2>
            <span className={`badge ${result.verdict ?? 'unclear'}`}>
              {VERDICT_LABEL[result.verdict ?? 'unclear']}
            </span>
          </div>
          {result.confidence !== undefined && (
            <p className="note">置信度 {Math.round(result.confidence * 100)}%</p>
          )}
          {result.reason && <p className="reason">{result.reason}</p>}
          <p className="note">核查优先级：项目知识库 ＞ 通用知识库 ＞ 外部 MCP ＞ 联网核查</p>
          <div className="actions">
            <button disabled={busy} onClick={() => void writeBack()}>高亮并写入批注</button>
            <button className="ghost" disabled={busy || marks.length === 0} onClick={() => void clear()}>
              清除标记
            </button>
          </div>
        </section>
      )}

      {result?.evidenceCards && result.evidenceCards.length > 0 && (
        <section className="panel">
          <h2>证据卡片 ({result.evidenceCards.length})</h2>
          {result.evidenceCards.map((card) => (
            <article key={card.id} className="card">
              <div className="row">
                <span className={`badge ${card.verdict}`}>{VERDICT_LABEL[card.verdict]}</span>
                <span className="source">{sourceLabel(card)}</span>
              </div>
              <p className="path" title={card.path}>{card.path}</p>
              {card.sourceKind === 'web' && card.url && (
                <p><a href={card.url} target="_blank" rel="noreferrer">打开联网原文 ↗</a></p>
              )}
              <blockquote>{card.quote}</blockquote>
              {!card.quoteExact && <p className="note warn">原文已变化，引用可能不再精确</p>}
              {card.suggestion && (
                <div className="suggestion">
                  <span className="tag">
                    {card.suggestionSource === 'model' ? '模型建议' : '规则建议'}
                  </span>
                  <p>{card.suggestion}</p>
                  <button disabled={busy} onClick={() => void adopt(card)}>一键采纳</button>
                </div>
              )}
            </article>
          ))}
        </section>
      )}

      {message && <p className="notice ok">{message}</p>}
      {error && <p className="notice err">{error}</p>}
      {ready === false && <p className="note">正在等待 Word 就绪…</p>}
    </main>
  );
}
