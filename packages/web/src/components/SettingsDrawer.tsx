import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type {
  EditorFeatureSettings,
  Locale,
  LspInstallResult,
  LspLangGroup,
  LspServerStatusInfo,
  LspStatusResult,
  ProjectTabConfig,
  SyntaxThemeId,
  ThemeMode,
} from '@shared/types';
import { bridge, copyToClipboard, isImeComposing } from '../api';
import { t, type I18nKey } from '../i18n';
import { SYNTAX_THEME_LIST } from '../theme';
import type { ConfirmDialogRequest } from './ConfirmDialog';
import { BookOpenIcon, DiffIcon, MoonIcon, PlusIcon, SettingsIcon, SparklesIcon, SunIcon, XIcon } from './Icons';
import { fmtShortcut } from '../utils/platform';

interface Props {
  locale: Locale;
  isDark?: boolean;
  settings: EditorFeatureSettings;
  activeProject: ProjectTabConfig | null;
  onUpdateSettings: (patch: Partial<EditorFeatureSettings>) => void;
  onResetSettings?: () => Promise<void>;
  onToggleThemeReveal?: (e: MouseEvent) => void;
  onOpenShortcuts?: () => void;
  onRequestConfirm?: (req: ConfirmDialogRequest) => void;
  onToast?: (msg: string, type?: 'info' | 'success' | 'error') => void;
  onAddRoot: () => void;
  onRemoveRoot: (dirPath: string) => void;
  onClose: () => void;
}

const FEATURE_TOGGLES: Array<{ key: keyof EditorFeatureSettings; label: I18nKey }> = [
  { key: 'indentRainbow', label: 'featIndentRainbow' },
  { key: 'indentGuides', label: 'featIndentGuides' },
  { key: 'highlightMatchingTag', label: 'featHighlightTag' },
  { key: 'autoCloseTag', label: 'featAutoCloseTag' },
  { key: 'autoRenameTag', label: 'featAutoRenameTag' },
  { key: 'templateStringConverter', label: 'featTemplateStr' },
  { key: 'turboConsoleLog', label: 'featTurboLog' },
  { key: 'pathIntellisense', label: 'featPathIntellisense' },
  { key: 'npmIntellisense', label: 'featNpmIntellisense' },
  { key: 'codeSnippets', label: 'featSnippets' },
  { key: 'gitBlameInline', label: 'featGitBlameInline' },
  { key: 'errorLens', label: 'featErrorLens' },
  { key: 'formatOnSave', label: 'featFormatOnSave' },
  { key: 'hygieneGuard', label: 'featHygieneGuard' },
  { key: 'wordWrap', label: 'featWordWrap' },
  { key: 'autoRevealFile', label: 'featAutoReveal' },
  { key: 'autoSave', label: 'featAutoSave' as I18nKey },
  { key: 'trimTrailingWhitespace', label: 'featTrimTrailingWhitespace' as I18nKey },
  { key: 'stickyScroll', label: 'featStickyScroll' as I18nKey },
];

