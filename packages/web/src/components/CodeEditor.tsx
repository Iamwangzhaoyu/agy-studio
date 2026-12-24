import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, foldGutter, indentOnInput } from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type {
  EditorDiagnostic,
  EditorFeatureSettings,
  FileReadResult,
  FileWriteResult,
  FormatFileResult,
  GitBlameLineInfo,
  Locale,
} from '@shared/types';
import { bridge } from '../api';
import {
  buildCursorExtras,
  buildErrorLensExtension,
  buildGitBlameExtension,
  buildInternalDragGuard,
  getLanguageExtension,
  getSearchPhrases,
  insertTurboConsoleLog,
  removeAllTurboLogs,
  setBlameMapEffect,
  setDiagnosticsEffect,
} from '../extensions/cursorExtras';
import { t } from '../i18n';
import { createEditorTheme } from '../theme';
import { renderMarkdownSafe } from '../utils/markdown';
import type { ConfirmDialogRequest } from './ConfirmDialog';
import { DiffIcon, ExternalIcon, FormatIcon } from './Icons';

interface Props {
  locale: Locale;
  absPath: string;
  relPath: string;
  repoPath?: string;
  jumpLine?: number;
  reloadNonce?: number;
  isDark: boolean;
  settings: EditorFeatureSettings;
  onDirtyChange: (dirty: boolean) => void;
  onCursorChange: (line: number, col: number, lang: string) => void;
  onSaved: () => void;
  onOpenDiff?: () => void;
  onCloseSelf?: () => void;
  onRequestConfirm: (req: ConfirmDialogRequest) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function CodeEditor({
  locale,
  absPath,
  relPath,
  repoPath,
  jumpLine,
  reloadNonce = 0,
  isDark,
  settings,
  onDirtyChange,
  onCursorChange,
  onSaved,
  onOpenDiff,
  onCloseSelf,
  onRequestConfirm,
  onToast,
}: Props): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const shaRef = useRef<string>('');
  const diskContentRef = useRef<string>('');
  const draftTimerRef = useRef<number | null>(null);
  const lintTimerRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);
  const dirtyRef = useRef(false);
  const lastAbsPathRef = useRef(absPath);
  const lastReloadNonceRef = useRef(reloadNonce);
  const onCloseSelfRef = useRef(onCloseSelf);
  onCloseSelfRef.current = onCloseSelf;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // CodeMirror 6 Compartments for zero-rebuild dynamic reconfiguration (preserves undo history & slashes CPU)
  const themeComp = useRef(new Compartment());
  const wrapComp = useRef(new Compartment());
  const tabSizeComp = useRef(new Compartment());
  const phrasesComp = useRef(new Compartment());
  const extrasComp = useRef(new Compartment());

  const [fileInfo, setFileInfo] = useState<FileReadResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [dirty, setDirty] = useState(false);
  dirtyRef.current = dirty;
  const [saving, setSaving] = useState(false);
  const [formatting, setFormatting] = useState(false);
  const [diagCount, setDiagCount] = useState({ errors: 0, warnings: 0 });
  const [previewMode, setPreviewMode] = useState(false);
  const [mdHtml, setMdHtml] = useState('');
  const [recoveredDraft, setRecoveredDraft] = useState(false);
  const [diskConflict, setDiskConflict] = useState<{ diskContent: string; diskSha256: string } | null>(null);

  const fileName = relPath.split('/').pop() || absPath.split('/').pop() || '';
  const isMarkdown = fileInfo?.language === 'markdown';

  const flushPendingDraft = () => {
    if (draftTimerRef.current) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
      const view = viewRef.current;
      if (view) {
        const text = view.state.doc.toString();
        if (text !== diskContentRef.current) {
          void bridge
            .callTool('agy_draft_save', {
              absPath,
              content: text,
              baseSha256: shaRef.current,
            })
            .catch(() => {});
        }
      }
    }
  };

  const loadFile = async (preserveDirtyOnReload = false) => {
    const seq = ++loadSeqRef.current;

    // If an external reload (e.g. branch switch / another file save) fires while the user has unsaved edits,
    // never wipe in-memory edits silently: check disk sha first and surface conflict banner if disk changed.
    if (preserveDirtyOnReload && dirtyRef.current && viewRef.current) {
      try {
        const res = await bridge.callTool<{ file: FileReadResult }>('agy_fs_read_file', { absPath, repoPath });
        if (seq !== loadSeqRef.current) return;
        const info = res.file;
        if (info.sha256 && info.sha256 !== shaRef.current) {
          setDiskConflict({ diskContent: info.content, diskSha256: info.sha256 });
        }
      } catch {
        // ignore transient errors during background reload check
      }
      return;
    }

    setLoading(true);
    setDiskConflict(null);
    setRecoveredDraft(false);
    setDiagCount({ errors: 0, warnings: 0 });
    try {
      const res = await bridge.callTool<{ file: FileReadResult }>('agy_fs_read_file', { absPath, repoPath });
      if (seq !== loadSeqRef.current) return;
      const info = res.file;
      setFileInfo(info);
      shaRef.current = info.sha256;
      diskContentRef.current = info.content;
      const hasDraft = Boolean(info.draft && info.draft.content !== info.content);
      setRecoveredDraft(hasDraft);
      setDirty(hasDraft);
      dirtyRef.current = hasDraft;
      onDirtyChange(hasDraft);
      onCursorChange(1, 1, info.language);
      if (info.language === 'markdown') {
        setMdHtml(renderMarkdownSafe(hasDraft && info.draft ? info.draft.content : info.content));
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    const isSameFileReload =
      lastAbsPathRef.current === absPath && lastReloadNonceRef.current !== reloadNonce;
    lastAbsPathRef.current = absPath;
    lastReloadNonceRef.current = reloadNonce;
    if (!isSameFileReload) {
      setPreviewMode(false);
    }
    if (lintTimerRef.current) {
      window.clearTimeout(lintTimerRef.current);
      lintTimerRef.current = null;
    }
    void loadFile(isSameFileReload);
    return () => {
      flushPendingDraft();
      if (lintTimerRef.current) {
        window.clearTimeout(lintTimerRef.current);
        lintTimerRef.current = null;
      }
    };
  }, [absPath, reloadNonce]);

  const runDiagnostics = async (content: string) => {
    const view = viewRef.current;
    if (!view || !settingsRef.current.errorLens) {
      if (view) view.dispatch({ effects: setDiagnosticsEffect.of([]) });
      setDiagCount({ errors: 0, warnings: 0 });
      return;
    }
    try {
      const res = await bridge.callTool<{ diagnostics: EditorDiagnostic[] }>('agy_fs_lint', {
        absPath,
        content,
      });
      const list = res.diagnostics || [];
      if (viewRef.current) {
        viewRef.current.dispatch({ effects: setDiagnosticsEffect.of(list) });
      }
      let errors = 0;
      let warnings = 0;
      for (const d of list) {
        if (d.severity === 'error') errors++;
        else warnings++;
      }
      setDiagCount({ errors, warnings });
    } catch {
      // ignore non-fatal lint errors
    }
  };

  const handleFormat = async (silent = false): Promise<string | null> => {
    const view = viewRef.current;
    if (!view || !fileInfo || fileInfo.isBinary || fileInfo.tooLarge) return null;
    const current = view.state.doc.toString();
    setFormatting(true);
    try {
      const res = await bridge.callTool<FormatFileResult>('agy_fs_format', {
        absPath,
        content: current,
      });
      if (!res.ok || typeof res.formatted !== 'string') {
        if (!silent) onToast(res.error || '格式化失败', 'error');
        return null;
      }
      if (res.formatted !== current) {
        const curPos = Math.min(view.state.selection.main.head, res.formatted.length);
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: res.formatted },
          selection: { anchor: curPos },
        });
        if (!silent) onToast(`${t(locale, 'formattedOk')} (${res.formatter || 'Prettier'})`, 'success');
      } else if (!silent) {
        onToast(`${fileName} 无需格式化`, 'info');
      }
      return res.formatted;
    } catch (err) {
      if (!silent) onToast(err instanceof Error ? err.message : String(err), 'error');
      return null;
    } finally {
      setFormatting(false);
    }
  };

  const handleSave = async (force = false) => {
    const view = viewRef.current;
    if (!view || !fileInfo || fileInfo.isBinary || fileInfo.tooLarge) return;
    let content = view.state.doc.toString();
    if (settingsRef.current.formatOnSave && !force) {
      const formatted = await handleFormat(true);
      if (formatted !== null) content = formatted;
    }
    setSaving(true);
    try {
      const res = await bridge.callTool<FileWriteResult>('agy_fs_write_file', {
        absPath,
        content,
        expectedSha256: force ? undefined : shaRef.current,
        force,
      });
      if (res.conflict) {
        setDiskConflict({
          diskContent: res.diskContent ?? '',
          diskSha256: res.diskSha256 ?? '',
        });
        return;
      }
      if (!res.ok) throw new Error(res.error || 'Save failed');
      shaRef.current = res.sha256 || shaRef.current;
      diskContentRef.current = content;
      setDiskConflict(null);
      setRecoveredDraft(false);
      setDirty(false);
      onDirtyChange(false);
      onSaved();
      onToast(`${t(locale, 'saved')}: ${fileName}`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleQuoteSelection = async () => {
    const view = viewRef.current;
    if (!view) return;
    const sel = view.state.selection.main;
    const startLine = view.state.doc.lineAt(sel.from).number;
    const endLine = view.state.doc.lineAt(sel.to).number;
    const selectedText =
      sel.from !== sel.to
        ? view.state.sliceDoc(sel.from, sel.to)
        : view.state.doc.lineAt(sel.head).text;

    const label = `${fileName}:${startLine}${endLine > startLine ? `-${endLine}` : ''}`;
    const payload = `File: ${absPath} (lines ${startLine}-${endLine})\n\`\`\`${fileInfo?.language || ''}\n${selectedText}\n\`\`\``;
    const status = await bridge.attachContextPill(label, payload);
    onToast(status === 'attached' ? `${t(locale, 'attachedPill')}: ${label}` : t(locale, 'copiedFallback'), 'success');
  };

  // Mount CodeMirror instance ONCE per file load (settings updates reconfigure compartments without rebuilding!)
  useEffect(() => {
    if (loading || !fileInfo || !hostRef.current) return;
    if (fileInfo.tooLarge || fileInfo.isBinary) return;

    const initialDoc =
      fileInfo.draft && fileInfo.draft.content !== fileInfo.content
        ? fileInfo.draft.content
        : fileInfo.content;

    const curSettings = settingsRef.current;

    const customKeys = Prec.highest(
      keymap.of([
        {
          key: 'Mod-w',
          run: () => {
            onCloseSelfRef.current?.();
            return true;
          },
        },
        {
          key: 'Mod-s',
          run: () => {
            void handleSave(false);
            return true;
          },
        },
        {
          key: 'Mod-l',
          run: () => {
            void handleQuoteSelection();
            return true;
          },
        },
        {
          key: 'Shift-Alt-f',
          run: () => {
            void handleFormat(false);
            return true;
          },
        },
        {
          key: 'Ctrl-Alt-l',
          run: (v) => {
            if (settingsRef.current.turboConsoleLog) {
              insertTurboConsoleLog(v, fileInfo.language, fileName);
              return true;
            }
            return false;
          },
        },
      ]),
    );

    const state = EditorState.create({
      doc: initialDoc,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        foldGutter(),
        indentOnInput(),
        bracketMatching(),
        highlightSelectionMatches(),
        search({ top: true }),
        buildInternalDragGuard(),
        buildGitBlameExtension(),
        buildErrorLensExtension(),
        tabSizeComp.current.of(EditorState.tabSize.of(curSettings.tabSize)),
        wrapComp.current.of(curSettings.wordWrap ? EditorView.lineWrapping : []),
        themeComp.current.of(
          createEditorTheme(curSettings.syntaxTheme || 'github-dark-default', isDark, curSettings.fontSize),
        ),
        phrasesComp.current.of(getSearchPhrases(locale)),
        ...getLanguageExtension(fileInfo.language),
        extrasComp.current.of(
          buildCursorExtras({
            settings: curSettings,
            language: fileInfo.language,
            absPath,
            repoRoot: repoPath,
          }),
        ),
        customKeys,
        keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap, ...searchKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet || update.docChanged) {
            const head = update.state.selection.main.head;
            const line = update.state.doc.lineAt(head);
            onCursorChange(line.number, head - line.from + 1, fileInfo.language);
          }
          if (update.docChanged) {
            const text = update.state.doc.toString();
            const isDirty = text !== diskContentRef.current;
            setDirty(isDirty);
            onDirtyChange(isDirty);
            if (isMarkdown) setMdHtml(renderMarkdownSafe(text));

            // 800ms shadow draft persistence
            if (draftTimerRef.current) window.clearTimeout(draftTimerRef.current);
            draftTimerRef.current = window.setTimeout(() => {
              if (text !== diskContentRef.current) {
                void bridge.callTool('agy_draft_save', {
                  absPath,
                  content: text,
                  baseSha256: shaRef.current,
                }).catch(() => {});
              } else {
                void bridge.callTool('agy_draft_clear', { absPath }).catch(() => {});
              }
            }, 800);

            // 900ms debounced ErrorLens lint
            if (settingsRef.current.errorLens) {
              if (lintTimerRef.current) window.clearTimeout(lintTimerRef.current);
              lintTimerRef.current = window.setTimeout(() => {
                void runDiagnostics(text);
              }, 900);
            }
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;

    if (jumpLine && jumpLine > 0 && jumpLine <= view.state.doc.lines) {
      const lineObj = view.state.doc.line(jumpLine);
      view.dispatch({
        selection: { anchor: lineObj.from },
        effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' }),
      });
    }

    // Async non-blocking initial ErrorLens check
    if (curSettings.errorLens) {
      lintTimerRef.current = window.setTimeout(() => {
        void runDiagnostics(initialDoc);
      }, 350);
    }

    return () => {
      if (lintTimerRef.current) {
        window.clearTimeout(lintTimerRef.current);
        lintTimerRef.current = null;
      }
      view.destroy();
      viewRef.current = null;
    };
  }, [loading, fileInfo?.absPath, fileInfo?.sha256, fileInfo?.mtimeMs]);

  // Zero-rebuild Compartment updates for theme / fontSize / wrap / tabSize / locale / cursor features
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !fileInfo) return;
    view.dispatch({
      effects: [
        themeComp.current.reconfigure(
          createEditorTheme(settings.syntaxTheme || 'github-dark-default', isDark, settings.fontSize),
        ),
        wrapComp.current.reconfigure(settings.wordWrap ? EditorView.lineWrapping : []),
        tabSizeComp.current.reconfigure(EditorState.tabSize.of(settings.tabSize)),
        phrasesComp.current.reconfigure(getSearchPhrases(locale)),
        extrasComp.current.reconfigure(
          buildCursorExtras({
            settings,
            language: fileInfo.language,
            absPath,
            repoRoot: repoPath,
          }),
        ),
      ],
    });
  }, [
    isDark,
    locale,
    settings.syntaxTheme,
    settings.fontSize,
    settings.wordWrap,
    settings.tabSize,
    settings.indentRainbow,
    settings.indentGuides,
    settings.highlightMatchingTag,
    settings.autoCloseTag,
    settings.autoRenameTag,
    settings.templateStringConverter,
    settings.pathIntellisense,
    settings.npmIntellisense,
    settings.codeSnippets,
  ]);

  // Async GitLens Blame loader (only when enabled & file belongs to a Git repo)
  useEffect(() => {
    const view = viewRef.current;
    if (!view || loading || !fileInfo || fileInfo.isBinary || fileInfo.tooLarge) return;
    if (!settings.gitBlameInline || !repoPath) {
      view.dispatch({ effects: setBlameMapEffect.of(new Map()) });
      return;
    }
    let cancelled = false;
    const rel = absPath.startsWith(repoPath)
      ? absPath.slice(repoPath.length).replace(/^[\\/]/, '')
      : relPath;
    void bridge
      .callTool<{ lines: GitBlameLineInfo[] }>('agy_git_blame', { repoPath, relPath: rel })
      .then((res) => {
        if (cancelled || !viewRef.current) return;
        const map = new Map<number, GitBlameLineInfo>();
        for (const item of res.lines || []) {
          map.set(item.line, item);
        }
        viewRef.current.dispatch({ effects: setBlameMapEffect.of(map) });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [loading, fileInfo?.absPath, fileInfo?.sha256, fileInfo?.mtimeMs, settings.gitBlameInline, repoPath]);

  // Toggle ErrorLens on/off dynamically
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (!settings.errorLens) {
      view.dispatch({ effects: setDiagnosticsEffect.of([]) });
      setDiagCount({ errors: 0, warnings: 0 });
    } else {
      void runDiagnostics(view.state.doc.toString());
    }
  }, [settings.errorLens]);

  // Jump to line when already mounted
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpLine || jumpLine <= 0 || jumpLine > view.state.doc.lines) return;
    const lineObj = view.state.doc.line(jumpLine);
    view.dispatch({
      selection: { anchor: lineObj.from },
      effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' }),
    });
    view.focus();
  }, [jumpLine]);

  if (loading) {
    return <div class="empty-editor">Loading {fileName}...</div>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      {/* Breadcrumb & Quick Actions */}
      <div class="editor-toolbar">
        <div class="breadcrumb" data-tip={absPath}>
          <span>{relPath}</span>
          {dirty && <span style={{ color: 'var(--warning)' }}>● {t(locale, 'unsaved')}</span>}
          {settings.errorLens && (diagCount.errors > 0 || diagCount.warnings > 0) && (
            <span
              style={{
                display: 'inline-flex',
                gap: '5px',
                fontSize: '11px',
                marginLeft: '4px',
              }}
              data-tip={`ErrorLens 诊断：${diagCount.errors} 个错误，${diagCount.warnings} 个警告`}
            >
              {diagCount.errors > 0 && <span style={{ color: 'var(--danger)' }}>✖ {diagCount.errors}</span>}
              {diagCount.warnings > 0 && <span style={{ color: 'var(--warning)' }}>⚠ {diagCount.warnings}</span>}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
          {!fileInfo?.isBinary && !fileInfo?.tooLarge && (
            <>
              <button
                class="btn-primary"
                style={{ height: '22px', fontSize: '11px' }}
                data-tip={t(locale, 'saveTip')}
                disabled={!dirty || saving}
                onClick={() => void handleSave(false)}
              >
                {saving ? t(locale, 'saving') : `${t(locale, 'save')} (⌘S)`}
              </button>
              <button
                class="btn-secondary"
                style={{ height: '22px', fontSize: '11px' }}
                data-tip={t(locale, 'formatCode')}
                disabled={formatting}
                onClick={() => void handleFormat(false)}
              >
                <FormatIcon size={12} />
              </button>
              <button
                class="btn-secondary"
                style={{ height: '22px', fontSize: '11px' }}
                data-tip={t(locale, 'quoteSelection')}
                onClick={() => void handleQuoteSelection()}
              >
                @ ⌘L
              </button>
              {settings.turboConsoleLog && (
                <>
                  <button
                    class="btn-secondary"
                    style={{ height: '22px', fontSize: '11px' }}
                    data-tip={t(locale, 'turboLog')}
                    onClick={() => {
                      if (viewRef.current && fileInfo) {
                        insertTurboConsoleLog(viewRef.current, fileInfo.language, fileName);
                      }
                    }}
                  >
                    Log
                  </button>
                  <button
                    class="btn-secondary"
                    style={{ height: '22px', fontSize: '11px' }}
                    data-tip={t(locale, 'cleanTurboLogs')}
                    onClick={() => {
                      if (viewRef.current) {
                        const n = removeAllTurboLogs(viewRef.current);
                        onToast(n > 0 ? `已清理 ${n} 条 Turbo Log` : '当前文件未发现 Turbo Log', 'info');
                      }
                    }}
                  >
                    清Log
                  </button>
                </>
              )}
            </>
          )}
          {(isMarkdown || fileInfo?.isImage) && !fileInfo?.isBinary && (
            <button
              class={`btn-secondary ${previewMode ? 'active' : ''}`}
              style={{ height: '22px', fontSize: '11px' }}
              data-tip={t(locale, 'viewPreviewTip')}
              onClick={() => setPreviewMode(!previewMode)}
            >
              {previewMode ? t(locale, 'viewSource') : t(locale, 'viewPreview')}
            </button>
          )}
          {onOpenDiff && repoPath && (
            <button
              class="btn-secondary"
              style={{ height: '22px', fontSize: '11px' }}
              data-tip={t(locale, 'viewDiffTip')}
              onClick={onOpenDiff}
            >
              <DiffIcon size={12} />
              <span>{t(locale, 'viewDiff')}</span>
            </button>
          )}
          <button
            class="icon-btn"
            data-tip={t(locale, 'openInNativeView')}
            onClick={async () => {
              const ok = await bridge.openInNativeFileView(absPath);
              if (!ok) onToast('Native fileView unavailable in current surface', 'info');
            }}
          >
            <ExternalIcon size={13} />
          </button>
        </div>
      </div>

      {/* Shadow Draft Recovery Banner */}
      {recoveredDraft && (
        <div class="inline-banner info">
          <span>{t(locale, 'draftRecovered')}</span>
          <button
            class="btn-secondary"
            onClick={() =>
              onRequestConfirm({
                title: '确认丢弃影子草稿',
                message: `确定丢弃 "${fileName}" 未保存的草稿并恢复磁盘内容吗？`,
                confirmLabel: '确认丢弃',
                danger: true,
                onConfirm: async () => {
                  await bridge.callTool('agy_draft_clear', { absPath });
                  await loadFile();
                },
              })
            }
          >
            {t(locale, 'discardDraft')}
          </button>
        </div>
      )}

      {/* External Agent Concurrent Modification Guard */}
      {diskConflict && (
        <div class="inline-banner danger">
          <span>{t(locale, 'diskConflictTitle')}</span>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button class="btn-primary" onClick={() => void loadFile()}>
              {t(locale, 'reloadDisk')}
            </button>
            <button
              class="btn-danger"
              onClick={() =>
                onRequestConfirm({
                  title: '确认强制覆盖磁盘文件',
                  message: `磁盘上的 "${fileName}" 已被外部修改。强制覆盖将丢失磁盘最新改动，确认继续吗？`,
                  confirmLabel: '强制覆盖',
                  danger: true,
                  onConfirm: () => handleSave(true),
                })
              }
            >
              {t(locale, 'overwriteDisk')}
            </button>
          </div>
        </div>
      )}

      {/* Content Stage */}
      {fileInfo?.tooLarge ? (
        <div class="empty-editor">{t(locale, 'readOnlyTooLarge')}</div>
      ) : fileInfo?.isImage && (fileInfo.isBinary || previewMode) ? (
        <div class="image-preview-wrap">
          {fileInfo.imageDataUrl && <img src={fileInfo.imageDataUrl} alt={fileName} />}
          <span style={{ color: 'var(--text-secondary)', fontSize: '11.5px' }}>
            {fileName} ({(fileInfo.size / 1024).toFixed(1)} KB)
          </span>
        </div>
      ) : fileInfo?.isBinary ? (
        <div class="empty-editor">{t(locale, 'readOnlyBinary')}</div>
      ) : (
        <div class="editor-stage">
          <div
            ref={hostRef}
            style={{
              flex: 1,
              minHeight: 0,
              display: previewMode && isMarkdown ? 'none' : 'block',
            }}
          />
          {previewMode && isMarkdown && (
            <div class="md-preview" dangerouslySetInnerHTML={{ __html: mdHtml }} />
          )}
        </div>
      )}
    </div>
  );
}
