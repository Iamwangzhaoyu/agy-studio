import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { EditorDiagnostic } from '@shared/types';
import { bridge, copyToClipboard, type OutputLogEntry } from '../api';
import { AlertTriangleIcon, CopyIcon, SparklesIcon } from './Icons';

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
  onJumpToProblem: (absPath: string, line: number, col: number, opts?: { preview?: boolean }) => void;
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
  activeAbsPath,
  onJumpToProblem,
  onSendToAI,
  onToast,
}: {
  diagnosticsByFile: Record<string, FileDiagnosticsGroup>;
  activeAbsPath?: string;
  onJumpToProblem: (absPath: string, line: number, col: number, opts?: { preview?: boolean }) => void;
  onSendToAI?: (prompt: string) => void;
  onToast?: (msg: string, type?: 'info' | 'success' | 'error') => void;
}): JSX.Element {
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [onlyCurrentFile, setOnlyCurrentFile] = useState(false);
  const [sendingKey, setSendingKey] = useState<string | null>(null);

  const sendDiagnosticsToAI = async (key: string, absPath: string, relPath: string, diags: EditorDiagnostic[]) => {
    if (diags.length === 0) return;
    setSendingKey(key);
    try {
      const linesNums = diags.map((d) => Math.max(1, d.line));
      const minLine = Math.min(...linesNums);
      const maxLine = Math.max(...linesNums);
      const startLine = Math.max(1, minLine - 7);
      const endLine = Math.min(minLine + 20, maxLine + 8);
      let snippet = '';
      try {
        const res = await bridge.callTool<{ file?: { content?: string }; content?: string }>('agy_fs_read_file', { absPath });
        const content = res.file?.content ?? res.content ?? '';
        if (content) {
          const allLines = content.split(/\r?\n/);
          snippet = allLines
            .slice(startLine - 1, endLine)
            .map((text, idx) => `${startLine + idx}: ${text}`)
            .join('\n');
        }
      } catch {
        // fallback without code snippet if unreadable
      }
      const diagLines = diags
        .map((d) => `- [${d.severity.toUpperCase()}] L${d.line}:${d.col || 1}${d.source ? ` (${d.source})` : ''}: ${d.message}`)
        .join('\n');
      const fence = '```';
      const prompt = [
        `请帮我修复文件 ${relPath} (${absPath}) 中的以下诊断问题：`,
        diagLines,
        snippet ? `\n相关代码上下文 (L${startLine}-L${endLine})：\n${fence}\n${snippet}\n${fence}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      if (onSendToAI) {
        onSendToAI(prompt);
      } else {
        const st = await bridge.sendMessageToAI(prompt, false);
        onToast?.(st === 'sent' ? '已发送诊断给 AI 修复' : '已复制诊断内容到剪贴板', 'success');
      }
    } finally {
      setSendingKey(null);
    }
  };

  const groups = Object.values(diagnosticsByFile)
    .filter((g) => !onlyCurrentFile || !activeAbsPath || g.absPath === activeAbsPath)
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
          <span style={{ color: 'var(--warning)', marginLeft: '8px', display: 'inline-flex', alignItems: 'center', gap: '3px' }}><AlertTriangleIcon size={11} /> {warnCount}</span>
          <span style={{ opacity: 0.6, marginLeft: '8px', fontSize: '10.5px' }}>
            编辑器内按 F8 / ⇧F8 跳错
          </span>
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <button
            type="button"
            class={`bottom-filter-btn ${onlyCurrentFile ? 'active' : ''}`}
            disabled={!activeAbsPath}
            data-tip={activeAbsPath ? '仅显示当前聚焦编辑器的诊断问题' : '当前无打开文件'}
            onClick={() => setOnlyCurrentFile((v) => !v)}
          >
            仅当前文件
          </button>
          <label class="bottom-filter-toggle">
            <input
              type="checkbox"
              checked={onlyErrors}
              onChange={(e) => setOnlyErrors((e.target as HTMLInputElement).checked)}
            />
            <span>仅看错误</span>
          </label>
        </div>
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
                <span class="file-label-pair" style={{ flex: 1 }}>
                  <span class="file-label-name">{g.relPath.split('/').pop() || g.relPath}</span>
                  {g.relPath.includes('/') && (
                    <span class="file-label-path">{g.relPath.slice(0, g.relPath.lastIndexOf('/'))}</span>
                  )}
                </span>
                <span class="kbd" style={{ fontSize: '9.5px' }}>{g.diagnostics.length}</span>
                <button
                  type="button"
                  class="ai-pill-btn"
                  style={{ marginLeft: 'auto', height: '18px', fontSize: '10px', padding: '0 6px' }}
                  disabled={sendingKey === `file:${g.absPath}`}
                  data-tip="将该文件全部诊断与上下文发给 AI 修复"
                  onClick={(e) => {
                    e.stopPropagation();
                    void sendDiagnosticsToAI(`file:${g.absPath}`, g.absPath, g.relPath, g.diagnostics);
                  }}
                >
                  <SparklesIcon size={11} /> 发给 AI 修复
                </button>
              </div>
              {g.diagnostics.map((d, idx) => {
                const rowKey = `diag:${g.absPath}:${d.line}:${d.col}:${idx}`;
                return (
                  <div
                    key={rowKey}
                    class="problem-row"
                    onClick={() => onJumpToProblem(g.absPath, d.line, d.col || 1, { preview: true })}
                    onDblClick={() => onJumpToProblem(g.absPath, d.line, d.col || 1, { preview: false })}
                  >
                    <span class={`problem-sev ${d.severity}`}>
                      {d.severity === 'error' ? '✖' : <AlertTriangleIcon size={11} />}
                    </span>
                    <span class="problem-msg">{d.message}</span>
                    {d.source && <span class="problem-src">{d.source}</span>}
                    <span class="problem-pos">
                      {d.line}:{d.col || 1}
                    </span>
                    <button
                      type="button"
                      class="tab-icon-btn problem-copy-btn"
                      data-tip="复制此条报错信息"
                      onClick={(e) => {
                        e.stopPropagation();
                        const text = `${g.relPath}:${d.line}:${d.col || 1} ${d.source ? `[${d.source}] ` : ''}${d.message}`;
                        void copyToClipboard(text);
                        onToast?.('已复制报错信息', 'success');
                      }}
                    >
                      <CopyIcon size={11} />
                    </button>
                    <button
                      type="button"
                      class="tab-icon-btn problem-ai-btn"
                      disabled={sendingKey === rowKey}
                      data-tip="将此条报错与上下 15 行代码发给 AI 修复"
                      onClick={(e) => {
                        e.stopPropagation();
                        void sendDiagnosticsToAI(rowKey, g.absPath, g.relPath, [d]);
                      }}
                    >
                      <SparklesIcon size={11} />
                    </button>
                  </div>
                );
              })}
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
