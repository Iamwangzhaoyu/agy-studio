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
  status?: 'pending' | 'submitted';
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

/**
 * Pure PR-style batch review prompt builder.
 * Groups comments by file, includes line range + concise code snippet + feedback,
 * and appends Scope Lock protected paths constraints when present.
 */
export function formatBatchReviewPrompt(
  comments: InlineReviewComment[],
  protectedPaths: string[] = [],
): string {
  if (!comments || comments.length === 0) return '';

  const byFile = new Map<string, InlineReviewComment[]>();
  for (const c of comments) {
    const key = normalizePath(c.absPath);
    const list = byFile.get(key) || [];
    list.push(c);
    byFile.set(key, list);
  }

  const sections: string[] = [
    `请根据以下 ${comments.length} 条代码审阅批注，按文件逐项修改并保持最小化、零回归变更：`,
  ];

  const fence = '```';
  for (const [, list] of byFile) {
    const sorted = [...list].sort((a, b) => a.startLine - b.startLine || a.createdAt - b.createdAt);
    const first = sorted[0];
    const header = first.relPath && first.relPath !== first.absPath
      ? `### ${first.relPath} (${first.absPath})`
      : `### ${first.absPath}`;
    const items = sorted.map((c) => {
      const range = c.endLine > c.startLine ? `L${c.startLine}-${c.endLine}` : `L${c.startLine}`;
      const snippet = (c.codeSnippet || '').trim().slice(0, 600);
      const snippetPart = snippet ? `\n${fence}\n${snippet}\n${fence}` : '';
      return `- **${range}**：${c.text.trim()}${snippetPart}`;
    });
    sections.push(`${header}\n${items.join('\n')}`);
  }

  const cleanProtected = (protectedPaths || []).map((p) => String(p || '').trim()).filter(Boolean);
  if (cleanProtected.length > 0) {
    sections.push(
      `### 受保护路径约束（Scope Lock）\n以下受保护路径严禁修改：\n${cleanProtected.map((p) => `- ${p}`).join('\n')}`,
    );
  }

  return sections.join('\n\n');
}

export const inlineCommentsStore = {
  add(comment: InlineReviewComment): InlineReviewComment {
    const normalized: InlineReviewComment = {
      ...comment,
      id: comment.id || createInlineCommentId(),
      startLine: Math.max(1, Math.floor(comment.startLine)),
      endLine: Math.max(1, Math.floor(Math.max(comment.startLine, comment.endLine))),
      createdAt: comment.createdAt || Date.now(),
      status: comment.status ?? 'pending',
    };
    commentsById.set(normalized.id, normalized);
    emit();
    return normalized;
  },

  update(
    id: string,
    patch: Partial<Pick<InlineReviewComment, 'text' | 'startLine' | 'endLine' | 'codeSnippet' | 'status'>>,
  ): InlineReviewComment | null {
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

  getPending(): InlineReviewComment[] {
    return Array.from(commentsById.values())
      .filter((c) => (c.status ?? 'pending') === 'pending')
      .sort((a, b) => a.createdAt - b.createdAt);
  },

  markSubmitted(ids: string[]): number {
    let changed = 0;
    for (const id of ids) {
      const existing = commentsById.get(id);
      if (existing && (existing.status ?? 'pending') !== 'submitted') {
        commentsById.set(id, { ...existing, status: 'submitted' });
        changed++;
      }
    }
    if (changed > 0) emit();
    return changed;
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
