import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  groupAiFilesByProject,
  buildAiFileTree,
  collectAiTreeDirIds,
  type AggregatedAiFile,
} from '../packages/web/src/utils/aiActivityTree.js';
import {
  isUniversalBinaryExt,
  uint8ArrayToDataUrl,
} from '../packages/web/src/utils/universalFilePreview.js';
import { FsEngine } from '../packages/server/fs-engine.js';
import type { ProjectSnapshot, RepoInfo } from '../packages/shared/types.js';

const ROOT = resolve(import.meta.dirname, '..');

function makeAggFile(
  absPath: string,
  ts: number,
  overrides: Partial<AggregatedAiFile> = {},
): AggregatedAiFile {
  const fileName = absPath.split('/').pop() || absPath;
  return {
    item: {
      absPath,
      action: 'edit',
      ts,
    },
    fileName,
    relDir: '',
    badgeType: 'edit',
    badgeLabel: 'M',
    gitState: 'uncommitted',
    reviewed: false,
    inCurrentProject: true,
    ...overrides,
  };
}

function makeRepoInfo(name: string, path: string, color: string): RepoInfo {
  return {
    id: `repo:${name}`,
    name,
    path,
    rootPath: path,
    relFromRoot: '.',
    color,
    branch: 'main',
    upstream: null,
    ahead: 0,
    behind: 0,
    detached: false,
    mergeState: 'none',
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictCount: 0,
    isWorktree: false,
    isSubmodule: false,
  };
}

function makeSnapshot(): ProjectSnapshot {
  return {
    project: {
      id: 'proj-1',
      name: 'workspace',
      roots: ['/Users/dev/agy-studio', '/Users/dev/freefall-zh'],
      createdAt: 1000,
      lastActiveAt: 1000,
    },
    repos: [
      {
        repo: makeRepoInfo('agy-studio', '/Users/dev/agy-studio', '#3b82f6'),
        staged: [],
        changes: [],
        conflicts: [],
      },
      {
        repo: makeRepoInfo('freefall-zh', '/Users/dev/freefall-zh', '#10b981'),
        staged: [],
        changes: [],
        conflicts: [],
      },
    ],
    nonGitRoots: [],
    rev: 'rev-1',
    timestamp: Date.now(),
  };
}

describe('v5.0.1: AI Activity Multi-Project Grouping & Compact Tree', () => {
  const snapshot = makeSnapshot();

  it('groups AI files by matched Git repo and puts unmatched files under external group', () => {
    const items: AggregatedAiFile[] = [
      makeAggFile('/Users/dev/agy-studio/packages/web/src/App.tsx', 1000),
      makeAggFile('/Users/dev/freefall-zh/src/core/agent.py', 3000),
      makeAggFile('/Users/dev/agy-studio/packages/server/fs-engine.ts', 2000),
      makeAggFile('/tmp/scratch/notes.md', 500, { inCurrentProject: false, gitState: 'non-git' }),
    ];

    const groups = groupAiFilesByProject(items, snapshot);
    expect(groups.length).toBe(3);

    // Most recent activity group first (freefall-zh has ts=3000)
    expect(groups[0].name).toBe('freefall-zh');
    expect(groups[0].files.length).toBe(1);
    expect(groups[0].isExternal).toBe(false);

    // agy-studio second (ts=2000)
    expect(groups[1].name).toBe('agy-studio');
    expect(groups[1].files.length).toBe(2);
    expect(groups[1].color).toBe('#3b82f6');

    // External group always last
    expect(groups[2].isExternal).toBe(true);
    expect(groups[2].files.length).toBe(1);
  });

  it('compacts single-child directory chains in buildAiFileTree', () => {
    const items: AggregatedAiFile[] = [
      makeAggFile('/Users/dev/agy-studio/packages/web/src/components/AiActivityPanel.tsx', 2000),
      makeAggFile('/Users/dev/agy-studio/packages/web/src/components/SearchPanel.tsx', 1500),
      makeAggFile('/Users/dev/agy-studio/README.md', 1000),
    ];
    const groups = groupAiFilesByProject(items, snapshot);
    const agyGroup = groups.find((g) => g.name === 'agy-studio')!;
    const tree = buildAiFileTree(agyGroup.files, agyGroup.id);

    // Directories first, then files
    expect(tree[0].isDir).toBe(true);
    expect(tree[0].name).toBe('packages/web/src/components');
    expect(tree[0].children?.length).toBe(2);
    expect(tree[1].isDir).toBe(false);
    expect(tree[1].name).toBe('README.md');

    const dirIds = collectAiTreeDirIds(tree);
    expect(dirIds.length).toBe(1);
  });
});

