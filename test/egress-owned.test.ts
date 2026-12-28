import { existsSync, linkSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callTaint, EgressGuard, type TaintContext } from '../src/agent/egress';
import { realTempDir, stubHome } from './helpers';
// The built-in tools register their traits as their modules load; these tests name them only.
import '../src/modes';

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
  // In the home folder, since nothing in a system temp folder counts as outside the project (inTempFolder); the home
  // folder is in one here, so the rules about temp files still see these files as temp files.
  out = join(home, 'out');
  mkdirSync(out);
  // Left by an earlier run, as /tmp/debug.mjs usually is.
  writeFileSync(join(out, 'debug.mjs'), 'console.log("old");\n');
  writeFileSync(join(out, 'log.txt'), 'earlier output\n');
  stubHome(home);
});

const taintOf = (command: string, o: Partial<TaintContext> = {}) =>
  callTaint('run_command', { command }, { cwd: project, ...o });

const OUTSIDE = /outside the project/;

describe('within one command line', () => {
  /** `cat > OUT/debug.mjs <<'EOF'`, a body, `EOF`, then `run`. */
  const script = (run: string, head = `cat > ${out}/debug.mjs <<'EOF'`, end = 'EOF') =>
    [head, "import { handle } from './src/router.js';", '// a # comment', 'console.log(handle() > 2);', end, run].join(
      '\n',
    );

  it('a script written by a heredoc and then run does not taint, though an older copy existed', () => {
    expect(taintOf(script(`node ${out}/debug.mjs`))).toBeUndefined();
    expect(taintOf(script(`node ${out}/debug.mjs 2>&1 | head -30`))).toBeUndefined();
  });

  it('in each spelling of the trusted shape', () => {
    for (const head of [
      `cat > ${out}/debug.mjs <<EOF`,
      `cat >${out}/debug.mjs << "EOF"`,
      `cat <<'EOF' > ${out}/debug.mjs`,
    ])
      expect(taintOf(script(`node ${out}/debug.mjs`, head)), head).toBeUndefined();
  });

  it('only a later word spelled exactly as the written path is ours', () => {
    // On a case-sensitive disk (Linux) DEBUG.mjs is another file, and a file that isn't there reveals nothing.
    if (!existsSync(join(out, 'DEBUG.mjs'))) writeFileSync(join(out, 'DEBUG.mjs'), 'console.log("other");\n');
    for (const read of [`${out}/DEBUG.mjs`, `${out}/./debug.mjs`, `${out}//debug.mjs`, `${out}/debug.mjs/`])
      expect(taintOf(script(`node ${read}`)), read).toMatch(OUTSIDE);
    expect(taintOf(script(`cat ${out}/log.txt`))).toMatch(OUTSIDE);
  });

  it('anything before `cat >` makes nothing ours', () => {
    for (const before of ['true; ', 'x=1 ', `alias z='false &&'\n`, 'set -C; ', `cd ${project} && `, ' '])
      expect(taintOf(before + script(`node ${out}/debug.mjs`)), before).toMatch(OUTSIDE);
  });

  // The second security review: each fooled a general reading of the line, and each must taint.
  const tricks: [string, () => string][] = [
    ['a quoted set -C (noclobber makes the > fail)', () => `'set' -C; : > ${out}/log.txt; cat ${out}/log.txt`],
    ["set split by '' quotes", () => `se''t -C; : > ${out}/log.txt; cat ${out}/log.txt`],
    ['a quoted ~, which is a folder named ~', () => `: > "~/n.txt"; cat ~/n.txt`],
    ['a carriage return that ends a word for quail only', () => `: > ${out}/log.txt\r; cat ${out}/log.txt`],
    [
      'a carriage return in the trusted shape',
      () => `cat > ${out}/log.txt <<'EOF'\nx\nEOF\r\nEOF\ncat ${out}/log.txt\r`,
    ],
    ['a terminator with a trailing space', () => script(`node ${out}/debug.mjs`, undefined, 'EOF ')],
    ['a terminator with a leading tab in a plain <<', () => script(`node ${out}/debug.mjs`, undefined, '\tEOF')],
    ["$'\\'' then a comment", () => `echo $'\\'' # ; : > ${out}/log.txt\ncat ${out}/log.txt`],
    ['an alias defined earlier', () => `alias z='false &&'\nz : > ${out}/log.txt\ncat ${out}/log.txt`],
  ];
  it.each(tricks)('%s taints', (_, line) => {
    writeFileSync(join(home, 'n.txt'), 'earlier\n');
    expect(taintOf(line())).toMatch(/outside the project|secret/);
  });

  // An unquoted body is expanded before the file is emptied (`cat <<EOF > PATH`) or while it is written, so a
  // `$(cat PATH)` there copies the old content in: only words after the terminator may count the file as ours.
  it.each([
    ['cat <<EOF > PATH', (f: string) => `cat <<EOF > ${f}`],
    ['cat > PATH <<EOF', (f: string) => `cat > ${f} <<EOF`],
  ])('an unquoted body that reads the file taints (%s)', (_, head) => {
    const f = `${out}/debug.mjs`;
    expect(taintOf([head(f), `$(cat ${f})`, 'EOF', `cat ${f}`].join('\n'))).toMatch(OUTSIDE);
    expect(taintOf([head(f), `$(cat ${f})`, 'EOF', `node ${f}`].join('\n'))).toMatch(OUTSIDE);
  });

  // A quoted body isn't expanded, but it is the script that runs next, so its words are checked as before.
  it.each([
    ["cat <<'EOF' > PATH", (f: string) => `cat <<'EOF' > ${f}`],
    ["cat > PATH <<'EOF'", (f: string) => `cat > ${f} <<'EOF'`],
  ])('a quoted body naming an outside file taints; one naming project files does not (%s)', (_, head) => {
    const f = `${out}/x.sh`;
    writeFileSync(f, 'echo old\n'); // left by an earlier run
    expect(taintOf([head(f), `cat ${out}/log.txt`, 'EOF', `sh ${f}`].join('\n'))).toMatch(OUTSIDE);
    expect(taintOf([head(f), `$(cat ${f})`, 'EOF', `sh ${f}`].join('\n'))).toMatch(OUTSIDE);
    expect(taintOf([head(f), 'cat ./src/router.js', 'EOF', `sh ${f}`].join('\n'))).toBeUndefined();
  });

  // The body of a quoted here-doc written to a program file that node or python runs is that program's text, not
  // shell. A JavaScript template literal around Python source (backticks, quotes, `<`) read as a command
  // substitution whose path quail "can't follow", and every network call asked from then on.
  describe('a quoted body that is program text', () => {
    /** Read as shell, it names a file outside the project; as program text, that is only a string in it. */
    const pythonInJs = () =>
      [
        'writeFileSync(py, `#!/usr/bin/env python3',
        'def send(kind, payload=b""):',
        '    sys.stdout.buffer.write(struct.pack("<I", len(payload) + 1) + kind + payload)',
        '    sys.stdout.buffer.flush()',
        `log = os.path.join("", "${out}/log.txt")`,
        'send(b"R")',
        'def on_int(signum, frame):',
        '    print("GOT SIGINT", file=sys.stderr)',
        '    raise KeyboardInterrupt',
        'signal.signal(signal.SIGINT, on_int)',
        '`);',
      ].join('\n');
    const write = (file: string, run: string, o: { head?: string; body?: string } = {}) =>
      [o.head ?? `cat > ${file} <<'EOF'`, o.body ?? pythonInJs(), 'EOF', run].join('\n');

    it('does not taint when node runs it', () => {
      const file = `${out}/new.mjs`;
      expect(taintOf(write(file, `node ${file}`))).toBeUndefined();
      expect(taintOf(write(`${out}/debug.mjs`, `node ${out}/debug.mjs 2>&1 | head -5`))).toBeUndefined();
    });

    it('does not taint after a leading cd into the project', () => {
      const file = `${out}/new.mjs`;
      expect(taintOf(`cd ${project} && ${write(file, `node ${file}`)}`)).toBeUndefined();
    });

    it('does not taint a python file that python runs', () => {
      const file = `${out}/probe.py`;
      expect(taintOf(write(file, `python3 ${file}`, { body: pythonInJs() }))).toBeUndefined();
    });

    // Each way the body could still run as shell keeps the body's words checked, so the file it names counts.
    it.each([
      ['a shell runs the file', (f: string) => `sh ${f}`],
      ['the file is run directly', (f: string) => f],
      ['the file is never run on this line', () => 'true'],
      ['a program that runs it is hidden behind a substitution', (f: string) => `$(echo node) ${f}`],
    ])('still taints when %s', (_, run) => {
      const file = `${out}/new.mjs`;
      expect(taintOf(write(file, run(file)))).toMatch(OUTSIDE);
    });

    it('still taints an unquoted body, which the shell expands as it writes', () => {
      const file = `${out}/new.mjs`;
      expect(taintOf(write(file, `node ${file}`, { head: `cat > ${file} <<EOF` }))).toMatch(OUTSIDE);
    });

    it('still taints a script file that a shell program name does not match', () => {
      const file = `${out}/new.sh`;
      expect(taintOf(write(file, `node ${file}`))).toMatch(OUTSIDE);
    });
  });

  it('a body that never ends, a path that is not a plain word, or <<- makes nothing ours', () => {
    expect(taintOf(`cat > ${out}/debug.mjs <<'EOF'\nx\nnode ${out}/debug.mjs`)).toMatch(OUTSIDE);
    expect(taintOf(script(`node ${out}/debug.mjs`, `cat > ${out}/debug.mjs <<-'EOF'`))).toMatch(OUTSIDE);
    expect(taintOf(script(`node "${out}/debug.mjs"`, `cat > "${out}/debug.mjs" <<'EOF'`))).toMatch(OUTSIDE);
  });

  it('a file with another hard link is not ours: its content is reachable by the other name too', () => {
    linkSync(join(out, 'debug.mjs'), join(out, 'other.mjs'));
    expect(taintOf(script(`node ${out}/debug.mjs`))).toMatch(OUTSIDE);
  });

  // The sandbox may deny a write outside the project and the temp folders, leaving the old file to be read.
  it('only a file in a system temp folder is ours, not one elsewhere outside the project', (ctx) => {
    // With TMPDIR at OUT, the rest of the home folder is outside every temp folder, unless the system's own temp
    // folder is /tmp or /var/tmp, as on Linux: then there is nowhere else to put it.
    if (['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp'].some((r) => home.startsWith(`${r}/`))) ctx.skip();
    writeFileSync(join(home, 'notes.txt'), 'private\n');
    const notes = `${home}/notes.txt`;
    vi.stubEnv('TMPDIR', out);
    try {
      expect(taintOf(script(`cat ${notes}`, `cat > ${notes} <<'EOF'`))).toMatch(OUTSIDE);
      expect(taintOf(script(`node ${out}/debug.mjs`))).toBeUndefined();
    } finally {
      vi.unstubAllEnvs(); // the next test's temp folders must not land inside OUT
    }
  });

  it('a change of folder after the terminator, or of HOME, CDPATH or PWD on the line, makes nothing ours', () => {
    for (const run of ['cd', `pushd ${out}`, 'popd', `HOME=${out}`, 'CDPATH=/tmp true'])
      expect(taintOf(script(`${run}\nnode ${out}/debug.mjs`)), run).toMatch(OUTSIDE);
  });

  it('a file another user owns is not ours: a > to it can fail in a sticky temp folder', () => {
    const uid = process.getuid?.() ?? 0;
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    try {
      expect(taintOf(script(`node ${out}/debug.mjs`))).toMatch(OUTSIDE);
    } finally {
      spy.mockRestore();
    }
    expect(taintOf(script(`node ${out}/debug.mjs`))).toBeUndefined();
  });

  it('secrets stay secrets: a secret read after the script, a secret or an outside .env as the file', () => {
    expect(taintOf(script('cat ~/.ssh/id_rsa'))).toMatch(/reads secrets/);
    expect(taintOf(script(`cat ${home}/.ssh/config`, `cat > ${home}/.ssh/config <<'EOF'`))).toMatch(/reads secrets/);
    writeFileSync(join(out, '.env'), 'KEY=1\n');
    expect(taintOf(script(`cat ${out}/.env`, `cat > ${out}/.env <<'EOF'`))).toMatch(/environment file/);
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
