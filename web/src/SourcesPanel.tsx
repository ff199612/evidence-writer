import { useEffect, useState } from 'react';
import { api, type McpSourceHealth, type McpSourceView, type SearchHit } from './api';

interface TestPayload {
  hits: SearchHit[];
  capabilities?: McpSourceView['capabilities'];
  plan?: { queries: string[]; labels: string[] } | null;
  ms?: number;
}

interface SourcesPanelProps {
  sources: McpSourceView[];
  onAdd: (body: Record<string, unknown>) => Promise<void>;
  onRemove: (id: number) => Promise<void>;
  onToggle: (id: number, enabled: boolean) => Promise<void>;
  onTest: (body: Record<string, unknown>) => Promise<TestPayload>;
  onPolicy: (id: number, patch: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
  embedded?: boolean;
}

function describeCapabilities(capabilities: McpSourceView['capabilities']): string {
  if (!capabilities) return '尚未探测（首次测试或核验时自动读取工具 schema）';
  const parts = [`查询参数=${capabilities.queryArg ?? 'query'}`];
  if (capabilities.limitArg) parts.push(`条数参数=${capabilities.limitArg}`);
  if (capabilities.scopeArg) parts.push(`范围参数=${capabilities.scopeArg}`);
  parts.push(capabilities.origin === 'schema' ? '来自工具 schema' : '服务端未提供 schema，按默认形状调用');
  return parts.join(' · ');
}

function describeHealth(health: McpSourceHealth | undefined): string {
  if (!health || health.calls === 0) return '本次进程内尚无调用（历史见下方 7 日趋势）';
  const parts = [
    `调用 ${health.calls}`,
    `命中 ${health.hits}`,
    `过滤 ${health.filtered}`,
    `空结果 ${health.empty}`,
    `失败 ${health.errors}`,
    `p50 ${health.p50Ms}ms`,
  ];
  if (health.lastError) parts.push(`最近错误：${health.lastError.slice(0, 60)}`);
  return parts.join(' · ');
}

/** 7-day persisted rollup, compact enough to sit inside one source row. */
function HealthTrend({ trend }: { trend: Array<{ day: string; calls: number; hits: number; errors: number; avgMs: number }> }) {
  if (trend.length === 0) return <span className="health-trend-empty">近 7 日无记录</span>;
  return (
    <div className="health-trend">
      {trend.map((row) => (
        <span
          key={row.day}
          className={`health-day ${row.errors > 0 ? 'bad' : row.hits === 0 ? 'empty' : 'ok'}`}
          title={`${row.day}：调用 ${row.calls} · 命中 ${row.hits} · 失败 ${row.errors} · 平均 ${row.avgMs}ms`}
        >
          <b>{row.day.slice(5)}</b>
          {row.calls}/{row.hits}
        </span>
      ))}
    </div>
  );
}

export default function SourcesPanel({
  sources, onAdd, onRemove, onToggle, onTest, onPolicy, onClose, embedded = false,
}: SourcesPanelProps) {
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<'stdio' | 'http'>('stdio');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [url, setUrl] = useState('');
  const [headers, setHeaders] = useState('{}');
  const [toolName, setToolName] = useState('');
  const [defaultArgs, setDefaultArgs] = useState('{}');
  const [paths, setPaths] = useState('');
  const [weight, setWeight] = useState('1');
  const [maxQueries, setMaxQueries] = useState('3');
  const [minCoverage, setMinCoverage] = useState('0.2');
  const [description, setDescription] = useState('');
  const [testQuery, setTestQuery] = useState('evidence');
  const [testResult, setTestResult] = useState('');
  const [busy, setBusy] = useState(false);
  const [health, setHealth] = useState<Record<number, McpSourceHealth>>({});

  useEffect(() => {
    let cancelled = false;
    api<{ sources: McpSourceHealth[] }>('/api/mcp-sources/health')
      .then((result) => {
        if (cancelled) return;
        const next: Record<number, McpSourceHealth> = {};
        for (const entry of result.sources ?? []) next[entry.sourceId] = entry;
        setHealth(next);
      })
      .catch(() => { /* health is optional chrome */ });
    return () => { cancelled = true; };
  }, [sources.length]);

  const policy = () => ({
    paths: paths.split(/\n+/).map((entry) => entry.trim()).filter(Boolean),
    weight: Number(weight),
    maxQueries: Number(maxQueries),
    minCoverage: Number(minCoverage),
  });

  const formBody = (): Record<string, unknown> => {
    let parsedHeaders: Record<string, string>;
    try {
      const value = JSON.parse(headers || '{}') as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('headers 必须是 JSON 对象');
      parsedHeaders = value as Record<string, string>;
    } catch (error) {
      throw new Error(`请求头格式错误：${(error as Error).message}`);
    }
    let parsedDefaultArgs: Record<string, unknown>;
    try {
      const value = JSON.parse(defaultArgs || '{}') as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('必须是 JSON 对象');
      parsedDefaultArgs = value as Record<string, unknown>;
    } catch (error) {
      throw new Error(`固定参数格式错误：${(error as Error).message}`);
    }
    return {
      name: name.trim(),
      transport,
      command: command.trim(),
      args: args.trim().split(/\s+/).filter(Boolean),
      url: url.trim(),
      headers: parsedHeaders,
      toolName: toolName.trim(),
      defaultArgs: parsedDefaultArgs,
      description: description.trim(),
      ...policy(),
    };
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try { await action(); } catch (error) { setTestResult(`错误：${(error as Error).message}`); }
    finally { setBusy(false); }
  };

  const reportTest = (payload: TestPayload) => {
    if (payload.hits.length === 0) {
      setTestResult(`未命中${payload.ms !== undefined ? `（${payload.ms}ms）` : ''}`);
      return;
    }
    const lines = payload.hits.map((hit) => `· ${hit.title}${hit.heading ? `［${hit.heading}］` : ''} — ${hit.text.slice(0, 90)}`);
    const queried = payload.plan?.queries?.length
      ? `\n实际查询：${payload.plan.queries.map((query, index) => `${index + 1}) ${query}`).join('  ')}`
      : '';
    setTestResult([
      `命中 ${payload.hits.length} 条${payload.ms !== undefined ? `（${payload.ms}ms）` : ''}`,
      ...lines,
      queried.trim(),
      payload.capabilities ? `能力：${describeCapabilities(payload.capabilities)}` : '',
    ].filter(Boolean).join('\n'));
  };

