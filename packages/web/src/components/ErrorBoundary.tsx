import { Component, type ComponentChildren, type JSX } from 'preact';

interface Props {
  name?: string;
  compact?: boolean;
  children: ComponentChildren;
}

interface State {
  error: Error | null;
}

/**
 * Isolated Preact ErrorBoundary so any single pane (terminal, editor, sidebar, drawer)
 * recovers gracefully instead of corrupting the entire application render tree.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error): void {
    // Keep console telemetry for debugging without crashing sibling subtrees
    if (typeof console !== 'undefined' && console.error) {
      console.error(`[AGY Studio] Caught render error in ${this.props.name || 'section'}:`, error);
    }
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  render(): JSX.Element {
    const { error } = this.state;
    if (!error) {
      return <>{this.props.children}</>;
    }
    return (
      <div class={`agy-error-fallback ${this.props.compact ? 'compact' : ''}`}>
        <div class="agy-error-card">
          <div class="agy-error-title">
            {this.props.name ? `${this.props.name} 渲染异常` : '组件渲染异常'}
          </div>
          <div class="agy-error-msg">{error.message || String(error)}</div>
          <button class="btn-primary" onClick={this.handleReset}>
            重新加载此区域
          </button>
        </div>
      </div>
    );
  }
}
