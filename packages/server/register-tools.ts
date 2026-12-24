import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ActivityTab, GitFileStatusCode, OpenToolResult } from '@shared/types';
import { computeProjectRev, invalidateDiscoveryCache, pickFolderNative } from './discovery';
import { FsEngine } from './fs-engine';
import { GitEngine } from './git-engine';
import { RepoWriteQueue } from './queue';
import { assertWithinAllowedRoots } from './security';
import { StateStore } from './state';

export const APP_RESOURCE_URI = 'ui://agy-studio/app.html';
export const APP_RESOURCE_MIME = 'text/html;profile=mcp-app';

const APP_ONLY_META = {
  ui: {
    visibility: ['app'],
  },
};

const OPEN_TOOL_META = {
  ui: {
    resourceUri: APP_RESOURCE_URI,
  },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'AGY Studio', hideFloatingComposer: true },
      { type: 'global', title: 'AGY Studio' },
    ],
  },
};

export interface ServerServices {
  state: StateStore;
  queue: RepoWriteQueue;
  git: GitEngine;
  fs: FsEngine;
}

function okResult<T extends Record<string, unknown>>(data: T) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function errResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }],
    structuredContent: { error: message },
  };
}

function resolveDefaultHtmlPath(): string {
  const envPath = process.env.AGY_STUDIO_HTML_PATH || process.env.AGY_GIT_HTML_PATH;
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(__dirname, 'app.html'),
    path.resolve(__dirname, '../../dist/app.html'),
    path.resolve(process.cwd(), 'dist/app.html'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

async function tryListClientRootsFast(mcp: McpServer, timeoutMs = 800): Promise<string | undefined> {
  // CRITICAL: Only invoke listRoots() if the client actually advertised `roots` capability.
  // Calling listRoots() on hosts without `roots` hangs until MCP request timeout (causing long blank screens).
  const caps = mcp.server.getClientCapabilities();
  if (!caps?.roots) return undefined;

  try {
    const rootsResult = await Promise.race([
      mcp.server.listRoots(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    const firstRoot = rootsResult?.roots?.[0]?.uri;
    if (firstRoot && firstRoot.startsWith('file://')) {
      return fileURLToPath(firstRoot);
    }
  } catch {
    // Gracefully fall back to persisted state
  }
  return undefined;
}

export function registerAgyStudioCapabilities(
  mcp: McpServer,
  services: ServerServices,
  htmlPathOverride?: string,
): void {
  const { state, git, fs: fsEngine } = services;

  let htmlCache: { path: string; mtimeMs: number; html: string } | null = null;

  // 1. UI Resource (mtime-cached in memory + supports live reload via AGY_STUDIO_HTML_PATH)
  mcp.registerResource(
    'agy_studio_app',
    APP_RESOURCE_URI,
    {
      title: 'AGY Studio',
      description: 'Lightweight multi-project IDE, global search & multi-repo Git workbench UI',
      mimeType: APP_RESOURCE_MIME,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const targetPath = htmlPathOverride || resolveDefaultHtmlPath();
      let html = '';
      if (fs.existsSync(targetPath)) {
        const mtimeMs = fs.statSync(targetPath).mtimeMs;
        if (htmlCache && htmlCache.path === targetPath && htmlCache.mtimeMs === mtimeMs) {
          html = htmlCache.html;
        } else {
          html = fs.readFileSync(targetPath, 'utf8');
          htmlCache = { path: targetPath, mtimeMs, html };
        }
      } else {
        html = `<!doctype html><html><body style="font-family:system-ui;padding:24px;background:#0d1117;color:#e6edf3">
          <h3>AGY Studio UI bundle not found</h3>
          <p>Expected <code>${targetPath}</code>. Run <code>npm run build</code> to generate the UI bundle.</p>
        </body></html>`;
      }
      return {
        contents: [
          {
            uri: APP_RESOURCE_URI,
            mimeType: APP_RESOURCE_MIME,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    },
  );

  // 2. Single public model-visible entrypoint tool (~40 tokens, zero cache bloat)
  mcp.registerTool(
    'open_agy_studio',
    {
      title: 'AGY Studio',
      description:
        'Open AGY Studio (lightweight multi-project IDE, global search & multi-repo Git workbench). Pass workspacePath to auto-add and activate the current project.',
      inputSchema: {
        workspacePath: z.string().optional().describe('Absolute path of the workspace/project folder to open'),
        tab: z.enum(['files', 'search', 'changes']).optional().describe('Initial view tab'),
        file: z.string().optional().describe('Optional file path to open directly'),
      },
      _meta: OPEN_TOOL_META,
    },
    async (args) => {
      try {
        let resolvedWorkspace = args.workspacePath?.trim();

        if (!resolvedWorkspace) {
          resolvedWorkspace = await tryListClientRootsFast(mcp, 800);
        }

        if (resolvedWorkspace && fs.existsSync(resolvedWorkspace)) {
          state.addOrActivateProject(resolvedWorkspace);
        }

        const currentState = state.getState();
        const active = currentState.projects.find((p) => p.id === currentState.activeProjectId);

        // Return state immediately (0ms, zero blocking git calls) so the host paints the UI instantly;
        // the webview hydrates Git repo status asynchronously right after mount.
        const payload: OpenToolResult = {
          workspacePath: resolvedWorkspace,
          tab: args.tab as ActivityTab | undefined,
          file: args.file,
          state: currentState,
          initialSnapshot: null,
        };

        const summaryText = active
          ? `Opened AGY Studio on project "${active.name}" (${active.roots.join(', ')}).`
          : 'Opened AGY Studio. No project is loaded yet — click "+ Add Project" in the panel.';

        return {
          content: [{ type: 'text' as const, text: summaryText }],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // =========================================================================
  // 3. APP_ONLY hidden tools (invisible to LLM; zero prompt-cache overhead)
  // NOTE: Never use z.tuple() — Antigravity enforces JSON Schema 2020-12 where
  // array-form `items` is rejected and disables the tool.
  // =========================================================================

  mcp.registerTool(
    'agy_get_state',
    {
      description: 'Return persisted projects, active tab, and settings',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => okResult({ state: state.getState(), drafts: state.listDrafts() }),
  );

  mcp.registerTool(
    'agy_pick_folder',
    {
      description: 'Open native OS folder picker dialog',
      inputSchema: {
        prompt: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await pickFolderNative(args.prompt);
      return okResult(res as unknown as Record<string, unknown>);
    },
  );

  mcp.registerTool(
    'agy_add_project',
    {
      description: 'Add or activate a project tab by directory path',
      inputSchema: {
        dirPath: z.string().min(1),
        name: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = state.addOrActivateProject(args.dirPath, args.name);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_append_root',
    {
      description: 'Append another folder/repository into an existing multi-root project tab',
      inputSchema: {
        projectId: z.string().min(1),
        dirPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult({ state: state.appendRootToProject(args.projectId, args.dirPath) });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_remove_root',
    {
      description: 'Remove a root directory from a project tab',
      inputSchema: {
        projectId: z.string().min(1),
        dirPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult({ state: state.removeRootFromProject(args.projectId, args.dirPath) });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_rename_project',
    {
      description: 'Rename a project tab',
      inputSchema: {
        projectId: z.string().min(1),
        name: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult({ state: state.renameProject(args.projectId, args.name) });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_set_active_project',
    {
      description: 'Switch active project tab',
      inputSchema: {
        projectId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult({ state: state.setActiveProject(args.projectId) });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_remove_project',
    {
      description: 'Close/remove a project tab',
      inputSchema: {
        projectId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult({ state: state.removeProject(args.projectId) }),
  );

  mcp.registerTool(
    'agy_update_settings',
    {
      description: 'Update user settings',
      inputSchema: {
        patch: z.record(z.string(), z.unknown()),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult({ state: state.updateSettings(args.patch) }),
  );

  // --- Polling & Project Snapshot ---

  mcp.registerTool(
    'agy_poll_rev',
    {
      description: 'Lightweight revision fingerprint for active project change polling',
      inputSchema: {
        projectId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = state.getProject(args.projectId);
        if (!project) return okResult({ rev: '', exists: false });
        return okResult({ rev: computeProjectRev(project), exists: true });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_project_snapshot',
    {
      description: 'Discover all Git repos in project and return full status snapshot',
      inputSchema: {
        projectId: z.string().min(1),
        forceRefresh: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = state.getProject(args.projectId);
        if (!project) throw new Error(`Project not found: ${args.projectId}`);
        if (args.forceRefresh) invalidateDiscoveryCache(args.projectId);
        const snapshot = await git.getProjectSnapshot(project);
        return okResult({ snapshot });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- Git Engine Tools ---

  mcp.registerTool(
    'agy_git_diff',
    {
      description: 'Get editable/read-only diff content, hunks, and conflict blocks for a file',
      inputSchema: {
        repoPath: z.string().min(1),
        relPath: z.string().min(1),
        mode: z.enum(['working', 'staged', 'branch']).default('working'),
        compareRef: z.string().optional(),
        twoDot: z.boolean().optional(),
        ignoreWhitespace: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const diff = await git.getFileDiff(args);
        return okResult({ diff });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_stage',
    {
      description: 'Stage files (empty array stages all)',
      inputSchema: {
        repoPath: z.string().min(1),
        relPaths: z.array(z.string()).default([]),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.stageFiles(args.repoPath, args.relPaths);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_unstage',
    {
      description: 'Unstage files (empty array unstages all)',
      inputSchema: {
        repoPath: z.string().min(1),
        relPaths: z.array(z.string()).default([]),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.unstageFiles(args.repoPath, args.relPaths);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_discard',
    {
      description: 'Discard working tree changes for files (empty array discards all)',
      inputSchema: {
        repoPath: z.string().min(1),
        relPaths: z.array(z.string()).default([]),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.discardFiles(args.repoPath, args.relPaths);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_hunk_action',
    {
      description: 'Stage, unstage, or revert a single diff hunk',
      inputSchema: {
        repoPath: z.string().min(1),
        relPath: z.string().min(1),
        hunkIndex: z.number().int().min(0),
        action: z.enum(['stage', 'unstage', 'revert']),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.applyHunkAction(args);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_hygiene_scan',
    {
      description: 'Pre-commit static guard scanning staged diff for secrets, conflict markers, debug logs, and large files',
      inputSchema: {
        repoPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const issues = await git.scanCommitHygiene(args.repoPath);
        return okResult({ issues });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_commit',
    {
      description: 'Commit staged changes with optional amend, noVerify, or stageAllIfEmpty',
      inputSchema: {
        repoPath: z.string().min(1),
        message: z.string(),
        amend: z.boolean().optional(),
        noVerify: z.boolean().optional(),
        stageAllIfEmpty: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.commit(args);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_undo_commit',
    {
      description: 'Undo last commit (git reset --soft HEAD~1)',
      inputSchema: {
        repoPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.undoLastCommit(args.repoPath);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_branches',
    {
      description: 'List local and remote branches',
      inputSchema: {
        repoPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const branches = await git.listBranches(args.repoPath);
        return okResult({ branches });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_checkout',
    {
      description: 'Switch to or create a Git branch',
      inputSchema: {
        repoPath: z.string().min(1),
        branch: z.string().min(1),
        create: z.boolean().optional(),
        startPoint: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.checkoutBranch(args);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_delete_branch',
    {
      description: 'Delete a local Git branch',
      inputSchema: {
        repoPath: z.string().min(1),
        branch: z.string().min(1),
        force: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.deleteBranch(args.repoPath, args.branch, args.force);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_fetch',
    {
      description: 'Fetch all remotes with prune',
      inputSchema: { repoPath: z.string().min(1) },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult((await git.fetchRepo(args.repoPath)) as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_pull',
    {
      description: 'Pull from remote (supports rebase)',
      inputSchema: { repoPath: z.string().min(1), rebase: z.boolean().optional() },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult((await git.pullRepo(args.repoPath, args.rebase)) as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_push',
    {
      description: 'Push to remote (supports -u setUpstream)',
      inputSchema: { repoPath: z.string().min(1), setUpstream: z.boolean().optional() },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult((await git.pushRepo(args.repoPath, args.setUpstream)) as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_batch',
    {
      description: 'Run batch fetch/pull/push/checkout across multiple repositories',
      inputSchema: {
        repoPaths: z.array(z.string().min(1)).min(1),
        action: z.enum(['fetch', 'pull', 'push', 'checkout']),
        branch: z.string().optional(),
        createBranch: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const results = await git.batchAction(args);
        return okResult({ results });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_compare_branch',
    {
      description: 'List files changed compared to target branch/ref (three-dot or two-dot)',
      inputSchema: {
        repoPath: z.string().min(1),
        targetRef: z.string().min(1),
        includeWorkingTree: z.boolean().optional(),
        twoDot: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.compareBranchFiles(args);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_resolve_conflict',
    {
      description: 'Resolve a single conflict block with current/incoming/both',
      inputSchema: {
        repoPath: z.string().min(1),
        relPath: z.string().min(1),
        blockIndex: z.number().int().min(0),
        choice: z.enum(['current', 'incoming', 'both']),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.resolveConflictBlock(args);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_merge_action',
    {
      description: 'Continue or abort active merge/rebase/cherry-pick/revert',
      inputSchema: {
        repoPath: z.string().min(1),
        operation: z.enum(['continue', 'abort']),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.continueOrAbortMerge(args.repoPath, args.operation);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_ignore',
    {
      description: 'Append a relative file or pattern to repository .gitignore',
      inputSchema: {
        repoPath: z.string().min(1),
        pattern: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.addToGitignore(args.repoPath, args.pattern);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_ai_diff_summary',
    {
      description: 'Fetch bounded diff summary for AI commit message or diff review prompts',
      inputSchema: {
        repoPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.getStagedSummaryForAI(args.repoPath);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- File System, Drafts & Search Tools ---

  mcp.registerTool(
    'agy_fs_list_dir',
    {
      description: 'List directory entries with Git status annotations',
      inputSchema: {
        dirPath: z.string().min(1),
        repoPath: z.string().optional(),
        repoColor: z.string().optional(),
        showIgnored: z.boolean().optional(),
        statusEntries: z
          .array(
            z.object({
              path: z.string(),
              status: z.string(),
            }),
          )
          .optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const map = args.statusEntries
          ? new Map<string, GitFileStatusCode>(
              args.statusEntries.map((item) => [item.path, item.status as GitFileStatusCode]),
            )
          : undefined;
        const nodes = fsEngine.listDirectory(
          args.dirPath,
          map,
          args.repoPath,
          args.repoColor,
          Boolean(args.showIgnored),
        );
        return okResult({ nodes });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_quick_open',
    {
      description: 'Return flat file index across all repos in a project for Quick Open (Cmd+P)',
      inputSchema: {
        projectId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = state.getProject(args.projectId);
        if (!project) throw new Error(`Project not found: ${args.projectId}`);
        const files = fsEngine.listQuickOpenFiles(project);
        return okResult({ files });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_read_file',
    {
      description: 'Read a file with sha256/mtime fingerprint, image preview support, and shadow draft detection',
      inputSchema: {
        absPath: z.string().min(1),
        repoPath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const file = fsEngine.readFile(args.absPath, args.repoPath);
        return okResult({ file });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_write_file',
    {
      description: 'Write a file with optimistic sha256 concurrency check against external edits',
      inputSchema: {
        absPath: z.string().min(1),
        content: z.string(),
        expectedSha256: z.string().optional(),
        force: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = fsEngine.writeFile(args);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_create',
    {
      description: 'Create a new file or folder',
      inputSchema: {
        parentDir: z.string().min(1),
        name: z.string().min(1),
        isDir: z.boolean().default(false),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult(fsEngine.createEntry(args.parentDir, args.name, args.isDir));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_rename',
    {
      description: 'Rename a file or folder',
      inputSchema: {
        absPath: z.string().min(1),
        newName: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult(fsEngine.renameEntry(args.absPath, args.newName));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_delete',
    {
      description: 'Delete a file or folder inside project root',
      inputSchema: {
        absPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult(fsEngine.deleteEntry(args.absPath));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_complete_paths',
    {
      description: 'Resolve relative and @/ alias path completions',
      inputSchema: {
        currentFile: z.string().min(1),
        prefix: z.string().min(1),
        repoRoot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const items = fsEngine.completePaths(args);
        return okResult({ items });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_search',
    {
      description: 'VS Code-grade cross-repo search with whole word, regex, multiline, include/exclude, and open-files scope',
      inputSchema: {
        projectId: z.string().min(1),
        query: z.string().min(1),
        regex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
        wholeWord: z.boolean().optional(),
        includePattern: z.string().optional(),
        excludePattern: z.string().optional(),
        useIgnoreFiles: z.boolean().optional(),
        onlyOpenFiles: z.boolean().optional(),
        openFilePaths: z.array(z.string()).optional(),
        maxMatches: z.number().int().min(1).max(2000).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = state.getProject(args.projectId);
        if (!project) throw new Error(`Project not found: ${args.projectId}`);
        const result = await fsEngine.searchInProject({
          project,
          query: args.query,
          regex: args.regex,
          caseSensitive: args.caseSensitive,
          wholeWord: args.wholeWord,
          includePattern: args.includePattern,
          excludePattern: args.excludePattern,
          useIgnoreFiles: args.useIgnoreFiles,
          onlyOpenFiles: args.onlyOpenFiles,
          openFilePaths: args.openFilePaths,
          maxMatches: args.maxMatches,
        });
        return okResult({ result });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_replace',
    {
      description: 'Safe batch replace across selected files with wholeWord and preserveCase support',
      inputSchema: {
        filePaths: z.array(z.string().min(1)).min(1),
        query: z.string().min(1),
        replacement: z.string(),
        regex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
        wholeWord: z.boolean().optional(),
        preserveCase: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult(fsEngine.replaceInFiles(args));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_draft_save',
    {
      description: 'Save 800ms shadow draft to persistent plugin data dir',
      inputSchema: {
        absPath: z.string().min(1),
        content: z.string(),
        baseSha256: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const real = assertWithinAllowedRoots(args.absPath, state.getAllAllowedRoots());
        const draft = state.saveDraft(real, args.content, args.baseSha256);
        return okResult({ draft });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_draft_clear',
    {
      description: 'Discard a saved shadow draft',
      inputSchema: {
        absPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const real = assertWithinAllowedRoots(args.absPath, state.getAllAllowedRoots());
        state.clearDraft(real);
        return okResult({ ok: true });
      } catch (err) {
        return errResult(err);
      }
    },
  );
}
