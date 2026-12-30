/**
 * Lightweight in-memory store for Inline Code Review Comments (⌘⇧M).
 *
 * Keeps editor-side review annotations synchronized with Antigravity's native
 * Artifact Comments bar (via `window.sidecar.ui.addArtifactComment` /
 * `replaceArtifactComment` / `removeArtifactComment` / `onArtifactCommentRemoved`).
 */

export interface InlineReviewComment {
  id: string;
  absPath: string;
  relPath?: string;
  startLine: number;
  endLine: number;
  codeSnippet: string;
  text: string;
  createdAt: number;
}

type Listener = () => void;

const commentsById = new Map<string, InlineReviewComment>();
const listeners = new Set<Listener>();

function emit(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // ignore subscriber errors
    }
  }
}

function normalizePath(absPath: string): string {
  return String(absPath || '').replace(/\\/g, '/');
}

export function createInlineCommentId(): string {
  return `agy-ic-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export const inlineCommentsStore = {
  add(comment: InlineReviewComment): InlineReviewComment {
    const normalized: InlineReviewComment = {
      ...comment,
      id: comment.id || createInlineCommentId(),
      startLine: Math.max(1, Math.floor(comment.startLine)),
      endLine: Math.max(1, Math.floor(Math.max(comment.startLine, comment.endLine))),
      createdAt: comment.createdAt || Date.now(),
    };
    commentsById.set(normalized.id, normalized);
    emit();
    return normalized;
  },

  update(id: string, patch: Partial<Pick<InlineReviewComment, 'text' | 'startLine' | 'endLine' | 'codeSnippet'>>): InlineReviewComment | null {
    const existing = commentsById.get(id);
    if (!existing) return null;
    const nextStart = patch.startLine !== undefined ? Math.max(1, Math.floor(patch.startLine)) : existing.startLine;
    const nextEnd =
      patch.endLine !== undefined
        ? Math.max(nextStart, Math.floor(patch.endLine))
        : Math.max(nextStart, existing.endLine);
    const updated: InlineReviewComment = {
      ...existing,
      ...patch,
      startLine: nextStart,
      endLine: nextEnd,
    };
    commentsById.set(id, updated);
    emit();
    return updated;
  },

  remove(id: string): boolean {
    const existed = commentsById.delete(id);
    if (existed) emit();
    return existed;
  },

  removeById(id: string): boolean {
    return this.remove(id);
  },

  getById(id: string): InlineReviewComment | undefined {
    return commentsById.get(id);
  },

  listForFile(absPath: string): InlineReviewComment[] {
    const target = normalizePath(absPath);
    const out: InlineReviewComment[] = [];
    for (const c of commentsById.values()) {
      if (normalizePath(c.absPath) === target) {
        out.push(c);
      }
    }
    return out.sort((a, b) => a.startLine - b.startLine || a.createdAt - b.createdAt);
  },

  listAll(): InlineReviewComment[] {
    return Array.from(commentsById.values()).sort((a, b) => a.createdAt - b.createdAt);
  },

  clear(): void {
    if (commentsById.size === 0) return;
    commentsById.clear();
    emit();
  },

  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
