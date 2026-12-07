import { useEffect, useState } from 'react';
import { api, put, type RetrievalTier } from './api';

interface TierOrderSettingsProps {
  onChanged: () => void;
}

const TIER_META: Record<RetrievalTier, { label: string; desc: string; icon: string; local: boolean }> = {
  project: { label: '项目知识库', desc: '当前稿件专属证据，最贴近正文', icon: '项', local: true },
  general: { label: '通用知识库', desc: '跨稿件共享的通用证据', icon: '通', local: true },
  mcp: { label: '外部 MCP 知识库', desc: '实时检索外部知识源，需人工复核', icon: 'M', local: false },
  web: { label: '联网核查', desc: '全网搜索兜底，仅在显式开启后出网', icon: 'W', local: false },
};

export default function TierOrderSettings({ onChanged }: TierOrderSettingsProps) {
  const [order, setOrder] = useState<RetrievalTier[]>(['project', 'general', 'mcp', 'web']);
  const [saved, setSaved] = useState<RetrievalTier[]>(['project', 'general', 'mcp', 'web']);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ ok: boolean; tierOrder: RetrievalTier[] }>('/api/retrieval')
      .then((config) => {
        setOrder(config.tierOrder);
        setSaved(config.tierOrder);
      })
      .catch((error: Error) => setMessage(error.message));
  }, []);

  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    const next = [...order];
    [next[index], next[target]] = [next[target], next[index]];
    setOrder(next);
    setMessage('');
  };

  const dirty = order.some((tier, index) => tier !== saved[index]);
  const save = async () => {
    setBusy(true);
    setMessage('');
    try {
      const result = await put<{ ok: boolean; tierOrder: RetrievalTier[] }>('/api/retrieval', { tierOrder: order });
      setOrder(result.tierOrder);
      setSaved(result.tierOrder);
      setMessage('核查顺序已保存，立即生效');
      onChanged();
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    setBusy(true);
    try {
      const result = await put<{ ok: boolean; tierOrder: RetrievalTier[] }>('/api/retrieval', {
        tierOrder: ['project', 'general', 'mcp', 'web'],
      });
      setOrder(result.tierOrder);
      setSaved(result.tierOrder);
      setMessage('已恢复默认顺序');
      onChanged();
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings-body">
      <p className="hint">
        核验与检索时按此顺序逐级查找：上一级证据不足（少于 3 条）时才进入下一级。
        顺序决定"先信谁"，不影响每条证据的可回验性。
      </p>
      <div className="tier-order-list">
        {order.map((tier, index) => {
          const meta = TIER_META[tier];
          return (
            <div className="tier-order-row" key={tier}>
              <span className="tier-rank">{index + 1}</span>
              <span className={`tier-icon ${meta.local ? 'local' : 'external'}`}>{meta.icon}</span>
              <span className="tier-info">
                <strong>{meta.label}</strong>
                <small>{meta.desc}</small>
              </span>
              <span className="tier-move">
                <button type="button" disabled={index === 0} onClick={() => move(index, -1)} title="提高优先级">↑</button>
                <button type="button" disabled={index === order.length - 1} onClick={() => move(index, 1)} title="降低优先级">↓</button>
              </span>
            </div>
          );
        })}
      </div>
      <p className="hint warn-text">
        联网核查排在任何位置都仍需单独开启（联网设置页），且仅在该次核验勾选「联网」后才会出网；
        涉密正文请保持关闭。本机知识库已作为外部 MCP 知识源接入，随「外部 MCP 知识库」参与此顺序。
      </p>
      {message && <p className="hint">{message}</p>}
      <div className="row-actions">
        <button type="button" className="action-btn" disabled={busy || !dirty} onClick={() => void save()}>
          保存顺序
        </button>
        <button type="button" className="action-btn small subtle" disabled={busy} onClick={() => void reset()}>
          恢复默认
        </button>
      </div>
    </div>
  );
}
