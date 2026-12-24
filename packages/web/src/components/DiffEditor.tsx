import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, indentOnInput } from '@codemirror/language';
import { MergeView, unifiedMergeView } from '@codemirror/merge';
import { search, searchKeymap } from '@codemirror/search';
import { EditorState, Prec } from '@codemirror/state';
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { createPortal } from 'preact/compat';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { DiffResult, EditorFeatureSettings, FileWriteResult, GitActionResult, Locale } from '@shared/types';
import { bridge } from '../api';
import {
  buildCursorExtras,
  buildInternalDragGuard,
  getLanguageExtension,
  getSearchPhrases,
} from '../extensions/cursorExtras';
import { t } from '../i18n';
import { createEditorTheme } from '../theme';
import type { ConfirmDialogRequest } from './ConfirmDialog';
import { CheckIcon, MinusIcon, PlusIcon, SparklesIcon, SplitHIcon, UndoIcon } from './Icons';

interface Props {
  locale: Locale;
  repoPath: string;
  relPath: string;
  absPath: string;
  mode: 'working' | 'staged' | 'branch';
  compareRef?: string;
  reloadNonce?: number;
  isDark: boolean;
  settings: EditorFeatureSettings;
  onUpdateSettings: (patch: Partial<EditorFeatureSettings>) => void;
  onDirtyChange: (dirty: boolean) => void;
  onMutated: () => void;
  onOpenSource: () => void;
  onCloseSelf?: () => void;
  onRequestConfirm: (req: ConfirmDialogRequest) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function DiffEditor({
  locale,
  repoPath,
  relPath,
  absPath,
  mode,
  compareRef,
  reloadNonce = 0,
  isDark,
  settings,
  onUpdateSettings,
  onDirtyChange,
  onMutated,
  onOpenSource,
  onCloseSelf,
  onRequestConfirm,
  onToast,
}: Props): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const onCloseSelfRef = useRef(onCloseSelf);
  onCloseSelfRef.current = onCloseSelf;
  const mergeRef = useRef<MergeView | null>(null);
  const unifiedRef = useRef<EditorView | null>(null);
  const shaRef = useRef<string>('');
  const origModifiedRef = useRef<string>('');
  const draftTimerRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);
  const dirtyRef = useRef(false);
  const lastTargetKeyRef = useRef(`${repoPath}:${relPath}:${mode}:${compareRef || ''}`);
  const lastReloadNonceRef = useRef(reloadNonce);

  const [diff, setDiff] = useState<DiffResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [dirty, setDirty] = useState(false);
  dirtyRef.current = dirty;
  const [saving, setSaving] = useState(false);
  const [diskConflict, setDiskConflict] = useState<{ diskContent: string } | null>(null);
  const [moreMenuPos, setMoreMenuPos] = useState<{ x: number; y: number } | null>(null);
  const liveEditedDocRef = useRef<string | null>(null);
  const handleSaveRef = useRef<(force?: boolean) => Promise<void>>(async () => {});
  const handleQuoteRightRef = useRef<() => Promise<void>>(async () => {});

  const fileName = relPath.split('/').pop() || relPath;

  const getRightView = (): EditorView | null => {
    if (mergeRef.current) return mergeRef.current.b;
    return unifiedRef.current;
  };

  const flushPendingDraft = () => {
    if (draftTimerRef.current) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
      const view = getRightView();
      if (view) {
        const text = view.state.doc.toString();
        if (text !== origModifiedRef.current) {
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

  const loadDiff = async (preserveDirtyOnReload = false, silent = false) => {
    const seq = ++loadSeqRef.current;

    if (preserveDirtyOnReload && dirtyRef.current && getRightView()) {
      try {
        const res = await bridge.callTool<{ diff: DiffResult }>('agy_git_diff', {
          repoPath,
          relPath,
          mode,
          compareRef,
          ignoreWhitespace: settings.diffIgnoreWhitespace,
        });
        if (seq !== loadSeqRef.current) return;
        if (res.diff.sha256 && res.diff.sha256 !== shaRef.current) {
          setDiskConflict({ diskContent: res.diff.modifiedContent });
        }
      } catch {
        // ignore transient error
      }
      return;
    }

    if (!silent) setLoading(true);
    setDiskConflict(null);
    try {
      const res = await bridge.callTool<{ diff: DiffResult }>('agy_git_diff', {
        repoPath,
        relPath,
        mode,
        compareRef,
        ignoreWhitespace: settings.diffIgnoreWhitespace,
      });
      if (seq !== loadSeqRef.current) return;
      setDiff(res.diff);
      shaRef.current = res.diff.sha256;
      origModifiedRef.current = res.diff.modifiedContent;
      const hasDraft = Boolean(res.diff.draft && res.diff.draft.content !== res.diff.modifiedContent);
      liveEditedDocRef.current = hasDraft && res.diff.draft ? res.diff.draft.content : null;
      setDirty(hasDraft);
      dirtyRef.current = hasDraft;
      onDirtyChange(hasDraft);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      if (!silent && seq === loadSeqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    const targetKey = `${repoPath}:${relPath}:${mode}:${compareRef || ''}`;
    const isSameTargetReload =
      lastTargetKeyRef.current === targetKey && lastReloadNonceRef.current !== reloadNonce;
    lastTargetKeyRef.current = targetKey;
    lastReloadNonceRef.current = reloadNonce;
    void loadDiff(isSameTargetReload);
    return () => {
      flushPendingDraft();
    };
  }, [repoPath, relPath, mode, compareRef, settings.diffIgnoreWhitespace, reloadNonce]);

  const handleSave = async (force = false) => {
    const view = getRightView();
    if (!view || !diff || !diff.editable) return;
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
        setDiskConflict({ diskContent: res.diskContent ?? '' });
        return;
      }
      if (!res.ok) throw new Error(res.error || 'Save failed');
      shaRef.current = res.sha256 || shaRef.current;
      origModifiedRef.current = content;
      liveEditedDocRef.current = null;
      setDiskConflict(null);
      setDirty(false);
      dirtyRef.current = false;
      onDirtyChange(false);
      onMutated();
      onToast(`${t(locale, 'saved')}: ${fileName}`, 'success');
      await loadDiff(false, true);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleHunkAction = async (hunkIndex: number, action: 'stage' | 'unstage' | 'revert') => {
    if (dirty && diff?.editable) {
      onToast('右侧存在未保存编辑，请先按 ⌘S 保存后再操作修改块（避免覆盖未保存代码）', 'info');
      return;
    }
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_hunk_action', {
        repoPath,
        relPath,
        hunkIndex,
        action,
        ignoreWhitespace: settings.diffIgnoreWhitespace,
      });
      if (!res.ok) throw new Error(res.message || res.stderr || 'Hunk action failed');
      onMutated();
      await loadDiff(false, true);
      onToast(`Hunk #${hunkIndex + 1} ${action}d`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleResolveConflict = async (blockIndex: number, choice: 'current' | 'incoming' | 'both') => {
    try {
      const res = await bridge.callTool<{ ok: boolean; remainingConflicts?: number; error?: string }>(
        'agy_git_resolve_conflict',
        { repoPath, relPath, blockIndex, choice },
      );
      if (!res.ok) throw new Error(res.error || 'Failed to resolve conflict');
      onMutated();
      await loadDiff();
      onToast(`Resolved conflict block #${blockIndex + 1} (${res.remainingConflicts ?? 0} remaining)`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleAIReview = async (targetNew: boolean) => {
    if (!diff) return;
    const view = getRightView();
    const curText = view ? view.state.doc.toString() : diff.modifiedContent;
    const hunkSummary =
      diff.hunks.length > 0
        ? diff.hunks.map((h) => `${h.header}\n${h.lines.join('\n')}`).join('\n\n')
        : curText.slice(0, 8000);

    const prompt = diff.conflicted
      ? `文件 ${absPath} 存在 Git 合并冲突，请分析冲突原因并给出推荐的最终合并代码：\n\`\`\`${diff.language}\n${curText.slice(0, 12000)}\n\`\`\``
      : `请审查文件 ${absPath}（基准 ${diff.baseRef}）的改动，指出潜在 Bug、边界条件与可改进之处：\n\`\`\`diff\n${hunkSummary.slice(0, 14000)}\n\`\`\``;

    const status = await bridge.sendMessageToAI(prompt, targetNew);
    onToast(
      status === 'sent'
        ? (targetNew ? '已在新对话发起 Diff 审查（不污染主线缓存）' : '已发送 Diff 到当前对话')
        : t(locale, 'copiedFallback'),
      'success',
    );
  };

  const handleQuoteRightSelection = async () => {
    const view = getRightView();
    if (!view || !diff) return;
    const sel = view.state.selection.main;
    const startLine = view.state.doc.lineAt(sel.from).number;
    const endLine = view.state.doc.lineAt(sel.to).number;
    const snippet =
      sel.from !== sel.to ? view.state.sliceDoc(sel.from, sel.to) : view.state.doc.lineAt(sel.head).text;
    const label = `${fileName}:${startLine}${endLine > startLine ? `-${endLine}` : ''}`;
    const payload = `File: ${absPath} (lines ${startLine}-${endLine})\n\`\`\`${diff.language}\n${snippet}\n\`\`\``;
    const status = await bridge.attachContextPill(label, payload);
    onToast(status === 'attached' ? `${t(locale, 'attachedPill')}: ${label}` : t(locale, 'copiedFallback'), 'success');
  };

  handleSaveRef.current = handleSave;
  handleQuoteRightRef.current = handleQuoteRightSelection;

  // Close more menu on outside click / Escape
  useEffect(() => {
    if (!moreMenuPos) return;
    const close = () => setMoreMenuPos(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [moreMenuPos]);

  // Mount Split MergeView or Unified MergeView
  useEffect(() => {
    if (loading || !diff || !hostRef.current) return;
    if (diff.isBinary || diff.tooLarge) return;

    // Preserve in-memory unsaved edits across layout/theme/setting rebuilds (#4)
    const initialModified =
      diff.editable && liveEditedDocRef.current !== null
        ? liveEditedDocRef.current
        : diff.editable && diff.draft && diff.draft.content !== diff.modifiedContent
          ? diff.draft.content
          : diff.modifiedContent;

    const sharedExtensions = [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      bracketMatching(),
      search({ top: true }),
      getSearchPhrases(locale),
      buildInternalDragGuard(),
      EditorState.tabSize.of(settings.tabSize),
      ...(settings.wordWrap ? [EditorView.lineWrapping] : []),
      ...createEditorTheme(settings.syntaxTheme || 'github-dark-default', isDark, settings.fontSize),
      ...getLanguageExtension(diff.language),
    ];

    const editableRightExtensions = [
      ...sharedExtensions,
      history(),
      indentOnInput(),
      ...buildCursorExtras({
        settings,
        language: diff.language,
        absPath,
        repoRoot: repoPath,
      }),
      Prec.highest(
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
              void handleSaveRef.current(false);
              return true;
            },
          },
          {
            key: 'Mod-l',
            run: () => {
              void handleQuoteRightRef.current();
              return true;
            },
          },
        ]),
      ),
      keymap.of([
        indentWithTab,
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
      ]),
      EditorView.editable.of(diff.editable),
      EditorState.readOnly.of(!diff.editable),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged || !diff.editable) return;
        const text = update.state.doc.toString();
        const isDirty = text !== origModifiedRef.current;
        liveEditedDocRef.current = isDirty ? text : null;
        setDirty(isDirty);
        dirtyRef.current = isDirty;
        onDirtyChange(isDirty);

        if (draftTimerRef.current) window.clearTimeout(draftTimerRef.current);
        draftTimerRef.current = window.setTimeout(() => {
          if (text !== origModifiedRef.current) {
            void bridge.callTool('agy_draft_save', {
              absPath,
              content: text,
              baseSha256: shaRef.current,
            }).catch(() => {});
          } else {
            void bridge.callTool('agy_draft_clear', { absPath }).catch(() => {});
          }
        }, 800);
      }),
    ];

    const collapseConfig = settings.diffCollapseUnchanged ? { margin: 3, minSize: 4 } : undefined;

    if (settings.diffLayout === 'split') {
      const mv = new MergeView({
        parent: hostRef.current,
        orientation: 'a-b',
        gutter: true,
        collapseUnchanged: collapseConfig,
        a: {
          doc: diff.baseContent,
          extensions: [
            ...sharedExtensions,
            EditorView.editable.of(false),
            EditorState.readOnly.of(true),
          ],
        },
        b: {
          doc: initialModified,
          extensions: editableRightExtensions,
        },
      });
      mergeRef.current = mv;
      unifiedRef.current = null;
      return () => {
        if (dirtyRef.current) {
          liveEditedDocRef.current = mv.b.state.doc.toString();
        }
        mv.destroy();
        mergeRef.current = null;
      };
    } else {
      const view = new EditorView({
        parent: hostRef.current,
        state: EditorState.create({
          doc: initialModified,
          extensions: [
            ...editableRightExtensions,
            unifiedMergeView({
              original: diff.baseContent,
              mergeControls: false,
              highlightChanges: true,
              gutter: true,
              collapseUnchanged: collapseConfig,
            }),
          ],
        }),
      });
      unifiedRef.current = view;
      mergeRef.current = null;
      return () => {
        if (dirtyRef.current) {
          liveEditedDocRef.current = view.state.doc.toString();
        }
        view.destroy();
        unifiedRef.current = null;
      };
    }
  }, [
    loading,
    diff?.absPath,
    diff?.sha256,
    diff?.baseRef,
    diff?.mode,
    isDark,
    locale,
    settings.diffLayout,
    settings.diffCollapseUnchanged,
    settings.fontSize,
    settings.wordWrap,
    settings.indentRainbow,
    settings.indentGuides,
    settings.syntaxTheme,
  ]);

  if (loading) {
    return <div class="empty-editor">Loading diff for {fileName}...</div>;
  }

  if (!diff) {
    return <div class="empty-editor">Failed to load diff</div>;
  }

  const openMoreMenu = (e: MouseEvent) => {
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const menuW = 210;
    const x = Math.max(8, Math.min(rect.right - menuW, window.innerWidth - menuW - 8));
    const y = Math.min(rect.bottom + 4, window.innerHeight - 190);
    setMoreMenuPos((prev) => (prev ? null : { x, y }));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      {/* Minimal Cursor-style Diff Breadcrumb Bar */}
      <div class="editor-toolbar">
        <div class="breadcrumb" data-tip={absPath}>
          <span>{relPath}</span>
          <span class="kbd">{diff.baseRef} ↔ {diff.editable ? '工作区' : diff.mode}</span>
          {dirty && <span style={{ color: 'var(--warning)' }}>●</span>}
        </div>

        <div class="editor-toolbar-actions">
          {diff.editable && dirty && (
            <button
              class="btn-primary editor-save-pill"
              data-tip={t(locale, 'saveTip')}
              disabled={saving}
              onClick={() => void handleSave(false)}
            >
              {saving ? t(locale, 'saving') : t(locale, 'save')}
            </button>
          )}
          <button
            class={`icon-btn ${settings.diffLayout === 'split' ? 'active' : ''}`}
            data-tip={t(locale, 'diffLayoutTip')}
            onClick={() =>
              onUpdateSettings({ diffLayout: settings.diffLayout === 'split' ? 'unified' : 'split' })
            }
          >
            <SplitHIcon size={13} />
          </button>
          <button
            class="icon-btn"
            data-tip={t(locale, 'aiReviewDiff')}
            onClick={() => void handleAIReview(false)}
          >
            <SparklesIcon size={13} />
          </button>
          <button
            class={`icon-btn ${moreMenuPos ? 'active' : ''}`}
            data-tip="更多 Diff 选项（折叠未改行 / 忽略空白 / 新对话 Review / 打开源文件）"
            onClick={openMoreMenu}
          >
            ···
          </button>
        </div>
      </div>

      {/* Disk Conflict Banner */}
      {diskConflict && (
        <div class="inline-banner danger">
          <span>{t(locale, 'diskConflictTitle')}</span>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button
              class="btn-primary"
              onClick={async () => {
                await bridge.callTool('agy_draft_clear', { absPath }).catch(() => {});
                liveEditedDocRef.current = null;
                await loadDiff(false);
              }}
            >
              {t(locale, 'reloadDisk')}
            </button>
            <button
              class="btn-danger"
              onClick={() =>
                onRequestConfirm({
                  title: '确认强制覆盖磁盘文件',
                  message: `磁盘上的 "${fileName}" 已被外部修改，确认强制用当前 Diff 编辑内容覆盖吗？`,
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

      {/* Visual Conflict Resolver Bar */}
      {diff.conflicted && (
        <div class="conflict-bar">
          <strong>⚠️ {t(locale, 'mergeConflicts')} ({diff.conflicts.length})</strong>
          {diff.conflicts.map((blk) => (
            <div key={blk.index} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
              <span class="kbd">
                #{blk.index + 1} L{blk.startLine}
              </span>
              <button
                class="btn-secondary"
                style={{ height: '21px', fontSize: '11px' }}
                onClick={() => void handleResolveConflict(blk.index, 'current')}
              >
                {t(locale, 'acceptCurrent')}
              </button>
              <button
                class="btn-secondary"
                style={{ height: '21px', fontSize: '11px' }}
                onClick={() => void handleResolveConflict(blk.index, 'incoming')}
              >
                {t(locale, 'acceptIncoming')}
              </button>
              <button
                class="btn-secondary"
                style={{ height: '21px', fontSize: '11px' }}
                onClick={() => void handleResolveConflict(blk.index, 'both')}
              >
                {t(locale, 'acceptBoth')}
              </button>
            </div>
          ))}
          <button
            class="btn-success"
            style={{ height: '22px', fontSize: '11px', marginLeft: 'auto' }}
            onClick={async () => {
              try {
                const res = await bridge.callTool<GitActionResult>('agy_git_stage', { repoPath, relPaths: [relPath] });
                if (res && res.ok === false) throw new Error(res.message || res.stderr || '暂存失败');
                onMutated();
                await loadDiff(false, true);
                onToast('已标记冲突解决并暂存', 'success');
              } catch (err) {
                onToast(err instanceof Error ? err.message : String(err), 'error');
              }
            }}
          >
            <CheckIcon size={12} />
            <span>{t(locale, 'markResolved')}</span>
          </button>
          <button
            class="btn-primary"
            style={{ height: '22px', fontSize: '11px' }}
            onClick={() => void handleAIReview(false)}
          >
            <SparklesIcon size={12} />
            <span>AI 解冲突</span>
          </button>
        </div>
      )}

      {/* Hunk-Level Stage / Unstage / Revert Bar */}
      {!diff.conflicted && diff.hunks.length > 0 && (mode === 'working' || mode === 'staged') && (
        <div class="hunk-bar">
          <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>
            Hunks ({diff.hunks.length}):
          </span>
          {diff.hunks.map((h) => (
            <span
              key={h.index}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '3px',
                background: 'var(--bg-primary)',
                border: '1px solid var(--border-primary)',
                borderRadius: '6px',
                padding: '1px 5px',
              }}
            >
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10.5px', color: 'var(--text-secondary)' }}>
                #{h.index + 1} L{h.newStart}
              </span>
              {mode === 'working' ? (
                <>
                  <button
                    class="tab-icon-btn"
                    data-tip={t(locale, 'hunkStage')}
                    onClick={() => void handleHunkAction(h.index, 'stage')}
                  >
                    <PlusIcon size={11} />
                  </button>
                  <button
                    class="tab-icon-btn danger"
                    data-tip={t(locale, 'hunkRevert')}
                    onClick={() =>
                      onRequestConfirm({
                        title: `确认还原修改块 #${h.index + 1}`,
                        message: `确定还原 ${fileName} 第 ${h.newStart} 行附近的修改块吗？此块改动将无法恢复。`,
                        confirmLabel: '确认还原',
                        danger: true,
                        onConfirm: () => handleHunkAction(h.index, 'revert'),
                      })
                    }
                  >
                    <UndoIcon size={11} />
                  </button>
                </>
              ) : (
                <button
                  class="tab-icon-btn"
                  data-tip={t(locale, 'hunkUnstage')}
                  onClick={() => void handleHunkAction(h.index, 'unstage')}
                >
                  <MinusIcon size={11} />
                </button>
              )}
            </span>
          ))}
        </div>
      )}

      {/* Diff Editor Stage */}
      {diff.isBinary ? (
        <div class="empty-editor">{t(locale, 'readOnlyBinary')}</div>
      ) : diff.tooLarge ? (
        <div class="empty-editor">{t(locale, 'readOnlyTooLarge')}</div>
      ) : (
        <div ref={hostRef} class="editor-stage" />
      )}

      {/* Portaled Diff More Menu */}
      {moreMenuPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="context-menu"
            style={{ left: `${moreMenuPos.x}px`, top: `${moreMenuPos.y}px`, minWidth: '200px' }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              class="context-menu-item"
              onClick={() => {
                setMoreMenuPos(null);
                onUpdateSettings({ diffCollapseUnchanged: !settings.diffCollapseUnchanged });
              }}
            >
              <span>{settings.diffCollapseUnchanged ? '✓ ' : ''}{t(locale, 'collapseUnchanged')}</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setMoreMenuPos(null);
                onUpdateSettings({ diffIgnoreWhitespace: !settings.diffIgnoreWhitespace });
              }}
            >
              <span>{settings.diffIgnoreWhitespace ? '✓ ' : ''}{t(locale, 'ignoreWhitespace')}</span>
            </button>
            <div class="context-menu-sep" />
            <button
              class="context-menu-item"
              onClick={() => {
                setMoreMenuPos(null);
                void handleAIReview(true);
              }}
            >
              <SparklesIcon size={12} />
              <span>{t(locale, 'aiReviewNewChat')}</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setMoreMenuPos(null);
                void handleQuoteRightSelection();
              }}
            >
              <span>@ 引用右侧选区 (⌘L)</span>
            </button>
            <div class="context-menu-sep" />
            <button
              class="context-menu-item"
              onClick={() => {
                setMoreMenuPos(null);
                onOpenSource();
              }}
            >
              <span>打开源文件</span>
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}
