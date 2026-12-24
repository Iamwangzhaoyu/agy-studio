import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../packages/server/state';
import { TerminalEngine } from '../packages/server/terminal-engine';

describe('TerminalEngine multi-session & cwd persistence', () => {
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

  it('creates sessions inside allowed roots, runs commands, persists cd, and closes cleanly', async () => {
    const sess = terminal.createSession(projDir);
    expect(sess.cwd).toBe(fs.realpathSync(projDir));

    // Test built-in cd persistence
    terminal.execCommand(sess.id, 'cd sub');
    let poll = terminal.pollOutput(sess.id, 0);
    expect(poll.cwd).toBe(fs.realpathSync(subDir));

    // Test real shell command execution & incremental output
    terminal.execCommand(sess.id, 'echo hello-agy-terminal');
    for (let i = 0; i < 30; i++) {
      poll = terminal.pollOutput(sess.id, 0);
      if (!poll.running && poll.chunk.includes('hello-agy-terminal')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(poll.chunk).toContain('hello-agy-terminal');
    expect(poll.running).toBe(false);
    expect(poll.exitCode).toBe(0);

    // Test close
    expect(terminal.closeSession(sess.id).ok).toBe(true);
    expect(terminal.listSessions().length).toBe(0);
  });
});
