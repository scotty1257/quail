import { linkSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callTaint, type TaintContext } from '../src/agent/egress';
import { realTempDir, stubHome } from './helpers';

/**
 * A log a command writes to a temp folder with `>` and reads back on the same line (`npm run dev > /tmp/vite.log 2>&1 &
 * sleep 3; cat /tmp/vite.log`) holds only what that command printed, so reading it back doesn't taint the session.
 * Small models start dev servers this way, and the taint used to put every network call behind a prompt.
 */
let home: string;
let project: string;
let out: string;
beforeEach(() => {
  home = realTempDir('redirect-log-home');
  project = join(home, 'proj');
  mkdirSync(project, { recursive: true });
  mkdirSync(join(home, '.ssh'));
  writeFileSync(join(home, '.ssh', 'id_rsa'), 'KEY\n');
  // In the home folder, since nothing in a system temp folder counts as outside the project (inTempFolder); the home
  // folder is in one here, so the rules about temp files still see these files as temp files.
  out = join(home, 'out');
  mkdirSync(out);
  stubHome(home);
  // The log as the writing command left it, and another log for the cases that read a different file.
  writeFileSync(join(out, 'vite.log'), 'ready\n');
  writeFileSync(join(out, 'other.log'), 'other\n');
});

const taintOf = (command: string, o: Partial<TaintContext> = {}) =>
  callTaint('run_command', { command }, { cwd: project, ...o });

const OUTSIDE = /outside the project/;

// Each case is a function, because `out` is only set in beforeEach.
type Line = () => string;

describe('a log the same line writes and reads back', () => {
  it.each<[string, Line]>([
    ['background server, then cat', () => `npm run dev > ${out}/vite.log 2>&1 & sleep 3; cat ${out}/vite.log`],
    ['the same with newlines', () => `npm run dev > ${out}/vite.log 2>&1 &\nsleep 3\ncat ${out}/vite.log`],
    ['tail after a failed test run', () => `npm test > ${out}/vite.log 2>&1; tail -20 ${out}/vite.log`],
    ['both streams with &>', () => `npm test &> ${out}/vite.log; cat ${out}/vite.log`],
  ])('does not taint: %s', (_, line) => {
    expect(taintOf(line())).toBeUndefined();
  });

  it.each<[string, Line]>([
    ['no writer on the line', () => `cat ${out}/vite.log`],
    ['read before the write', () => `cat ${out}/vite.log; echo hi > ${out}/vite.log`],
    ['append keeps the old content', () => `echo hi >> ${out}/vite.log; cat ${out}/vite.log`],
    ['a different file is read', () => `npm test > ${out}/vite.log; cat ${out}/other.log`],
    ['the path is not spelled the same', () => `npm test > ${out}/vite.log; cat ${out}/./vite.log`],
    ['a folder change in front', () => `cd ${out} && npm test > vite.log; cat vite.log`],
    ['the writer nested in sh -c', () => `sh -c 'npm test > ${out}/vite.log'; cat ${out}/vite.log`],
    ['a pipe runs the reader alongside the writer', () => `npm test > ${out}/vite.log | cat ${out}/vite.log`],
  ])('still taints: %s', (_, line) => {
    expect(taintOf(line())).toMatch(OUTSIDE);
  });

  it('still taints a file outside the project that is not in a system temp folder', (ctx) => {
    // Under the real temp folder (/var/folders on macOS, /tmp on Linux) home/proj2 would count as a temp file, so
    // TMPDIR moves the temp folder to OUT, as the owned-script tests do.
    if (['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp'].some((r) => home.startsWith(`${r}/`))) ctx.skip();
    const proj2 = join(home, 'proj2');
    mkdirSync(proj2);
    writeFileSync(join(proj2, 'vite.log'), 'ready\n');
    vi.stubEnv('TMPDIR', out);
    try {
      expect(taintOf(`npm test > ${proj2}/vite.log; cat ${proj2}/vite.log`)).toMatch(OUTSIDE);
    } finally {
      vi.unstubAllEnvs(); // the next test's temp folders must not land inside OUT
    }
  });

  it('still taints a log with another hard link: its content is reachable by the other name too', () => {
    linkSync(join(out, 'vite.log'), join(out, 'other-name'));
    expect(taintOf(`npm test > ${out}/vite.log; cat ${out}/vite.log`)).toMatch(OUTSIDE);
  });

  it('a secret read on the line still taints', () => {
    expect(taintOf(`cat ${home}/.ssh/id_rsa > ${out}/k; cat ${out}/k`)).toMatch(/secret/);
  });
});
