import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SETTINGS,
  type ActiveFocusContext,
  type DraftEntry,
  type EditorFeatureSettings,
  type PersistedState,
  type ProjectTabConfig,
  type WorkspaceUiPrefs,
} from '@shared/types';
import { normalizeExistingDir } from './security';

export class StateStore {
  private readonly dataDir: string;
  private readonly statePath: string;
  private readonly draftsDir: string;
  private state: PersistedState;
  private lastLoadedMtimeMs = 0;

  constructor(dataDir?: string) {
    this.dataDir = dataDir || path.join(os.homedir(), '.gemini', 'agy-studio-data');
    this.statePath = path.join(this.dataDir, 'state.json');
    this.draftsDir = path.join(this.dataDir, 'drafts');
    fs.mkdirSync(this.draftsDir, { recursive: true });
    this.state = this.loadFromDisk();
  }

  private syncFromDiskIfChanged(): void {
    try {
      const st = fs.statSync(this.statePath);
      if (st.mtimeMs > this.lastLoadedMtimeMs) {
        this.state = this.loadFromDisk();
      }
    } catch {
      // File may not exist yet; ignore
    }
  }

  private loadFromDisk(): PersistedState {
    try {
      if (fs.existsSync(this.statePath)) {
        const st = fs.statSync(this.statePath);
        const raw = fs.readFileSync(this.statePath, 'utf8');
        this.lastLoadedMtimeMs = st.mtimeMs;
        const parsed = JSON.parse(raw) as Partial<PersistedState>;
        const projects = Array.isArray(parsed.projects)
          ? parsed.projects.filter(
              (p): p is ProjectTabConfig =>
                Boolean(p && typeof p.id === 'string' && Array.isArray(p.roots) && p.roots.length > 0),
            )
          : [];
        const recentProjects = Array.isArray(parsed.recentProjects)
          ? parsed.recentProjects
              .filter((r) => Boolean(r && typeof r.name === 'string' && Array.isArray(r.roots) && r.roots.length > 0))
              .slice(0, 10)
          : [];
        const projectSessions =
          parsed.projectSessions && typeof parsed.projectSessions === 'object'
            ? parsed.projectSessions
            : {};
        const protectedPaths = Array.isArray(parsed.protectedPaths)
          ? [...new Set(parsed.protectedPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0))]
          : [];
        const uiPrefs: WorkspaceUiPrefs =
          parsed.uiPrefs && typeof parsed.uiPrefs === 'object' ? parsed.uiPrefs : {};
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
          recentProjects,
          projectSessions,
          protectedPaths,
          uiPrefs,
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
      recentProjects: [],
      projectSessions: {},
      protectedPaths: [],
      uiPrefs: {},
    };
  }

