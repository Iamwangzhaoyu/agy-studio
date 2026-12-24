import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TerminalPollResult, TerminalSessionInfo } from '@shared/types';
import { assertWithinAllowedRoots, execSafeBinary } from './security';
import type { StateStore } from './state';

interface TerminalSession {
  id: string;
  title: string;
  cwd: string;
  prevCwd: string;
  running: boolean;
  exitCode: number | null;
  child: ChildProcess | null;
  buffer: string;
  baseOffset: number; // total characters evicted from front
  totalChars: number;
  clearVersion: number;
  createdAt: number;
}

const MAX_BUFFER_CHARS = 80_000;
const CWD_MARKER_PREFIX = '__AGY_TERM_CWD__=';

// Strip noisy ANSI control sequences except basic SGR/newline so output stays clean & readable
function sanitizeOutput(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC sequences
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '') // CSI sequences
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

export class TerminalEngine {
  private readonly sessions = new Map<string, TerminalSession>();

  constructor(private readonly state: StateStore) {}

  private resolveSafeCwd(dirPath?: string): string {
    const roots = this.state.getAllAllowedRoots();
    if (dirPath && dirPath.trim()) {
      const real = assertWithinAllowedRoots(dirPath.trim(), roots);
      const stat = fs.statSync(real);
      return stat.isDirectory() ? real : path.dirname(real);
    }
    const activeId = this.state.getState().activeProjectId;
    const active = activeId ? this.state.getProject(activeId) : undefined;
    if (active && active.roots[0] && fs.existsSync(active.roots[0])) {
      return active.roots[0];
    }
    if (roots[0] && fs.existsSync(roots[0])) return roots[0];
    return os.homedir();
  }

  private appendOutput(sess: TerminalSession, text: string): void {
    if (!text) return;
    sess.buffer += text;
    sess.totalChars += text.length;
    if (sess.buffer.length > MAX_BUFFER_CHARS) {
      const overflow = sess.buffer.length - MAX_BUFFER_CHARS;
      sess.buffer = sess.buffer.slice(overflow);
      sess.baseOffset += overflow;
    }
  }

  createSession(cwd?: string, title?: string): TerminalSessionInfo {
    const safeCwd = this.resolveSafeCwd(cwd);
    const id = `term_${crypto.randomBytes(4).toString('hex')}`;
    const displayTitle = title?.trim() || path.basename(safeCwd) || 'Terminal';
    const sess: TerminalSession = {
      id,
      title: displayTitle,
      cwd: safeCwd,
      prevCwd: safeCwd,
      running: false,
      exitCode: null,
      child: null,
      buffer: '',
      baseOffset: 0,
      totalChars: 0,
      clearVersion: 0,
      createdAt: Date.now(),
    };
    this.appendOutput(sess, `[AGY Terminal] ${safeCwd}\n`);
    this.sessions.set(id, sess);
    return this.toInfo(sess);
  }

  private toInfo(s: TerminalSession): TerminalSessionInfo {
    return {
      id: s.id,
      title: s.title,
      cwd: s.cwd,
      running: s.running,
      exitCode: s.exitCode,
      seq: s.totalChars,
    };
  }

  listSessions(): TerminalSessionInfo[] {
    return [...this.sessions.values()].map((s) => this.toInfo(s));
  }

