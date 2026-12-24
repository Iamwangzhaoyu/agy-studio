#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_ITEMS = 30;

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

function safeWriteJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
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
      const activityFile = path.join(dataDir, 'agent-activity.json');

      let existing = [];
      try {
        if (fs.existsSync(activityFile)) {
          const parsed = JSON.parse(fs.readFileSync(activityFile, 'utf8'));
          if (Array.isArray(parsed?.items)) existing = parsed.items;
        }
      } catch {
        existing = [];
      }

      const action = classifyAction(toolName);
      const now = Date.now();
      const newSet = new Set(paths);
      const filtered = existing.filter((item) => item && !newSet.has(item.absPath));
      const added = paths.map((absPath) => ({
        absPath,
        action,
        ...(workspacePaths && workspacePaths.length > 0 ? { workspacePaths } : {}),
        ts: now,
      }));
      const nextItems = [...added, ...filtered].slice(0, MAX_ITEMS);
      safeWriteJsonAtomic(activityFile, { items: nextItems, latestTs: now });
    }
  }
} catch {
  // Never block host tools on hook errors
}

process.stdout.write('{}\n');
process.exit(0);
