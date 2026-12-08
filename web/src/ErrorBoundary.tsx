import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Catches render-time exceptions so a single bad card cannot blank the whole app.
 * Without this, one thrown error during render unmounts the entire tree and the user
 * is left with a white page and no way back except a reload.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Keep the detail in the console for debugging; the UI below stays readable.
    console.error('[ui] render error:', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="crash-screen">
        <h2>界面出现异常</h2>
        <p>已保存的稿件不受影响。可以先返回重试，仍失败请刷新页面。</p>
        <pre>{error.message}</pre>
        <div className="crash-actions">
          <button type="button" className="action-btn" onClick={() => this.setState({ error: null })}>返回重试</button>
          <button type="button" className="action-btn subtle" onClick={() => window.location.reload()}>刷新页面</button>
        </div>
      </div>
    );
  }
}
