import fs from 'node:fs';
import path from 'node:path';

const IGNORED_SEGMENT_NAMES = new Set([
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  '.cache',
]);

export const MAX_RECENT_CHANGES = 30;
export const MAX_PENDING_PATHS = 200;
export const DEBOUNCE_MS = 250;
export const MAX_WAIT_MS = 1000;

export function shouldIgnoreWatchPath(relPath: string): boolean {
  if (!relPath) return false;
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!normalized) return false;
  const parts = normalized.split('/');
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (IGNORED_SEGMENT_NAMES.has(seg)) return true;
    if (seg === '.git' && i + 1 < parts.length) {
      const next = parts[i + 1];
      if (next === 'objects' || next === 'logs') return true;
    }
  }
  return false;
}

interface ProjectWatchState {
  rootsKey: string;
  roots: string[];
  watchers: fs.FSWatcher[];
  rev: number;
  recentChanges: string[];
  pendingPaths: Set<string>;
  timer: NodeJS.Timeout | null;
  maxWaitTimer: NodeJS.Timeout | null;
  degraded: boolean;
  recursiveSupported: boolean;
}

export class FsWatcher {
  private readonly projects = new Map<string, ProjectWatchState>();
  private readonly onProjectChanged?: (projectId: string, rev: number, paths: string[]) => void;
  private readonly listeners = new Set<(projectId: string, rev: number, paths: string[]) => void>();
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private disposed = false;

  constructor(options?: {
    onProjectChanged?: (projectId: string, rev: number, paths: string[]) => void;
    debounceMs?: number;
    maxWaitMs?: number;
  }) {
    this.onProjectChanged = options?.onProjectChanged;
    this.debounceMs = options?.debounceMs ?? DEBOUNCE_MS;
    this.maxWaitMs = options?.maxWaitMs ?? MAX_WAIT_MS;
  }

  addChangeListener(cb: (projectId: string, rev: number, paths: string[]) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private flushProject(projectId: string, state: ProjectWatchState): void {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.maxWaitTimer) {
      clearTimeout(state.maxWaitTimer);
      state.maxWaitTimer = null;
    }
    if (this.disposed || !this.projects.has(projectId)) return;
    const batch = [...state.pendingPaths];
    state.pendingPaths.clear();
    if (batch.length === 0) return;
    state.rev += 1;
    for (const p of batch) {
      const idx = state.recentChanges.indexOf(p);
      if (idx !== -1) state.recentChanges.splice(idx, 1);
      state.recentChanges.unshift(p);
    }
    if (state.recentChanges.length > MAX_RECENT_CHANGES) {
      state.recentChanges.length = MAX_RECENT_CHANGES;
    }
    this.onProjectChanged?.(projectId, state.rev, batch);
    for (const listener of this.listeners) {
      try {
        listener(projectId, state.rev, batch);
      } catch {
        // ignore listener errors
      }
    }
  }