describe('v5.0.1: Filename-First Priority Layout Across Panels', () => {
  it('defines atomic .file-label-pair, .file-label-name, and .file-label-path in styles.css', () => {
    const css = readFileSync(join(ROOT, 'packages/web/src/styles.css'), 'utf8');
    expect(css).toContain('.file-label-pair');
    expect(css).toContain('.file-label-name');
    expect(css).toContain('.file-label-path');
    expect(css).toMatch(/\.file-label-name\s*\{[^}]*flex:\s*0\s+1\s+auto/);
    expect(css).toMatch(/\.file-label-path\s*\{[^}]*flex:\s*1\s+999\s+0px/);
  });

  it('uses .file-label-name and .file-label-path across all target panels', () => {
    const targets = [
      'packages/web/src/components/AiActivityPanel.tsx',
      'packages/web/src/components/SourceControl.tsx',
      'packages/web/src/components/SearchPanel.tsx',
      'packages/web/src/components/QuickOpen.tsx',
      'packages/web/src/components/ContextCartDrawer.tsx',
      'packages/web/src/components/MultiBufferDiff.tsx',
      'packages/web/src/components/BottomPanelTabs.tsx',
    ];
    for (const rel of targets) {
      const src = readFileSync(join(ROOT, rel), 'utf8');
      expect(src, `${rel} should use file-label-name`).toContain('file-label-name');
      expect(src, `${rel} should use file-label-path`).toContain('file-label-path');
    }
  });
});

describe('v5.0.1: Image Preview CSP-Safe Data URL & Server MIME Fix', () => {
  let tmpDir: string;
  let pngPath: string;
  let bmpPath: string;
  let fsEngine: FsEngine;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'agy-v501-img-'));
    fsEngine = new FsEngine({
      getAllAllowedRoots: () => [tmpDir],
      getDraft: () => null,
    } as never);
    // Minimal 1x1 transparent PNG bytes
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    pngPath = join(tmpDir, 'pixel.png');
    bmpPath = join(tmpDir, 'pixel.bmp');
    writeFileSync(pngPath, pngBytes);
    writeFileSync(bmpPath, Buffer.from([0x42, 0x4d, 0x1e, 0x00, 0x00, 0x00]));
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does not route raster images away from CodeEditor via isUniversalBinaryExt', () => {
    expect(isUniversalBinaryExt('photo.png')).toBe(false);
    expect(isUniversalBinaryExt('banner.jpg')).toBe(false);
    expect(isUniversalBinaryExt('hero.webp')).toBe(false);
    expect(isUniversalBinaryExt('anim.gif')).toBe(false);
    expect(isUniversalBinaryExt('icon.bmp')).toBe(false);
    expect(isUniversalBinaryExt('shot.avif')).toBe(false);
    // Non-image binary formats still route to UniversalPreview
    expect(isUniversalBinaryExt('doc.pdf')).toBe(true);
    expect(isUniversalBinaryExt('sheet.xlsx')).toBe(true);
  });

  it('encodes Uint8Array to a valid data: URL without blob: scheme', () => {
    const dataUrl = uint8ArrayToDataUrl(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), 'image/png');
    expect(dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(dataUrl.startsWith('blob:')).toBe(false);
  });

  it('FsEngine.readFile returns base64 imageDataUrl for .png and .bmp', () => {
    const pngRes = fsEngine.readFile(pngPath);
    expect(pngRes.isImage).toBe(true);
    expect(pngRes.imageDataUrl?.startsWith('data:image/png;base64,')).toBe(true);

    const bmpRes = fsEngine.readFile(bmpPath);
    expect(bmpRes.isImage).toBe(true);
    expect(bmpRes.imageDataUrl?.startsWith('data:image/bmp;base64,')).toBe(true);
  });

  it('UniversalPreview avoids blob: URLs for image/svg rendering', () => {
    const src = readFileSync(join(ROOT, 'packages/web/src/components/UniversalPreview.tsx'), 'utf8');
    expect(src).toContain('uint8ArrayToDataUrl');
    expect(src).toContain('objectFit');
    expect(src).toContain('onError');
  });
});

describe('v5.0.1: Preview Tab Consistency Across Entrypoints', () => {
  it('wires single-click preview and double-click permanent across Search, SourceControl, AiActivity, Problems', () => {
    const searchSrc = readFileSync(join(ROOT, 'packages/web/src/components/SearchPanel.tsx'), 'utf8');
    const scSrc = readFileSync(join(ROOT, 'packages/web/src/components/SourceControl.tsx'), 'utf8');
    const aiSrc = readFileSync(join(ROOT, 'packages/web/src/components/AiActivityPanel.tsx'), 'utf8');
    const probSrc = readFileSync(join(ROOT, 'packages/web/src/components/BottomPanelTabs.tsx'), 'utf8');
    const appSrc = readFileSync(join(ROOT, 'packages/web/src/App.tsx'), 'utf8');

    expect(searchSrc).toContain('onDblClick={() => emitOpenMatch(m, false)}');
    expect(scSrc).toContain('{ preview: true }');
    expect(scSrc).toContain('{ preview: false }');
    expect(aiSrc).toContain('onDblClick');
    expect(probSrc).toContain('{ preview: true }');
    expect(probSrc).toContain('{ preview: false }');
    // Pinning and splitting promote preview tabs to permanent
    expect(appSrc).toContain('preview: !x.pinned ? false : x.preview');
    expect(appSrc).toContain('{ ...tab, preview: false }');
  });
});
