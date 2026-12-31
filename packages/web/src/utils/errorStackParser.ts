export interface ClipboardErrorMatch {
  rawPath: string;
  line: number;
  col?: number;
  summary: string;
  fullText: string;
}

export interface TerminalDiagnosticItem {
  file: string;
  line: number;
  col?: number;
  message: string;
  tool: 'tsc' | 'vitest' | 'vite' | 'eslint' | 'python' | 'go' | 'rust' | 'generic';
}

const ERROR_SIGNAL_RE = /(?:error|exception|typeerror|referenceerror|syntaxerror|failed|panic:|traceback|ts\d{4}|uncaught|at\s+\S+\s*\()/i;
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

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

/**
 * Multi-tool terminal diagnostic batch extractor with strict file:line:message deduplication.
 * Supports tsc, vitest/jest, vite/esbuild, eslint, Python traceback, Go, and Rust compiler output.
 */
export function extractTerminalDiagnosticBatch(
  rawOutput: string,
  maxItems = 20,
): TerminalDiagnosticItem[] {
  if (!rawOutput) return [];
  const clean = rawOutput.replace(ANSI_ESCAPE_RE, '');
  const lines = clean.split(/\r?\n/);

  const seen = new Set<string>();
  const out: TerminalDiagnosticItem[] = [];

  const push = (item: TerminalDiagnosticItem) => {
    if (out.length >= maxItems) return;
    const file = item.file.trim().replace(/\\/g, '/');
    const line = Number(item.line);
    const message = item.message.trim().replace(/\s+/g, ' ').slice(0, 220);
    if (!file || !Number.isFinite(line) || line < 1 || !message) return;
    const key = `${file}:${line}:${message.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      file,
      line,
      ...(item.col && Number.isFinite(item.col) && item.col >= 1 ? { col: item.col } : {}),
      message,
      tool: item.tool,
    });
  };

  let currentEslintFile = '';
  let pendingRustMsg = '';
  let pendingEsbuildMsg = '';
  let pendingTestMsg = '';

  for (let i = 0; i < lines.length && out.length < maxItems; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // 1. TypeScript (tsc): path(line,col): error TS1234: msg  OR  path:line:col - error TS1234: msg
    const tscParen = trimmed.match(/^([^\s(]+\.(?:tsx?|jsx?|mts|cts|vue))\((\d+),(\d+)\):\s*(?:error|warning)\s+(TS\d+:\s*.+)$/i);
    if (tscParen) {
      push({
        file: tscParen[1],
        line: Number(tscParen[2]),
        col: Number(tscParen[3]),
        message: tscParen[4],
        tool: 'tsc',
      });
      continue;
    }
    const tscColon = trimmed.match(/^([^\s:]+\.(?:tsx?|jsx?|mts|cts|vue)):(\d+):(\d+)\s*-\s*(?:error|warning)\s+(TS\d+:\s*.+)$/i);
    if (tscColon) {
      push({
        file: tscColon[1],
        line: Number(tscColon[2]),
        col: Number(tscColon[3]),
        message: tscColon[4],
        tool: 'tsc',
      });
      continue;
    }

    // 2. Rust: `error[E0308]: ...` followed by `--> src/main.rs:12:5`
    const rustHeader = trimmed.match(/^error(?:\[E\d+\])?:\s*(.+)$/);
    if (rustHeader) {
      pendingRustMsg = rustHeader[1];
      continue;
    }
    const rustLoc = trimmed.match(/^-->\s+([^\s:]+\.rs):(\d+):(\d+)$/);
    if (rustLoc) {
      push({
        file: rustLoc[1],
        line: Number(rustLoc[2]),
        col: Number(rustLoc[3]),
        message: pendingRustMsg || 'Rust compiler error',
        tool: 'rust',
      });
      pendingRustMsg = '';
      continue;
    }

    // 3. Vite / esbuild: `✘ [ERROR] ...` followed by `file:line:col:`
    const esbuildHeader = trimmed.match(/^(?:✘|X)\s*\[ERROR\]\s*(.+)$/i);
    if (esbuildHeader) {
      pendingEsbuildMsg = esbuildHeader[1];
      continue;
    }
    const esbuildLoc = trimmed.match(/^([^\s:]+\.(?:tsx?|jsx?|mjs|cjs|vue|css|scss)):(\d+):(\d+):(?:\s*(.*))?$/);
    if (esbuildLoc && (pendingEsbuildMsg || esbuildLoc[4])) {
      push({
        file: esbuildLoc[1],
        line: Number(esbuildLoc[2]),
        col: Number(esbuildLoc[3]),
        message: (esbuildLoc[4] || pendingEsbuildMsg).trim(),
        tool: 'vite',
      });
      pendingEsbuildMsg = '';
      continue;
    }

    // 4. Python traceback: `File "/path/foo.py", line 42, in ...`
    const pyMatch = trimmed.match(/^File\s+"([^"]+\.py)",\s+line\s+(\d+)(?:,\s+in\s+(.+))?$/);
    if (pyMatch) {
      let msg = pyMatch[3] ? `in ${pyMatch[3]}` : 'Python exception';
      for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
        const nextTrim = lines[j].trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*(?:Error|Exception|Warning):\s*.+/.test(nextTrim)) {
          msg = nextTrim;
          break;
        }
      }
      push({
        file: pyMatch[1],
        line: Number(pyMatch[2]),
        message: msg,
        tool: 'python',
      });
      continue;
    }

    // 5. Go compiler / test: `./pkg/foo.go:12:5: undefined: bar` or `foo_test.go:42: expected ...`
    const goMatch = trimmed.match(/^(\.?\/?[^\s:]+\.go):(\d+)(?::(\d+))?:\s+(.+)$/);
    if (goMatch) {
      push({
        file: goMatch[1],
        line: Number(goMatch[2]),
        col: goMatch[3] ? Number(goMatch[3]) : undefined,
        message: goMatch[4],
        tool: 'go',
      });
      continue;
    }

    // 6. ESLint: standalone file header followed by `12:5  error  Message  rule`
    if (/^(?:\/|\.?\.?\/)[^\s]+\.(?:tsx?|jsx?|mjs|cjs|vue)$/.test(trimmed) && !trimmed.includes(':')) {
      currentEslintFile = trimmed;
      continue;
    }
    const eslintLine = trimmed.match(/^(\d+):(\d+)\s+(?:error|warning)\s+(.+?)(?:\s{2,}\S+)?$/i);
    if (eslintLine && currentEslintFile) {
      push({
        file: currentEslintFile,
        line: Number(eslintLine[1]),
        col: Number(eslintLine[2]),
        message: eslintLine[3],
        tool: 'eslint',
      });
      continue;
    }

    // 7. Vitest / Jest failure message + stack frame (`❯ path:line:col` or `at ... (path:line:col)`)
    if (/^(?:AssertionError|TypeError|ReferenceError|SyntaxError|Error|FAIL)\b/.test(trimmed)) {
      pendingTestMsg = trimmed;
      continue;
    }
    const vitestLoc = trimmed.match(/^(?:❯|at\s+.*?\(?)\s*([^\s():]+\.(?:tsx?|jsx?|mjs|cjs|vue)):(\d+):(\d+)\)?$/);
    if (vitestLoc && pendingTestMsg) {
      push({
        file: vitestLoc[1],
        line: Number(vitestLoc[2]),
        col: Number(vitestLoc[3]),
        message: pendingTestMsg,
        tool: 'vitest',
      });
      continue;
    }
  }

  return out;
}

export function formatTerminalDiagnosticBatchPrompt(
  items: TerminalDiagnosticItem[],
  cwd: string,
  title: string,
  snippets: Array<{ file: string; line: number; code: string }> = [],
): string {
  if (!items || items.length === 0) return '';
  const fence = '```';
  const listLines = items.map(
    (it, idx) =>
      `${idx + 1}. \`${it.file}:${it.line}${it.col ? `:${it.col}` : ''}\` [${it.tool}] ${it.message}`,
  );
  const parts: string[] = [
    `终端 "${title}" (目录: ${cwd}) 检测到 ${items.length} 处去重报错，请一次性定位根因并全部修复：`,
    listLines.join('\n'),
  ];
  if (snippets.length > 0) {
    const snipBlocks = snippets.map(
      (s) => `#### ${s.file}:${s.line}\n${fence}\n${s.code.slice(0, 1200)}\n${fence}`,
    );
    parts.push(`相关报错源码片段：\n\n${snipBlocks.join('\n\n')}`);
  }
  return parts.join('\n\n');
}
