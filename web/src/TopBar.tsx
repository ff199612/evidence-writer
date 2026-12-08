import type { Status } from './api';

/**
 * Top bar + transient notice strip.
 *
 * Extracted from App.tsx so the page shell can be read on its own: everything
 * here is presentation plus callbacks the shell already owns, so the component
 * holds no state.
 */
export function TopBar({
  page, onSwitchPage, status, onAsk, redactExport, onRedactChange,
  redactTerms, onRedactTermsChange, onExportDocx, onExportEvidence, onImport,
  onOpenSettings,
}: {
  page: 'writer' | 'library' | 'projects';
  onSwitchPage: (page: 'writer' | 'library' | 'projects') => void;
  status: Status | null;
  onAsk: () => void;
  redactExport: boolean;
  onRedactChange: (value: boolean) => void;
  redactTerms: string;
  onRedactTermsChange: (value: string) => void;
  onExportDocx: (mode: 'fidelity' | 'rebuild') => void;
  onExportEvidence: () => void;
  onImport: () => void;
  onOpenSettings: () => void;
}) {
  return (
    <header className="topbar">
      <div className="brand">
        <span className="brand-mark">EW</span>
        <div>
          <h1>evidence-writer</h1>
          <span className="subtitle">项目与证据管理后台 · 写作请用 Word 插件</span>
        </div>
      </div>
      <nav className="topbar-nav" aria-label="页面切换">
        <button type="button" className={page === 'projects' ? 'active' : ''} onClick={() => onSwitchPage('projects')}>项目库</button>
        <button type="button" className={page === 'library' ? 'active' : ''} onClick={() => onSwitchPage('library')}>证据库</button>
        <button type="button" className={page === 'writer' ? 'active' : ''} onClick={() => onSwitchPage('writer')} title="Word 插件不可用时可在此兜底写作">备用写作台</button>
      </nav>
      <div className="topbar-right">
        <span className={`status-chip ${status?.pdf.available ? 'on' : ''}`}>PDF {status?.pdf.available ? 'ON' : 'OFF'}</span>
        {page === 'writer' && (
          <>
            <button type="button" className="action-btn small subtle" onClick={onAsk}>Ask</button>
            <button type="button" className="action-btn small subtle" onClick={() => window.print()}>导出 PDF</button>
            <label className="redact-toggle" title="本地规则脱敏：手机号、证件号、账号、邮箱、学号工号、机构院系、姓名；不联网">
              <input type="checkbox" checked={redactExport} onChange={(event) => onRedactChange(event.target.checked)} />
              脱敏
            </label>
            <input
              className="redact-terms"
              value={redactTerms}
              onChange={(event) => onRedactTermsChange(event.target.value)}
              placeholder="自定义词，逗号分隔"
              title="自定义脱敏词（姓名、学号、客户名等），仅在本地生效；不替代保密审查"
            />
            <button type="button" className="action-btn small subtle" title="保留原 DOCX 版式，仅回填文字" onClick={() => onExportDocx('fidelity')}>导出 DOCX（保真）</button>
            <button type="button" className="action-btn small subtle" title="按设置中的导出版式从零生成" onClick={() => onExportDocx('rebuild')}>重建版式</button>
            <button type="button" className="action-btn small subtle" title="证据卡片清单单独出一个文件" onClick={onExportEvidence}>证据清单</button>
          </>
        )}
        <button type="button" className="action-btn small subtle" onClick={onImport}>批量导入</button>
        <button
          type="button"
          className="settings-launch"
          title="设置：模型端点、联网核查、MCP 知识源、系统与用量"
          onClick={onOpenSettings}
        >
          <span className="settings-launch-icon">⚙</span> 设置
        </button>
      </div>
    </header>
  );
}

/** Single-line transient message; clicking dismisses it. */
export function NoticeBar({ notice, onDismiss }: { notice: string; onDismiss: () => void }) {
  if (!notice) return null;
  return <div className="notice" onClick={onDismiss}>{notice}<span>×</span></div>;
}
