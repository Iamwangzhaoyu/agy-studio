import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FsEngine } from '../packages/server/fs-engine';
import { StateStore } from '../packages/server/state';

describe('FsEngine, shadow drafts & VS Code-grade search', () => {
  let tmpDir: string;
  let dataDir: string;
  let projectDir: string;
  let state: StateStore;
  let fsEngine: FsEngine;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-studio-fs-'));
    dataDir = path.join(tmpDir, 'data');
    projectDir = path.join(tmpDir, 'demo-app');
    fs.mkdirSync(path.join(projectDir, 'src', 'components'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, 'src', 'index.ts'),
      'export const greeting = "hello";\nexport const GreetingCard = "HelloWorld";\n',
    );
    fs.writeFileSync(
      path.join(projectDir, 'src', 'components', 'Button.vue'),
      '<template><button>清楚你想找什么样的伙伴\n只撮合不强绑</button></template>\n',
    );
    fs.writeFileSync(path.join(projectDir, 'docs', 'readme.md'), 'greeting inside docs\n');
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

    fs.writeFileSync(filePath, 'export const greeting = "modified by agent";\n');

    const conflictAttempt = fsEngine.writeFile({
      absPath: filePath,
      content: 'export const greeting = "my edit";\n',
      expectedSha256: initial.sha256,
    });
    expect(conflictAttempt.ok).toBe(false);
    expect(conflictAttempt.conflict).toBe(true);
    expect(conflictAttempt.diskContent).toContain('modified by agent');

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

  it('supports wholeWord, include folder scope, exclude filter, multiline search & preserveCase replace', async () => {
    const proj = state.getState().projects[0];

    // 1. Include folder filter (simulating right-click "Find in Folder")
    const scoped = await fsEngine.searchInProject({
      project: proj,
      query: 'greeting',
      includePattern: './demo-app/src',
      wholeWord: true,
    });
    expect(scoped.matches.length).toBe(1);
    expect(scoped.matches[0].relPath).toBe('src/index.ts');

    // 2. Exclude filter
    const excluded = await fsEngine.searchInProject({
      project: proj,
      query: 'greeting',
      excludePattern: '*.md',
      wholeWord: true,
    });
    expect(excluded.matches.every((m) => !m.relPath.endsWith('.md'))).toBe(true);

    // 3. Multiline Chinese search
    const multiline = await fsEngine.searchInProject({
      project: proj,
      query: '清楚你想找什么样的伙伴\n只撮合不强绑',
    });
    expect(multiline.matches.length).toBe(1);
    expect(multiline.matches[0].relPath).toBe('src/components/Button.vue');

    // 4. Preserve Case (AB) replace
    const idxFile = path.join(projectDir, 'src', 'index.ts');
    const replaced = fsEngine.replaceInFiles({
      filePaths: [idxFile],
      query: 'hello',
      replacement: 'welcome',
      preserveCase: true,
      caseSensitive: false,
    });
    expect(replaced.totalReplacements).toBe(2);
    const updated = fs.readFileSync(idxFile, 'utf8');
    expect(updated).toContain('"welcome"');
    expect(updated).toContain('"WelcomeWorld"');
  });

  it('supports npm-intellisense deps lookup, built-in JSON formatting, and ErrorLens linting', async () => {
    const pkgPath = path.join(projectDir, 'package.json');
    fs.writeFileSync(
      pkgPath,
      JSON.stringify({ dependencies: { vue: '^3.5.0', axios: '^1.7.0' }, devDependencies: { vitest: '^3.0.0' } }),
    );
    const deps = fsEngine.getNpmDependencies(path.join(projectDir, 'src', 'index.ts'), projectDir);
    expect(deps.map((d) => d.name)).toEqual(['axios', 'vitest', 'vue']);

    const fmt = await fsEngine.formatFileContent(pkgPath, '{"a":1,"b":2}');
    expect(fmt.ok).toBe(true);
    expect(fmt.formatted).toContain('\n  "a": 1,');

    const badJsonDiags = await fsEngine.lintFileContent(pkgPath, '{"a": 1, }');
    expect(badJsonDiags.some((d) => d.severity === 'error' && d.source === 'json')).toBe(true);

    const conflictDiags = await fsEngine.lintFileContent(
      path.join(projectDir, 'src', 'index.ts'),
      'const a = 1;\n<<<<<<< HEAD\nconst b = 2;\n=======\nconst b = 3;\n>>>>>>> branch\n',
    );
    expect(conflictDiags.some((d) => d.source === 'git' && d.line === 2)).toBe(true);
  });

  it('allows valid filenames containing double dots while blocking traversal, and migrates/cleans drafts on rename/delete', () => {
    const valid = fsEngine.createEntry(projectDir, 'foo..bar.ts', false);
    expect(fs.existsSync(valid.absPath)).toBe(true);
    expect(() => fsEngine.createEntry(projectDir, '../escape.ts', false)).toThrow();

    // Save draft under src/components/Button.vue, then rename directory `components` -> `ui`
    const btnPath = fs.realpathSync(path.join(projectDir, 'src', 'components', 'Button.vue'));
    const btnInfo = fsEngine.readFile(btnPath, projectDir);
    state.saveDraft(btnPath, '<template>draft edit</template>', btnInfo.sha256);

    const compDir = path.join(projectDir, 'src', 'components');
    const renamedDir = fsEngine.renameEntry(compDir, 'ui');
    const movedBtnPath = path.join(renamedDir.absPath, 'Button.vue');
    expect(state.getDraft(btnPath)).toBeNull();
    expect(state.getDraft(movedBtnPath)?.content).toBe('<template>draft edit</template>');

    // Deleting directory clears nested file drafts
    fsEngine.deleteEntry(renamedDir.absPath);
    expect(state.getDraft(movedBtnPath)).toBeNull();
  });

  it('searches large >2MB JS data files and minified long lines with ./folder includePattern', async () => {
    const subDir = path.join(projectDir, 'qa-platform-frontend', 'src', 'data');
    fs.mkdirSync(subDir, { recursive: true });
    // Build a ~2.1 MB JS file (previously silently skipped by 1.5 MB limit)
    const filler = 'export const pad = "' + 'a'.repeat(1000) + '";\n';
    const bigContent = filler.repeat(2100) + 'export const title = "# 企业微信配置";\n';
    fs.writeFileSync(path.join(subDir, 'mcpData.js'), bigContent);

    // Also test a minified single-line file where the match is past column 5000
    const minified = 'const x="' + 'b'.repeat(6000) + '";const y="企业微信配置";';
    fs.writeFileSync(path.join(subDir, 'bundle.min.js'), minified);

    const proj = state.getState().projects[0];
    const res = await fsEngine.searchInProject({
      project: proj,
      query: '企业微信配置',
      includePattern: './qa-platform-frontend',
    });
    expect(res.matches.length).toBe(2);
    expect(res.matches.some((m) => m.relPath.endsWith('mcpData.js'))).toBe(true);
    const minHit = res.matches.find((m) => m.relPath.endsWith('bundle.min.js'));
    expect(minHit).toBeTruthy();
    expect(minHit!.lineText).toContain('企业微信配置');
  });

  it('refuses to delete an allowed project root directory (#1)', () => {
    expect(() => fsEngine.deleteEntry(projectDir)).toThrow(/root|根目录/i);
    expect(fs.existsSync(projectDir)).toBe(true);
  });

  it('supports regex capture groups ($1, $2) in replaceInFiles (#11)', () => {
    const filePath = path.join(projectDir, 'src', 'capture.ts');
    fs.writeFileSync(filePath, 'const fn1 = foo(alpha, beta);\nconst fn2 = foo(one, two);\n');
    const res = fsEngine.replaceInFiles({
      filePaths: [filePath],
      query: 'foo\\((\\w+),\\s*(\\w+)\\)',
      replacement: 'bar($2, $1)',
      regex: true,
    });
    expect(res.totalReplacements).toBe(2);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(
      'const fn1 = bar(beta, alpha);\nconst fn2 = bar(two, one);\n',
    );
  });

  it('supports wholeWord matching for Chinese text and traverses symlinked directories (#12)', async () => {
    const externalDir = path.join(tmpDir, 'linked-lib');
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(path.join(externalDir, 'helper.ts'), 'export const note = "测试关键字";\n');
    const linkPath = path.join(projectDir, 'src', 'linked');
    fs.symlinkSync(externalDir, linkPath, 'dir');

    const proj = state.getState().projects[0];
    const zhRes = await fsEngine.searchInProject({
      project: proj,
      query: '清楚你想找什么样的伙伴',
      wholeWord: true,
    });
    expect(zhRes.matches.some((m) => m.relPath.endsWith('Button.vue'))).toBe(true);

    // Also verify listDirectory recognizes symlinked directory as isDir=true
    const srcNodes = fsEngine.listDirectory(path.join(projectDir, 'src'));
    expect(srcNodes.some((n) => n.name === 'linked' && n.isDir)).toBe(true);

    const linkRes = await fsEngine.searchInProject({
      project: proj,
      query: '测试关键字',
      wholeWord: true,
    });
    expect(linkRes.matches.some((m) => m.relPath.includes('helper.ts'))).toBe(true);
  });

  it('applies 3-tier large file strategy (2-10 MB largeFileMode, >10 MB & super-long line forceLoad)', () => {
    // 1. 2-10 MB file: directly readable with largeFileMode: true
    const midFile = path.join(projectDir, 'src', 'mid.txt');
    const midLine = 'a'.repeat(100) + '\n';
    fs.writeFileSync(midFile, midLine.repeat(22_000)); // ~2.22 MB
    const midRes = fsEngine.readFile(midFile, projectDir);
    expect(midRes.tooLarge).toBe(false);
    expect(midRes.largeFileMode).toBe(true);
    expect(midRes.content.length).toBeGreaterThan(2 * 1024 * 1024);

    // 2. >10 MB file: blocked by default, loadable with forceLoad: true
    const hugeFile = path.join(projectDir, 'src', 'huge.txt');
    fs.writeFileSync(hugeFile, midLine.repeat(105_000)); // ~10.6 MB
    const hugeBlocked = fsEngine.readFile(hugeFile, projectDir);
    expect(hugeBlocked.tooLarge).toBe(true);
    const hugeForced = fsEngine.readFile(hugeFile, projectDir, true);
    expect(hugeForced.tooLarge).toBe(false);
    expect(hugeForced.largeFileMode).toBe(true);
    expect(hugeForced.content.length).toBeGreaterThan(10 * 1024 * 1024);

    // 3. Super-long single line (>50,000 chars): blocked by default with superLongLine, loadable with forceLoad
    const longLineFile = path.join(projectDir, 'src', 'minified.js');
    fs.writeFileSync(longLineFile, 'const x="' + 'z'.repeat(60_000) + '";');
    const llBlocked = fsEngine.readFile(longLineFile, projectDir);
    expect(llBlocked.tooLarge).toBe(true);
    expect(llBlocked.superLongLine).toBe(true);
    const llForced = fsEngine.readFile(longLineFile, projectDir, true);
    expect(llForced.tooLarge).toBe(false);
    expect(llForced.largeFileMode).toBe(true);
    expect(llForced.superLongLine).toBe(true);
  });
});
