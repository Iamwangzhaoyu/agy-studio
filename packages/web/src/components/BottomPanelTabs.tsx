import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { EditorDiagnostic } from '@shared/types';
import { bridge, copyToClipboard, type OutputLogEntry } from '../api';

export type BottomTab = 'terminal' | 'problems' | 'output';

export interface FileDiagnosticsGroup {
  absPath: string;
  relPath: string;
  diagnostics: EditorDiagnostic[];
}

interface Props {
  activeTab: BottomTab;
  onSelectTab: (tab: BottomTab) => void;
  diagnosticsByFile: Record<string, FileDiagnosticsGroup>;
  onJumpToProblem: (absPath: string, line: number, col: number) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function BottomPanelTabs({
  activeTab,
  onSelectTab,
  diagnosticsByFile,
  onJumpToProblem,
  onToast,
}: Props): JSX.Element {
  const groups = Object.values(diagnosticsByFile).filter((g) => g.diagnostics.length > 0);
  let errorCount = 0;
  let warnCount = 0;
  for (const g of groups) {
    for (const d of g.diagnostics) {
      if (d.severity === 'error') errorCount++;
      else warnCount++;
    }
  }
  const totalProblems = errorCount + warnCount;

  return (
    <div class="bottom-panel-tabs" role="tablist">
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'terminal'}
        class={`bottom-panel-tab ${activeTab === 'terminal' ? 'active' : ''}`}
        onClick={() => onSelectTab('terminal')}
      >
        终端
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'problems'}
        class={`bottom-panel-tab ${activeTab === 'problems' ? 'active' : ''}`}
        onClick={() => onSelectTab('problems')}
      >
        问题
        {totalProblems > 0 && (
          <span class={`bottom-tab-badge ${errorCount > 0 ? 'error' : 'warn'}`}>
            {totalProblems}
          </span>
        )}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'output'}
        class={`bottom-panel-tab ${activeTab === 'output' ? 'active' : ''}`}
        onClick={() => onSelectTab('output')}
      >
        输出
      </button>
    </div>
  );
}

export function ProblemsPanel({
  diagnosticsByFile,
  onJumpToProblem,
}: {
  diagnosticsByFile: Record<string, FileDiagnosticsGroup>;
  onJumpToProblem: (absPath: string, line: number, col: number) => void;
}): JSX.Element {
  const [onlyErrors, setOnlyErrors] = useState(false);

  const groups = Object.values(diagnosticsByFile)
    .map((g) => ({
      ...g,
      diagnostics: onlyErrors ? g.diagnostics.filter((d) => d.severity === 'error') : g.diagnostics,
    }))
    .filter((g) => g.diagnostics.length > 0);

  let errorCount = 0;
  let warnCount = 0;
  for (const g of Object.values(diagnosticsByFile)) {
    for (const d of g.diagnostics) {
      if (d.severity === 'error') errorCount++;
      else warnCount++;
    }
  }

  return (
    <div class="bottom-subpanel">
      <div class="bottom-subpanel-toolbar">
        <span class="bottom-subpanel-stats">
          <span style={{ color: 'var(--danger)' }}>✖ {errorCount}</span>
          <span style={{ color: 'var(--warning)', marginLeft: '8px' }}>⚠ {warnCount}</span>
          <span style={{ opacity: 0.6, marginLeft: '8px', fontSize: '10.5px' }}>
            编辑器内按 F8 / ⇧F8 跳错
          </span>
        </span>
        <label class="bottom-filter-toggle">
          <input
            type="checkbox"
            checked={onlyErrors}
            onChange={(e) => setOnlyErrors((e.target as HTMLInputElement).checked)}
          />
          <span>仅看错误</span>
        </label>
      </div>
      <div class="bottom-subpanel-scroll">
        {groups.length === 0 ? (
          <div class="bottom-empty-hint">
            {onlyErrors ? '当前打开的文件没有 Error' : '当前打开的文件没有检测到问题'}
          </div>
        ) : (
          groups.map((g) => (
            <div key={g.absPath} class="problem-file-group">
              <div class="problem-file-header">
                <span>{g.relPath}</span>
                <span class="kbd" style={{ fontSize: '9.5px' }}>{g.diagnostics.length}</span>
              </div>
              {g.diagnostics.map((d, idx) => (
                <div
                  key={`${g.absPath}:${d.line}:${d.col}:${idx}`}
                  class="problem-row"
                  onClick={() => onJumpToProblem(g.absPath, d.line, d.col || 1)}
                >
                  <span class={`problem-sev ${d.severity}`}>
                    {d.severity === 'error' ? '✖' : '⚠'}
                  </span>
                  <span class="problem-msg">{d.message}</span>
                  {d.source && <span class="problem-src">{d.source}</span>}
                  <span class="problem-pos">
                    {d.line}:{d.col || 1}
                  </span>
                </div>
              ))}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export function OutputPanel({
  onToast,
}: {
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}): JSX.Element {
  const [logs, setLogs] = useState<OutputLogEntry[]>(() => bridge.getOutputLogs());

  useEffect(() => {
    return bridge.onOutputLogs((next) => setLogs(next));
  }, []);

  const handleCopy = async () => {
    const text = logs
      .map((l) => `[${l.time}] [${l.level.toUpperCase()}] [${l.source}] ${l.message}`)
      .join('\n');
    await copyToClipboard(text);
    onToast('已复制输出日志', 'success');
  };

  return (
    <div class="bottom-subpanel">
      <div class="bottom-subpanel-toolbar">
        <span class="bottom-subpanel-stats">
          最近 {logs.length} 条记录（保留最新 120 条）
        </span>
        <div style={{ display: 'flex', gap: '6px' }}>
          <button
            type="button"
            class="btn-secondary"
            style={{ height: '20px', fontSize: '10.5px', padding: '0 7px' }}
            disabled={logs.length === 0}
            onClick={() => void handleCopy()}
          >
            复制
          </button>
          <button
            type="button"
            class="btn-secondary"
            style={{ height: '20px', fontSize: '10.5px', padding: '0 7px' }}
            disabled={logs.length === 0}
            onClick={() => bridge.clearOutputLogs()}
          >
            清空
          </button>
        </div>
      </div>
      <div class="bottom-subpanel-scroll output-log-list">
        {logs.length === 0 ? (
          <div class="bottom-empty-hint">暂无输出日志</div>
        ) : (
          logs.map((l) => (
            <div key={l.id} class={`output-log-row ${l.level}`}>
              <span class="output-log-time">{l.time}</span>
              <span class={`output-log-level ${l.level}`}>{l.level}</span>
              <span class="output-log-source">[{l.source}]</span>
              <span class="output-log-msg">{l.message}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
