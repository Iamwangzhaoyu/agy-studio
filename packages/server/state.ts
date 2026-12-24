import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SETTINGS,
  type DraftEntry,
  type EditorFeatureSettings,
  type PersistedState,
  type ProjectTabConfig,
} from '@shared/types';
import { normalizeExistingDir } from './security';

export class StateStore {
  private readonly dataDir: string;
  private readonly statePath: string;
  private readonly draftsDir: string;
  private state: PersistedState;

  constructor(dataDir?: string) {
    this.dataDir = dataDir || path.join(os.homedir(), '.gemini', 'agy-studio-data');
    this.statePath = path.join(this.dataDir, 'state.json');
    this.draftsDir = path.join(this.dataDir, 'drafts');
    fs.mkdirSync(this.draftsDir, { recursive: true });
    this.state = this.loadFromDisk();
  }

  private loadFromDisk(): PersistedState {
    try {
      if (fs.existsSync(this.statePath)) {
        const raw = fs.readFileSync(this.statePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedState>;
        const projects = Array.isArray(parsed.projects)
          ? parsed.projects.filter(
              (p): p is ProjectTabConfig =>
                Boolean(p && typeof p.id === 'string' && Array.isArray(p.roots) && p.roots.length > 0),
            )
          : [];
        return {
          version: 1,
          projects,
          activeProjectId:
            typeof parsed.activeProjectId === 'string' &&
            projects.some((p) => p.id === parsed.activeProjectId)
              ? parsed.activeProjectId
              : (projects[0]?.id ?? null),
          settings: {
            ...DEFAULT_SETTINGS,
            ...(parsed.settings ?? {}),
          },
        };
      }
    } catch {
      // Corrupt state file falls back cleanly
    }

    return {
      version: 1,
      projects: [],
      activeProjectId: null,
      settings: { ...DEFAULT_SETTINGS },
    };
  }

  private persist(): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmpPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.statePath);
  }

  getState(): PersistedState {
    return structuredClone(this.state);
  }

  getAllAllowedRoots(): string[] {
    const roots = new Set<string>();
    for (const p of this.state.projects) {
      for (const r of p.roots) {
        roots.add(r);
      }
    }
    return [...roots];
  }

  getProject(projectId: string): ProjectTabConfig | undefined {
    return this.state.projects.find((p) => p.id === projectId);
  }

  addOrActivateProject(dirPath: string, customName?: string): { project: ProjectTabConfig; state: PersistedState } {
    const realDir = normalizeExistingDir(dirPath);
    const existing = this.state.projects.find((p) => p.roots.includes(realDir));
    if (existing) {
      existing.lastActiveAt = Date.now();
      this.state.activeProjectId = existing.id;
      this.persist();
      return { project: structuredClone(existing), state: this.getState() };
    }

    const now = Date.now();
    const project: ProjectTabConfig = {
      id: `proj_${crypto.randomBytes(5).toString('hex')}`,
      name: customName?.trim() || path.basename(realDir) || realDir,
      roots: [realDir],
      createdAt: now,
      lastActiveAt: now,
    };

    this.state.projects.push(project);
    this.state.activeProjectId = project.id;
    this.persist();
    return { project: structuredClone(project), state: this.getState() };
  }

  appendRootToProject(projectId: string, dirPath: string): PersistedState {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    const realDir = normalizeExistingDir(dirPath);
    if (!project.roots.includes(realDir)) {
      project.roots.push(realDir);
      project.lastActiveAt = Date.now();
      this.persist();
    }
    return this.getState();
  }

  removeRootFromProject(projectId: string, dirPath: string): PersistedState {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    const norm = (p: string) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    const target = norm(dirPath);
    project.roots = project.roots.filter((r) => r !== dirPath && norm(r) !== target);
    if (project.roots.length === 0) {
      return this.removeProject(projectId);
    }
    this.persist();
    return this.getState();
  }

  renameProject(projectId: string, newName: string): PersistedState {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    const trimmed = newName.trim();
    if (!trimmed) throw new Error('Project name cannot be empty');
    project.name = trimmed;
    this.persist();
    return this.getState();
  }

  setActiveProject(projectId: string): PersistedState {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    project.lastActiveAt = Date.now();
    this.state.activeProjectId = project.id;
    this.persist();
    return this.getState();
  }

  removeProject(projectId: string): PersistedState {
    const idx = this.state.projects.findIndex((p) => p.id === projectId);
    if (idx === -1) return this.getState();
    this.state.projects.splice(idx, 1);
    if (this.state.activeProjectId === projectId) {
      this.state.activeProjectId = this.state.projects[Math.max(0, idx - 1)]?.id ?? null;
    }
    this.persist();
    return this.getState();
  }

  updateSettings(patch: Partial<EditorFeatureSettings>): PersistedState {
    this.state.settings = {
      ...this.state.settings,
      ...patch,
    };
    this.persist();
    return this.getState();
  }

  // --- Shadow Drafts (800ms auto-save to survive unexpected iframe unload) ---

  private draftKeyPath(absPath: string): string {
    const hash = crypto.createHash('sha256').update(absPath).digest('hex').slice(0, 32);
    return path.join(this.draftsDir, `${hash}.json`);
  }

  saveDraft(absPath: string, content: string, baseSha256: string): DraftEntry {
    fs.mkdirSync(this.draftsDir, { recursive: true });
    const entry: DraftEntry = {
      absPath,
      content,
      baseSha256,
      updatedAt: Date.now(),
    };
    const file = this.draftKeyPath(absPath);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(entry), 'utf8');
    fs.renameSync(tmp, file);
    return entry;
  }

  getDraft(absPath: string): DraftEntry | null {
    const file = this.draftKeyPath(absPath);
    if (!fs.existsSync(file)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as DraftEntry;
      if (parsed && parsed.absPath === absPath && typeof parsed.content === 'string') {
        return parsed;
      }
    } catch {
      // ignore corrupted draft
    }
    return null;
  }

  clearDraft(absPath: string): void {
    const file = this.draftKeyPath(absPath);
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }

  clearDraftsUnder(targetPath: string): void {
    if (!fs.existsSync(this.draftsDir)) return;
    const prefix = targetPath.endsWith(path.sep) ? targetPath : targetPath + path.sep;
    for (const name of fs.readdirSync(this.draftsDir)) {
      if (!name.endsWith('.json')) continue;
      const full = path.join(this.draftsDir, name);
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as DraftEntry;
        if (parsed?.absPath && (parsed.absPath === targetPath || parsed.absPath.startsWith(prefix))) {
          fs.unlinkSync(full);
        }
      } catch {
        // ignore
      }
    }
  }

  moveDrafts(oldPath: string, newPath: string): void {
    if (!fs.existsSync(this.draftsDir) || oldPath === newPath) return;
    const prefix = oldPath.endsWith(path.sep) ? oldPath : oldPath + path.sep;
    for (const name of fs.readdirSync(this.draftsDir)) {
      if (!name.endsWith('.json')) continue;
      const full = path.join(this.draftsDir, name);
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as DraftEntry;
        if (!parsed?.absPath) continue;
        let nextAbs: string | null = null;
        if (parsed.absPath === oldPath) {
          nextAbs = newPath;
        } else if (parsed.absPath.startsWith(prefix)) {
          nextAbs = path.join(newPath, parsed.absPath.slice(prefix.length));
        }
        if (nextAbs) {
          this.saveDraft(nextAbs, parsed.content, parsed.baseSha256);
          if (this.draftKeyPath(nextAbs) !== full && fs.existsSync(full)) {
            fs.unlinkSync(full);
          }
        }
      } catch {
        // ignore
      }
    }
  }

  listDrafts(): Array<{ absPath: string; updatedAt: number }> {
    if (!fs.existsSync(this.draftsDir)) return [];
    const results: Array<{ absPath: string; updatedAt: number }> = [];
    for (const name of fs.readdirSync(this.draftsDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.draftsDir, name), 'utf8')) as DraftEntry;
        if (parsed?.absPath) {
          results.push({ absPath: parsed.absPath, updatedAt: parsed.updatedAt });
        }
      } catch {
        // ignore
      }
    }
    return results;
  }
}
