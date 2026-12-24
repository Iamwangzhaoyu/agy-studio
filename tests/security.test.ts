import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertWithinAllowedRoots } from '../packages/server/security';

describe('security path boundary', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-sec-'));
    workspaceDir = path.join(tmpRoot, 'workspace');
    outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'inside.txt'), 'ok');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('allows paths inside registered workspace roots', () => {
    const allowed = assertWithinAllowedRoots(path.join(workspaceDir, 'inside.txt'), [workspaceDir]);
    expect(allowed).toBe(fs.realpathSync(path.join(workspaceDir, 'inside.txt')));
  });

  it('allows non-existent new file path inside workspace root', () => {
    const target = path.join(workspaceDir, 'nested', 'new-file.ts');
    const resolved = assertWithinAllowedRoots(target, [workspaceDir]);
    expect(resolved.endsWith(path.join('nested', 'new-file.ts'))).toBe(true);
  });

  it('blocks parent traversal (..)', () => {
    const escaped = path.join(workspaceDir, '..', 'outside', 'secret.txt');
    expect(() => assertWithinAllowedRoots(escaped, [workspaceDir])).toThrow(/Access denied/);
  });

  it('blocks symlink escape outside workspace root', () => {
    const linkPath = path.join(workspaceDir, 'evil-link.txt');
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), linkPath);
    expect(() => assertWithinAllowedRoots(linkPath, [workspaceDir])).toThrow(/Access denied/);
  });

  it('rejects empty allowed roots list', () => {
    expect(() => assertWithinAllowedRoots(path.join(workspaceDir, 'inside.txt'), [])).toThrow(
      /No registered workspace roots/,
    );
  });
});
