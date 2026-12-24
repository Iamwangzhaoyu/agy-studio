import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../packages/server/state';
import { TerminalEngine } from '../packages/server/terminal-engine';

describe('TerminalEngine multi-session, PTY & fallback pipe mode', () => {
  let tmpDir: string;
  let projDir: string;
  let subDir: string;
  let state: StateStore;
  let terminal: TerminalEngine;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-term-test-'));
    projDir = path.join(tmpDir, 'proj');
    subDir = path.join(projDir, 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    state = new StateStore(path.join(tmpDir, 'data'));
    state.addOrActivateProject(projDir);
    terminal = new TerminalEngine(state);
  });

  afterEach(() => {
    terminal.disposeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('creates pipe fallback sessions, runs commands, persists cd, and closes cleanly', async () => {
    const sess = terminal.createSession(projDir, undefined, { preferPty: false });
    expect(sess.mode).toBe('pipe');
    expect(sess.cwd).toBe(fs.realpathSync(projDir));

    terminal.execCommand(sess.id, 'cd sub');
    let poll = terminal.pollOutput(sess.id, 0);
    expect(poll.cwd).toBe(fs.realpathSync(subDir));

    terminal.execCommand(sess.id, 'echo hello-agy-terminal');
    for (let i = 0; i < 30; i++) {
      poll = terminal.pollOutput(sess.id, 0);
      if (!poll.running && poll.chunk.includes('hello-agy-terminal')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(poll.chunk).toContain('hello-agy-terminal');
    expect(poll.running).toBe(false);
    expect(poll.exitCode).toBe(0);

    expect(terminal.closeSession(sess.id).ok).toBe(true);
    expect(terminal.listSessions().length).toBe(0);
  });

  it('spawns real interactive PTY shell with resize, raw keystroke I/O, and low-latency long-poll', async () => {
    if (process.platform === 'win32') return;
    const sess = terminal.createSession(projDir, undefined, { cols: 90, rows: 24, preferPty: true });
    expect(sess.mode).toBe('pty');
    expect(sess.running).toBe(true);
    expect(sess.fontFamily).toBeTruthy();

    expect(terminal.resizeSession(sess.id, 110, 28).ok).toBe(true);

    // Send an interactive command and collect via long-poll
    terminal.writeInput(sess.id, 'echo __AGY_PTY_OK__\r');
    let acc = '';
    let seq = 0;
    for (let i = 0; i < 12; i++) {
      const p = await terminal.pollOutputAsync(sess.id, seq, 400);
      seq = p.seq;
      acc += p.chunk;
      if (acc.includes('__AGY_PTY_OK__')) break;
    }
    expect(acc).toContain('__AGY_PTY_OK__');

    expect(terminal.closeSession(sess.id).ok).toBe(true);
    expect(terminal.listSessions().length).toBe(0);
  });
});
