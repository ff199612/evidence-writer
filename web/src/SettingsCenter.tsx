import { useEffect, useState } from 'react';
import SourcesPanel from './SourcesPanel';
import TierOrderSettings from './TierOrderSettings';
import ExportLayoutSettings from './ExportLayoutSettings';
import SemanticSettings from './SemanticSettings';
import { ModelSettings, WebSearchSettings } from './panels';
import type {
  CacheStats, EvidenceTier, McpSourceView, SearchHit, Status, UsageData,
} from './api';

export type SettingsTab = 'model' | 'web' | 'mcp' | 'tiers' | 'semantic' | 'layout' | 'system';

interface SettingsCenterProps {
  status: Status | null;
  initialTab?: SettingsTab;
  onClose: () => void;
  onModelSave: (patch: { baseUrl: string; model: string; apiKey?: string }) => Promise<void>;
  onWebChanged: () => void;
  onTierOrderChanged: () => void;
  activeTiers: EvidenceTier[];
  onToggleTier: (tier: EvidenceTier) => void;
  onSemanticChanged: () => void;
  onExportLayoutChanged: () => void;
  mcpSources: McpSourceView[];
  onAdd: (body: Record<string, unknown>) => Promise<void>;
  onRemove: (id: number) => Promise<void>;
  onToggle: (id: number, enabled: boolean) => Promise<void>;
  onTest: (body: Record<string, unknown>) => Promise<{ hits: SearchHit[]; plan?: { queries: string[]; labels: string[] } | null; capabilities?: Record<string, unknown> | null; ms?: number }>;
  onPolicy: (id: number, patch: Record<string, unknown>) => Promise<void>;
  usage: UsageData | null;
  cacheStats: CacheStats | null;
  onRefreshUsage: () => void;
  onClearCache: () => void;
}

const TABS: Array<{ key: SettingsTab; label: string; hint: string; icon: string }> = [
  { key: 'model', label: '模型端点', hint: '本地 / 内网模型', icon: 'M' },
  { key: 'web', label: '联网核查', hint: '最低优先级 · 默认关闭', icon: 'W' },
  { key: 'mcp', label: 'MCP 知识源', hint: '外部知识库', icon: 'S' },
  { key: 'tiers', label: '核查顺序', hint: '四级优先级', icon: '⇅' },
  { key: 'semantic', label: '语义检索', hint: '向量召回 · 换说法可找', icon: '∿' },
  { key: 'layout', label: '导出版式', hint: '字体 · 行距 · 页边距', icon: 'T' },
  { key: 'system', label: '系统与用量', hint: '状态 · 缓存 · 额度', icon: '≡' },
];

