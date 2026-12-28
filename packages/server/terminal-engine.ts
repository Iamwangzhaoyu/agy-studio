import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { TerminalPollResult, TerminalSessionInfo } from '@shared/types';
import { openTerminalInDir } from './discovery';
import { assertWithinAllowedRoots } from './security';
import type { StateStore } from './state';

interface TerminalSession {
  id: string;
  title: string;
  cwd: string;
  prevCwd: string;
  mode: 'pty' | 'pipe';
  shellName: string;
  processTitle?: string;
  fontFamily?: string;
  running: boolean;
  exitCode: number | null;
  child: ChildProcess | null;
  buffer: string;
  baseOffset: number; // total characters evicted from front
  totalChars: number;
  clearVersion: number;
  clearPending: boolean;
  oscCarry: string;
  stdoutDecoder: StringDecoder;
  stderrDecoder: StringDecoder;
  createdAt: number;
  exitedAt?: number;
  waiters: Set<() => void>;
}

export const MAX_SESSIONS = 12;
export const EXITED_SESSION_TTL_MS = 5 * 60 * 1000;
const MAX_BUFFER_CHARS = 180_000;
const CWD_MARKER_PREFIX = '__AGY_TERM_CWD__=';

/**
 * Ultra-lightweight zero-native-addon PTY bridge powered by system Python 3 stdlib `pty`.
 * Spawns the user's real login interactive shell (e.g. `/bin/zsh -l -i`), so ~/.zshrc,
 * Oh My Zsh, Powerlevel10k, zsh-autosuggestions, zsh-syntax-highlighting, aliases, and
 * full ANSI TrueColor / cursor control work identically to Cursor / iTerm2.
 */
const PYTHON_PTY_BRIDGE = `
import base64, errno, fcntl, os, pty, select, signal, struct, subprocess, sys, termios

shell_path = sys.argv[1]
cols = max(20, int(sys.argv[2]))
rows = max(4, int(sys.argv[3]))

master_fd, slave_fd = pty.openpty()

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
    except OSError:
        pass

set_winsize(slave_fd, rows, cols)

def child_setup():
    os.setsid()
    try:
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    except OSError:
        pass

shell_name = os.path.basename(shell_path)
args = [shell_path, '-l', '-i'] if shell_name in ('zsh', 'bash', 'fish') else [shell_path]

proc = subprocess.Popen(
    args,
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    close_fds=True,
    preexec_fn=child_setup,
)
os.close(slave_fd)

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
in_buf = b''
should_exit = False

def kill_group():
    try:
        os.killpg(proc.pid, signal.SIGHUP)
    except OSError:
        pass
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except OSError:
        pass

def write_all(fd, data):
    view = memoryview(data)
    written = 0
    while written < len(view):
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                break
            written += n
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EINTR):
                continue
            break

while True:
    if proc.poll() is not None:
        # Drain remaining PTY output before exiting
        while True:
            r, _, _ = select.select([master_fd], [], [], 0.05)
            if not r:
                break
            try:
                chunk = os.read(master_fd, 8192)
                if not chunk:
                    break
                write_all(stdout_fd, chunk)
            except OSError:
                break
        break

    try:
        rlist, _, _ = select.select([master_fd, stdin_fd], [], [], 0.25)
    except (OSError, ValueError):
        break

    if master_fd in rlist:
        try:
            data = os.read(master_fd, 8192)
            if not data:
                break
            write_all(stdout_fd, data)
        except OSError as e:
            if e.errno != errno.EIO:
                break
            if proc.poll() is not None:
                break

    if stdin_fd in rlist:
        try:
            raw = os.read(stdin_fd, 8192)
        except OSError:
            raw = b''
        if not raw:
            kill_group()
            break
        in_buf += raw
        while b'\\n' in in_buf:
            line, in_buf = in_buf.split(b'\\n', 1)
            if not line:
                continue
            if line.startswith(b'I '):
                try:
                    payload = base64.b64decode(line[2:])
                    if payload:
                        write_all(master_fd, payload)
                except Exception:
                    pass
            elif line.startswith(b'R '):
                parts = line[2:].split()
                if len(parts) == 2:
                    try:
                        c = max(20, min(500, int(parts[0])))
                        r = max(4, min(200, int(parts[1])))
                        set_winsize(master_fd, r, c)
                        os.killpg(proc.pid, signal.SIGWINCH)
                    except Exception:
                        pass
            elif line == b'K':
                kill_group()
                should_exit = True
                break
        if should_exit:
            break

try:
    os.close(master_fd)
except OSError:
    pass
rc = proc.wait() if proc.poll() is None else proc.returncode
sys.exit(rc if isinstance(rc, int) else 0)
`.trim();

