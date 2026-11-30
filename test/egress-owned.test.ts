import { linkSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { callTaint, EgressGuard, type TaintContext } from '../src/agent/egress';
import { realTempDir, stubHome } from './helpers';

/**
 * Files the conversation wrote itself (`cat > /tmp/debug.mjs <<EOF` on the same line, or write_file) don't count as
 * reading outside the project when they are read back: their content is what the model's own call wrote. Small models
 * debug this way, and the taint used to cost them the rest of the turn.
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

const OUTSIDE = /outside the project/;

describe('within one command line', () => {
  it('a script written by a heredoc and then run does not taint, though an older copy existed', () => {
    const line = [
      `cat > ${out}/debug.mjs <<'EOF'`,
      "import { createContext, handle } from './src/router.js';",
      '// a comment, and a # that is not one',
      'console.log(handle(createContext()) > 2 && "ok");',
      'EOF',
      `node ${out}/debug.mjs 2>&1 | head -30`,
    ].join('\n');
    expect(taintOf(line)).toBeUndefined();
  });

  it('a file truncated by >, >| or &> earlier in the line does not taint when read later', () => {
    expect(taintOf(`echo hi > ${out}/log.txt; cat ${out}/log.txt`)).toBeUndefined();
    expect(taintOf(`echo hi >| ${out}/log.txt && cat ${out}/log.txt`)).toBeUndefined();
    expect(taintOf(`ls &> ${out}/log.txt\ncat ${out}/log.txt`)).toBeUndefined();
  });

  it('>> keeps what was there, so reading the file still taints', () => {
    expect(taintOf(`echo hi >> ${out}/log.txt; cat ${out}/log.txt`)).toMatch(OUTSIDE);
  });

  it('a read before the write, or alongside it in a pipe or the background, still taints', () => {
    expect(taintOf(`cat ${out}/log.txt; echo hi > ${out}/log.txt`)).toMatch(OUTSIDE);
    expect(taintOf(`echo hi > ${out}/log.txt | cat ${out}/log.txt`)).toMatch(OUTSIDE);
    expect(taintOf(`echo hi > ${out}/log.txt & cat ${out}/log.txt`)).toMatch(OUTSIDE);
    expect(taintOf(`echo "$(cat ${out}/log.txt)" > ${out}/log.txt`)).toMatch(OUTSIDE);
  });

  it('an earlier read is matched by real path ignoring case, as on a macOS disk', () => {
    writeFileSync(join(out, 'out.txt'), 'earlier\n');
    expect(taintOf(`cat ${out}/Out.txt; : > ${out}/out.txt; cat ${out}/out.txt`)).toMatch(OUTSIDE);
    mkdirSync(join(out, 'sub'));
    expect(taintOf(`cat ${out}/sub/../log.txt; : > ${out}/log.txt; cat ${out}/log.txt`)).toMatch(OUTSIDE);
  });

  it('a write that may not run (after && or ||) does not make the file ours', () => {
    expect(taintOf(`test -e x && echo hi > ${out}/log.txt; cat ${out}/log.txt`)).toMatch(OUTSIDE);
    expect(taintOf(`test -e x || echo hi > ${out}/log.txt; cat ${out}/log.txt`)).toMatch(OUTSIDE);
  });

  it('a redirect that is only text in a here-doc body or a comment does not make the file ours', () => {
    const body = [`cat <<'EOF'`, `: > ${out}/log.txt`, 'EOF', `cat ${out}/log.txt`].join('\n');
    expect(taintOf(body)).toMatch(OUTSIDE);
    expect(taintOf(`ls # ; : > ${out}/log.txt\ncat ${out}/log.txt`)).toMatch(OUTSIDE);
  });

  it('a redirect inside a script given as a word (sh -c, eval, xargs, trap) does not make the file ours', () => {
    for (const writer of [
      `sh -c 'false && : > ${out}/log.txt'`,
      `bash -c ': > ${out}/log.txt'`,
      `eval ': > ${out}/log.txt'`,
      `echo x | xargs sh -c ': > ${out}/log.txt'`,
      `trap ': > ${out}/log.txt' EXIT`,
      `env sh -c ': > ${out}/log.txt'`,
    ])
      expect(taintOf(`${writer}; cat ${out}/log.txt`), writer).toMatch(OUTSIDE);
  });

  it('nothing is ours on a line that changes HOME, the folder or shell options', () => {
    mkdirSync(join(out, 'h'));
    writeFileSync(join(out, 'h', 'n.txt'), 'earlier\n');
    expect(taintOf(`HOME=${out}/h; : > ~/n.txt; cat ${out}/h/n.txt`)).toMatch(OUTSIDE);
    expect(taintOf(`set -C; echo hi > ${out}/log.txt; cat ${out}/log.txt`)).toMatch(OUTSIDE);
    expect(taintOf(`setopt noclobber; : > ${out}/log.txt; cat ${out}/log.txt`)).toMatch(OUTSIDE);
    expect(taintOf(`shopt -s extglob; : > ${out}/log.txt; cat ${out}/log.txt`)).toMatch(OUTSIDE);
    expect(taintOf(`echo x; cd ${out}; : > log.txt; cat ${out}/log.txt`)).toMatch(OUTSIDE);
  });

  it('a file with another hard link is not ours: its content is reachable by the other name too', () => {
    linkSync(join(out, 'log.txt'), join(out, 'other.txt'));
    expect(taintOf(`: > ${out}/log.txt; cat ${out}/log.txt`)).toMatch(OUTSIDE);
  });

  it('secrets stay secrets: a secret read after a write, a secret written then read, an outside .env', () => {
    expect(taintOf(`echo hi > ${out}/x.txt; cat ~/.ssh/id_rsa`)).toMatch(/reads secrets/);
    expect(taintOf(`echo hi > ~/.ssh/config; cat ~/.ssh/config`)).toMatch(/reads secrets/);
    writeFileSync(join(out, '.env'), 'KEY=1\n');
    expect(taintOf(`echo A=1 > ${out}/.env; cat ${out}/.env`)).toMatch(/reads secrets|environment file/);
  });
});

describe('across calls', () => {
  it('a command that wrote a file in an earlier call does not make it ours', () => {
    const g = new EgressGuard();
    g.wrote('run_command', { command: `echo hi > ${out}/log.txt` }, project);
    writeFileSync(join(out, 'log.txt'), 'hi\n');
    expect(taintOf(`cat ${out}/log.txt`, { owns: g.owns })).toMatch(OUTSIDE);
  });

  /** write_file "ran": the file holds `content`, then the guard remembers it. */
  function wroteFile(g: EgressGuard, path: string, content: string) {
    writeFileSync(path, content);
    g.wrote('write_file', { path, content }, project);
  }

  it('a file write_file wrote is ours while its content is unchanged', () => {
    const g = new EgressGuard();
    const script = join(out, 'check.mjs');
    wroteFile(g, script, 'console.log(1)\n');
    expect(taintOf(`node ${script}`, { owns: g.owns })).toBeUndefined();
    expect(callTaint('read_file', { path: script }, { cwd: project, owns: g.owns })).toBeUndefined();
    expect(taintOf(`node ${script}`)).toMatch(OUTSIDE);
    // edit_file shows what was there before the edit, so it still counts.
    expect(callTaint('edit_file', { path: script }, { cwd: project, owns: g.owns })).toMatch(OUTSIDE);
  });

  it('not once anything changed the content, even keeping the size and time', () => {
    const g = new EgressGuard();
    const script = join(out, 'check.mjs');
    wroteFile(g, script, 'console.log(1)\n');
    writeFileSync(script, 'console.log(2)\n');
    expect(taintOf(`node ${script}`, { owns: g.owns })).toMatch(OUTSIDE);
  });

  it('not when the file does not hold what write_file was given, or has another hard link', () => {
    const g = new EgressGuard();
    const notes = join(out, 'notes.md');
    writeFileSync(notes, 'something else\n');
    g.wrote('write_file', { path: notes, content: '# notes\n' }, project);
    expect(taintOf(`cat ${notes}`, { owns: g.owns })).toMatch(OUTSIDE);

    wroteFile(g, notes, '# notes\n');
    linkSync(notes, join(out, 'notes-link.md'));
    expect(taintOf(`cat ${notes}`, { owns: g.owns })).toMatch(OUTSIDE);
  });

  it('forgets ownership on /clear, and keeps only the most recent files', () => {
    const g = new EgressGuard();
    const files = Array.from({ length: 51 }, (_, i) => join(out, `f${i}.txt`));
    for (const f of files) wroteFile(g, f, `${f}\n`);
    expect(taintOf(`cat ${files[0]}`, { owns: g.owns })).toMatch(OUTSIDE);
    expect(taintOf(`cat ${files[50]}`, { owns: g.owns })).toBeUndefined();
    g.reset();
    expect(taintOf(`cat ${files[50]}`, { owns: g.owns })).toMatch(OUTSIDE);
  });
});