export function SettingsDrawer({
  locale,
  isDark = true,
  settings,
  activeProject,
  onUpdateSettings,
  onResetSettings,
  onToggleThemeReveal,
  onOpenShortcuts,
  onRequestConfirm,
  onToast,
  onAddRoot,
  onRemoveRoot,
  onClose,
}: Props): JSX.Element {
  const [filterText, setFilterText] = useState('');
  const [activeCat, setActiveCat] = useState<'all' | 'appearance' | 'lsp' | 'features' | 'workspace'>('all');
  const [lspStatus, setLspStatus] = useState<LspStatusResult | null>(null);
  const [lspBusy, setLspBusy] = useState(false);
  const [installingGroup, setInstallingGroup] = useState<LspLangGroup | null>(null);
  const q = filterText.trim().toLowerCase();
  const zh = locale === 'zh-CN';
  const showSection = (cat: 'appearance' | 'lsp' | 'features' | 'workspace') =>
    Boolean(q) || activeCat === 'all' || activeCat === cat;

  const applyPreset = (preset: 'minimal' | 'pro' | 'ai-review') => {
    if (preset === 'minimal') {
      onUpdateSettings({
        fontSize: 14,
        wordWrap: true,
        indentRainbow: false,
        indentGuides: false,
        renderWhitespace: false,
        gitBlameInline: false,
        stickyScroll: false,
        rulerColumn: 0,
      });
      onToast?.(zh ? '已切换为「极简阅读」预设' : 'Applied Minimal Reading preset', 'success');
    } else if (preset === 'pro') {
      onUpdateSettings({
        fontSize: 13,
        wordWrap: false,
        lspEnabled: true,
        errorLens: true,
        gitBlameInline: true,
        indentGuides: true,
        stickyScroll: true,
        autoCloseTag: true,
        autoRenameTag: true,
        highlightMatchingTag: true,
        pathIntellisense: true,
        npmIntellisense: true,
        compactFolders: true,
      });
      onToast?.(zh ? '已切换为「全能开发」预设' : 'Applied Full-Stack Pro preset', 'success');
    } else {
      onUpdateSettings({
        fontSize: 13,
        wordWrap: true,
        gitBlameInline: true,
        errorLens: true,
        stickyScroll: true,
        autoRevealFile: true,
        compactFolders: true,
        hygieneGuard: true,
      });
      onToast?.(zh ? '已切换为「AI 审阅」预设' : 'Applied AI Review preset', 'success');
    }
  };

  const fetchLspStatus = async (action: 'status' | 'stop_all' = 'status') => {
    setLspBusy(true);
    try {
      const res = await bridge.callTool<LspStatusResult>('agy_lsp_status', {
        action,
        repoPath: activeProject?.roots[0],
      });
      setLspStatus(res);
      if (action === 'stop_all') {
        onToast?.(
          locale === 'zh-CN' ? '已停止全部 LSP 进程并释放内存' : 'Stopped all LSP processes',
          'success',
        );
      }
    } catch {
      // ignore
    } finally {
      setLspBusy(false);
    }
  };

  const runInstallServer = async (srv: LspServerStatusInfo) => {
    setInstallingGroup(srv.langGroup);
    try {
      const res = await bridge.callTool<LspInstallResult>('agy_lsp_install', {
        langGroup: srv.langGroup,
        repoPath: activeProject?.roots[0],
      });
      if (res.status) setLspStatus(res.status);
      if (res.ok) {
        onToast?.(
          locale === 'zh-CN'
            ? `${srv.label} 语言服务安装成功，已自动就绪`
            : `${srv.label} language server installed and ready`,
          'success',
        );
      } else {
        onToast?.(res.error || (locale === 'zh-CN' ? '安装失败' : 'Install failed'), 'error');
      }
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setInstallingGroup(null);
    }
  };

  const handleInstallServer = (srv: LspServerStatusInfo) => {
    if (installingGroup) return;
    if (onRequestConfirm) {
      onRequestConfirm({
        title: locale === 'zh-CN' ? `一键安装 ${srv.label} 语言服务` : `Install ${srv.label} Language Server`,
        message:
          locale === 'zh-CN'
            ? `将在本机后台执行全局安装命令：\n${srv.installHint}\n\n安装完成后所有项目共享使用，不打开对应文件时不占用 CPU/内存。确认继续吗？`
            : `Run global install command:\n${srv.installHint}\n\nShared across all projects with zero idle CPU/memory overhead. Proceed?`,
        confirmLabel: locale === 'zh-CN' ? '确认安装' : 'Install',
        onConfirm: () => {
          void runInstallServer(srv);
        },
      });
    } else {
      void runInstallServer(srv);
    }
  };

  useEffect(() => {
    void fetchLspStatus('status');
  }, [activeProject?.id]);
  const filteredToggles = q
    ? FEATURE_TOGGLES.filter((item) => t(locale, item.label).toLowerCase().includes(q) || String(item.key).toLowerCase().includes(q))
    : FEATURE_TOGGLES;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div class="drawer-backdrop" onClick={onClose}>
      <div class="drawer-panel" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <SettingsIcon size={14} />
            <span>{t(locale, 'settings')}</span>
          </span>
          <button class="icon-btn" data-tip={t(locale, 'close')} onClick={onClose}>
            <XIcon size={13} />
          </button>
        </div>

        <div class="modal-body" style={{ flex: 1 }}>
          <input
            class="sc-input"
            style={{ marginBottom: '8px' }}
            value={filterText}
            onInput={(e) => setFilterText((e.target as HTMLInputElement).value)}
            placeholder={zh ? '搜索设置项...' : 'Filter settings...'}
          />
          {!q && (
            <div class="settings-cat-tabs">
              {([
                ['all', zh ? '全部' : 'All'],
                ['appearance', zh ? '外观与预设' : 'Appearance'],
                ['lsp', zh ? '语言服务' : 'LSP'],
                ['features', zh ? '编辑器' : 'Editor'],
                ['workspace', zh ? '工作区' : 'Workspace'],
              ] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  class={`settings-cat-btn ${activeCat === id ? 'active' : ''}`}
                  onClick={() => setActiveCat(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          {showSection('appearance') && (
            <>
              {(onToggleThemeReveal || onOpenShortcuts) && (
                <div class="settings-quick-actions">
                  {onToggleThemeReveal && (
                    <button
                      type="button"
                      class="settings-quick-btn"
                      onClick={(e) => onToggleThemeReveal(e)}
                    >
                      {isDark ? <SunIcon size={13} /> : <MoonIcon size={13} />}
                      <span>{isDark ? (zh ? '切换为浅色主题' : 'Switch to Light') : (zh ? '切换为深色主题' : 'Switch to Dark')}</span>
                    </button>
                  )}
                  {onOpenShortcuts && (
                    <button
                      type="button"
                      class="settings-quick-btn"
                      onClick={onOpenShortcuts}
                    >
                      <span class="kbd">{fmtShortcut('⌘K ⌘S')}</span>
                      <span>{zh ? '快捷键速查卡' : 'Shortcuts'}</span>
                    </button>
                  )}
                </div>
              )}
              <div class="settings-section-title">
                {zh ? '一键场景预设' : 'Quick Presets'}
              </div>
              <div class="settings-presets-grid">
                <button type="button" class="settings-preset-card" onClick={() => applyPreset('minimal')}>
                  <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                    <BookOpenIcon size={12} />
                    <span>{zh ? '极简阅读' : 'Minimal'}</span>
                  </strong>
                  <span>{zh ? '去噪护眼 · 14px 折行' : 'Clean · 14px Wrap'}</span>
                </button>
                <button type="button" class="settings-preset-card" onClick={() => applyPreset('pro')}>
                  <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                    <SparklesIcon size={12} />
                    <span>{zh ? '全能开发' : 'Pro IDE'}</span>
                  </strong>
                  <span>{zh ? 'LSP · 补全 · 吸顶全开' : 'LSP · Hints · Sticky'}</span>
                </button>
                <button type="button" class="settings-preset-card" onClick={() => applyPreset('ai-review')}>
                  <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                    <DiffIcon size={12} />
                    <span>{zh ? 'AI 审阅' : 'AI Review'}</span>
                  </strong>
                  <span>{zh ? 'Blame · 卫士 · 聚焦 Diff' : 'Blame · Hygiene · Diff'}</span>
                </button>
              </div>
              <div class="settings-section-title">
                {zh ? '外观与编辑器' : 'Appearance & Editor'}
              </div>
              <div class="settings-card">
            <div class="toggle-row">
              <span>{t(locale, 'language')}</span>
              <select
                class="sc-input"
                style={{ width: '165px' }}
                value={settings.locale}
                onChange={(e) =>
                  onUpdateSettings({ locale: (e.target as HTMLSelectElement).value as Locale })
                }
              >
                <option value="zh-CN">简体中文</option>
                <option value="en-US">English</option>
              </select>
            </div>

            <div class="toggle-row">
              <span>{t(locale, 'theme')}</span>
              <select
                class="sc-input"
                style={{ width: '165px' }}
                value={settings.theme}
                onChange={(e) =>
                  onUpdateSettings({ theme: (e.target as HTMLSelectElement).value as ThemeMode })
                }
              >
                <option value="auto">{t(locale, 'themeAuto')}</option>
                <option value="dark">{locale === 'zh-CN' ? '深色 (Dark)' : 'Dark'}</option>
                <option value="light">{locale === 'zh-CN' ? '浅色 (Light)' : 'Light'}</option>
              </select>
            </div>

            <div class="toggle-row">
              <span>{locale === 'zh-CN' ? '代码语法高亮' : 'Syntax Highlighting'}</span>
              <select
                class="sc-input"
                style={{ width: '195px' }}
                value={settings.syntaxTheme || 'github-dark-default'}
                onChange={(e) =>
                  onUpdateSettings({
                    syntaxTheme: (e.target as HTMLSelectElement).value as SyntaxThemeId,
                  })
                }
              >
                {SYNTAX_THEME_LIST.map((th) => (
                  <option key={th.id} value={th.id}>
                    {th.label}
                  </option>
                ))}
              </select>
            </div>

            <div class="toggle-row">
              <span>{locale === 'zh-CN' ? '编辑器字号 (px)' : 'Font Size (px)'}</span>
              <input
                type="number"
                class="sc-input"
                style={{ width: '76px' }}
                min={10}
                max={28}
                value={settings.fontSize}
                onChange={(e) => {
                  const raw = Number((e.target as HTMLInputElement).value);
                  const clamped = Number.isFinite(raw) ? Math.min(28, Math.max(10, Math.round(raw))) : 13;
                  onUpdateSettings({ fontSize: clamped });
                }}
              />
            </div>

            <label class="toggle-row switch-row" style={{ cursor: 'pointer' }}>
              <span>
                {locale === 'zh-CN'
                  ? '高亮行尾与选中空白字符（默认关闭）'
                  : 'Highlight Trailing & Selected Whitespace (Off by Default)'}
              </span>
              <span class={`mac-switch ${settings.renderWhitespace ? 'on' : ''}`}>
                <input
                  type="checkbox"
                  checked={Boolean(settings.renderWhitespace)}
                  onChange={(e) =>
                    onUpdateSettings({ renderWhitespace: (e.target as HTMLInputElement).checked })
                  }
                />
                <span class="mac-switch-thumb" />
              </span>
            </label>

            <label class="toggle-row switch-row" style={{ cursor: 'pointer' }}>
              <span>{locale === 'zh-CN' ? '紧凑文件夹 (单子目录自动折叠)' : 'Compact Folders'}</span>
              <span class={`mac-switch ${settings.compactFolders !== false ? 'on' : ''}`}>
                <input
                  type="checkbox"
                  checked={settings.compactFolders !== false}
                  onChange={(e) =>
                    onUpdateSettings({ compactFolders: (e.target as HTMLInputElement).checked })
                  }
                />
                <span class="mac-switch-thumb" />
              </span>
            </label>

            <div class="toggle-row">
              <span>{locale === 'zh-CN' ? '列参考标尺' : 'Column Ruler'}</span>
              <select
                class="sc-input"
                style={{ width: '120px' }}
                value={String(settings.rulerColumn || 0)}
                onChange={(e) =>
                  onUpdateSettings({
                    rulerColumn: Number((e.target as HTMLSelectElement).value) as 0 | 80 | 100 | 120,
                  })
                }
              >
                <option value="0">{locale === 'zh-CN' ? '关闭' : 'Off'}</option>
                <option value="80">80</option>
                <option value="100">100</option>
                <option value="120">120</option>
              </select>
            </div>
          </div>
            </>
          )}

          {showSection('lsp') && (
            <>
          <div class="settings-section-title">
            {zh ? '语言服务 (LSP)' : 'Language Servers (LSP)'}
          </div>
          <div class="settings-card">
            <label class="toggle-row switch-row" style={{ cursor: 'pointer' }}>
              <span>{locale === 'zh-CN' ? '启用按需 LSP 引擎' : 'Enable On-Demand LSP'}</span>
              <span class={`mac-switch ${settings.lspEnabled !== false ? 'on' : ''}`}>
                <input
                  type="checkbox"
                  checked={settings.lspEnabled !== false}
                  onChange={(e) => onUpdateSettings({ lspEnabled: (e.target as HTMLInputElement).checked })}
                />
                <span class="mac-switch-thumb" />
              </span>
            </label>
            <div class="toggle-row" style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
              <span>
                {locale === 'zh-CN' ? '活跃进程' : 'Active'}: {lspStatus ? `${lspStatus.activeCount}/${lspStatus.maxProcesses}` : '...'}
              </span>
              <div style={{ display: 'flex', gap: '5px' }}>
                <button class="btn-secondary" disabled={lspBusy} onClick={() => void fetchLspStatus('status')}>
                  {locale === 'zh-CN' ? '重新检测' : 'Detect'}
                </button>
                <button class="btn-secondary" disabled={lspBusy || !lspStatus?.activeCount} onClick={() => void fetchLspStatus('stop_all')}>
                  {locale === 'zh-CN' ? '释放内存' : 'Stop All'}
                </button>
              </div>
            </div>
            {(lspStatus?.servers || []).map((srv) => {
              const title = srv.langGroup === 'ts' ? 'TypeScript / JS' : srv.langGroup === 'vue' ? 'Vue SFC' : 'Python';
              const isInstalling = installingGroup === srv.langGroup;
              const stateCls = srv.running ? 'running' : srv.available ? 'ready' : 'missing';
              const stateText = isInstalling
                ? (locale === 'zh-CN' ? '安装中...' : 'Installing...')
                : srv.running
                  ? (locale === 'zh-CN' ? '运行中' : 'Running')
                  : srv.available
                    ? (srv.binaryName || (locale === 'zh-CN' ? '已安装' : 'Ready'))
                    : (locale === 'zh-CN' ? '未安装' : 'Missing');
              return (
                <div key={srv.langGroup} class="lsp-status-row">
                  <span style={{ fontSize: '12px' }}>{title}</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                    <span class={`lsp-pill ${stateCls}`} data-tip={srv.binaryPath || srv.installHint}>
                      {stateText}
                    </span>
                    {!srv.available && srv.installHint && (
                      <>
                        <button
                          class="btn-primary"
                          style={{ height: '20px', fontSize: '10.5px', padding: '0 7px' }}
                          disabled={Boolean(installingGroup) || lspBusy}
                          data-tip={locale === 'zh-CN' ? `一键执行：${srv.installHint}` : `Run: ${srv.installHint}`}
                          onClick={() => handleInstallServer(srv)}
                        >
                          {isInstalling
                            ? (locale === 'zh-CN' ? '安装中...' : 'Installing...')
                            : (locale === 'zh-CN' ? '一键安装' : 'Install')}
                        </button>
                        <button
                          class="btn-secondary"
                          style={{ height: '20px', fontSize: '10.5px', padding: '0 6px' }}
                          disabled={isInstalling}
                          data-tip={srv.installHint}
                          onClick={async () => {
                            await copyToClipboard(srv.installHint);
                            onToast?.(
                              locale === 'zh-CN'
                                ? `已复制安装命令：${srv.installHint}`
                                : `Copied: ${srv.installHint}`,
                              'success',
                            );
                          }}
                        >
                          {locale === 'zh-CN' ? '复制' : 'Copy'}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
            </>
          )}

          {showSection('features') && (
            <>
          <div class="settings-section-title">{t(locale, 'cursorFeatures')}</div>
          <div class="settings-card">
            {filteredToggles.map((item) => {
              const checked = Boolean(settings[item.key]);
              return (
                <label key={item.key} class="toggle-row switch-row" style={{ cursor: 'pointer' }}>
                  <span>{t(locale, item.label)}</span>
                  <span class={`mac-switch ${checked ? 'on' : ''}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        onUpdateSettings({ [item.key]: (e.target as HTMLInputElement).checked })
                      }
                    />
                    <span class="mac-switch-thumb" />
                  </span>
                </label>
              );
            })}
          </div>
            </>
          )}

          {showSection('workspace') && activeProject && (
            <div style={{ marginTop: '12px' }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: '6px',
                }}
              >
                <span style={{ fontWeight: 600, color: 'var(--text-secondary)' }}>
                  {t(locale, 'projectRoots')} ({activeProject.name})
                </span>
                <button class="btn-secondary" onClick={onAddRoot}>
                  <PlusIcon size={11} />
                  <span>{t(locale, 'addFolderToProject')}</span>
                </button>
              </div>
              {activeProject.roots.map((root) => (
                <div
                  key={root}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '6px',
                    padding: '5px 8px',
                    background: 'var(--bg-secondary)',
                    borderRadius: '6px',
                    marginBottom: '4px',
                    fontSize: '11.5px',
                  }}
                >
                  <span
                    style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    data-tip={root}
                  >
                    {root}
                  </span>
                  {activeProject.roots.length > 1 && (
                    <button
                      class="tab-icon-btn danger"
                      data-tip={zh ? '从当前项目移除此目录' : 'Remove folder from project'}
                      onClick={() => onRemoveRoot(root)}
                    >
                      <XIcon size={11} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {onResetSettings && (
            <div style={{ marginTop: '14px', paddingTop: '10px', borderTop: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'flex-end' }}>
              <button
                class="btn-danger"
                onClick={() => {
                  if (onRequestConfirm) {
                    onRequestConfirm({
                      title: zh ? '确认恢复默认设置' : 'Reset Settings',
                      message: zh ? '确定将所有外观与编辑器设置恢复为出厂默认值吗？' : 'Reset all appearance and editor settings to defaults?',
                      confirmLabel: zh ? '恢复默认' : 'Reset',
                      danger: true,
                      onConfirm: onResetSettings,
                    });
                  } else {
                    void onResetSettings();
                  }
                }}
              >
                {zh ? '恢复默认设置' : 'Reset to Defaults'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
