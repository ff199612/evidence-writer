import { useEffect, useState } from 'react';
import { api, put, type ExportLayoutView } from './api';

interface ExportLayoutSettingsProps {
  onChanged: () => void;
}

const PRESETS: Array<{ key: ExportLayoutView['preset']; label: string; desc: string }> = [
  { key: 'gov', label: '公文格式', desc: 'GB/T 9704：仿宋 16pt、28pt 行距、2 字首行缩进' },
  { key: 'standard', label: '通用格式', desc: '宋体 12pt、1.5 倍行距、无首行缩进' },
  { key: 'custom', label: '自定义', desc: '在下方逐项调整字体、字号、行距与页边距' },
];

const GOV: ExportLayoutView = {
  preset: 'gov', titleFont: '方正小标宋简体', titleSize: 44, bodyFont: '仿宋_GB2312',
  bodySize: 32, lineSpacing: 560, firstLineIndent: 640,
  marginTop: 37, marginBottom: 35, marginLeft: 28, marginRight: 26, pageSize: 'A4',
};

export default function ExportLayoutSettings({ onChanged }: ExportLayoutSettingsProps) {
  const [layout, setLayout] = useState<ExportLayoutView>(GOV);
  const [saved, setSaved] = useState<ExportLayoutView>(GOV);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ ok: boolean; layout: ExportLayoutView }>('/api/export-layout')
      .then((config) => {
        setLayout(config.layout);
        setSaved(config.layout);
      })
      .catch((error: Error) => setMessage(error.message));
  }, []);

  const choosePreset = (preset: ExportLayoutView['preset']) => {
    if (preset === 'gov') setLayout({ ...GOV, preset: 'gov' });
    else if (preset === 'standard') setLayout({
      preset: 'standard', titleFont: '微软雅黑', titleSize: 32, bodyFont: '宋体', bodySize: 24,
      lineSpacing: 360, firstLineIndent: 0, marginTop: 25, marginBottom: 25,
      marginLeft: 25, marginRight: 25, pageSize: 'A4',
    });
    else setLayout({ ...layout, preset: 'custom' });
    setMessage('');
  };

  const field = (key: keyof ExportLayoutView, value: string | number) =>
    setLayout((prev) => ({ ...prev, [key]: value, preset: 'custom' }));

  const dirty = JSON.stringify(layout) !== JSON.stringify(saved);
  const save = async () => {
    setBusy(true);
    setMessage('');
    try {
      const result = await put<{ ok: boolean; layout: ExportLayoutView }>('/api/export-layout', { layout });
      setLayout(result.layout);
      setSaved(result.layout);
      setMessage('导出版式已保存，下一次从零导出时生效');
      onChanged();
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  };

  const num = (key: keyof ExportLayoutView, label: string, hint?: string) => (
    <label key={key}>
      {label}
      <input
        type="number"
        value={layout[key] as number}
        onChange={(e) => field(key, Number(e.target.value))}
        title={hint}
      />
    </label>
  );
  const text = (key: keyof ExportLayoutView, label: string, hint?: string) => (
    <label key={key} title={hint}>
      {label}
      <input value={layout[key] as string} onChange={(e) => field(key, e.target.value)} />
    </label>
  );

  return (
    <div className="settings-body">
      <p className="hint">
        从 DOCX 导入的稿件，导出时默认走「保真模式」——直接沿用原文件版式，这里的设置不生效。
        只有新建草稿或原文件不可用时，才按下列版式从零生成。
      </p>
      <div className="layout-presets">
        {PRESETS.map((preset) => (
          <button
            type="button"
            key={preset.key}
            className={`layout-preset ${layout.preset === preset.key ? 'active' : ''}`}
            onClick={() => choosePreset(preset.key)}
          >
            <strong>{preset.label}</strong>
            <small>{preset.desc}</small>
          </button>
        ))}
      </div>
      <div className="layout-fields">
        <div className="layout-field-grid">
          {text('titleFont', '标题字体')}
          {num('titleSize', '标题字号(半磅)', '44 = 22pt')}
          {text('bodyFont', '正文字体')}
          {num('bodySize', '正文字号(半磅)', '32 = 16pt')}
          {num('lineSpacing', '固定行距(twips)', '560 ≈ 28pt')}
          {num('firstLineIndent', '首行缩进(twips)', '640 ≈ 2 字符；0 = 不缩进')}
        </div>
        <div className="settings-divider" />
        <div className="layout-field-grid">
          {num('marginTop', '上边距(mm)')}
          {num('marginBottom', '下边距(mm)')}
          {num('marginLeft', '左边距(mm)')}
          {num('marginRight', '右边距(mm)')}
          <label>
            纸张
            <select
              value={layout.pageSize}
              onChange={(e) => field('pageSize', e.target.value)}
            >
              <option value="A4">A4</option>
              <option value="Letter">Letter</option>
            </select>
          </label>
        </div>
      </div>
      {message && <p className="hint">{message}</p>}
      <div className="row-actions">
        <button type="button" className="action-btn" disabled={busy || !dirty} onClick={() => void save()}>
          保存版式
        </button>
        <button type="button" className="action-btn small subtle" disabled={busy} onClick={() => choosePreset('gov')}>
          恢复公文默认
        </button>
      </div>
    </div>
  );
}
