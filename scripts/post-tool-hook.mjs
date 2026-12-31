#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_JSONL_BYTES = 128 * 1024;
const KEEP_RECENT_LINES = 200;
const TURN_INACTIVITY_GAP_MS = 45_000;

function extractPaths(toolName, args, cwd) {
  const out = [];
  if (!args || typeof args !== 'object') return out;
  const resolveOne = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const p = raw.trim();
    return path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd || process.cwd(), p);
  };

  for (const key of ['Path', 'path', 'file_path', 'filePath', 'target_file', 'TargetFile', 'AbsolutePath']) {
    const resolved = resolveOne(args[key]);
    if (resolved) out.push(resolved);
  }
  if (Array.isArray(args.edits)) {
    for (const edit of args.edits) {
      if (edit && typeof edit === 'object') {
        const resolved = resolveOne(edit.path || edit.Path || edit.filePath);
        if (resolved) out.push(resolved);
      }
    }
  }
  return [...new Set(out)];
}

function classifyAction(toolName) {
  const name = String(toolName || '').toLowerCase();
  if (name.includes('read')) return 'read';
  if (name.includes('write')) return 'create';
  return 'edit';
}

function readLastValidActivity(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (st.size === 0) return null;
    const readSize = Math.min(st.size, 8192);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, st.size - readSize);
      const lines = buf.toString('utf8').split('\n').filter((l) => l.trim().length > 0);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(lines[i]);
          if (parsed && typeof parsed === 'object' && typeof parsed.ts === 'number') {
            return parsed;
          }
        } catch {
          // skip truncated/corrupt line
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // ignore read error
  }
  return null;
}

function resolveSessionKey(payload) {
  const explicit =
    payload.turnId ||
    payload.turn_id ||
    payload.sessionId ||
    payload.session_id ||
    payload.conversationId ||
    payload.conversation_id;
  return typeof explicit === 'string' && explicit.trim() ? explicit.trim() : '';
}

function resolveTurnId(payload, now, lastEntry) {
  const sessionKey = resolveSessionKey(payload);
  if (
    lastEntry &&
    typeof lastEntry.turnId === 'string' &&
    lastEntry.turnId.trim() &&
    typeof lastEntry.ts === 'number' &&
    now - lastEntry.ts >= 0 &&
    now - lastEntry.ts <= TURN_INACTIVITY_GAP_MS
  ) {
    const lastSession = typeof lastEntry.sessionKey === 'string' ? lastEntry.sessionKey : '';
    if (sessionKey === lastSession) {
      return lastEntry.turnId;
    }
  }
  return sessionKey ? `${sessionKey}:${now}` : `turn-${now}`;
}

function maybeCompactJsonl(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (st.size <= MAX_JSONL_BYTES) return;
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
    const tail = lines.slice(-KEEP_RECENT_LINES).join('\n') + '\n';
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, tail, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch {
    // non-fatal compaction failure
  }
}

try {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }

  if (raw.trim()) {
    const payload = JSON.parse(raw);
    const toolCall = payload.toolCall || payload.tool_call || {};
    const toolName = toolCall.name || payload.toolName || '';
    const args = toolCall.args || toolCall.input || payload.toolInput || {};
    const workspacePaths = Array.isArray(payload.workspacePaths)
      ? payload.workspacePaths.filter((x) => typeof x === 'string' && x.trim())
      : undefined;
    const cwd = args.cwd || workspacePaths?.[0] || process.cwd();
    const paths = extractPaths(toolName, args, cwd);

    if (paths.length > 0) {
      const dataDir =
        process.env.PLUGIN_DATA ||
        path.join(os.homedir(), '.gemini', 'agy-studio-data');
      const jsonlFile = path.join(dataDir, 'agent-activity.jsonl');
      fs.mkdirSync(dataDir, { recursive: true });

      const action = classifyAction(toolName);
      const now = Date.now();
      const sessionKey = resolveSessionKey(payload);
      const lastEntry = readLastValidActivity(jsonlFile);
      const turnId = resolveTurnId(payload, now, lastEntry);

      const chunk =
        paths
          .map((absPath) =>
            JSON.stringify({
              absPath,
              action,
              ...(workspacePaths && workspacePaths.length > 0 ? { workspacePaths } : {}),
              ...(sessionKey ? { sessionKey } : {}),
              ts: now,
              turnId,
            }),
          )
          .join('\n') + '\n';

      // POSIX O_APPEND for small writes (<4KB) is atomic across concurrent hook processes
      fs.appendFileSync(jsonlFile, chunk, 'utf8');
      maybeCompactJsonl(jsonlFile);
    }
  }
} catch {
  // Never block host tools on hook errors
}

process.stdout.write('{}\n');
process.exit(0);
