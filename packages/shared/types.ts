export type ActivityTab = 'files' | 'changes' | 'search' | 'ai';
export type Locale = 'zh-CN' | 'en-US';
export type ThemeMode = 'auto' | 'dark' | 'light';
export type SyntaxThemeId =
  | 'github-dark-default'
  | 'github-dark-dimmed'
  | 'github-light-default'
  | 'one-dark-pro'
  | 'tokyo-night'
  | 'dracula'
  | 'monokai-pro'
  | 'solarized-light';
export type ChangesViewMode = 'list' | 'tree' | 'recent';
export type DiffLayoutMode = 'split' | 'unified';
export type DiffCompareMode = 'working' | 'branch';
export type SplitDirection = 'horizontal' | 'vertical';

export interface ProjectTabConfig {
  id: string;
  name: string;
  roots: string[]; // Supports single repo, multi-repo parent dir, or multi-root project
  createdAt: number;
  lastActiveAt: number;
}

export interface EditorFeatureSettings {
  locale: Locale;
  theme: ThemeMode;
  syntaxTheme: SyntaxThemeId;
  fontSize: number;
  tabSize: number;
  wordWrap: boolean;
  indentRainbow: boolean;
  indentGuides: boolean;
  highlightMatchingTag: boolean;
  autoCloseTag: boolean;
  autoRenameTag: boolean;
  templateStringConverter: boolean;
  turboConsoleLog: boolean;
  pathIntellisense: boolean;
  npmIntellisense: boolean;
  codeSnippets: boolean;
  gitBlameInline: boolean;
  errorLens: boolean;
  formatOnSave: boolean;
  trimTrailingWhitespace: boolean;
  hygieneGuard: boolean;
  diffIgnoreWhitespace: boolean;
  diffCollapseUnchanged: boolean;
  diffLayout: DiffLayoutMode;
  changesViewMode: ChangesViewMode;
  autoRevealFile: boolean;
  autoSave: boolean;
  stickyScroll: boolean;
  lspEnabled: boolean;
  renderWhitespace: boolean;
  rulerColumn: 0 | 80 | 100 | 120;
  compactFolders: boolean;
}

export const DEFAULT_SETTINGS: EditorFeatureSettings = {
  locale: 'zh-CN',
  theme: 'auto',
  syntaxTheme: 'github-dark-default',
  fontSize: 13,
  tabSize: 2,
  wordWrap: true,
  indentRainbow: true,
  indentGuides: true,
  highlightMatchingTag: true,
  autoCloseTag: true,
  autoRenameTag: true,
  templateStringConverter: true,
  turboConsoleLog: true,
  pathIntellisense: true,
  npmIntellisense: true,
  codeSnippets: true,
  gitBlameInline: true,
  errorLens: true,
  formatOnSave: false,
  trimTrailingWhitespace: false,
  hygieneGuard: true,
  diffIgnoreWhitespace: false,
  diffCollapseUnchanged: false,
  diffLayout: 'split',
  changesViewMode: 'list',
  autoRevealFile: true,
  autoSave: false,
  stickyScroll: true,
  lspEnabled: true,
  renderWhitespace: false,
  rulerColumn: 0,
  compactFolders: true,
};

export interface RecentProjectEntry {
  name: string;
  roots: string[];
  closedAt: number;
}

export interface ProjectSessionState {
  openTabs: string[];
  activeTabPath?: string | null;
  expandedDirs?: string[];
}

export interface ActiveFocusContext {
  projectId: string | null;
  projectName?: string;
  projectRoots?: string[];
  activeFile?: string | null;
  line?: number;
  col?: number;
  selection?: { startLine: number; endLine: number; text: string } | null;
  viewKind?: 'edit' | 'diff' | 'preview' | 'empty';
  diffRelPath?: string | null;
  latestTerminalError?: string | null;
  protectedPaths?: string[];
  attachedFiles?: Array<{ label: string; absPath?: string; text: string }>;
  sidecarBridge?: {
    mode: string;
    hasSidecar: boolean;
    hasConversationId: boolean;
    hasAddArtifactComment: boolean;
    lastAttachUri?: string;
  };
  updatedAt: number;
}

export interface WorkspaceUiPrefs {
  sidebarWidth?: number;
  terminalHeight?: number;
  pinnedFilesByProject?: Record<string, string[]>;
  pinnedScriptsByProject?: Record<string, ProjectScriptItem[]>;
}

