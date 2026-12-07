import { useState } from 'react';
import type { McpSourceView, SearchHit } from './api';

interface SourcesPanelProps {
  sources: McpSourceView[];
  onAdd: (body: Record<string, unknown>) => Promise<void>;
  onRemove: (id: number) => Promise<void>;
  onToggle: (id: number, enabled: boolean) => Promise<void>;
  onTest: (body: Record<string, unknown>) => Promise<{ hits: SearchHit[] }>;
  onClose: () => void;
  embedded?: boolean;
}

export default function SourcesPanel({
  sources, onAdd, onRemove, onToggle, onTest, onClose, embedded = false,
}: SourcesPanelProps) {
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<'stdio' | 'http'>('stdio');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [url, setUrl] = useState('');
  const [headers, setHeaders] = useState('{}');
  const [toolName, setToolName] = useState('');
  const [defaultArgs, setDefaultArgs] = useState('{}');
  const [description, setDescription] = useState('');
  const [testQuery, setTestQuery] = useState('evidence');
  const [testResult, setTestResult] = useState('');
  const [busy, setBusy] = useState(false);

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
    };
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try { await action(); } catch (error) { setTestResult(`错误：${(error as Error).message}`); }
    finally { setBusy(false); }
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
                  {source.description && <div className="source-row-meta small">{source.description}</div>}
                  <div className="source-row-actions">
                    <button type="button" className="action-btn small subtle" disabled={busy}
                      onClick={() => run(async () => {
                        const result = await onTest({ ...source, query: testQuery });
                        setTestResult(result.hits.length
                          ? `命中 ${result.hits.length} 条：\n${result.hits.map((hit) => `· ${hit.title} — ${hit.text.slice(0, 100)}`).join('\n')}`
                          : '未命中');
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
              <label>说明<input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="这个库覆盖什么内容" /></label>
              <div className="source-form-actions">
                <button type="button" className="action-btn small subtle" disabled={busy}
                  onClick={() => run(async () => {
                    const result = await onTest({ ...formBody(), query: testQuery });
                    setTestResult(result.hits.length ? `命中 ${result.hits.length} 条` : '未命中');
                  })}>测试配置</button>
                <button type="button" className="action-btn small" disabled={busy}
                  onClick={() => run(async () => {
                    await onAdd(formBody());
                    setName(''); setCommand(''); setArgs(''); setUrl(''); setToolName(''); setDefaultArgs('{}'); setDescription('');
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