  /**
   * Internal/test helper to feed a change path through the debounce + max-wait + cap pipeline.
   */
  recordEvent(projectId: string, relPath: string): void {
    if (this.disposed || !projectId) return;
    if (shouldIgnoreWatchPath(relPath)) return;
    const state = this.projects.get(projectId);
    if (!state) return;
    if (state.pendingPaths.size < MAX_PENDING_PATHS) {
      state.pendingPaths.add(relPath);
    }
    if (state.pendingPaths.size >= MAX_PENDING_PATHS) {
      this.flushProject(projectId, state);
      return;
    }
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      this.flushProject(projectId, state);
    }, this.debounceMs);
    if (typeof state.timer.unref === 'function') {
      state.timer.unref();
    }
    if (!state.maxWaitTimer) {
      state.maxWaitTimer = setTimeout(() => {
        this.flushProject(projectId, state);
      }, this.maxWaitMs);
      if (typeof state.maxWaitTimer.unref === 'function') {
        state.maxWaitTimer.unref();
      }
    }
  }

  watchProject(projectId: string, roots: string[]): void {
    if (this.disposed || !projectId) return;
    const validRoots = [...new Set(roots.filter((r) => {
      try {
        return Boolean(r && fs.existsSync(r) && fs.statSync(r).isDirectory());
      } catch {
        return false;
      }
    }))].sort();

    const rootsKey = validRoots.join('|');
    const existing = this.projects.get(projectId);
    if (existing && existing.rootsKey === rootsKey) {
      return;
    }
    if (existing) {
      this.unwatchProject(projectId);
    }
    if (validRoots.length === 0) return;

    const useRecursive = process.platform === 'darwin' || process.platform === 'win32';

    const state: ProjectWatchState = {
      rootsKey,
      roots: validRoots,
      watchers: [],
      rev: 0,
      recentChanges: [],
      pendingPaths: new Set<string>(),
      timer: null,
      maxWaitTimer: null,
      degraded: false,
      recursiveSupported: useRecursive,
    };

    const removeWatcher = (w: fs.FSWatcher) => {
      const idx = state.watchers.indexOf(w);
      if (idx !== -1) state.watchers.splice(idx, 1);
      try {
        w.close();
      } catch {
        // ignore
      }
    };

    const attachWatcher = (targetPath: string, baseDir: string, recursive: boolean) => {
      try {
        const w = fs.watch(
          targetPath,
          { recursive, persistent: false },
          (_eventType, filename) => {
            const name = filename ? String(filename) : '';
            const relFromBase = name
              ? path.relative(baseDir, path.resolve(targetPath, name)).replace(/\\/g, '/')
              : path.relative(baseDir, targetPath).replace(/\\/g, '/');
            this.recordEvent(projectId, relFromBase || path.basename(targetPath));
          },
        );
        w.on('error', () => {
          state.degraded = true;
          removeWatcher(w);
        });
        state.watchers.push(w);
      } catch {
        state.degraded = true;
      }
    };

    this.projects.set(projectId, state);

    for (const root of validRoots) {
      if (useRecursive) {
        attachWatcher(root, root, true);
      } else {
        // Linux fallback: watch root, 1-level subdirectories, plus .git/HEAD & .git/index
        attachWatcher(root, root, false);
        try {
          const entries = fs.readdirSync(root, { withFileTypes: true });
          for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            if (IGNORED_SEGMENT_NAMES.has(entry.name)) continue;
            const sub = path.join(root, entry.name);
            if (entry.name === '.git') {
              const gitHead = path.join(sub, 'HEAD');
              const gitIndex = path.join(sub, 'index');
              if (fs.existsSync(gitHead)) attachWatcher(gitHead, root, false);
              if (fs.existsSync(gitIndex)) attachWatcher(gitIndex, root, false);
              continue;
            }
            attachWatcher(sub, root, false);
          }
        } catch {
          state.degraded = true;
        }
      }
    }
  }

  hasHealthyWatchers(projectId: string): boolean {
    const state = this.projects.get(projectId);
    return Boolean(state && !state.degraded && state.recursiveSupported && state.watchers.length > 0);
  }

  getRev(projectId: string): number {
    return this.projects.get(projectId)?.rev ?? 0;
  }

  getRecentChanges(projectId: string): string[] {
    return [...(this.projects.get(projectId)?.recentChanges ?? [])];
  }

  getActiveWatcherCount(): number {
    let total = 0;
    for (const state of this.projects.values()) {
      total += state.watchers.length;
    }
    return total;
  }

  unwatchProject(projectId: string): void {
    const state = this.projects.get(projectId);
    if (!state) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.maxWaitTimer) {
      clearTimeout(state.maxWaitTimer);
      state.maxWaitTimer = null;
    }
    state.pendingPaths.clear();
    for (const w of state.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    state.watchers.length = 0;
    this.projects.delete(projectId);
  }

  disposeAll(): void {
    this.disposed = true;
    this.listeners.clear();
    for (const projectId of [...this.projects.keys()]) {
      this.unwatchProject(projectId);
    }
  }
}
