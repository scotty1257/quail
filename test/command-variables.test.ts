import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decide } from '../src/settings';
import { classifyCommand, commandNetworkReason, commandReadTaint } from '../src/tools/classify';

// A variable a line sets is no program (`OUT=$PWD/out; mkdir -p out`), and a file a line writes is where its variable
// leads, not any path the line reads (#527). What the variables do lead to still counts.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-variables-')));
const home = join(root, 'home');
const project = join(home, 'proj');

beforeAll(() => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
  vi.stubEnv('PATH', `${home}/bin:/usr/bin:/bin`);
  vi.stubEnv('OUT', undefined);
  vi.stubEnv('BREW_PREFIX', '/usr/local');
  for (const folder of ['bin', '.ssh', 'proj/src']) mkdirSync(join(home, folder), { recursive: true });
  writeFileSync(join(project, '.env.dev'), 'PORT=3000\nAPI_URL=http://localhost:$PORT\nexport NODE_ENV=dev\n');
  writeFileSync(join(home, 'notes.txt'), 'x');
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const asks = (command: string) => classifyCommand(command, project).danger;

describe('a variable that is only set is no program', () => {
  it.each([
    'OUT=$PWD/out; mkdir -p out',
    'OUT=$PWD/out',
    'OUT="$PWD/out" && mkdir -p "$OUT"',
    'OUT=$PWD/out npm run build',
    'NODE_ENV=$MODE npm test',
    'CFLAGS="$CFLAGS -O2" CC=clang make',
    'NODE_OPTIONS="$NODE_OPTIONS --max-old-space-size=4096" npm run build',
    'PYTHONPATH=$PWD python3 a.py',
    'A=$X B=$Y node a.js',
    'x+=$y; echo $x',
    'for f in a b; do g=$f.txt; cat $g; done',
    '. ./.env.dev && npm test',
    'case $MODE in dev) npm run dev;; *) npm test;; esac',
    'case "$OSTYPE" in darwin*) ls;; esac',
  ])('%s', (command) => {
    expect(asks(command)).toBeUndefined();
  });

  it.each([
    ['$x', /named by a variable/],
    ['x=$y; $x', /named by a variable/],
    ['A=$B $C x', /named by a variable/],
    ['A=$B "$C"', /named by a variable/],
    ['a=rm; b=$a; $b -r src', /named by a variable/],
    ['$x=1', /named by a variable/],
    ['x[$i]=1', /named by a variable/], // the shell runs what a key holds
    ['A=$B npm run $C', /npm with a variable in it/],
    ['A=$B rm $C', /rm with a variable in it/],
    ['timeout $T npm test', /npm with a variable in it/], // $T can hold more words than one
    ['A=$B rm -rf src', /delete/],
    ['A=$B git push', /git command/],
    ['PATH=$X:$PATH ls', /sets PATH/],
    ['PATH=$X', /sets PATH/],
    ['BASH_ENV=$X bash a.sh', /sets BASH_ENV/],
    ['commands[cat]=$X', /sets commands/],
    ['case $MODE in dev) $RUN dev;; esac', /named by a variable/],
    ['case x in x) $RUN;; esac', /named by a variable/],
    ['case $x in rm) rm -rf src;; esac', /delete/],
    ['EDITOR=$X git commit', /named by a variable/],
    ['CC=$X make', /named by a variable/],
    ['A=1 SHELL=$X make', /named by a variable/],
    ['RUSTC_WRAPPER=$X cargo build', /named by a variable/],
    ['LD_PRELOAD=$PWD/x.so ls', /named by a variable/],
    ['x=$(ls)', /substitution/],
    ['x=`ls`', /substitution/],
    ['f() { a=$*; find $a; }; f src -delete', /passes on the words/],
  ])('but %s asks', (command, reason) => {
    expect(asks(command)).toMatch(reason);
  });

  it('for the permission rules and the check after a secret too', () => {
    const rules = { allow: [], deny: ['run_command(curl*)'], ask: [] };
    const decided = (command: string) => decide(rules, 'run_command', { command }, project);
    expect(decided('OUT=$PWD/out; mkdir -p out')).toBeUndefined();
    expect(decided('x=$y; $x')).toBe('ask');
    expect(decided('A=$B curl http://x')).toBe('deny');
    expect(commandNetworkReason('X=$Y; ls')).toBeUndefined();
    expect(commandNetworkReason('X=$Y; $X')).toMatch(/named by a variable/);
    expect(commandNetworkReason('X=$Y curl http://x')).toMatch(/curl reaches the network/);
  });
});

describe('a file named by a variable is where the variable leads', () => {
  it.each([
    'python3 a.py --input /usr/share/dict/words --output "$OUT"',
    'OUT=out; python3 a.py --input /usr/share/dict/words --output "$OUT"',
    'OUT=$PWD/out; cp /usr/share/dict/words $OUT/words',
    'for f in a b; do cp /usr/share/dict/words $f.txt; done',
    'D=src; touch $D/a.ts; head -1 /etc/hosts',
    'a=out; b=$a/x; c=$b/y; mkdir -p $c; head -1 /etc/hosts',
    'd=out; d=src; touch $d/x; head -1 /etc/hosts',
    'f() { local d=out; mkdir -p $d; }; f; head -1 /etc/hosts',
    'chmod +x *.sh; cat /etc/hosts',
    'while read -r w; do echo $w; done < /usr/share/dict/words; touch $OUT/done',
  ])('%s', (command) => {
    expect(asks(command)).toBeUndefined();
  });

  it.each([
    'd=/etc; cp a $d/hosts',
    'd=/etc; f=$d/hosts; cp a $f',
    'a=/usr; b=$a/local; c=$b/share; touch $c/x',
    'd=out; d=/etc; touch $d/x',
    'd=/etc; d=out; touch $d/x', // every value counts, whichever comes last
    'd=$(brew --prefix); touch $d/x',
    'echo /etc | read d; touch $d/x',
    'f() { d=/etc; touch $d/x; }; f',
    'f() { local d=/etc; local e=$d/x; touch $e; }; f',
    'd=/usr; b=$d/local; touch "$b/x"',
    'a=$HOME; b=$a/bin; cp x $b/cat',
    'b=~/bin; cp x $b/cat',
    'export d=/etc; touch $d/x',
    'for d in src /etc; do touch $d/x; done',
    'for D in src /etc; do touch $D/x; done',
    'cp a $BREW_PREFIX/bin/cat', // from quail's own environment, which the command gets
    "FILES='a /etc/x'; touch $FILES",
    'd=/etc; git -C $d clone https://x.dev/y/z.git',
    'd=/etc; tar -xzf a.tgz -C $d',
    'd=/etc; env -C $d touch x',
    'env -C $UNSET touch x; ls /etc',
    // What the variable holds can't be told, so any path on the line may be it.
    'echo /etc/hosts | while read f; do touch $f; done',
    'printf -v d /etc; touch $d/x',
    'd=/usr; d+=/local; touch $d/x',
    'set -- /etc/x; touch $1',
    'f() { touch $1; }; f /etc/x',
  ])('but %j asks', (command) => {
    expect(asks(command)).toBeTruthy();
  });

  it.each([
    'x=-delete; find src $x',
    'ARGS="-name \'*.log\' -delete"; find . $ARGS',
    "act='-exec rm {} +'; find . -name x $act",
  ])('and %s deletes', (command) => {
    expect(asks(command)).toMatch(/delete/);
    expect(asks(command.replace(/-delete|-exec rm/, '-print'))).toBeUndefined();
  });

  // `~/bin` is on PATH, and the project is a folder beside it. Every variable in a word counts, not only its first.
  it.each([
    'd=../bin; cp a $PWD/$d/cat',
    'a=$PWD; b=../bin; cp x $a/$b/cat',
    'd=../../bin; cp a src/$d/cat',
    'a=src; b=/../../bin; cp x $a$b/cat',
    'echo ../bin/cat | while read -r f; do cp a "$PWD/$f"; done',
    'HOME=$PWD/out cp a $HOME/bin/cat', // the shell fills in the words before it sets HOME
    // Only a `..` leads out of the folder written before the variable, so that is what counts there.
    'echo ../../bin/cat | while read -r f; do cp a src/$f; done',
    'D=src; echo ../../bin/cat | while read -r f; do cp a "$D/$f"; done',
    'echo /../../bin/cat | while read -r f; do cp a src$f; done',
    'echo .. ../bin/cat | while read -r a b; do cp x src/$a/$b; done',
    'set -- ../../bin/cat; cp a src/$1',
    'set -- ../../bin/cat; cp a "src/$@"',
    'a=(../../bin/cat); cp x src/$a',
    // Of several words only the first stands after the folder.
    'set -- a /etc/hosts; touch $PWD/$@',
    'set -- a /etc/hosts; touch "$PWD/$@"',
    'set -- a /etc/hosts; touch $PWD/$*',
    'a=(x /etc/hosts); touch $PWD/$a',
    'a=(x /etc/hosts); b=$a; touch src/$b',
    'set -A a x /etc/hosts; touch $PWD/$a',
    'echo x /etc/hosts | read -A a; touch $PWD/$a',
    'a=(x); a[2]=/etc/hosts; touch $PWD/$a',
    'echo x /etc/hosts | read -A; touch $PWD/$reply',
    'set -- x $HOME/bin/cat; touch $PWD/$@',
    'D=src; set -- x ../bin/cat; touch "$D/$@"',
    'D=src; a=(x ../bin/cat); touch $D/$a',
    // bash splits what `read` and `printf` store, where it is not in quotes.
    'echo x /etc/hosts | while read -r f; do touch $PWD/$f; done',
    'echo x /etc/hosts | while read -r f; do touch $PWD/$f; echo "$PWD/$f"; done',
    "printf -v d 'x %s' /etc/hosts; touch $PWD/$d",
    'IFS=,; d=a,/etc/hosts; touch $d',
    'IFS=x; d=ax/etc/hosts; touch $d',
    'IFS=$SEP; d=a,/etc/hosts; touch $d',
    'cp a $commands[cat]; ls /usr/bin', // zsh's own table: the path of a program
    'touch $module_path/x; ls /usr/lib',
    'touch $BASH; ls /bin/sh', // bash's own path
    'BREW_PREFIX=out cp a $BREW_PREFIX/x', // and so with any variable that has a value before the line
    'set -- /usr/; touch $1bin/cat', // `$1`, and then `bin/cat`
    `for f in ${Array.from({ length: 70 }, (_, i) => `f${i}`).join(' ')} /../../bin/cat; do cp a src$f; done`, // more than quail lists
  ])('a later variable, IFS and a table count too: %j', (command) => {
    expect(asks(command)).toMatch(/system path|programs are installed/);
  });

  it.each(['x=-del; y=ete; find src $x$y', 'x=ete; find src -del$x', 'IFS=,; x=-name,a,-delete; find src $x'])(
    'and %s deletes too',
    (command) => {
      expect(asks(command)).toMatch(/delete/);
    },
  );

  // Where a variable leads that the line doesn't set isn't known, so what follows it is no path from the root.
  it.each([
    'for f in a b; do touch "$TMPDIR/$f"; done',
    'echo "$REGISTRY/$APP:$TAG"',
    'docker push "$REGISTRY/app:$TAG"',
    'ls "$OUT/$NAME"',
    'R=$PWD; for f in a b; do mkdir -p "$R/out/$f"; done',
  ])('two variables in a word are no secret and no file outside the project: %j', (command) => {
    expect(asks(command)).toBeUndefined();
    expect(commandReadTaint(command, project)).toBeUndefined();
  });

  it.each([
    'a=(/etc/hosts); touch $a',
    'a=("/etc/hosts"); touch $a',
    'local -a a=(/etc/hosts); touch $a',
    'a=(src); a+=(/etc/hosts); touch $a',
    'a=(/etc/hosts); b=$a; touch $b',
  ])('the first word of a list counts as the others do: %s', (command) => {
    expect(asks(command)).toMatch(/system path/);
  });

  it.each(['a=(src out); mkdir -p $a', 'a=(/etc/hosts); cat $a; touch out'])('but %s runs', (command) => {
    expect(asks(command)).toBeUndefined();
  });

  it.each([
    'S=/usr/share/dict; T=out; for f in a b; do cp "$S/$f" "$T/$f"; done',
    'while read -r f; do cp "/usr/share/dict/$f" "$PWD/out/$f"; done < list',
    'T=out; ls /usr/share/dict | while read -r f; do cp "/usr/share/dict/$f" "$T/$f"; done',
    'T=out; ls ../other | while read -r f; do cp "../other/$f" "$T/$f"; done',
    'echo /etc/hosts | while read -r f; do touch "$PWD/$f"; done', // $PWD//etc/hosts
  ])('and a system file that is only read does not make the copies of it ask: %s', (command) => {
    expect(asks(command)).toBeUndefined();
  });

  it('so a secret split over two variables is one', () => {
    expect(asks('a=$HOME; b=$a/.config; cat $b/gh/hosts.yml')).toMatch(/gh/);
    expect(asks('d=$HOME; grep -r token $d')).toBeTruthy();
  });

  it('and a file outside the project counts as read', () => {
    const taint = (command: string) => commandReadTaint(command, project);
    expect(taint('d=$HOME; cat $d/notes.txt')).toMatch(/notes\.txt|outside the project/);
    expect(taint('d=$PWD; cat $d/a.ts')).toBeUndefined();
  });
});
