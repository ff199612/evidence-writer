import { useCallback, useEffect, useState } from 'react';
import { api, post, put } from './api';

interface SemanticSettingsProps {
  onChanged: () => void;
}

interface RerankConfig {
  enabled: boolean;
  provider: 'local' | 'remote';
  model: string;
  baseUrl: string;
  remoteModel: string;
  apiKeySet: boolean;
}

interface RerankStatus {
  enabled: boolean;
  provider: 'local' | 'remote';
  model: string;
  baseUrl: string;
  loaded: boolean;
  message: string;
}

interface SemanticConfig {
  ok: boolean;
  enabled: boolean;
  model: string;
  provider: 'local' | 'remote';
  baseUrl: string;
  remoteModel: string;
  apiKeySet: boolean;
  rerank: RerankConfig;
  configuredInUi: boolean;
  loaded: boolean;
  key: string;
  modelPath: string;
  endpoint: string;
  message: string;
  dim: number;
  stats: { indexed: number; total: number };
  rerankStatus?: RerankStatus;
}

export default function SemanticSettings({ onChanged }: SemanticSettingsProps) {
  const [config, setConfig] = useState<SemanticConfig | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  // Editable draft of the persisted settings; only written on save.
  const [provider, setProvider] = useState<'local' | 'remote'>('local');
  const [localModel, setLocalModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [remoteModel, setRemoteModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [rerankEnabled, setRerankEnabled] = useState(false);
  const [rerankProvider, setRerankProvider] = useState<'local' | 'remote'>('local');
  const [rerankModel, setRerankModel] = useState('');
  const [rerankBaseUrl, setRerankBaseUrl] = useState('');
  const [rerankRemoteModel, setRerankRemoteModel] = useState('');

  // `apply`/`load` are stable so the mount effect can depend on `load` without
  // re-fetching on every render.
  const apply = useCallback((next: SemanticConfig) => {
    setConfig(next);
    setProvider(next.provider);
    setLocalModel(next.model);
    setBaseUrl(next.baseUrl);
    setRemoteModel(next.remoteModel);
    setApiKey('');
    setRerankEnabled(next.rerank.enabled);
    setRerankProvider(next.rerank.provider);
    setRerankModel(next.rerank.model);
    setRerankBaseUrl(next.rerank.baseUrl);
    setRerankRemoteModel(next.rerank.remoteModel);
  }, []);

  const load = useCallback(() => api<SemanticConfig>('/api/semantic')
    .then(apply)
    .catch((error: Error) => setMessage(error.message)), [apply]);

  useEffect(() => { void load(); }, [load]);

  const save = async (patch: Record<string, unknown>) => {
    setBusy(true);
    setMessage('');
    try {
      const result = await put<{ ok: boolean; message: string }>('/api/semantic', patch);
      setMessage(result.message);
      await load();
      onChanged();
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (enabled: boolean) => void save({ enabled });

  const saveAll = () => {
    const patch: Record<string, unknown> = {
      enabled: config?.enabled ?? false,
      provider,
      model: localModel.trim() || undefined,
      baseUrl: baseUrl.trim() || undefined,
      remoteModel: remoteModel.trim() || undefined,
      rerank: {
        enabled: rerankEnabled,
        provider: rerankProvider,
        model: rerankModel.trim() || undefined,
        baseUrl: rerankBaseUrl.trim() || undefined,
        remoteModel: rerankRemoteModel.trim() || undefined,
      },
    };
    // An empty key field means "keep what is stored", never "wipe it".
    if (apiKey.trim()) patch.apiKey = apiKey.trim();
    void save(patch);
  };

  const buildIndex = async () => {
    setBusy(true);
    setMessage('正在构建向量索引（首次会加载模型，可能需要几分钟）…');
    try {
      const result = await post<{ ok: boolean; built: number; indexed: number; total: number; message: string; error?: string }>('/api/semantic/index', {});
      setMessage(result.ok ? result.message : (result.error ?? '索引失败'));
      await load();
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  const indexed = config?.stats?.indexed ?? 0;
  const total = config?.stats?.total ?? 0;
  const pct = total > 0 ? Math.round((indexed / total) * 100) : 0;

  return (
    <div className="semantic-settings">
      <div className="semantic-toggle-row">
        <div>
          <strong>语义检索</strong>
          <p className="hint">按语义相似度召回材料——换一种说法也能找到原文。向量可由进程内小模型或本机向量服务计算，正文不出本机。</p>
        </div>
        <button
          type="button"
          className={`toggle-btn ${config?.enabled ? 'on' : ''}`}
          disabled={busy}
          onClick={() => void toggle(!config?.enabled)}
        >
          {config?.enabled ? '已启用' : '未启用'}
        </button>
      </div>

      <div className="semantic-info-grid">
        <div><span>状态</span><strong>{config?.message ?? '读取中…'}</strong></div>
        <div><span>向量来源</span><strong>{config?.provider === 'remote' ? `本机服务 ${config.baseUrl}` : `进程内 ${config?.model ?? '—'}`}</strong></div>
        <div><span>向量维度</span><strong>{config?.dim ?? '—'}</strong></div>
        <div><span>索引键</span><strong>{config?.key ?? '—'}</strong></div>
      </div>

      <div className="semantic-form">
        <label>
          向量来源
          <select value={provider} onChange={(e) => setProvider(e.target.value as 'local' | 'remote')}>
            <option value="local">进程内模型（transformers.js）</option>
            <option value="remote">本机向量服务（Ollama / TEI，OpenAI 兼容）</option>
          </select>
        </label>
        {provider === 'local' ? (
          <label>
            本地模型
            <input value={localModel} onChange={(e) => setLocalModel(e.target.value)} placeholder="Xenova/bge-small-zh-v1.5" />
          </label>
        ) : (
          <>
            <label>
              服务地址
              <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="http://127.0.0.1:11434" />
            </label>
            <label>
              服务模型名
              <input value={remoteModel} onChange={(e) => setRemoteModel(e.target.value)} placeholder="bge-m3" />
            </label>
            <label>
              API Key（可留空，本机服务通常不需要）
              <input value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={config?.apiKeySet ? '已保存，留空则保持不变' : '可留空'} />
            </label>
          </>
        )}
      </div>

      <div className="semantic-form">
        <label className="checkbox-row">
          <input type="checkbox" checked={rerankEnabled} onChange={(e) => setRerankEnabled(e.target.checked)} />
          启用 cross-encoder 重排（对融合后的候选重新打分，CPU 上每个候选约 0.4 秒）
        </label>
        {rerankEnabled && (
          <>
            <label>
              重排来源
              <select value={rerankProvider} onChange={(e) => setRerankProvider(e.target.value as 'local' | 'remote')}>
                <option value="local">进程内模型（bge-reranker）</option>
                <option value="remote">本机重排服务（TEI /rerank）</option>
              </select>
            </label>
            {rerankProvider === 'local' ? (
              <label>
                重排模型
                <input value={rerankModel} onChange={(e) => setRerankModel(e.target.value)} placeholder="Xenova/bge-reranker-base" />
              </label>
            ) : (
              <>
                <label>
                  服务地址
                  <input value={rerankBaseUrl} onChange={(e) => setRerankBaseUrl(e.target.value)} placeholder="http://127.0.0.1:8080" />
                </label>
                <label>
                  服务模型名
                  <input value={rerankRemoteModel} onChange={(e) => setRerankRemoteModel(e.target.value)} placeholder="bge-reranker-v2-m3" />
                </label>
              </>
            )}
          </>
        )}
        <button type="button" className="action-btn small" disabled={busy} onClick={saveAll}>保存语义设置</button>
      </div>

      <div className="semantic-index-row">
        <div className="semantic-index-bar">
          <div className="semantic-index-fill" style={{ width: `${pct}%` }} />
        </div>
        <span>索引进度 {indexed}/{total}（{pct}%）</span>
        <button type="button" className="action-btn small" disabled={busy || !config?.enabled} onClick={() => void buildIndex()}>
          构建/更新索引
        </button>
      </div>

      {config?.rerankStatus && (
        <p className="hint">重排：{config.rerankStatus.message}</p>
      )}
      {message && <p className="semantic-message">{message}</p>}
      <p className="hint">
        说明：切换向量来源或模型后索引键会变化，需点「构建/更新索引」重新生成向量。
        多路召回（字面、子句、改写、语义）按 RRF 融合排序，重排只重排已召回候选，不会新增证据。
      </p>
    </div>
  );
}
