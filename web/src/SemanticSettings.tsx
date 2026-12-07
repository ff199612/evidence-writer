import { useEffect, useState } from 'react';
import { api, post, put } from './api';

interface SemanticSettingsProps {
  onChanged: () => void;
}

interface SemanticConfig {
  ok: boolean;
  enabled: boolean;
  model: string;
  configuredInUi: boolean;
  loaded: boolean;
  modelPath: string;
  endpoint: string;
  message: string;
  dim: number;
  stats: { indexed: number; total: number };
}

export default function SemanticSettings({ onChanged }: SemanticSettingsProps) {
  const [config, setConfig] = useState<SemanticConfig | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => api<SemanticConfig>('/api/semantic')
    .then(setConfig)
    .catch((error: Error) => setMessage(error.message));

  useEffect(() => { void load(); }, []);

  const toggle = async (enabled: boolean) => {
    setBusy(true);
    setMessage('');
    try {
      const result = await put<{ ok: boolean; enabled: boolean; message: string }>('/api/semantic', { enabled });
      setMessage(result.message);
      await load();
      onChanged();
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  const buildIndex = async () => {
    setBusy(true);
    setMessage('正在构建向量索引（首次会下载中文模型，可能需要几分钟）…');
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
          <strong>本地语义检索</strong>
          <p className="hint">用中文向量模型按语义相似度召回材料——换一种说法也能找到原文。模型下载后完全离线运行，正文不出本机。</p>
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
        <div><span>模型</span><strong>{config?.model ?? '—'}</strong></div>
        <div><span>向量维度</span><strong>{config?.dim ?? '—'}</strong></div>
        <div><span>模型源</span><strong>{config?.endpoint ?? '—'}</strong></div>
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

      {message && <p className="semantic-message">{message}</p>}
      <p className="hint">
        说明：语义检索是字面检索之外的增强通道，默认关闭。启用后首次核验会下载约 24MB 量化中文模型（经 hf-mirror 镜像），
        之后离线可用。大模型查询改写对所有复杂句自动生效，结果仅作检索词，不进入证据判定。
      </p>
    </div>
  );
}
