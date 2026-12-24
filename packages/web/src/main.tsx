import { render } from 'preact';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import './styles.css';

const root = document.getElementById('root');
if (root) {
  // Yield one animation frame so the browser paints the frame-0 glass boot splash
  // cleanly before Preact mounts and hydrates the full workbench.
  const mount = () => {
    render(
      <ErrorBoundary name="AGY Studio">
        <App />
      </ErrorBoundary>,
      root,
    );
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => mount());
  } else {
    mount();
  }
}
