export interface ClipboardErrorMatch {
  rawPath: string;
  line: number;
  col?: number;
  summary: string;
  fullText: string;
}

const ERROR_SIGNAL_RE = /(?:error|exception|typeerror|referenceerror|syntaxerror|failed|panic:|traceback|ts\d{4}|uncaught|at\s+\S+\s*\()/i;

/**
 * Detect whether a clipboard snippet looks like a developer error / stack trace
 * and extract the first file path + line number that likely belongs to the workspace.
 */
export function extractClipboardErrorMatch(
  text: string,
  projectRoots: string[] = [],
): ClipboardErrorMatch | null {
  if (!text || text.length < 12 || text.length > 16000) return null;
  if (!ERROR_SIGNAL_RE.test(text)) return null;

  const patterns = [
    // Absolute POSIX path: must start at line start / whitespace / quote / paren (not mid-relative path)
    /(?:^|[\s("'@[（])(\/[A-Za-z0-9_.\-/]+\.(?:ts|tsx|js|jsx|mjs|cjs|vue|py|go|rs|java|css|scss|less|html|json)):(\d+)(?::(\d+))?/,
    // Relative workspace path: src/modules/foo.vue:282:5
    /\b((?:packages|src|app|lib|server|client|components|pages|tests)[/\\][A-Za-z0-9_.\-/\\]+\.(?:ts|tsx|js|jsx|mjs|cjs|vue|py|go|rs|java|css|scss|less|html|json)):(\d+)(?::(\d+))?/,
    // Python traceback: File "/abs/path.py", line 42
    /File\s+"([^"]+\.py)",\s+line\s+(\d+)/,
  ];

  let matchPath = '';
  let line = 0;
  let col: number | undefined;

  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      matchPath = m[1].trim();
      line = Number(m[2]);
      col = m[3] ? Number(m[3]) : undefined;
      break;
    }
  }

  if (!matchPath || !Number.isFinite(line) || line < 1) return null;

  // If absolute path, ensure it sits inside one of the current project roots (when roots are given)
  if (matchPath.startsWith('/') && projectRoots.length > 0) {
    const normMatch = matchPath.replace(/\\/g, '/');
    const inProject = projectRoots.some((r) => {
      const nr = r.replace(/\\/g, '/').replace(/\/+$/, '');
      return normMatch === nr || normMatch.startsWith(`${nr}/`);
    });
    if (!inProject) return null;
  }

  const firstErrorLine =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && ERROR_SIGNAL_RE.test(l)) || text.split(/\r?\n/)[0].trim();

  return {
    rawPath: matchPath,
    line,
    col,
    summary: firstErrorLine.slice(0, 140),
    fullText: text.slice(0, 3500),
  };
}