  execCommand(sessionId: string, rawCommand: string): TerminalSessionInfo {
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new Error(`Terminal session not found: ${sessionId}`);

    const cmd = rawCommand.trim();
    if (!cmd) return this.toInfo(sess);

    // If a process is already running, forward input to its stdin
    if (sess.running && sess.child && sess.child.stdin && !sess.child.stdin.destroyed) {
      this.appendOutput(sess, `${cmd}\n`);
      sess.child.stdin.write(`${cmd}\n`);
      return this.toInfo(sess);
    }

    this.appendOutput(sess, `\n$ ${cmd}\n`);

    // Built-in `clear`
    if (cmd === 'clear' || cmd === 'cls') {
      sess.buffer = '';
      sess.baseOffset = sess.totalChars;
      sess.clearVersion++;
      sess.exitCode = 0;
      return this.toInfo(sess);
    }

    // Built-in simple `cd <target>`
    const cdOnly = cmd.match(/^cd(?:\s+(.+))?$/);
    if (cdOnly && !cmd.includes('&&') && !cmd.includes(';') && !cmd.includes('|')) {
      const rawArg = (cdOnly[1] || '~').trim().replace(/^['"]|['"]$/g, '');
      let target: string;
      if (rawArg === '~') target = os.homedir();
      else if (rawArg === '-') target = sess.prevCwd;
      else if (rawArg.startsWith('~/')) target = path.join(os.homedir(), rawArg.slice(2));
      else target = path.resolve(sess.cwd, rawArg);

      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
        sess.prevCwd = sess.cwd;
        sess.cwd = fs.realpathSync(target);
        sess.exitCode = 0;
        this.appendOutput(sess, `${sess.cwd}\n`);
      } else {
        sess.exitCode = 1;
        this.appendOutput(sess, `cd: no such directory: ${rawArg}\n`);
      }
      return this.toInfo(sess);
    }

    const isWin = process.platform === 'win32';
    const shell = isWin
      ? process.env.COMSPEC || 'cmd.exe'
      : process.env.SHELL || (fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash');

    // Append hidden pwd marker after command finishes so `cd foo && bar` persists cwd accurately
    const wrappedCmd = isWin
      ? `${cmd} & set __AGY_RC=%ERRORLEVEL% & echo ${CWD_MARKER_PREFIX}%CD% & exit /b %__AGY_RC%`
      : `${cmd}; __agy_rc=$?; printf '\\n${CWD_MARKER_PREFIX}%s\\n' "$PWD"; exit $__agy_rc`;

    const shellArgs = isWin ? ['/d', '/s', '/c', wrappedCmd] : ['-lc', wrappedCmd];

    const child = spawn(shell, shellArgs, {
      cwd: sess.cwd,
      env: {
        ...process.env,
        TERM: 'dumb',
        FORCE_COLOR: '0',
        GIT_PAGER: 'cat',
        PAGER: 'cat',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: !isWin,
    });

    sess.child = child;
    sess.running = true;
    sess.exitCode = null;

    const handleChunk = (buf: Buffer) => {
      const text = sanitizeOutput(buf.toString('utf8'));
      const markerIdx = text.indexOf(CWD_MARKER_PREFIX);
      if (markerIdx >= 0) {
        const before = text.slice(0, markerIdx).replace(/\n$/, '');
        const after = text.slice(markerIdx + CWD_MARKER_PREFIX.length);
        const nlIdx = after.indexOf('\n');
        const nextCwd = (nlIdx >= 0 ? after.slice(0, nlIdx) : after).trim();
        const trailing = nlIdx >= 0 ? after.slice(nlIdx + 1) : '';
        if (before) this.appendOutput(sess, before + '\n');
        if (nextCwd && fs.existsSync(nextCwd)) {
          sess.prevCwd = sess.cwd;
          sess.cwd = nextCwd;
        }
        if (trailing) this.appendOutput(sess, trailing);
      } else {
        this.appendOutput(sess, text);
      }
    };

    child.stdout.on('data', handleChunk);
    child.stderr.on('data', handleChunk);

    child.on('error', (err) => {
      this.appendOutput(sess, `\n[error] ${err.message}\n`);
      sess.running = false;
      sess.exitCode = 1;
      sess.child = null;
    });

    child.on('close', (code) => {
      sess.running = false;
      sess.exitCode = code ?? 0;
      sess.child = null;
    });

    return this.toInfo(sess);
  }

  pollOutput(sessionId: string, sinceSeq = 0): TerminalPollResult {
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new Error(`Terminal session not found: ${sessionId}`);

    if (sinceSeq <= sess.baseOffset) {
      return {
        id: sess.id,
        cwd: sess.cwd,
        running: sess.running,
        exitCode: sess.exitCode,
        seq: sess.totalChars,
        chunk: sess.buffer,
        cleared: sinceSeq > 0,
      };
    }

    const startIdx = Math.max(0, sinceSeq - sess.baseOffset);
    const chunk = sess.buffer.slice(startIdx);
    return {
      id: sess.id,
      cwd: sess.cwd,
      running: sess.running,
      exitCode: sess.exitCode,
      seq: sess.totalChars,
      chunk,
    };
  }

  interruptSession(sessionId: string): TerminalSessionInfo {
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new Error(`Terminal session not found: ${sessionId}`);
    if (sess.child && sess.running) {
      const pid = sess.child.pid;
      try {
        if (process.platform !== 'win32' && pid) {
          process.kill(-pid, 'SIGINT');
        } else {
          sess.child.kill('SIGINT');
        }
      } catch {
        try {
          sess.child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      this.appendOutput(sess, '\n^C\n');
    }
    return this.toInfo(sess);
  }

  closeSession(sessionId: string): { ok: boolean } {
    const sess = this.sessions.get(sessionId);
    if (!sess) return { ok: true };
    if (sess.child && sess.running) {
      try {
        if (process.platform !== 'win32' && sess.child.pid) {
          process.kill(-sess.child.pid, 'SIGTERM');
        } else {
          sess.child.kill('SIGTERM');
        }
      } catch {
        // ignore
      }
    }
    this.sessions.delete(sessionId);
    return { ok: true };
  }

  async openExternalTerminal(dirPath?: string): Promise<{ ok: boolean; error?: string }> {
    const safeCwd = this.resolveSafeCwd(dirPath);
    if (process.platform === 'darwin') {
      const res = await execSafeBinary('open', ['-a', 'Terminal', safeCwd], safeCwd, 8000);
      if (res.code === 0) return { ok: true };
      return { ok: false, error: res.stderr.trim() || 'Could not open Terminal.app' };
    }
    if (process.platform === 'win32') {
      const res = await execSafeBinary('cmd.exe', ['/c', 'start', 'cmd.exe', '/K', `cd /d "${safeCwd}"`], safeCwd, 8000);
      return res.code === 0 ? { ok: true } : { ok: false, error: res.stderr.trim() };
    }
    for (const term of ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm']) {
      const res = await execSafeBinary(term, ['--working-directory', safeCwd], safeCwd, 5000);
      if (res.code === 0) return { ok: true };
    }
    return { ok: false, error: 'No external terminal emulator found' };
  }

  disposeAll(): void {
    for (const id of [...this.sessions.keys()]) {
      this.closeSession(id);
    }
  }
}
