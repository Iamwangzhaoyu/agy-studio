import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ExecGitOptions {
  cwd: string;
  args: string[];
  input?: string;
  maxBuffer?: number;
  timeoutMs?: number;
}

export interface ExecGitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Safely resolve real path while supporting non-existent targets (e.g., creating a new file)
 * by resolving the nearest existing ancestor directory.
 */
export function resolveSafeRealPath(targetPath: string): string {
  const normalized = path.resolve(targetPath);
  try {
    return fs.realpathSync(normalized);
  } catch {
    const parent = path.dirname(normalized);
    if (parent === normalized) return normalized;
    const realParent = resolveSafeRealPath(parent);
    return path.join(realParent, path.basename(normalized));
  }
}

/**
 * Verify targetPath stays strictly inside at least one allowed workspace root.
 * Defends against `..` traversal and symlink escape.
 */
export function assertWithinAllowedRoots(targetPath: string, allowedRoots: string[]): string {
  if (!targetPath || typeof targetPath !== 'string') {
    throw new Error('Invalid empty path');
  }
  if (allowedRoots.length === 0) {
    throw new Error('No registered workspace roots. Please add a project first.');
  }

  const realTarget = resolveSafeRealPath(targetPath);

  for (const root of allowedRoots) {
    if (!root) continue;
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(path.resolve(root));
    } catch {
      continue;
    }
    const rel = path.relative(realRoot, realTarget);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return realTarget;
    }
  }

  throw new Error(`Access denied: path "${targetPath}" is outside registered project roots.`);
}

/**
 * Check if a directory exists and is a directory (used when user explicitly adds a new project root).
 */
export function normalizeExistingDir(dirPath: string): string {
  const resolved = path.resolve(dirPath.trim());
  const real = fs.realpathSync(resolved);
  const stat = fs.statSync(real);
  if (!stat.isDirectory()) {
    throw new Error(`Path is not a directory: ${dirPath}`);
  }
  return real;
}

/**
 * Safe git execution strictly via execFile (never shell interpolation).
 */
export async function execGit(options: ExecGitOptions): Promise<ExecGitResult> {
  const {
    cwd,
    args,
    input,
    maxBuffer = 20 * 1024 * 1024,
    timeoutMs = 30000,
  } = options;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };

  if (input !== undefined) {
    const { spawn } = await import('node:child_process');
    return new Promise<ExecGitResult>((resolve, reject) => {
      const child = spawn('git', args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let totalSize = 0;
      let killed = false;

      const timer = setTimeout(() => {
        killed = true;
        child.kill('SIGTERM');
      }, timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => {
        totalSize += chunk.length;
        if (totalSize <= maxBuffer) outChunks.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (errChunks.reduce((acc, c) => acc + c.length, 0) <= maxBuffer) {
          errChunks.push(chunk);
        }
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({
          code: killed ? 124 : (code ?? 1),
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: killed ? 'Git command timed out' : Buffer.concat(errChunks).toString('utf8'),
        });
      });

      child.stdin.write(input, 'utf8');
      child.stdin.end();
    });
  }

  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      env,
      maxBuffer,
      timeout: timeoutMs,
      encoding: 'utf8',
    });
    return { code: 0, stdout, stderr };
  } catch (err: unknown) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : (e.message ?? 'Unknown git error'),
    };
  }
}

export async function execSafeBinary(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs = 15000,
  input?: string,
): Promise<ExecGitResult> {
  if (input !== undefined) {
    const { spawn } = await import('node:child_process');
    return new Promise<ExecGitResult>((resolve) => {
      const child = spawn(cmd, args, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let totalSize = 0;
      let killed = false;
      const maxBuffer = 10 * 1024 * 1024;

      const timer = setTimeout(() => {
        killed = true;
        child.kill('SIGTERM');
      }, timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => {
        totalSize += chunk.length;
        if (totalSize <= maxBuffer) outChunks.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (errChunks.reduce((acc, c) => acc + c.length, 0) <= maxBuffer) {
          errChunks.push(chunk);
        }
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ code: 1, stdout: '', stderr: err.message });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({
          code: killed ? 124 : (code ?? 1),
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: killed ? 'Command timed out' : Buffer.concat(errChunks).toString('utf8'),
        });
      });

      child.stdin.write(input, 'utf8');
      child.stdin.end();
    });
  }

  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      timeout: timeoutMs,
      encoding: 'utf8',
    });
    return { code: 0, stdout, stderr };
  } catch (err: unknown) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : (e.message ?? 'Command failed'),
    };
  }
}
