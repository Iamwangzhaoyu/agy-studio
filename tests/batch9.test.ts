import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FsEngine } from '../packages/server/fs-engine';
import { GitEngine } from '../packages/server/git-engine';
import { createAgyStudioServer } from '../packages/server/index';
import { RepoWriteQueue } from '../packages/server/queue';
import { sanitizeWorkspaceCandidate } from '../packages/server/register-tools';
import { StateStore } from '../packages/server/state';
import { DEFAULT_SETTINGS } from '../packages/shared/types';
import { buildCursorExtras, buildWhitespaceExtension } from '../packages/web/src/extensions/cursorExtras';

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
}

describe('Batch 9: Diff/SC/Whitespace/Auto-Workspace & 10-Module Audit Fixes', () => {
  let tmpDir: string;
  let dataDir: string;
  let workspaceDir: string;
  let state: StateStore;
  let fsEngine: FsEngine;
  let gitEngine: GitEngine;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-batch9-'));
    dataDir = path.join(tmpDir, 'data');
    workspaceDir = path.join(tmpDir, 'workspace');
    initGitRepo(workspaceDir);

    fs.writeFileSync(path.join(workspaceDir, 'a.txt'), 'first\n');
    execFileSync('git', ['add', '.'], { cwd: workspaceDir });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: workspaceDir });

    state = new StateStore(dataDir);
    state.addOrActivateProject(workspaceDir);
    fsEngine = new FsEngine(state);
    gitEngine = new GitEngine(state, new RepoWriteQueue());
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sanitizeWorkspaceCandidate filters system/internal paths and accepts valid dirs & file:// URIs', () => {
    expect(sanitizeWorkspaceCandidate('/')).toBeUndefined();
    expect(sanitizeWorkspaceCandidate(os.homedir())).toBeUndefined();
    expect(sanitizeWorkspaceCandidate(path.join(os.homedir(), '.gemini', 'antigravity'))).toBeUndefined();
    expect(sanitizeWorkspaceCandidate(path.join(tmpDir, 'brain', 'abc'))).toBeUndefined();
    expect(sanitizeWorkspaceCandidate(path.join(tmpDir, 'does-not-exist'))).toBeUndefined();

    expect(sanitizeWorkspaceCandidate(workspaceDir)).toBe(path.resolve(workspaceDir));
    expect(sanitizeWorkspaceCandidate(pathToFileURL(workspaceDir).href)).toBe(path.resolve(workspaceDir));
  });

  it('agy_get_state auto-activates detected hostWorkspace when detectWorkspace=true', async () => {
    const { mcp, services } = createAgyStudioServer({ dataDir: path.join(tmpDir, 'empty-data') });
    try {
      const tools = (
        mcp as unknown as {
          _registeredTools: Record<
            string,
            {
              handler: (
                args: Record<string, unknown>,
                extra: unknown,
              ) => Promise<{ structuredContent?: Record<string, unknown> }>;
            }
          >;
        }
      )._registeredTools;
      expect(tools['agy_get_state']).toBeDefined();

      const res = await tools['agy_get_state'].handler(
        { detectWorkspace: true, hostWorkspace: workspaceDir },
        {},
      );
      const sc = res.structuredContent as {
        detectedWorkspace?: string;
        state: { activeProjectId: string | null; projects: Array<{ roots: string[] }> };
      };
      expect(sc.detectedWorkspace).toBe(path.resolve(workspaceDir));
      expect(sc.state.activeProjectId).toBeTruthy();
      expect(sc.state.projects.length).toBe(1);
      expect(fs.realpathSync(sc.state.projects[0].roots[0])).toBe(fs.realpathSync(workspaceDir));
    } finally {
      services.watcher.disposeAll();
      services.lsp.disposeAll();
      services.terminal.disposeAll();
    }
  });

  it('buildWhitespaceExtension returns empty when off and subtle trailing+selection extensions when on', () => {
    const offExt = buildWhitespaceExtension(false);
    expect(Array.isArray(offExt) && offExt.length).toBe(0);

    const onExt = buildWhitespaceExtension(true);
    expect(Array.isArray(onExt)).toBe(true);
    expect((onExt as unknown[]).length).toBe(2);
  });

  it('buildCursorExtras omits scrollPastEnd when disableScrollPastEnd=true (guards Split MergeView height explosion)', () => {
    const withScrollPastEnd = buildCursorExtras({
      settings: DEFAULT_SETTINGS,
      language: 'typescript',
      largeFileMode: true,
    });
    const withoutScrollPastEnd = buildCursorExtras({
      settings: DEFAULT_SETTINGS,
      language: 'typescript',
      largeFileMode: true,
      disableScrollPastEnd: true,
    });
    expect(withoutScrollPastEnd.length).toBe(withScrollPastEnd.length - 1);
  });

  it('renameEntry supports both relative rename and absolute-path move while guarding self/descendant', () => {
    const subDir = path.join(workspaceDir, 'sub');
    const nestedDir = path.join(subDir, 'nested');
    fs.mkdirSync(nestedDir, { recursive: true });
    const srcFile = path.join(workspaceDir, 'a.txt');

    // 1. Move file via absolute path (used by FileTree drag-and-drop)
    const movedPath = path.join(subDir, 'a.txt');
    const moveRes = fsEngine.renameEntry(srcFile, movedPath);
    expect(fs.realpathSync(moveRes.absPath)).toBe(fs.realpathSync(movedPath));
    expect(fs.existsSync(movedPath)).toBe(true);
    expect(fs.existsSync(srcFile)).toBe(false);

    // 2. Relative rename inside subDir
    const renamedRes = fsEngine.renameEntry(movedPath, 'b.txt');
    expect(path.basename(renamedRes.absPath)).toBe('b.txt');
    expect(fs.existsSync(path.join(subDir, 'b.txt'))).toBe(true);

    // 3. Reject moving directory into its own descendant
    expect(() => fsEngine.renameEntry(subDir, path.join(nestedDir, 'sub'))).toThrow(/descendant/i);

    // 4. Reject moving outside allowed roots
    expect(() => fsEngine.renameEntry(path.join(subDir, 'b.txt'), path.join(tmpDir, 'outside.txt'))).toThrow();
  });

  it('createTag attaches tag to explicit historical targetRef rather than HEAD', async () => {
    const firstHash = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspaceDir, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(workspaceDir, 'second.txt'), 'second\n');
    execFileSync('git', ['add', '.'], { cwd: workspaceDir });
    execFileSync('git', ['commit', '-q', '-m', 'second'], { cwd: workspaceDir });
    const headHash = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspaceDir, encoding: 'utf8' }).trim();
    expect(headHash).not.toBe(firstHash);

    const res = await gitEngine.createTag(workspaceDir, 'v0.1.0-hist', firstHash);
    expect(res.ok).toBe(true);
    const tagHash = execFileSync('git', ['rev-parse', 'v0.1.0-hist^{commit}'], {
      cwd: workspaceDir,
      encoding: 'utf8',
    }).trim();
    expect(tagHash).toBe(firstHash);
  });
});