export default function SettingsCenter({
  status, initialTab = 'model', onClose, onModelSave, onWebChanged, onTierOrderChanged, activeTiers, onToggleTier, onSemanticChanged, onExportLayoutChanged,
  mcpSources, onAdd, onRemove, onToggle, onTest, onPolicy,
  usage, cacheStats, onRefreshUsage, onClearCache,
}: SettingsCenterProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);

  // Load usage/cache whenever the system tab is shown (including tab switches).
  useEffect(() => {
    if (tab === 'system') onRefreshUsage();
  }, [tab, onRefreshUsage]);

  const webActive = status?.web?.enabled ?? false;
  const badges: Record<SettingsTab, string> = {
    model: status?.model.available ? 'ON' : 'OFF',
    web: webActive ? 'ON' : 'OFF',
    mcp: `${mcpSources.filter((s) => s.enabled).length}/${mcpSources.length}`,
    tiers: '',
    semantic: status?.semantic?.enabled ? 'ON' : 'OFF',
    layout: status?.exportLayout?.layout?.preset === 'gov' ? '公文'
      : status?.exportLayout?.layout?.preset === 'standard' ? '通用' : '自定义',
    system: '',
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal settings-center" onClick={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <div>
            <span className="eyebrow">PREFERENCES</span>
            <h3>设置</h3>
          </div>
          <button type="button" className="action-btn small" onClick={onClose}>关闭</button>
        </div>
        <div className="settings-center-body">
          <nav className="settings-center-nav" aria-label="设置分类">
            {TABS.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`settings-center-tab ${tab === item.key ? 'active' : ''}`}
                onClick={() => setTab(item.key)}
              >
                <span className="settings-tab-icon">{item.icon}</span>
                <span className="settings-tab-labels">
                  <strong>{item.label}</strong>
                  <small>{item.hint}</small>
                </span>
                {badges[item.key] && (
                  <span className={`settings-tab-badge ${badges[item.key] === 'ON' ? 'on' : ''}`}>{badges[item.key]}</span>
                )}
              </button>
            ))}
            <div className="settings-center-footnote">
              <span className="eyebrow">LOCAL FIRST</span>
              <p>本地优先 · 默认禁网 · 模型输出不可信 · 证据必须可回验。勾选联网才会把检索词发给搜索服务。</p>
            </div>
          </nav>
          <div className="settings-center-content">
            {tab === 'model' && (
              <section className="settings-section">
                <div className="settings-section-head">
                  <h4>模型端点</h4>
                  <p className="hint">支持 OpenAI 兼容接口（DeepSeek / Ollama / vLLM 等）；内网填本地地址，保存后立即生效，无需重启。</p>
                </div>
                <ModelSettings embedded status={status} onSave={onModelSave} />
              </section>
            )}
            {tab === 'web' && (
              <section className="settings-section">
                <div className="settings-section-head">
                  <h4>联网核查</h4>
                </div>
                <WebSearchSettings embedded status={status} onChanged={onWebChanged} />
              </section>
            )}
            {tab === 'mcp' && (
              <section className="settings-section settings-section-wide">
                <SourcesPanel
                  embedded
                  sources={mcpSources}
                  onAdd={onAdd}
                  onRemove={onRemove}
                  onToggle={onToggle}
                  onTest={onTest}
                  onPolicy={onPolicy}
                  onClose={onClose}
                />
              </section>
            )}
            {tab === 'tiers' && (
              <section className="settings-section">
                <div className="settings-section-head">
                  <h4>核查顺序</h4>
                  <p className="hint">调整证据来源的优先级阶梯；默认 项目库 ＞ 通用库 ＞ 外部 MCP ＞ 联网。</p>
                </div>
                <TierOrderSettings onChanged={onTierOrderChanged} />
                <div className="settings-subsection">
                  <h5>参与的来源</h5>
                  <p className="hint">核验、提问、生成段落时检索哪些来源。联网也可单独开关。</p>
                  <div className="tier-chips" aria-label="参与核查的证据维度">
                    {(['project', 'general', 'mcp', 'web'] as EvidenceTier[]).map((tier) => (
                      <button
                        key={tier}
                        type="button"
                        className={`tier-chip tier-${tier} ${activeTiers.includes(tier) ? 'active' : ''}`}
                        aria-pressed={activeTiers.includes(tier)}
                        onClick={() => onToggleTier(tier)}
                      >
                        {tier === 'project' ? '项目库' : tier === 'general' ? '通用库' : tier === 'mcp' ? 'MCP 参考' : '联网'}
                      </button>
                    ))}
                  </div>
                </div>
              </section>
            )}
            {tab === 'semantic' && (
              <section className="settings-section">
                <div className="settings-section-head">
                  <h4>语义检索</h4>
                  <p className="hint">字面检索之外的增强通道：按语义相似度召回，复杂句与改写句更易命中原文。默认关闭。</p>
                </div>
                <SemanticSettings onChanged={onSemanticChanged} />
              </section>
            )}
            {tab === 'layout' && (
              <section className="settings-section">
                <div className="settings-section-head">
                  <h4>导出版式</h4>
                  <p className="hint">从 DOCX 导入的稿件走保真模式、沿用原版式；此处仅影响新建稿件的从零导出。</p>
                </div>
                <ExportLayoutSettings onChanged={onExportLayoutChanged} />
              </section>
            )}
            {tab === 'system' && (
              <section className="settings-section">
                <div className="settings-section-head">
                  <h4>系统状态</h4>
                  <p className="hint">能力依赖本机环境；PDF 为只读探测，外部知识库统一在「知识源」以 MCP 方式配置，模型与联网配置见左侧分类。</p>
                </div>
                <div className="system-status-grid">
                  <div className="system-status-item">
                    <span>模型</span>
                    <span className={`status-chip ${status?.model.available ? 'on' : ''}`}>{status?.model.available ? 'ON' : 'OFF'}</span>
                  </div>
                  <div className="system-status-item">
                    <span>PDF 解析</span>
                    <span className={`status-chip ${status?.pdf.available ? 'on' : ''}`}>{status?.pdf.available ? 'ON' : 'OFF'}</span>
                  </div>
                  <div className="system-status-item">
                    <span>联网核查</span>
                    <span className={`status-chip ${webActive ? 'on' : ''}`}>{webActive ? 'ON' : 'OFF'}</span>
                  </div>
                </div>
                <p className="hint mono small">{status?.dataDir ?? '—'}</p>
                <div className="settings-divider" />
                <div className="settings-section-head">
                  <h4>用量与缓存</h4>
                  <p className="hint">缓存命中不再调用模型、不消耗 token。额度可通过 EVIDENCE_WRITER_MONTHLY_TOKEN_QUOTA 设置。</p>
                </div>
                {!usage ? (
                  <p className="muted">正在读取用量…</p>
                ) : (
                  <div className="system-usage">
                    <div className="usage-total">
                      <strong>{(usage.summary.totalTokens ?? 0).toLocaleString()}</strong> tokens · {usage.summary.calls} 次模型调用
                    </div>
                    <div className="usage-columns">
                      <section>
                        <h4>按工具</h4>
                        {usage.summary.byTool.map((bucket) => (
                          <div key={bucket.name} className="usage-row"><span>{bucket.name}</span><span>{bucket.calls} · {bucket.totalTokens}</span></div>
                        ))}
                        {usage.summary.byTool.length === 0 && <p className="muted">暂无记录</p>}
                      </section>
                      <section>
                        <h4>按模型</h4>
                        {usage.summary.byModel.map((bucket) => (
                          <div key={bucket.name} className="usage-row"><span>{bucket.name}</span><span>{bucket.calls} · {bucket.totalTokens}</span></div>
                        ))}
                        {usage.summary.byModel.length === 0 && <p className="muted">暂无记录</p>}
                      </section>
                    </div>
                  </div>
                )}
                <div className="cache-block">
                  <span className="eyebrow">VERIFICATION CACHE</span>
                  <p className="hint">
                    {cacheStats
                      ? `${cacheStats.entries} 条缓存 · 命中 ${cacheStats.hits} 次`
                      : '正在读取缓存统计…'}
                  </p>
                  <div className="row-actions">
                    <button type="button" className="action-btn small subtle" onClick={onRefreshUsage}>刷新</button>
                    <button type="button" className="action-btn small subtle" onClick={onClearCache} disabled={!cacheStats?.entries}>
                      清空核验缓存
                    </button>
                  </div>
                </div>
              </section>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