  return (
    <div className={embedded ? 'sources-embedded' : 'modal-backdrop'} onClick={embedded ? undefined : onClose}>
      <div
        className={embedded ? 'sources-embedded-inner' : 'modal sources-modal'}
        onClick={embedded ? undefined : (event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <span className="eyebrow">TIERED INDEX · SOURCES</span>
            <h3>知识源与分级索引</h3>
          </div>
          {!embedded && <button type="button" className="action-btn small" onClick={onClose}>关闭</button>}
        </div>

        <div className="sources-body">
          <div className="sources-intro">
            <p><strong>项目知识库</strong>绑定当前草稿，上传的参考文件只参与该文章的比对；<strong>通用知识库</strong>跨草稿共享；<strong>MCP 知识库</strong>通过外部 MCP 服务实时检索，结果只作参考、不生成可回验引用。</p>
            <p className="muted small">MCP 结果现在与本地通道一起参与排序融合：没有相关度分数的源会按查询词覆盖度打分，低于门槛的片段在进入比对前就被丢弃。范围与权重可按源调整。</p>
          </div>

          <div className="sources-columns">
            <section className="sources-list">
              <span className="eyebrow">已配置 MCP 源 · {sources.length}</span>
              {sources.length === 0 && <p className="muted small">尚未配置。右侧添加一个 MCP 知识库。</p>}
              {sources.map((source) => (
                <div key={source.id} className={`source-row ${source.enabled ? '' : 'off'}`}>
                  <div className="source-row-head">
                    <strong>{source.name}</strong>
                    <span className={`status-chip ${source.enabled ? 'on' : ''}`}>{source.enabled ? 'ON' : 'OFF'}</span>
                  </div>
                  <div className="source-row-meta mono small">
                    {source.transport === 'http'
                      ? source.url
                      : `${source.command} ${source.args.join(' ')}`.trim()}
                    {source.toolName ? ` · tool=${source.toolName}` : ' · 自动识别检索工具'}
                    {source.defaultArgs && Object.keys(source.defaultArgs).length > 0
                      ? ` · 固定参数=${JSON.stringify(source.defaultArgs)}` : ''}
                  </div>
                  <div className="source-row-meta small">
                    能力：{describeCapabilities(source.capabilities ?? null)}
                  </div>
                  <div className="source-row-meta small">
                    策略：范围 {(source.paths ?? []).length ? `${(source.paths ?? []).length} 个目录` : '全库'}
                    {' · '}权重 {source.weight ?? 1}
                    {' · '}每轮查询 {source.maxQueries ?? 3} 路
                    {' · '}相关度门槛 {source.minCoverage ?? 0.2}
                  </div>
                  <div className="source-row-meta small">
                    健康：{describeHealth(health[source.id])}
                  </div>
                  <HealthTrend trend={health[source.id]?.trend ?? []} />
                  {source.description && <div className="source-row-meta small">{source.description}</div>}
                  <details className="source-policy">
                    <summary>调整范围与权重</summary>
                    <label>检索范围（每行一个目录，留空为全库）
                      <textarea
                        rows={2}
                        defaultValue={(source.paths ?? []).join('\n')}
                        onChange={(event) => { setPaths(event.target.value); }}
                        placeholder="C:\\知识库\\三国演义"
                      />
                    </label>
                    <div className="source-policy-grid">
                      <label>权重<input type="number" min="0.1" max="3" step="0.1"
                        defaultValue={source.weight ?? 1}
                        onChange={(event) => setWeight(event.target.value)} /></label>
                      <label>每轮查询<input type="number" min="1" max="3" step="1"
                        defaultValue={source.maxQueries ?? 3}
                        onChange={(event) => setMaxQueries(event.target.value)} /></label>
                      <label>相关度门槛<input type="number" min="0" max="1" step="0.05"
                        defaultValue={source.minCoverage ?? 0.2}
                        onChange={(event) => setMinCoverage(event.target.value)} /></label>
                    </div>
                    <button type="button" className="action-btn small subtle" disabled={busy}
                      onClick={() => run(async () => {
                        await onPolicy(source.id, {
                          paths: paths.split(/\n+/).map((entry) => entry.trim()).filter(Boolean),
                          weight: Number(weight),
                          maxQueries: Number(maxQueries),
                          minCoverage: Number(minCoverage),
                        });
                        setTestResult('策略已更新');
                      })}>保存策略</button>
                  </details>
                  <div className="source-row-actions">
                    <button type="button" className="action-btn small subtle" disabled={busy}
                      onClick={() => run(async () => {
                        reportTest(await onTest({ ...source, query: testQuery }));
                      })}>测试</button>
                    <button type="button" className="action-btn small subtle" disabled={busy}
                      onClick={() => run(async () => { await onToggle(source.id, !source.enabled); })}>
                      {source.enabled ? '停用' : '启用'}
                    </button>
                    <button type="button" className="action-btn small danger" disabled={busy}
                      onClick={() => run(async () => { await onRemove(source.id); })}>删除</button>
                  </div>
                </div>
              ))}
              <div className="source-test-row">
                <input value={testQuery} onChange={(e) => setTestQuery(e.target.value)} placeholder="测试检索词" />
              </div>
              {testResult && <pre className="source-test-result">{testResult}</pre>}
            </section>

            <section className="sources-form">
              <span className="eyebrow">添加外部知识库</span>
              <label>名称<input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：本机制度库" /></label>
              <label>传输方式
                <select value={transport} onChange={(e) => setTransport(e.target.value as 'stdio' | 'http')}>
                  <option value="stdio">stdio（本地命令）</option>
                  <option value="http">HTTP（Streamable MCP）</option>
                </select>
              </label>
              {transport === 'stdio' ? (
                <>
                  <label>启动命令<input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx / python / node" /></label>
                  <label>参数（空格分隔）<input value={args} onChange={(e) => setArgs(e.target.value)} placeholder="-y some-mcp-server" /></label>
                </>
              ) : (
                <>
                  <label>MCP URL<input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://127.0.0.1:3000/mcp" /></label>
                  <label>请求头 JSON<textarea value={headers} onChange={(e) => setHeaders(e.target.value)} rows={3} placeholder='{"Authorization":"Bearer ..."}' /></label>
                </>
              )}
              <label>检索工具名（留空自动识别）<input value={toolName} onChange={(e) => setToolName(e.target.value)} placeholder="search / query" /></label>
              <label>固定参数 JSON（每次调用都带上，避免工具默认模式不可用）<textarea value={defaultArgs} onChange={(e) => setDefaultArgs(e.target.value)} rows={2} placeholder={'{"mode":"fast"}'} /></label>
              <label>检索范围（每行一个目录，留空为全库，需工具声明范围参数）<textarea value={paths} onChange={(e) => setPaths(e.target.value)} rows={2} placeholder="C:\\知识库\\三国演义" /></label>
              <div className="source-policy-grid">
                <label>权重<input type="number" min="0.1" max="3" step="0.1" value={weight} onChange={(e) => setWeight(e.target.value)} /></label>
                <label>每轮查询<input type="number" min="1" max="3" step="1" value={maxQueries} onChange={(e) => setMaxQueries(e.target.value)} /></label>
                <label>相关度门槛<input type="number" min="0" max="1" step="0.05" value={minCoverage} onChange={(e) => setMinCoverage(e.target.value)} /></label>
              </div>
              <label>说明<input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="这个库覆盖什么内容" /></label>
              <div className="source-form-actions">
                <button type="button" className="action-btn small subtle" disabled={busy}
                  onClick={() => run(async () => {
                    reportTest(await onTest({ ...formBody(), query: testQuery }));
                  })}>测试配置</button>
                <button type="button" className="action-btn small" disabled={busy}
                  onClick={() => run(async () => {
                    await onAdd(formBody());
                    setName(''); setCommand(''); setArgs(''); setUrl(''); setToolName('');
                    setDefaultArgs('{}'); setPaths(''); setWeight('1'); setMaxQueries('3'); setMinCoverage('0.2');
                    setDescription('');
                    setTestResult('已添加');
                  })}>添加</button>
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
