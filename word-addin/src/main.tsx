import { Component, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';

/**
 * Last-resort error surface.
 *
 * A pane that fails inside React used to render nothing at all — the user sees a
 * header and empty space. Showing the actual message costs a few lines and turns
 * "白屏" into something actionable.
 */
/**
 * Report a fatal error to the local service.
 *
 * A blank pane has no readable console, so the failure is also written to the
 * service's add-in trace file. Best-effort: reporting must never mask the error.
 */
function reportFatal(kind: string, message: string, detail?: string): void {
  try {
    void fetch('/api/client-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, message, detail }),
    }).catch(() => undefined);
  } catch { /* ignore */ }
}

function showFatal(title: string, detail: string): void {
  const host = document.getElementById('root');
  if (!host) return;
  host.innerHTML = '';
  const box = document.createElement('div');
  box.style.cssText = 'padding:16px;font:13px/1.6 "Segoe UI","Microsoft YaHei",sans-serif;color:#242424';
  const heading = document.createElement('p');
  heading.style.cssText = 'margin:0 0 8px;font-weight:600;color:#b31f1f';
  heading.textContent = title;
  const body = document.createElement('pre');
  body.style.cssText = 'margin:0;white-space:pre-wrap;word-break:break-all;font-size:12px;color:#5f5e5a';
  body.textContent = detail;
  box.append(heading, body);
  host.append(box);
}

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Log the component stack separately: it names the panel that broke.
    console.error('[Evidence Writer] render failed', error, info.componentStack);
    reportFatal('render-error', error.message, info.componentStack ?? '');
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 16, font: '13px/1.6 "Segoe UI","Microsoft YaHei",sans-serif' }}>
          <p style={{ margin: '0 0 8px', fontWeight: 600, color: '#b31f1f' }}>任务窗格渲染失败</p>
          <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontSize: 12, color: '#5f5e5a' }}>
            {this.state.error.message}
          </pre>
        </div>
      );
    }
    return this.props.children;
  }
}

// Errors thrown before React mounts (e.g. a script tag that never loaded) are not
// caught by the boundary, so they get their own handler.
window.addEventListener('error', (event) => {
  reportFatal('window-error', `${event.message} @ ${event.filename ?? '?'}:${event.lineno ?? '?'}`);
  if (document.getElementById('root')?.childElementCount) return;
  showFatal('脚本执行出错', `${event.message}\n${event.filename ?? ''}:${event.lineno ?? ''}`);
});
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason as { message?: string } | undefined;
  reportFatal('unhandled-rejection', reason?.message ?? String(event.reason));
  if (document.getElementById('root')?.childElementCount) return;
  showFatal('未处理的异步错误', reason?.message ?? String(event.reason));
});

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);
