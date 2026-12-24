import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FsEngine } from '../packages/server/fs-engine';
import { StateStore } from '../packages/server/state';

describe('FsEngine & shadow drafts', () => {
  let tmpDir: string;
  let dataDir: string;
  let projectDir: string;
  let state: StateStore;
  let fsEngine: FsEngine;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-fs-'));
    dataDir = path.join(tmpDir, 'data');
    projectDir = path.join(tmpDir, 'demo-app');
    fs.mkdirSync(path.join(projectDir, 'src', 'components'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'src', 'index.ts'), 'export const greeting = "hello";\n');
    fs.writeFileSync(path.join(projectDir, 'src', 'components', 'Button.vue'), '<template><button/></template>\n');
    fs.writeFileSync(
      path.join(projectDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { paths: { '@/*': ['src/*'] } } }),
    );

    state = new StateStore(dataDir);
    state.addOrActivateProject(projectDir);
    fsEngine = new FsEngine(state);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('blocks silent overwrite when file changed on disk (Agent concurrency guard)', () => {
    const filePath = path.join(projectDir, 'src', 'index.ts');
    const initial = fsEngine.readFile(filePath, projectDir);
    expect(initial.sha256).toBeTruthy();

    // Simulate Antigravity Agent modifying the file externally
    fs.writeFileSync(filePath, 'export const greeting = "modified by agent";\n');

    const conflictAttempt = fsEngine.writeFile({
      absPath: filePath,
      content: 'export const greeting = "my edit";\n',
      expectedSha256: initial.sha256,
    });
    expect(conflictAttempt.ok).toBe(false);
    expect(conflictAttempt.conflict).toBe(true);
    expect(conflictAttempt.diskContent).toContain('modified by agent');

    // Force overwrite succeeds when explicitly confirmed
    const forced = fsEngine.writeFile({
      absPath: filePath,
      content: 'export const greeting = "my edit";\n',
      force: true,
    });
    expect(forced.ok).toBe(true);
  });

  it('persists and recovers 800ms shadow drafts across reloads', () => {
    const filePath = fs.realpathSync(path.join(projectDir, 'src', 'index.ts'));
    const info = fsEngine.readFile(filePath, projectDir);
    state.saveDraft(filePath, 'unsaved draft content', info.sha256);

    const reopened = fsEngine.readFile(filePath, projectDir);
    expect(reopened.draft?.content).toBe('unsaved draft content');

    fsEngine.writeFile({
      absPath: filePath,
      content: 'unsaved draft content',
      expectedSha256: info.sha256,
    });
    expect(state.getDraft(filePath)).toBeNull();
  });

  it('resolves @/ alias completions via tsconfig.json', () => {
    const currentFile = path.join(projectDir, 'src', 'index.ts');
    const items = fsEngine.completePaths({
      currentFile,
      prefix: '@/components/',
      repoRoot: projectDir,
    });
    expect(items.some((i) => i.label === 'Button.vue')).toBe(true);
  });

  it('searches and batch-replaces across project files', async () => {
    const proj = state.getState().projects[0];
    const search = await fsEngine.searchInProject({
      project: proj,
      query: 'greeting',
    });
    expect(search.matches.length).toBeGreaterThanOrEqual(1);
    expect(search.matches[0].relPath).toBe('src/index.ts');

    const replaced = fsEngine.replaceInFiles({
      filePaths: [search.matches[0].absPath],
      query: 'greeting',
      replacement: 'welcomeMsg',
    });
    expect(replaced.updatedFiles).toBe(1);
    expect(replaced.totalReplacements).toBe(1);
    expect(fs.readFileSync(path.join(projectDir, 'src', 'index.ts'), 'utf8')).toContain('welcomeMsg');
  });
});
