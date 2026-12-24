import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, foldGutter, indentOnInput } from '@codemirror/language';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { EditorState } from '@codemirror/state';
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { EditorFeatureSettings, FileReadResult, FileWriteResult, Locale } from '@shared/types';
import { bridge } from '../api';
import { buildCursorExtras, getLanguageExtension, insertTurboConsoleLog } from '../extensions/cursorExtras';
import { t } from '../i18n';
import { createEditorTheme } from '../theme';
import { renderMarkdownSafe } from '../utils/markdown';
import type { ConfirmDialogRequest } from './ConfirmDialog';
import { DiffIcon, ExternalIcon } from './Icons';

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
  onRequestConfirm,
  onToast,
}: Props): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const shaRef = useRef<string>('');
  const diskContentRef = useRef<string>('');
  const draftTimerRef = useRef<number | null>(null);

  const [fileInfo, setFileInfo] = useState<FileReadResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [previewMode, setPreviewMode] = useState(false);
  const [mdHtml, setMdHtml] = useState('');
  const [recoveredDraft, setRecoveredDraft] = useState(false);
  const [diskConflict, setDiskConflict] = useState<{ diskContent: string; diskSha256: string } | null>(null);

  const fileName = relPath.split('/').pop() || absPath.split('/').pop() || '';
  const isMarkdown = fileInfo?.language === 'markdown';

  const loadFile = async () => {
    setLoading(true);
    setDiskConflict(null);
    setRecoveredDraft(false);
    try {
      const res = await bridge.callTool<{ file: FileReadResult }>('agy_fs_read_file', { absPath, repoPath });
      const info = res.file;
      setFileInfo(info);
      shaRef.current = info.sha256;
      diskContentRef.current = info.content;
      const hasDraft = Boolean(info.draft && info.draft.content !== info.content);
      setRecoveredDraft(hasDraft);
      setDirty(hasDraft);
      onDirtyChange(hasDraft);
      onCursorChange(1, 1, info.language);
      if (info.language === 'markdown') {
        setMdHtml(renderMarkdownSafe(hasDraft && info.draft ? info.draft.content : info.content));
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setPreviewMode(false);
    if (draftTimerRef.current) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    void loadFile();
    return () => {
      if (draftTimerRef.current) {
        window.clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
    };
  }, [absPath, reloadNonce]);

  const handleSave = async (force = false) => {
    const view = viewRef.current;
    if (!view || !fileInfo || fileInfo.isBinary || fileInfo.tooLarge) return;
    const content = view.state.doc.toString();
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

  // Mount CodeMirror instance
  useEffect(() => {
    if (loading || !fileInfo || !hostRef.current) return;
    if (fileInfo.tooLarge || (fileInfo.isBinary && fileInfo.isImage)) return;
    if (fileInfo.isBinary) return;

    const initialDoc = fileInfo.draft && fileInfo.draft.content !== fileInfo.content ? fileInfo.draft.content : fileInfo.content;

    const customKeys = keymap.of([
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
        key: 'Ctrl-Alt-l',
        run: (v) => {
          if (settings.turboConsoleLog) {
            insertTurboConsoleLog(v, fileInfo.language, fileName);
            return true;
          }
          return false;
        },
      },
    ]);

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
        EditorState.tabSize.of(settings.tabSize),
        ...(settings.wordWrap ? [EditorView.lineWrapping] : []),
        ...createEditorTheme(settings.syntaxTheme || 'github-dark-default', isDark, settings.fontSize),
        ...getLanguageExtension(fileInfo.language),
        ...buildCursorExtras({
          settings,
          language: fileInfo.language,
          absPath,
          repoRoot: repoPath,
        }),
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

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [loading, fileInfo?.absPath, fileInfo?.mtimeMs, isDark, settings]);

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
        <div class="breadcrumb" title={absPath}>
          <span>{relPath}</span>
          {dirty && <span style={{ color: 'var(--warning)' }}>● {t(locale, 'unsaved')}</span>}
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
                data-tip={t(locale, 'quoteSelection')}
                onClick={() => void handleQuoteSelection()}
              >
                @ ⌘L
              </button>
              {settings.turboConsoleLog && (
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