export interface PersistedState {
  version: number;
  projects: ProjectTabConfig[];
  activeProjectId: string | null;
  settings: EditorFeatureSettings;
  recentProjects?: RecentProjectEntry[];
  projectSessions?: Record<string, ProjectSessionState>;
  protectedPaths?: string[];
  uiPrefs?: WorkspaceUiPrefs;
}

export interface RepoInfo {
  id: string;
  name: string;
  path: string;
  rootPath: string;
  relFromRoot: string;
  color: string;
  branch: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  detached: boolean;
  isWorktree: boolean;
  isSubmodule: boolean;
  mergeState: 'none' | 'merge' | 'rebase' | 'cherry-pick' | 'revert';
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  conflictCount: number;
}

export type GitFileStatusCode = 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | '?' | '!';

export interface GitChangedFile {
  repoPath: string;
  repoName: string;
  repoColor: string;
  relPath: string;
  absPath: string;
  origPath?: string;
  indexStatus: GitFileStatusCode | ' ';
  worktreeStatus: GitFileStatusCode | ' ';
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
  mtimeMs: number;
}

export interface RepoStatusResult {
  repo: RepoInfo;
  staged: GitChangedFile[];
  changes: GitChangedFile[];
  conflicts: GitChangedFile[];
}

export interface ProjectSnapshot {
  project: ProjectTabConfig;
  repos: RepoStatusResult[];
  nonGitRoots: string[];
  rev: string;
  timestamp: number;
}

export interface FileTreeNode {
  name: string;
  relPath: string;
  absPath: string;
  isDir: boolean;
  repoPath?: string;
  repoColor?: string;
  gitStatus?: GitFileStatusCode;
  children?: FileTreeNode[];
  size?: number;
  mtimeMs?: number;
}

export interface FileReadResult {
  absPath: string;
  relPath: string;
  repoPath?: string;
  content: string;
  sha256: string;
  mtimeMs: number;
  size: number;
  language: string;
  isBinary: boolean;
  isImage: boolean;
  imageDataUrl?: string;
  tooLarge: boolean;
  largeFileMode?: boolean;
  superLongLine?: boolean;
  draft?: DraftEntry | null;
  editorConfig?: EditorConfigSettings | null;
  detectedEncoding?: 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be' | 'non-utf8';
  encodingWarning?: boolean;
  readOnlyDisk?: boolean;
}

export interface EditorConfigSettings {
  indentStyle?: 'space' | 'tab';
  indentSize?: number;
  trimTrailingWhitespace?: boolean;
  insertFinalNewline?: boolean;
}

export interface HistoryEntry {
  id: string;
  timestamp: number;
  size: number;
  sha256: string;
}

export interface WorkspaceSymbolItem extends SymbolItem {
  absPath: string;
  relPath: string;
  repoName?: string;
  repoColor?: string;
}

export interface FileWriteResult {
  ok: boolean;
  conflict?: boolean;
  diskSha256?: string;
  diskMtimeMs?: number;
  diskContent?: string;
  sha256?: string;
  mtimeMs?: number;
  error?: string;
}

export interface DraftEntry {
  absPath: string;
  content: string;
  baseSha256: string;
  updatedAt: number;
}

