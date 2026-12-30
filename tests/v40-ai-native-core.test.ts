import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgyStudioServer } from '../packages/server/index';
import { extractCompactTypeContext, redoAgentTurnFiles, rollbackAgentTurnFiles } from '../packages/server/register-tools';
import { invokeSidecarTool } from '../packages/server/sidecar';
import { StateStore } from '../packages/server/state';
import { estimateTokens, formatTokenCount } from '../packages/web/src/utils/tokenEstimate';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('AGY Studio v4.0 AI-Native Core', () => {
  it('syncs active focus across StateStore and get_agy_studio_context tool', async () => {
    const dataDir = makeTempDir('agy-v40-data-');
    const repoDir = makeTempDir('agy-v40-repo-');
    const { services, toolHandlers } = createAgyStudioServer({ dataDir });
    const { project: proj } = services.state.addOrActivateProject(repoDir);

    const syncRes = await invokeSidecarTool(toolHandlers, 'agy_sync_active_focus', {
      projectId: proj.id,
      projectName: proj.name,
      projectRoots: proj.roots,
      activeFile: path.join(repoDir, 'src/app.ts'),
      line: 42,
      col: 8,
      selection: { startLine: 40, endLine: 45, text: 'const x = 1;' },
      viewKind: 'edit',
      latestTerminalError: 'TS2322: Type string is not assignable to number',
    });
    expect(syncRes.ok).toBe(true);

    // Verify cross-process reload from disk via a second StateStore instance
    const otherStore = new StateStore(dataDir);
    const reloaded = otherStore.readActiveFocus();
    expect(reloaded?.activeFile).toBe(path.join(repoDir, 'src/app.ts'));
    expect(reloaded?.line).toBe(42);
    expect(reloaded?.selection?.text).toBe('const x = 1;');

    const ctxRes = await invokeSidecarTool(toolHandlers, 'get_agy_studio_context', {});
    expect(ctxRes.ok).toBe(true);
    const payload = ctxRes.result as { focus?: { line?: number; latestTerminalError?: string } };
    expect(payload.focus?.line).toBe(42);
    expect(payload.focus?.latestTerminalError).toContain('TS2322');

    services.watcher.disposeAll();
    services.terminal.disposeAll();
    services.lsp.disposeAll();
  });

  it('persists Scope Lock protectedPaths via toggleProtectedPath and agy_toggle_protected_path', async () => {
    const dataDir = makeTempDir('agy-v40-lock-data-');
    const repoDir = makeTempDir('agy-v40-lock-repo-');
    const targetFile = path.join(repoDir, '.env');
    fs.writeFileSync(targetFile, 'SECRET=1\n', 'utf8');

    const { services, toolHandlers } = createAgyStudioServer({ dataDir });
    services.state.addOrActivateProject(repoDir);

    const lockOn = await invokeSidecarTool(toolHandlers, 'agy_toggle_protected_path', { absPath: targetFile });
    expect(lockOn.ok).toBe(true);
    const onData = lockOn.result as { isProtected: boolean; protectedPaths: string[] };
    expect(onData.isProtected).toBe(true);
    expect(onData.protectedPaths.length).toBe(1);

    const otherStore = new StateStore(dataDir);
    expect(otherStore.getProtectedPaths().length).toBe(1);

    const lockOff = await invokeSidecarTool(toolHandlers, 'agy_toggle_protected_path', { absPath: targetFile });
    expect((lockOff.result as { isProtected: boolean }).isProtected).toBe(false);

    services.watcher.disposeAll();
    services.terminal.disposeAll();
    services.lsp.disposeAll();
  });

  it('supports rollback + one-click redo via redoToken for AI turn changes', async () => {
    const dataDir = makeTempDir('agy-v40-redo-data-');
    const repoDir = makeTempDir('agy-v40-redo-repo-');
    const realRepoDir = fs.realpathSync(repoDir);
    execFileSync('git', ['init'], { cwd: realRepoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: realRepoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: realRepoDir });
    const fileA = path.join(realRepoDir, 'demo.ts');
    fs.writeFileSync(fileA, 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: realRepoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: realRepoDir });

    // Simulate AI edit
    fs.writeFileSync(fileA, 'export const v = 2;\n', 'utf8');

    const { services } = createAgyStudioServer({ dataDir });
    const { project: proj } = services.state.addOrActivateProject(realRepoDir);

    const rb = await rollbackAgentTurnFiles(services, {
      projectId: proj.id,
      files: [{ absPath: fileA, action: 'edit' }],
    });
    expect(rb.restored.length).toBe(1);
    expect(rb.redoToken).toBeTruthy();
    expect(fs.readFileSync(fileA, 'utf8')).toBe('export const v = 1;\n');

    const redo = await redoAgentTurnFiles(services, rb.redoToken!);
    expect(redo.restored.length).toBe(1);
    expect(fs.readFileSync(fileA, 'utf8')).toBe('export const v = 2;\n');

    services.watcher.disposeAll();
    services.terminal.disposeAll();
    services.lsp.disposeAll();
  });

  it('estimates CJK + English tokens accurately and formats counts', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('const helloWorld = 42;')).toBeGreaterThan(3);
    expect(estimateTokens('请修复登录接口的并发竞态问题')).toBeGreaterThan(6);
    expect(formatTokenCount(0)).toBe('~0 tok');
    expect(formatTokenCount(420)).toBe('~420 tok');
    expect(formatTokenCount(1450)).toBe('~1.4k tok');
  });

  it('extracts compact local interface/type declarations from target file and relative imports', () => {
    const repoDir = makeTempDir('agy-v40-types-');
    const typesFile = path.join(repoDir, 'models.ts');
    const entryFile = path.join(repoDir, 'service.ts');
    fs.writeFileSync(
      typesFile,
      'export interface UserDTO {\n  id: string;\n  name: string;\n}\nexport const hugeRuntimeArray = [1,2,3];\n',
      'utf8',
    );
    fs.writeFileSync(
      entryFile,
      'import type { UserDTO } from "./models";\nexport type UserMap = Record<string, UserDTO>;\nexport async function fetchUser(id: string): Promise<UserDTO> {\n  return { id, name: "a" };\n}\n',
      'utf8',
    );

    const res = extractCompactTypeContext(entryFile, [repoDir], 6000);
    expect(res.filesIncluded.length).toBe(2);
    expect(res.summary).toContain('export type UserMap');
    expect(res.summary).toContain('export interface UserDTO');
    expect(res.summary).toContain('export async function fetchUser');
    expect(res.summary).not.toContain('hugeRuntimeArray');
  });

  it('keeps new v4.0 AI components emoji-free', () => {
    const root = path.resolve(__dirname, '..');
    const files = [
      'packages/web/src/components/InlineEditPopover.tsx',
      'packages/web/src/components/AiReviewCapsule.tsx',
      'packages/web/src/components/ContextCartDrawer.tsx',
      'packages/web/src/components/StatusBar.tsx',
    ];
    const forbiddenEmojiRe = /[📎🤖🎉⚖️⚠️📁🔍🔀✨🎯🚀💡🌊]/u;
    for (const rel of files) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      expect(src, `${rel} should not contain emoji`).not.toMatch(forbiddenEmojiRe);
    }
  });
});