  private persist(): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmpPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.statePath);
    try {
      this.lastLoadedMtimeMs = fs.statSync(this.statePath).mtimeMs;
    } catch {
      // ignore
    }
  }

  getState(): PersistedState {
    this.syncFromDiskIfChanged();
    return structuredClone(this.state);
  }

  getAllAllowedRoots(): string[] {
    this.syncFromDiskIfChanged();
    const roots = new Set<string>();
    for (const p of this.state.projects) {
      for (const r of p.roots) {
        roots.add(r);
      }
    }
    return [...roots];
  }

  getProject(projectId: string): ProjectTabConfig | undefined {
    this.syncFromDiskIfChanged();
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
    if (Array.isArray(this.state.recentProjects)) {
      this.state.recentProjects = this.state.recentProjects.filter((r) => !r.roots.includes(realDir));
    }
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
    const [removed] = this.state.projects.splice(idx, 1);
    if (removed && removed.roots.length > 0) {
      const prev = this.state.recentProjects ?? [];
      const primaryRoot = removed.roots[0];
      const filtered = prev.filter((r) => r.roots[0] !== primaryRoot);
      this.state.recentProjects = [
        { name: removed.name, roots: [...removed.roots], closedAt: Date.now() },
        ...filtered,
      ].slice(0, 10);
    }
    if (this.state.projectSessions && projectId in this.state.projectSessions) {
      delete this.state.projectSessions[projectId];
    }
    if (this.state.activeProjectId === projectId) {
      this.state.activeProjectId = this.state.projects[Math.max(0, idx - 1)]?.id ?? null;
    }
    this.persist();
    return this.getState();
  }

  reorderProjects(projectIds: string[]): PersistedState {
    const byId = new Map(this.state.projects.map((p) => [p.id, p]));
    const next: ProjectTabConfig[] = [];
    const seen = new Set<string>();
    for (const id of projectIds) {
      const proj = byId.get(id);
      if (proj && !seen.has(id)) {
        seen.add(id);
        next.push(proj);
      }
    }
    for (const proj of this.state.projects) {
      if (!seen.has(proj.id)) next.push(proj);
    }
    this.state.projects = next;
    this.persist();
    return this.getState();
  }

  saveProjectSession(
    projectId: string,
    openTabs: string[],
    activeTabPath: string | null,
    expandedDirs?: string[],
  ): PersistedState {
    if (!this.state.projects.some((p) => p.id === projectId)) return this.getState();
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const p of openTabs) {
      if (typeof p === 'string' && p.trim() && !seen.has(p)) {
        seen.add(p);
        deduped.push(p);
        if (deduped.length >= 15) break;
      }
    }
    const prevSession = this.state.projectSessions?.[projectId];
    let nextExpanded = prevSession?.expandedDirs;
    if (Array.isArray(expandedDirs)) {
      const expSeen = new Set<string>();
      nextExpanded = [];
      for (const d of expandedDirs) {
        if (typeof d === 'string' && d.trim() && !expSeen.has(d)) {
          expSeen.add(d);
          nextExpanded.push(d);
          if (nextExpanded.length >= 50) break;
        }
      }
    }
    this.state.projectSessions = {
      ...(this.state.projectSessions ?? {}),
      [projectId]: {
        openTabs: deduped,
        activeTabPath: activeTabPath || null,
        ...(nextExpanded ? { expandedDirs: nextExpanded } : {}),
      },
    };
    this.persist();
    return this.getState();
  }

  updateSettings(patch: Partial<EditorFeatureSettings>): PersistedState {
    this.syncFromDiskIfChanged();
    this.state.settings = {
      ...this.state.settings,
      ...patch,
    };
    this.persist();
    return this.getState();
  }

  updateUiPrefs(patch: Partial<WorkspaceUiPrefs>): PersistedState {
    this.syncFromDiskIfChanged();
    this.state.uiPrefs = {
      ...(this.state.uiPrefs ?? {}),
      ...patch,
    };
    this.persist();
    return this.getState();
  }

  resetSettings(): PersistedState {
    this.state.settings = { ...DEFAULT_SETTINGS };
    this.persist();
    return this.getState();
  }

  // --- Scope Lock (Protected Paths against unintended AI edits) ---

  getProtectedPaths(): string[] {
    this.syncFromDiskIfChanged();
    return [...(this.state.protectedPaths ?? [])];
  }

  toggleProtectedPath(absPath: string): { protectedPaths: string[]; isProtected: boolean } {
    this.syncFromDiskIfChanged();
    const norm = path.resolve(absPath);
    const cur = new Set(this.state.protectedPaths ?? []);
    let isProtected: boolean;
    if (cur.has(norm)) {
      cur.delete(norm);
      isProtected = false;
    } else {
      cur.add(norm);
      isProtected = true;
    }
    this.state.protectedPaths = [...cur];
    this.persist();
    return { protectedPaths: [...cur], isProtected };
  }

  isPathProtected(absPath: string): boolean {
    const protectedList = this.getProtectedPaths();
    if (protectedList.length === 0) return false;
    let target: string;
    try {
      target = fs.realpathSync(absPath);
    } catch {
      target = path.resolve(absPath);
    }
    for (const raw of protectedList) {
      let locked: string;
      try {
        locked = fs.realpathSync(raw);
      } catch {
        locked = path.resolve(raw);
      }
      if (target === locked || target.startsWith(locked + path.sep)) {
        return true;
      }
    }
    return false;
  }

  // --- Cross-Process Active Focus Sync (Sidecar <-> MCP Agent) ---

  private get focusFilePath(): string {
    return path.join(this.dataDir, 'active-focus.json');
  }

  saveActiveFocus(focus: ActiveFocusContext): ActiveFocusContext {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const payload: ActiveFocusContext = {
      ...focus,
      protectedPaths: focus.protectedPaths ?? this.getProtectedPaths(),
      updatedAt: focus.updatedAt || Date.now(),
    };
    const tmp = `${this.focusFilePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, this.focusFilePath);
    return payload;
  }

  readActiveFocus(): ActiveFocusContext | null {
    try {
      if (!fs.existsSync(this.focusFilePath)) return null;
      const raw = fs.readFileSync(this.focusFilePath, 'utf8');
      const parsed = JSON.parse(raw) as ActiveFocusContext;
      if (parsed && typeof parsed === 'object') {
        return {
          ...parsed,
          protectedPaths: this.getProtectedPaths(),
        };
      }
    } catch {
      // ignore corrupt focus file
    }
    return null;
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