export interface DiffHunk {
  index: number;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface ConflictBlock {
  index: number;
  startLine: number; // 1-based inclusive
  midLine: number;
  endLine: number;
  currentLabel: string;
  incomingLabel: string;
  currentContent: string;
  incomingContent: string;
}

export interface DiffResult {
  repoPath: string;
  relPath: string;
  absPath: string;
  mode: 'working' | 'staged' | 'branch';
  baseRef: string;
  baseContent: string;
  modifiedContent: string;
  sha256: string;
  mtimeMs: number;
  language: string;
  isBinary: boolean;
  tooLarge: boolean;
  largeFileMode?: boolean;
  superLongLine?: boolean;
  isUntracked: boolean;
  isDeleted: boolean;
  conflicted: boolean;
  conflicts: ConflictBlock[];
  hunks: DiffHunk[];
  editable: boolean;
  draft?: DraftEntry | null;
  diffSource?: 'working' | 'staged' | 'commit' | 'branch';
  resolvedCommitHash?: string;
  resolvedCommitMessage?: string;
}

export interface BranchInfo {
  name: string;
  current: boolean;
  isRemote: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  commitHash?: string;
  subject?: string;
}

export interface HygieneIssue {
  severity: 'error' | 'warning';
  kind: 'secret' | 'conflict-marker' | 'debug-statement' | 'large-file';
  file: string;
  line?: number;
  message: string;
  snippet?: string;
}

export interface GitActionResult {
  ok: boolean;
  stdout?: string;
  stderr?: string;
  errorCode?:
    | 'NO_UPSTREAM'
    | 'NON_FAST_FORWARD'
    | 'HOOK_FAILED'
    | 'NOTHING_TO_COMMIT'
    | 'CONFLICT'
    | 'LOCK_FAILED'
    | 'UNKNOWN';
  message?: string;
  branch?: string;
  commitHash?: string;
}

export interface SearchMatch {
  absPath: string;
  relPath: string;
  repoPath?: string;
  repoName: string;
  repoColor: string;
  line: number;
  column: number;
  matchLength: number;
  lineText: string;
  matchText: string;
}

export interface SearchResult {
  matches: SearchMatch[];
  truncated: boolean;
  totalFiles: number;
  engine: 'rg' | 'git-grep' | 'node';
}

export interface PathCompletionItem {
  label: string;
  insertText: string;
  isDir: boolean;
  detail?: string;
}

export interface NpmDepItem {
  name: string;
  version: string;
  kind: 'dep' | 'dev' | 'peer';
}

export interface GitBlameLineInfo {
  line: number;
  commit: string;
  author: string;
  authorTime: number;
  summary: string;
}

export interface EditorDiagnostic {
  line: number;
  col: number;
  endLine?: number;
  endCol?: number;
  severity: 'error' | 'warning';
  message: string;
  source: string;
}

export type LspLangGroup = 'ts' | 'vue' | 'python';

export interface LspServerStatusInfo {
  langGroup: LspLangGroup;
  label: string;
  available: boolean;
  binaryName?: string;
  binaryPath?: string;
  installHint: string;
  running: boolean;
  workspaceRoot?: string;
  lastUsedAt?: number;
  cooldownUntil?: number;
}

export interface LspStatusResult {
  enabled: boolean;
  activeCount: number;
  maxProcesses: number;
  servers: LspServerStatusInfo[];
}

export interface LspInstallResult {
  ok: boolean;
  langGroup: LspLangGroup;
  command: string;
  output?: string;
  error?: string;
  status: LspStatusResult;
}

export interface LspSyncResult {
  ok: boolean;
  lspActive: boolean;
  langGroup?: LspLangGroup;
  diagnostics: EditorDiagnostic[];
}

export interface LspHoverResult {
  found: boolean;
  engine: 'lsp' | 'none';
  contents: string;
  range?: { startLine: number; startCol: number; endLine: number; endCol: number };
}

export interface LspSignatureParameter {
  label: string;
  documentation?: string;
}

export interface LspSignatureInfo {
  label: string;
  documentation?: string;
  parameters: LspSignatureParameter[];
  activeParameter?: number;
}

export interface LspSignatureHelpResult {
  found: boolean;
  engine: 'lsp' | 'none';
  signatures: LspSignatureInfo[];
  activeSignature: number;
  activeParameter: number;
}

export interface GitTagInfo {
  name: string;
  commitHash: string;
  shortHash: string;
  subject: string;
  date: string;
  isAnnotated: boolean;
}

export interface BinaryFileReadResult {
  absPath: string;
  name: string;
  size: number;
  totalSize: number;
  mime: string;
  base64: string;
  truncated: boolean;
}

export interface LspCompletionItem {
  label: string;
  kind: string;
  detail?: string;
  documentation?: string;
  insertText?: string;
  sortText?: string;
}

export interface LspCompleteResult {
  lspActive: boolean;
  items: LspCompletionItem[];
}

export interface LspRenameFileChange {
  absPath: string;
  relPath: string;
  editCount: number;
  previewLines?: Array<{ line: number; before: string; after: string }>;
}

export interface LspRenameResult {
  ok: boolean;
  dryRun: boolean;
  applied: boolean;
  totalFiles: number;
  totalEdits: number;
  files: LspRenameFileChange[];
  error?: string;
}

export interface LspCodeActionItem {
  id: string;
  title: string;
  kind?: string;
  isPreferred?: boolean;
  hasEdit: boolean;
  hasCommand: boolean;
}

export interface LspCodeActionsResult {
  lspActive: boolean;
  actions: LspCodeActionItem[];
}

export interface LspApplyActionResult {
  ok: boolean;
  title?: string;
  totalFiles: number;
  totalEdits: number;
  files: LspRenameFileChange[];
  updatedContent?: string;
  error?: string;
}

export interface LspCallHierarchyEntry {
  name: string;
  kind: string;
  detail?: string;
  absPath: string;
  relPath: string;
  line: number;
  col: number;
  preview: string;
  callSites: Array<{ line: number; col: number; preview: string }>;
}

export interface LspCallHierarchyResult {
  lspActive: boolean;
  root?: {
    name: string;
    kind: string;
    detail?: string;
    absPath: string;
    relPath: string;
    line: number;
    col: number;
  };
  direction: 'incoming' | 'outgoing';
  items: LspCallHierarchyEntry[];
}

export interface FormatFileResult {
  ok: boolean;
  formatted?: string;
  formatter?: string;
  changed?: boolean;
  error?: string;
}

export interface TerminalSessionInfo {
  id: string;
  title: string;
  cwd: string;
  mode: 'pty' | 'pipe';
  shellName: string;
  processTitle?: string;
  fontFamily?: string;
  running: boolean;
  exitCode: number | null;
  seq: number;
}

export interface TerminalPollResult {
  id: string;
  cwd: string;
  mode: 'pty' | 'pipe';
  processTitle?: string;
  running: boolean;
  exitCode: number | null;
  seq: number;
  chunk: string;
  cleared?: boolean;
}

export interface DefinitionLocation {
  absPath: string;
  relPath: string;
  line: number;
  col: number;
  preview: string;
  docComment?: string;
  contextLines?: Array<{ line: number; text: string }>;
}

export interface DefinitionResult {
  locations: DefinitionLocation[];
  symbol?: string;
  mode?: 'definition' | 'references' | 'implementation' | 'typeDefinition';
  engine?: 'lsp' | 'heuristic';
}

export interface SymbolItem {
  name: string;
  kind: 'function' | 'class' | 'interface' | 'type' | 'const' | 'method' | 'section';
  line: number;
  detail?: string;
}

export interface GitGutterChange {
  kind: 'add' | 'mod' | 'del';
  startLine: number;
  endLine: number;
}

export interface AgentActivityItem {
  absPath: string;
  action: 'edit' | 'create' | 'read';
  workspacePaths?: string[];
  ts: number;
  turnId?: string;
}

export interface ProjectScriptItem {
  name: string;
  command: string;
  cwd: string;
  source: 'package.json' | 'Makefile';
  repoName?: string;
}

export interface AgentActivityResult {
  items: AgentActivityItem[];
  latestTs: number;
}

export interface ResolvedPathResult {
  absPath: string;
  projectId: string | null;
  repoPath?: string;
  rootPath?: string;
  isExternalTemp: boolean;
  suggestedParent?: string;
  state?: PersistedState;
}

export interface OpenToolResult {
  workspacePath?: string;
  tab?: ActivityTab;
  file?: string;
  line?: number;
  mode?: 'edit' | 'diff';
  state: PersistedState;
  initialSnapshot?: ProjectSnapshot | null;
  initialRootDirs?: Record<string, FileTreeNode[]>;
}

export interface CommitLogItem {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  date: string;
  timestamp: number;
  parents?: string[];
  filePath?: string;
}

export interface CommitFileChange {
  status: string;
  relPath: string;
  origPath?: string;
}

export interface StashEntry {
  index: number;
  ref: string;
  message: string;
}

export interface GitReflogEntry {
  hash: string;
  shortHash: string;
  selector: string;
  action: string;
  subject: string;
  relativeTime: string;
  timestamp: number;
}

export interface GitWorktreeItem {
  path: string;
  head: string;
  branch: string;
  bare?: boolean;
  detached?: boolean;
  isMain: boolean;
}

export interface GitCommitDraftResult {
  ok: boolean;
  subject: string;
  body: string;
  prSummary: string;
  fileCount: number;
  usedWorkingFallback?: boolean;
}

export interface GlobalSearchMatchContext {
  absPath: string;
  line: number;
  column: number;
  matchLength: number;
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  repoPath?: string;
  repoColor?: string;
}
