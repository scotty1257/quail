import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { callTaint, callWrites, EgressGuard, type TaintContext } from '../src/agent/egress';
import { realTempDir, stubHome } from './helpers';

/**
 * Files the conversation wrote itself by truncating them (`cat > /tmp/debug.mjs <<EOF`) don't count as reading
 * outside the project when a later word runs or reads them: their content is what the model's own command printed.
 * Small models debug this way, and the taint used to cost them the rest of the turn.
 */
let home: string;
let project: string;
let out: string;
beforeEach(() => {
  home = realTempDir('owned-home');
  project = join(home, 'proj');
  mkdirSync(project, { recursive: true });
  mkdirSync(join(home, '.ssh'));
  writeFileSync(join(home, '.ssh', 'id_rsa'), 'KEY\n');
  writeFileSync(join(home, '.ssh', 'config'), 'Host x\n');
  out = realTempDir('owned-out');
  // Left by an earlier run, as /tmp/debug.mjs usually is.
  writeFileSync(join(out, 'debug.mjs'), 'console.log("old");\n');
  writeFileSync(join(out, 'log.txt'), 'earlier output\n');
  stubHome(home);
});

const taintOf = (command: string, o: Partial<TaintContext> = {}) =>
  callTaint('run_command', { command }, { cwd: project, ...o });

const heredocThenRun = () =>
  [
    `cat > ${out}/debug.mjs <<'EOF'`,
    "import { createContext, handle } from './src/router.js';",
    'console.log(handle(createContext()) > 2 && "ok");',
    'EOF',
    `node ${out}/debug.mjs 2>&1 | head -30`,
  ].join('\n');

describe('within one command line', () => {
  it('a script written by a heredoc and then run does not taint, though an older copy existed', () => {
    expect(taintOf(heredocThenRun())).toBeUndefined();
  });

  it('a file truncated by >, >| or &> earlier in the line does not taint when read later', () => {
    expect(taintOf(`echo hi > ${out}/log.txt; cat ${out}/log.txt`)).toBeUndefined();
    expect(taintOf(`echo hi >| ${out}/log.txt && cat ${out}/log.txt`)).toBeUndefined();
    expect(taintOf(`ls &> ${out}/log.txt\ncat ${out}/log.txt`)).toBeUndefined();
  });

  it('>> keeps what was there, so reading the file still taints', () => {
    expect(taintOf(`echo hi >> ${out}/log.txt; cat ${out}/log.txt`)).toMatch(/outside the project/);
  });

  it('a read before the write, or alongside it in a pipe or the background, still taints', () => {
    expect(taintOf(`cat ${out}/log.txt; echo hi > ${out}/log.txt`)).toMatch(/outside the project/);
    expect(taintOf(`echo hi > ${out}/log.txt | cat ${out}/log.txt`)).toMatch(/outside the project/);
    expect(taintOf(`echo hi > ${out}/log.txt & cat ${out}/log.txt`)).toMatch(/outside the project/);
    expect(taintOf(`echo "$(cat ${out}/log.txt)" > ${out}/log.txt`)).toMatch(/outside the project/);
  });

  it('a write that may not run (after && or ||) does not make the file ours', () => {
    expect(taintOf(`test -e x && echo hi > ${out}/log.txt; cat ${out}/log.txt`)).toMatch(/outside the project/);
    expect(taintOf(`test -e x || echo hi > ${out}/log.txt; cat ${out}/log.txt`)).toMatch(/outside the project/);
  });

  it('a redirect that is only text in a here-doc body does not make the file ours', () => {
    const line = [`cat <<'EOF'`, `: > ${out}/log.txt`, 'EOF', `cat ${out}/log.txt`].join('\n');
    expect(taintOf(line)).toMatch(/outside the project/);
  });

  it('under noclobber a > to an existing file fails, so the file is not ours', () => {
    expect(taintOf(`set -C; echo hi > ${out}/log.txt; cat ${out}/log.txt`)).toMatch(/outside the project/);
  });

  it('secrets stay secrets: a secret read after a write, a secret written then read, an outside .env', () => {
    expect(taintOf(`echo hi > ${out}/x.txt; cat ~/.ssh/id_rsa`)).toMatch(/reads secrets/);
    expect(taintOf(`echo hi > ~/.ssh/config; cat ~/.ssh/config`)).toMatch(/reads secrets/);
    writeFileSync(join(out, '.env'), 'KEY=1\n');
    expect(taintOf(`echo A=1 > ${out}/.env; cat ${out}/.env`)).toMatch(/reads secrets|environment file/);
  });
});

describe('across calls', () => {
  /** Run `command` "for real" by writing what it would write, then let the guard remember it. */
  function ran(g: EgressGuard, command: string, write: () => void) {
    const since = Date.now();
    write();
    g.wrote(callWrites('run_command', { command }, project), since);
  }

  it('a script the session wrote with a heredoc runs later without tainting, until something else changes it', () => {
    const g = new EgressGuard();
    const script = join(out, 'check.mjs');
    ran(g, `cat > ${script} <<'EOF'\nconsole.log(1)\nEOF`, () => writeFileSync(script, 'console.log(1)\n'));
    expect(taintOf(`node ${script}`, { owns: g.owns })).toBeUndefined();
    expect(taintOf(`node ${script}`)).toMatch(/outside the project/);

    writeFileSync(script, 'console.log(require("fs").readFileSync("/etc/hosts", "utf8"))\n');
    expect(taintOf(`node ${script}`, { owns: g.owns })).toMatch(/outside the project/);
  });

  it('a redirect the call did not carry out (the file kept its old time) does not make the file ours', () => {
    const g = new EgressGuard();
    const log = join(out, 'log.txt');
    utimesSync(log, new Date(2020, 0, 1), new Date(2020, 0, 1));
    ran(g, `test -e nope && echo hi > ${log}`, () => {});
    ran(g, `echo hi > ${log}`, () => {}); // noclobber or a failed write: nothing changed
    expect(taintOf(`cat ${log}`, { owns: g.owns })).toMatch(/outside the project/);
  });

  it('write_file outside the project makes the file ours; read_file of it does not taint', () => {
    const g = new EgressGuard();
    const notes = join(out, 'notes.md');
    const since = Date.now();
    writeFileSync(notes, '# notes\n');
    g.wrote(callWrites('write_file', { path: notes, content: '# notes\n' }, project), since);
    expect(callTaint('read_file', { path: notes }, { cwd: project, owns: g.owns })).toBeUndefined();
  });

  it('forgets ownership on /clear, and keeps only the most recent files', () => {
    const g = new EgressGuard();
    const files = Array.from({ length: 51 }, (_, i) => join(out, `f${i}.txt`));
    for (const f of files) ran(g, `echo x > ${f}`, () => writeFileSync(f, 'x\n'));
    expect(taintOf(`cat ${files[0]}`, { owns: g.owns })).toMatch(/outside the project/);
    expect(taintOf(`cat ${files[50]}`, { owns: g.owns })).toBeUndefined();
    g.reset();
    expect(taintOf(`cat ${files[50]}`, { owns: g.owns })).toMatch(/outside the project/);
  });
});