// Strip noisy ANSI control sequences ONLY in legacy pipe fallback mode
function sanitizePipeOutput(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC sequences
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '') // CSI sequences
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

function detectPython3Binary(): string | null {
  if (process.platform === 'win32') return null;
  for (const cand of ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3', 'python3']) {
    try {
      if (cand.startsWith('/') && !fs.existsSync(cand)) continue;
      execFileSync(cand, ['-c', 'import pty, termios'], { stdio: 'ignore', timeout: 1500 });
      return cand;
    } catch {
      // try next
    }
  }
  return null;
}

function detectTerminalFontFamily(): string {
  const fonts: string[] = [];
  if (process.platform === 'darwin') {
    // Check installed user/system Nerd Fonts first (for Powerlevel10k glyphs)
    try {
      const fontDirs = [path.join(os.homedir(), 'Library/Fonts'), '/Library/Fonts'];
      const files: string[] = [];
      for (const dir of fontDirs) {
        if (fs.existsSync(dir)) {
          for (const f of fs.readdirSync(dir)) files.push(f.toLowerCase());
        }
      }
      if (files.some((f) => f.includes('meslolgs') && f.endsWith('.ttf'))) {
        fonts.push("'MesloLGS NF'");
      }
      if (files.some((f) => f.includes('jetbrainsmono') && f.includes('nerd'))) {
        fonts.push("'JetBrainsMono Nerd Font'");
      }
      if (files.some((f) => f.includes('hack') && f.includes('nerd'))) {
        fonts.push("'Hack Nerd Font'");
      }
      if (files.some((f) => f.includes('firacode') && f.includes('nerd'))) {
        fonts.push("'FiraCode Nerd Font'");
      }
    } catch {
      // ignore
    }

    // Check iTerm2 configured Normal Font
    try {
      const out = execFileSync('defaults', ['read', 'com.googlecode.iterm2', 'New Bookmarks'], {
        encoding: 'utf8',
        timeout: 1200,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const match = out.match(/"Normal Font"\s*=\s*"([^"]+)"/);
      if (match && match[1]) {
        const fontName = match[1].replace(/\s+\d+(?:\.\d+)?$/, '').trim();
        if (fontName && !fonts.some((f) => f.toLowerCase().includes(fontName.toLowerCase()))) {
          fonts.push(`'${fontName}'`);
        }
      }
    } catch {
      // ignore if iTerm2 not installed or plist unreadable
    }
  }

  for (const fallback of [
    "'MesloLGS NF'",
    "'JetBrains Mono'",
    "'SF Mono'",
    'Menlo',
    'Monaco',
    'Consolas',
    'monospace',
  ]) {
    if (!fonts.includes(fallback)) fonts.push(fallback);
  }
  return fonts.join(', ');
}


export class TerminalEngine {
  private readonly sessions = new Map<string, TerminalSession>();
  private python3Path: string | null | undefined = undefined;
  private cachedFontFamily: string | null = null;
  private readonly maxSessions: number;
  private readonly exitedTtlMs: number;

  constructor(
    private readonly state: StateStore,
    opts?: { maxSessions?: number; exitedTtlMs?: number },
  ) {
    this.maxSessions = opts?.maxSessions ?? MAX_SESSIONS;
    this.exitedTtlMs = opts?.exitedTtlMs ?? EXITED_SESSION_TTL_MS;
  }

  pruneExitedSessions(now = Date.now(), forceOldest = false): number {
    let pruned = 0;
    for (const [sid, sess] of [...this.sessions.entries()]) {
      if (!sess.running && sess.exitedAt !== undefined && now - sess.exitedAt >= this.exitedTtlMs) {
        this.closeSession(sid);
        pruned++;
      }
    }
    if (forceOldest && this.sessions.size >= this.maxSessions) {
      const exited = [...this.sessions.values()]
        .filter((s) => !s.running && s.exitedAt !== undefined)
        .sort((a, b) => (a.exitedAt ?? a.createdAt) - (b.exitedAt ?? b.createdAt));
      for (const s of exited) {
        if (this.sessions.size < this.maxSessions) break;
        this.closeSession(s.id);
        pruned++;
      }
    }
    return pruned;
  }

  private getPython3(): string | null {
    if (this.python3Path === undefined) {
      this.python3Path = detectPython3Binary();
    }
    return this.python3Path;
  }

  private getFontFamily(): string {
    if (!this.cachedFontFamily) {
      this.cachedFontFamily = detectTerminalFontFamily();
    }
    return this.cachedFontFamily;
  }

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

  private notifyWaiters(sess: TerminalSession): void {
    if (sess.waiters.size === 0) return;
    const list = [...sess.waiters];
    sess.waiters.clear();
    for (const wake of list) wake();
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
    this.notifyWaiters(sess);
  }

  private extractOscMetadata(sess: TerminalSession, chunk: string): void {
    const combined = sess.oscCarry + chunk;
    // Parse OSC 7 (current working directory URI emitted by zsh/Oh My Zsh/Powerlevel10k)
    const osc7Re = /\x1b\]7;file:\/\/[^/\x07\x1b]*(\/[^\x07\x1b]*)(?:\x07|\x1b\\)/g;
    let m: RegExpExecArray | null;
    while ((m = osc7Re.exec(combined)) !== null) {
      try {
        const decoded = decodeURIComponent(m[1]);
        if (decoded && fs.existsSync(decoded) && fs.statSync(decoded).isDirectory()) {
          sess.prevCwd = sess.cwd;
          sess.cwd = decoded;
          sess.title = path.basename(decoded) || decoded;
        }
      } catch {
        // ignore malformed URI
      }
    }

    // Parse OSC 0 / OSC 2 window title (often displays running command or short dir)
    const oscTitleRe = /\x1b\][02];([^\x07\x1b]{1,120})(?:\x07|\x1b\\)/g;
    while ((m = oscTitleRe.exec(combined)) !== null) {
      const rawTitle = m[1].trim();
      if (rawTitle) {
        sess.processTitle = rawTitle;
      }
    }

    // Preserve a trailing incomplete OSC sequence across chunk boundaries
    const lastEscOsc = combined.lastIndexOf('\x1b]');
    if (lastEscOsc >= 0) {
      const tail = combined.slice(lastEscOsc);
      if (!tail.includes('\x07') && !tail.includes('\x1b\\') && tail.length <= 512) {
        sess.oscCarry = tail;
      } else {
        sess.oscCarry = '';
      }
    } else if (combined.endsWith('\x1b')) {
      sess.oscCarry = '\x1b';
    } else {
      sess.oscCarry = '';
    }
  }

  createSession(
    cwd?: string,
    title?: string,
    opts?: { cols?: number; rows?: number; preferPty?: boolean },
  ): TerminalSessionInfo {
    this.pruneExitedSessions(Date.now(), true);
    if (this.sessions.size >= this.maxSessions) {
      throw new Error(
        `终端会话数量已达上限 (${this.maxSessions})，请先关闭不用的终端 / Terminal session limit (${this.maxSessions}) reached.`,
      );
    }
    const safeCwd = this.resolveSafeCwd(cwd);
    const id = `term_${crypto.randomBytes(4).toString('hex')}`;
    const displayTitle = title?.trim() || path.basename(safeCwd) || 'Terminal';
    const isWin = process.platform === 'win32';
    const shell = isWin
      ? process.env.COMSPEC || 'cmd.exe'
      : process.env.SHELL || (fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash');
    const shellName = path.basename(shell).replace(/\.exe$/i, '') || 'shell';

    const python3 = opts?.preferPty === false ? null : this.getPython3();
    const usePty = Boolean(python3 && !isWin);

    const sess: TerminalSession = {
      id,
      title: displayTitle,
      cwd: safeCwd,
      prevCwd: safeCwd,
      mode: usePty ? 'pty' : 'pipe',
      shellName,
      fontFamily: this.getFontFamily(),
      running: usePty,
      exitCode: null,
      child: null,
      buffer: '',
      baseOffset: 0,
      totalChars: 0,
      clearVersion: 0,
      clearPending: false,
      oscCarry: '',
      stdoutDecoder: new StringDecoder('utf8'),
      stderrDecoder: new StringDecoder('utf8'),
      createdAt: Date.now(),
      waiters: new Set(),
    };

    if (usePty && python3) {
      const cols = Math.max(20, Math.min(400, opts?.cols ?? 100));
      const rows = Math.max(4, Math.min(120, opts?.rows ?? 24));
      const extraPath = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
      const currentPath = process.env.PATH || '';
      const mergedPath = currentPath.includes('/opt/homebrew/bin')
        ? currentPath
        : `${extraPath}${currentPath ? `:${currentPath}` : ''}`;

      const child = spawn(python3, ['-u', '-c', PYTHON_PTY_BRIDGE, shell, String(cols), String(rows)], {
        cwd: safeCwd,
        env: {
          ...process.env,
          PATH: mergedPath,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          TERM_PROGRAM: 'iTerm.app',
          TERM_PROGRAM_VERSION: '3.5.0',
          LANG: process.env.LANG || 'zh_CN.UTF-8',
          LC_ALL: process.env.LC_ALL || process.env.LANG || 'zh_CN.UTF-8',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      sess.child = child;
      sess.running = true;

      child.stdout.on('data', (buf: Buffer) => {
        const text = sess.stdoutDecoder.write(buf);
        if (text) {
          this.extractOscMetadata(sess, text);
          this.appendOutput(sess, text);
        }
      });

      child.stderr.on('data', (buf: Buffer) => {
        const text = sess.stderrDecoder.write(buf);
        if (text.trim()) {
          this.appendOutput(sess, text);
        }
      });

      child.on('error', (err) => {
        sess.running = false;
        sess.exitCode = 1;
        sess.exitedAt = Date.now();
        sess.child = null;
        this.appendOutput(sess, `\r\n\x1b[31m[PTY Error] ${err.message}\x1b[0m\r\n`);
      });

      child.on('close', (code) => {
        const tailOut = sess.stdoutDecoder.end();
        if (tailOut) {
          this.extractOscMetadata(sess, tailOut);
          this.appendOutput(sess, tailOut);
        }
        const tailErr = sess.stderrDecoder.end();
        if (tailErr.trim()) {
          this.appendOutput(sess, tailErr);
        }
        sess.running = false;
        sess.exitCode = code ?? 0;
        sess.exitedAt = Date.now();
        sess.child = null;
        this.appendOutput(sess, `\r\n\x1b[90m[进程已退出，退出码 ${sess.exitCode}]\x1b[0m\r\n`);
      });
    } else {
      this.appendOutput(sess, `[AGY Terminal] ${safeCwd}\n`);
    }

    this.sessions.set(id, sess);
    return this.toInfo(sess);
  }

  private toInfo(s: TerminalSession): TerminalSessionInfo {
    return {
      id: s.id,
      title: s.title,
      cwd: s.cwd,
      mode: s.mode,
      shellName: s.shellName,
      processTitle: s.processTitle,
      fontFamily: s.fontFamily,
      running: s.running,
      exitCode: s.exitCode,
      seq: s.totalChars,
    };
  }

  listSessions(): TerminalSessionInfo[] {
    return [...this.sessions.values()].map((s) => this.toInfo(s));
  }

  writeInput(sessionId: string, data: string): TerminalSessionInfo {
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new Error(`Terminal session not found: ${sessionId}`);
    if (!data) return this.toInfo(sess);

    if (sess.mode === 'pty') {
      if (sess.child && sess.child.stdin && !sess.child.stdin.destroyed && sess.running) {
        const b64 = Buffer.from(data, 'utf8').toString('base64');
        sess.child.stdin.write(`I ${b64}\n`);
      }
      return this.toInfo(sess);
    }

    // Legacy pipe mode fallback
    return this.execCommand(sessionId, data);
  }

  resizeSession(sessionId: string, cols: number, rows: number): { ok: boolean } {
    const sess = this.sessions.get(sessionId);
    if (!sess) return { ok: false };
    if (sess.mode === 'pty' && sess.child && sess.child.stdin && !sess.child.stdin.destroyed && sess.running) {
      const c = Math.max(20, Math.min(400, Math.floor(cols)));
      const r = Math.max(4, Math.min(120, Math.floor(rows)));
      sess.child.stdin.write(`R ${c} ${r}\n`);
      return { ok: true };
    }
    return { ok: true };
  }

  execCommand(sessionId: string, rawCommand: string): TerminalSessionInfo {
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new Error(`Terminal session not found: ${sessionId}`);

    if (sess.mode === 'pty') {
      const normalized = rawCommand.endsWith('\r') || rawCommand.endsWith('\n') ? rawCommand : `${rawCommand}\r`;
      return this.writeInput(sessionId, normalized);
    }

    const cmd = rawCommand.trim();
    if (!cmd) return this.toInfo(sess);

    if (sess.running && sess.child && sess.child.stdin && !sess.child.stdin.destroyed) {
      this.appendOutput(sess, `${cmd}\n`);
      sess.child.stdin.write(`${cmd}\n`);
      return this.toInfo(sess);
    }

    this.appendOutput(sess, `\n$ ${cmd}\n`);

    if (cmd === 'clear' || cmd === 'cls') {
      sess.buffer = '';
      sess.baseOffset = sess.totalChars;
      sess.clearVersion++;
      sess.clearPending = true;
      sess.exitCode = 0;
      this.notifyWaiters(sess);
      return this.toInfo(sess);
    }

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
        sess.title = path.basename(sess.cwd) || sess.cwd;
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
      const text = sanitizePipeOutput(buf.toString('utf8'));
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
          sess.title = path.basename(nextCwd) || nextCwd;
        }
        if (trailing) this.appendOutput(sess, trailing);
      } else {
        this.appendOutput(sess, text);
      }
    };

    child.stdout.on('data', handleChunk);
    child.stderr.on('data', handleChunk);

    child.on('error', (err) => {
      sess.running = false;
      sess.exitCode = 1;
      sess.exitedAt = Date.now();
      sess.child = null;
      this.appendOutput(sess, `\n[error] ${err.message}\n`);
    });

    child.on('close', (code) => {
      sess.running = false;
      sess.exitCode = code ?? 0;
      sess.exitedAt = Date.now();
      sess.child = null;
      this.notifyWaiters(sess);
    });

    return this.toInfo(sess);
  }

  pollOutput(sessionId: string, sinceSeq = 0): TerminalPollResult {
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new Error(`Terminal session not found: ${sessionId}`);

    if (sess.clearPending || sinceSeq < sess.baseOffset || (sinceSeq === 0 && sess.buffer.length > 0)) {
      const wasCleared = sess.clearPending || (sinceSeq > 0 && sinceSeq < sess.baseOffset);
      sess.clearPending = false;
      return {
        id: sess.id,
        cwd: sess.cwd,
        mode: sess.mode,
        processTitle: sess.processTitle,
        running: sess.running,
        exitCode: sess.exitCode,
        seq: sess.totalChars,
        chunk: sess.buffer,
        cleared: wasCleared,
      };
    }

    const startIdx = Math.max(0, sinceSeq - sess.baseOffset);
    const chunk = sess.buffer.slice(startIdx);
    return {
      id: sess.id,
      cwd: sess.cwd,
      mode: sess.mode,
      processTitle: sess.processTitle,
      running: sess.running,
      exitCode: sess.exitCode,
      seq: sess.totalChars,
      chunk,
    };
  }

  async pollOutputAsync(sessionId: string, sinceSeq = 0, waitMs = 0): Promise<TerminalPollResult> {
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new Error(`Terminal session not found: ${sessionId}`);

    const cappedWait = Math.max(0, Math.min(1500, Math.floor(waitMs)));
    const hasNewData = sess.clearPending || (sinceSeq <= sess.baseOffset ? sess.buffer.length > 0 : sess.totalChars > sinceSeq);
    if (hasNewData || cappedWait === 0 || !sess.running) {
      return this.pollOutput(sessionId, sinceSeq);
    }

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sess.waiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, cappedWait);
      sess.waiters.add(finish);
    });

    if (!this.sessions.has(sessionId)) {
      return {
        id: sessionId,
        cwd: sess.cwd,
        mode: sess.mode,
        running: false,
        exitCode: sess.exitCode,
        seq: sess.totalChars,
        chunk: '',
      };
    }
    return this.pollOutput(sessionId, sinceSeq);
  }

  interruptSession(sessionId: string): TerminalSessionInfo {
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new Error(`Terminal session not found: ${sessionId}`);
    if (sess.mode === 'pty') {
      return this.writeInput(sessionId, '\x03');
    }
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
    sess.running = false;
    this.notifyWaiters(sess);
    if (sess.child) {
      try {
        if (sess.mode === 'pty' && sess.child.stdin && !sess.child.stdin.destroyed) {
          sess.child.stdin.write('K\n');
          sess.child.stdin.end();
        } else if (process.platform !== 'win32' && sess.child.pid) {
          process.kill(-sess.child.pid, 'SIGTERM');
        } else {
          sess.child.kill('SIGTERM');
        }
      } catch {
        // ignore
      }
      try {
        sess.child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.sessions.delete(sessionId);
    return { ok: true };
  }

  async openExternalTerminal(dirPath?: string): Promise<{ ok: boolean; appName?: string; error?: string }> {
    const safeCwd = this.resolveSafeCwd(dirPath);
    return openTerminalInDir(safeCwd);
  }

  disposeAll(): void {
    for (const id of [...this.sessions.keys()]) {
      this.closeSession(id);
    }
  }
}
