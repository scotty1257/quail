import { afterEach, describe, expect, it, vi } from 'vitest';
import { decide, type Rules } from '../src/settings';
import { type ClassifyOptions, classifyCommand, commandReadTaint } from '../src/tools/classify';
import { sensitiveTextReason } from '../src/tools/sensitive';
import { parseShellLine, unwrapCommand } from '../src/tools/shellwords';

// The always-ask layer that protects auto mode: what makes run_command ask even when auto mode would run it.
const asks = (command: string, o?: ClassifyOptions) => classifyCommand(command, undefined, o).danger;
const rules = (deny: string[], ask: string[] = []): Rules => ({ allow: [], deny, ask });
const run = (r: Rules, command: string) => decide(r, 'run_command', { command }, '/proj');

describe('any line that names a secret or a file that runs later asks', () => {
  it.each([
    'cat ~/.ssh/id_rsa',
    'cat $HOME/.AWS/credentials',
    'gpg --homedir ~/.gnupg --export-secret-keys',
    'kubectl --kubeconfig ~/.kube/config get pods',
    'cat ~/.netrc',
    'cat ~/.npmrc',
    'cat ~/.pypirc',
    'cat ~/.git-credentials',
    'cat ~/.pgpass',
    'cat credentials.json',
    'cat /proc/self/environ',
    'security dump-keychain ~/Library/Keychains/login.keychain-db',
    'cat ~/.config/gh/hosts.yml',
    'ls ~/.config/gcloud',
    'cat ~/.azure/accessTokens.json',
    'cat ~/.zsh_history',
    'cp evil vendor/lib/.git/hooks/pre-commit',
    'cat .git/config',
    'cp evil .husky/pre-commit',
    'cat .quail/settings.toml',
    'cat .envrc',
    'git -c core.hooksPath=x commit',
    'git config core.hooksPath x',
    'cat $(git rev-parse --git-path hooks/pre-commit)',
    'git rev-parse --git-path hooks',
    'echo x > .git/hooks/pre-commit',
    'sqlite3 money.db .dump',
    'cd "$D" && cp money.db-wal /tmp/x',
    'ls money-backups',
    'cd "$D" && sqlite3 quail.db .dump',
    'cp "$D"/quail.db.corrupt-17 /tmp/x',
  ])('%j', (command) => {
    expect(asks(command)).toBeTruthy();
  });
});

// People export API keys in these; a model once read ~/.zshrc looking for one.
describe("quail's own history of what was typed", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [`python3 -c "print(open('/data/quail-x/history.jsonl').read())"`, '/data/quail-x'],
    [`python3 -c "print(open('/DATA/quail-x/History.jsonl').read())"`, '/data/quail-x'],
    [`node -e "readFileSync(homedir() + '/.local/share/quail/history.jsonl')"`, ''],
  ])('asks, also from inline code: %s', (command, folder) => {
    vi.stubEnv('QUAIL_DATA_DIR', folder);
    vi.stubEnv('XDG_DATA_HOME', '');
    expect(asks(command)).toContain('history.jsonl');
  });

  it.each([
    'cat history.jsonl',
    `python3 -c "print(open('data/history.jsonl').read())"`,
    'wc -l /work/quail/history.jsonl',
  ])("a project's own does not: %s", (command) => {
    expect(asks(command)).toBeUndefined();
  });
});

describe('a quail command that prints saved conversations asks like a read of quail.db', () => {
  it.each([
    'quail sessions',
    'quail sessions search salary',
    'quail -r 1a2b3c4d -p "what did I earn?"',
    'quail --resume 1a2b3c4d',
    'quail --resume=1a2b3c4d',
    'quail -r1a2b3c4d',
    'quail -c -p "say it again"',
    'quail --continue',
    'npx quail sessions list 5',
    'node dist/quail.js sessions',
    './dist/quail.js sessions',
    'npx tsx src/cli.tsx sessions',
    'npx tsx watch src/cli.tsx sessions',
    'node --import tsx src/cli.tsx sessions',
    'npx --yes quail sessions',
    'npm exec quail -- sessions',
    'env A=1 quail sessions',
    's=sessions; quail $s',
    'cd src && quail sessions',
    'quail bench export 1a2b3c4d',
    "sh -c 'quail sessions | head'",
  ])('%s', (command) => {
    expect(classifyCommand(command, process.cwd()).danger).toContain('saved conversations');
    expect(commandReadTaint(command, process.cwd())).toContain('saved conversations');
  });

  it.each([
    'quail --version',
    'quail doctor',
    'quail models',
    'quail -p "hi"',
    'quail bench verify',
    'quail -p "sessions"',
    'quail -p "-c"',
    'npx vitest run quail -c vitest.config.ts',
    'npx vitest run quail sessions',
    'node scripts/x.js quail sessions',
    'quail -- -c',
    'ls src/sessions',
    'cat docs/quail.md',
  ])('and any other does not: %s', (command) => {
    expect(classifyCommand(command, process.cwd()).danger ?? '').not.toContain('saved conversations');
  });
});

describe('a line that names a shell startup file asks', () => {
  // The path check can't follow `cd ~` or a quoted $HOME; only the text backstop catches these.
  it.each([
    ['cd ~ && cat .zshrc', '.zshrc'],
    ['cat "$HOME"/.bashrc', '.bashrc'],
    ['cat ~/.profile', '.profile'],
    ['source ~/.zshrc', '.zshrc'],
    ["grep KEY '/Users/me/.config/fish/config.fish'", 'config.fish'],
  ])('%j', (command, file) => {
    const verdict = classifyCommand(command);
    expect(verdict.safe).toBe(false);
    expect(verdict.danger).toContain(file);
    expect(sensitiveTextReason(command)).toMatch(/shell startup file/);
  });

  // Matched as a whole file name: `.profile` as a substring is in many ordinary names.
  it.each(['go tool pprof cpu.profile', 'node webpack.profile.js', 'ls ~/.profile.d/', 'cat src/x.zshrc.bak'])(
    '%j is not a shell startup file',
    (command) => {
      expect(sensitiveTextReason(command)).toBeUndefined();
      expect(classifyCommand(command).danger ?? '').not.toMatch(/shell startup/);
    },
  );
});

describe('an opaque line that can hide a path or a command asks', () => {
  it.each([
    'echo $(whoami) > out.txt',
    'echo `whoami` > out.txt',
    'echo ${USER} > out.txt',
    'x=a$IFS; echo $x > out.txt',
    'cat ~other/notes > out.txt',
    'ls ~+ > out.txt',
    'ls ~- > out.txt',
    'eval "$X"',
    'cd /usr/local && ls > out.txt',
    'pushd /tmp > /dev/null',
    'popd > /dev/null',
    'git -C ../other log > out.txt',
    'cat <<< hi',
  ])('%j', (command) => {
    expect(asks(command)).toBeTruthy();
  });
});

describe('a pipe into a shell asks', () => {
  it.each([
    'echo "rm x" | sh',
    'cat script | bash',
    'cat script | zsh',
    'cat script | fish',
    'cat script | dash',
    'cat script | /bin/sh',
    'cat script | sh -s',
    'cat script 2>&1 | bash',
    'cat script | bash -v',
    'cat script | bash -x',
    'cat script | bash -e',
    'cat script | sh -e -x',
  ])('%j', (command) => {
    expect(asks(command)).toBeTruthy();
  });
});

describe('ordinary pipelines and redirects still run unasked in auto mode', () => {
  it.each([
    'npm test 2>&1 | tail -20',
    'ls | head',
    'npm run build > build.log 2>&1',
    'make 2>&1 | tee build.log',
    'echo $HOME > out.txt',
    'git log --oneline | head -5',
    'rg -n foo src | wc -l',
    'npm test -- test/hooks.test.ts',
    'cat src/hooks/useAuth.ts',
    'python3 --version',
    "node -e 'console.log(1)'",
  ])('%j', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});

describe('danger checks see brace expansions', () => {
  it.each(['rm {-rf,x}', 'rm -{r,f} x', 'git pus{h,h} origin', '{{rm,a},b} -rf x', 'rm x -rf', 'r{m,} -rf x'])(
    '%j',
    (command) => {
      expect(asks(command)).toBeTruthy();
    },
  );
  it('deny rules see them too', () => {
    expect(run(rules(['run_command(git push*)']), 'git pus{h,h} origin')).toBe('deny');
    expect(run(rules(['run_command(rm -rf*)']), 'rm {-rf,x}')).toBe('deny');
    expect(run(rules(['run_command(rm*)']), '{{rm,a},b} -rf x')).toBe('deny');
  });
});

describe('danger checks fail closed on variables', () => {
  it.each(['a=-rf; rm $a x', 'X=push; git $X origin', 'c=rm; $c -rf x', 'echo x > $TARGET'])('%j', (command) => {
    expect(asks(command)).toBeTruthy();
  });
  it('a deny rule asks when the program is a variable', () => {
    expect(run(rules(['run_command(rm*)']), 'c=rm; $c x')).toBe('ask');
    expect(run(rules([], ['run_command(rm*)']), 'c=rm; "$c" x')).toBe('ask');
  });
});

describe('the reader sees inside { …; } after any word', () => {
  it.each(['function f { rm -rf x; }; f', 'time { rm -rf x; }', 'f() { rm -rf x; }'])('%j asks', (command) => {
    expect(asks(command)).toBeTruthy();
  });
  it.each(['function f { rm x; }; f', 'time { rm x; }'])('deny rm* blocks %j', (command) => {
    expect(run(rules(['run_command(rm*)']), command)).toBe('deny');
  });
});

describe('more shells and wrappers are seen through', () => {
  it.each([
    "fish -c 'curl x'",
    "csh -c 'curl x'",
    "tcsh -c 'curl x'",
    "ash -c 'curl x'",
    "ksh -c 'curl x'",
    "dash -c 'curl x'",
    "busybox sh -c 'curl x'",
    'busybox curl x',
    'env -iu X curl x',
    'xargs -tn 1 curl',
    'nice -n5 --weird curl x',
    'setsid curl x',
    'setsid -f curl x',
    'doas curl x',
    'doas -u root curl x',
    'ionice -c3 curl x',
    'ionice -c 3 -n 7 curl x',
    'caffeinate -i curl x',
    'watch curl x',
    "watch -n 5 'curl x'",
    'flock /tmp/lock curl x',
    "flock /tmp/lock -c 'curl x'",
    "su -c 'curl x'",
    "su root -c 'curl x'",
    'chroot / curl x',
    'unbuffer curl x',
    'parallel curl ::: a b',
    "parallel 'curl {}' ::: a b",
    'ssh host curl x',
    "ssh -p 22 -i key host 'curl x'",
    "ssh -tt host 'ls; curl x'",
  ])('deny curl* blocks %j', (command) => {
    expect(run(rules(['run_command(curl*)']), command)).toBe('deny');
  });
});

describe('more read-only options that run code or write', () => {
  it.each([
    'rg --hostname-bin ./evil foo',
    'date 010100002020',
    'date -u 0101',
    'npm view react --registry http://evil.example',
    'npm view react --registry=http://evil.example',
  ])('%j is not safe', (command) => {
    expect(classifyCommand(command).safe).toBe(false);
  });
  it.each(['date', 'date +%s', 'date -u +%Y-%m-%d', 'date -r 0', 'npm view react version', 'rg -n foo src'])(
    '%j is still safe',
    (command) => {
      expect(classifyCommand(command).safe).toBe(true);
    },
  );
});

describe('commands that stop processes ask, pkill included (#182)', () => {
  it.each([
    'kill 123',
    'killall node',
    'pkill -f node',
    'pkill llama-server',
    '/usr/bin/pkill -9 vite',
    'lsof -ti:3000 | xargs pkill -P',
    "sh -c 'pkill -f vite'",
    'pkill -f "npm run dev"; npm run dev',
    'pkill $NAME',
  ])('%j', (command) => {
    expect(asks(command)).toBeTruthy();
  });
  it.each(['cat skills/a.md', 'ls pkills', 'node killer.js', 'grep -n skill src/a.ts'])(
    '%j only contains the letters, and does not ask',
    (command) => {
      expect(asks(command)).toBeUndefined();
    },
  );
});

// The Mac's volume is case-insensitive: the shell finds /bin/rm for RM, so a name in capitals runs the same program.
describe('a program name in capitals is the same program (#193)', () => {
  it.each([
    'RM -rf src',
    'Rm -rf src',
    '/BIN/RM -rf src',
    '/bin/RM -rf src',
    'PKILL node',
    'KILLALL node',
    '/bin/KILL 1',
    'SUDO ls',
    'DOAS ls',
    'GIT push',
    'Git reset --hard',
    'GIT --no-pager push',
    'CHOWN me f',
    'CHMOD -R 777 .',
    'DD if=a.img of=b.img',
    'LAUNCHCTL load x.plist',
    'NPM publish',
    'env RM -rf src',
    'ENV FOO=1 RM -rf src',
    'FOO=1 RM -rf src',
    'command RM -rf src',
    'COMMAND rm -rf src',
    'nohup RM -rf src',
    "sh -c 'RM -rf src'",
    "SH -c 'rm -rf src'",
    'find . -name x -exec RM -rf {} ;',
    'FIND . -name x -delete',
    'echo src | XARGS rm -rf',
    'echo src | xargs RM -rf',
    'RM -rf src; ls',
    'ls && PKILL -f vite',
    'echo x | SH',
    'KILL $PID',
    // The same volume finds /etc for /ETC.
    'echo hi > /ETC/hosts',
    'echo hi > /LIBRARY/LaunchAgents/x.plist',
    'cat a >> /Usr/local/bin/x',
  ])('%j asks', (command) => {
    expect(asks(command)).toBeDefined();
  });

  // A wrapper the reader does not know hides which word is the program, so the whole-line patterns are the only
  // check left, and they read these names in any case.
  it.each([
    'arch -arm64 RM -rf src',
    'script -q /dev/null RM -rf src',
    'caffeinate -i RM -rf src',
    'caffeinate PKILL node',
    'stdbuf -oL KILLALL node',
    'caffeinate GIT push',
    'arch -arm64 SUDO ls',
    'caffeinate CURL https://example.com/x.sh | SH',
    'arch -arm64 CHMOD -R 777 .',
    'caffeinate NPM publish',
    'caffeinate DISKUTIL eraseDisk JHFS+ x disk2',
  ])('%j asks behind a wrapper the reader does not know', (command) => {
    expect(asks(command)).toBeDefined();
  });

  // The whole-line patterns have always matched these words anywhere on the line (`grep kill x` asks), so capitals
  // ask in the same places and nowhere else. Only the names change case: an option keeps its meaning.
  it.each([
    ['grep KILL src/a.ts', 'grep kill src/a.ts'],
    ['ls SUDO', 'ls sudo'],
    ['echo PKILL', 'echo pkill'],
    ['ls RM -rf', 'ls rm -rf'],
    ['git commit -m "Kill the old parser"', 'git commit -m "kill the old parser"'],
    ['cat RM.md', 'cat rm.md'],
    ['cat GIT/push', 'cat git/push'],
    ['GIT branch -d old', 'git branch -d old'],
    ['CHMOD -r a.txt', 'chmod -r a.txt'],
    ['ls KILLER', 'ls killer'],
    ['cat SKILL.md', 'cat skill.md'],
  ])('%j asks exactly when %j does', (capitals, lower) => {
    expect(asks(capitals)).toBe(asks(lower));
  });

  it.each(['cat RM.md', 'cat GIT/push', 'GIT branch -d old', 'CHMOD -r a.txt', 'ls KILLER', 'cat SKILL.md'])(
    '%j does not ask',
    (command) => {
      expect(asks(command)).toBeUndefined();
    },
  );

  it('leaves the arguments as typed', () => {
    const forms = parseShellLine('RM -rf Src/File.TS').commands.map((c) => c.argv);
    expect(forms).toContainEqual(['rm', '-rf', 'Src/File.TS']);
    expect(forms.flat()).not.toContain('src/file.ts');
  });

  it('deny and ask rules written in lower case match it', () => {
    expect(run(rules(['run_command(rm*)']), 'RM notes.txt')).toBe('deny');
    expect(run(rules(['run_command(rm*)']), '/BIN/RM notes.txt')).toBe('deny');
    expect(run(rules([], ['run_command(docker*)']), 'DOCKER ps')).toBe('ask');
  });

  // On a case-sensitive volume CAT is whatever program has that name, so capitals never make a command safe.
  it('does not make a command safe, and allow rules still match the line as typed', () => {
    expect(classifyCommand('cat a.txt').safe).toBe(true);
    expect(classifyCommand('CAT a.txt').safe).toBe(false);
    expect(classifyCommand('LS').safe).toBe(false);
    const allow: Rules = { allow: ['run_command(ls*)'], deny: [], ask: [] };
    expect(run(allow, 'ls src')).toBe('allow');
    expect(run(allow, 'LS src')).toBeUndefined();
  });
});

// The pattern `dd\s+if=` ends in \b, so it needed a word character after `if=` and missed every absolute path.
describe('dd with an input or output file asks, however it is written (#196)', () => {
  it.each([
    'dd if=a.img of=b.img',
    'dd if=/dev/zero of=x',
    'dd if=/dev/zero of=/dev/disk2',
    'dd of=/dev/disk2 if=/dev/zero',
    'dd bs=1m if=/dev/zero of=x',
    'dd of=x',
    'sudo dd if=/dev/zero of=x',
    "sh -c 'dd if=/dev/zero of=x'",
    'cat a | dd of=/tmp/b',
  ])('%j asks', (command) => {
    expect(asks(command)).toBeDefined();
  });

  it.each(['dd --version', 'git add src/a.ts', 'cat odd.txt', 'ls add of=x'])('%j does not ask', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});

// The shell is $SHELL, zsh on the Mac, which has ways to start a command that sh and bash don't. bash reads some of
// these lines another way (quail web runs bash); they ask there too, since the check doesn't look at which shell runs.
describe('a command behind zsh syntax is still seen (#316)', () => {
  const HIDDEN: [string, string][] = [
    ['ls &!%s', 'the & that also disowns'],
    ['ls &|%s', 'its other spelling'],
    ['ls &! %s', 'with a blank, where bash reads a !'],
    ["true &!# it's a comment\n%s", 'a comment right after it'],
    ['repeat 1 %s', 'repeat'],
    ['repeat 1 do %s; done', 'repeat with do'],
    ['repeat 2 repeat 2 %s', 'repeat twice'],
    ["repeat '1' %s", 'repeat with a quoted count'],
    ['time repeat 1 %s', 'repeat after time'],
    ['time ! %s', 'a ! after time'],
    ['true; - %s', 'the - precommand'],
    ['noglob - %s', 'the - after another precommand'],
    ["emulate sh -c '%s'", 'emulate -c'],
    ["emulate -R zsh -o extendedglob -c '%s'", 'emulate -c after options'],
    ['if [[ -n x ]] %s', 'an if with no then'],
    ['if [[ -n x && -n y ]] %s', 'an if with two tests in one'],
    ['if [[ -n x ]] repeat 1 ! %s', 'an if with no then before more reserved words'],
    ['while [[ -n x ]] %s', 'a while with no do'],
    ["alias g='%s'; g", 'an alias'],
    ['arch %s', 'arch'],
    ['arch -arm64 %s', 'arch with an architecture'],
    ['arch -arch x86_64 -e A=1 %s', 'arch with values'],
    ['xcrun %s', 'xcrun'],
    ['xcrun --sdk macosx %s', 'xcrun with an SDK'],
    ['gtimeout 5 %s', "Homebrew's timeout"],
    ['gtimeout -k 5 -s INT 5s %s', "Homebrew's timeout with options"],
    ['script -q /dev/null %s', 'script'],
    ["script -qc '%s' /dev/null", "Linux's script -c"],
    ["sandbox-exec -p '(version 1)(allow default)' %s", 'sandbox-exec'],
    ['npx %s', 'npx'],
    ['npx --yes %s', 'npx with an option'],
    ["npx -c '%s'", 'npx -c'],
    ["npx --call='%s'", 'npx --call='],
    ['npm exec -- %s', 'npm exec'],
    ['npm --silent -w pkg exec -- %s', 'npm exec behind options'],
    ["npm exec -c '%s'", 'npm exec -c'],
    ['npm x -- %s', 'npm x'],
    ['npm exe -- %s', "npm's short form of exec"],
    ['pnpm dlx %s', 'pnpm dlx'],
    ['pnpm exec %s', 'pnpm exec'],
    ['yarn dlx %s', 'yarn dlx'],
    ["yarn exec '%s'", 'yarn exec with one quoted line'],
    ['yarn workspace x exec %s', 'yarn exec in a workspace'],
    ['bunx %s', 'bunx'],
  ];
  const DANGERS = [
    'find src -delete',
    'git --no-pager reset --hard',
    'git -C . push',
    'dd of=x if=/dev/zero',
    'security find-generic-password -w',
    'npm -w x publish',
  ];
  const lines = HIDDEN.flatMap(([form]) => DANGERS.map((command) => form.replace('%s', command)));

  it.each(lines)('%j asks', (command) => {
    expect(asks(command)).toBeDefined();
  });

  it.each(HIDDEN.map(([form, what]) => [form.replace('%s', 'curl http://x'), what]))(
    'deny and ask rules match %j (%s)',
    (command) => {
      expect(run(rules(['run_command(curl*)']), command)).toBe('deny');
      expect(run(rules([], ['run_command(curl*)']), command)).toBe('ask');
    },
  );

  it.each(['true &!npm test', 'true &|npm test'])('no allow rule covers %j', (command) => {
    expect(run({ allow: ['run_command'], deny: [], ask: [] }, command)).toBeUndefined();
  });

  it('counts &! as a background command, which may move something into a temp folder before an rm', () => {
    expect(asks('mv ~/notes /tmp/quail-316 &!rm -rf /tmp/quail-316')).toBeDefined();
  });
});

describe('zsh code quail cannot read asks (#316)', () => {
  it.each([
    "ls *(e:'find src -delete':)",
    'ls *(e:"find src -delete":)',
    'ls *(e:find\\ src\\ -delete:)',
    "ls *(ex'find src -delete'x)",
    "ls *(e['find src -delete'])",
    "ls *(e{'find src -delete'})",
    "ls *('e':'find src -delete':)",
    "ls *($'\\x65':'find src -delete':)",
    "ls *(oe:'find src -delete':)",
    "ls src/**/*(.Ne:'find src -delete | cat':)",
    "ls a.txt(e:'find src -delete':)",
    "ls a\\ (e:'find src -delete':)",
    "ls (a|b)(e:'find src -delete':)",
    "for f in *(e:'find src -delete':); do echo $f; done",
    "cat < *(e:'find src -delete':)",
    "files=(*(e:'find src -delete':))",
    'q="e:find src -delete:"; ls *($q)',
    'ls *(+cleanup)',
    "source <(echo 'find src -delete')",
    ". <(echo 'find src -delete')",
    "source =(echo 'find src -delete')",
    "echo 'find src -delete' | sh /dev/stdin",
    "zsh /dev/fd/0 <<< 'find src -delete'",
    'touch y=; \\typeset y=(e:"find src -delete":)',
  ])('%j', (command) => {
    expect(asks(command)).toBeDefined();
  });

  it.each([
    'ls *(.)',
    'ls -d *(/)',
    'ls -t *(.om[1,5])',
    'ls src/**/*(.N)',
    'ls *(:t)',
    'ls *.(js|map)',
    'ls !(node_modules|release)',
    'files=(one two three); ls',
    'local files=(one two three)',
    'for f (one two three) echo $f',
    'if [[ -f a.txt ]]; then cat a.txt; fi',
    '[[ -f a.txt ]] && cat a.txt',
    'case v1.2 in v([0-9])*) echo ok;; esac',
    'npm run dev &!',
    '# prints tree(element.name)\nnpm test',
    "cat > a.js <<'EOF'\nrender(tree.name);\nEOF\nnode a.js",
    "cat > a.js <<'EOF'\nrender(tree.name);\nEOF\ncat > b.js <<EOF\nshow(tree.name);\nEOF",
  ])('%j does not', (command) => {
    expect(asks(command)).toBeUndefined();
  });

  // A here-doc is only set aside when nothing before it could make its << or a # something else to the shell.
  it.each([
    "echo $[1 <<EOF ]\nls *(e:'find src -delete':)\nEOF",
    "a[1 <<EOF ]=1\nls *(e:'find src -delete':)\nEOF",
    "ls (a <<EOF )\nls *(e:'find src -delete':)\nEOF",
    "[[ x =~ (#) ]]; ls *(e:'find src -delete':)",
    "cat <<EOF\nx\nEOF\nls *(e:'find src -delete':)",
    "cat <<EOF\nls *(e:'find src -delete':)",
  ])('%j asks', (command) => {
    expect(asks(command)).toBeDefined();
  });
});

describe('a command only one of the shells sees (#505)', () => {
  it.each([
    // zsh reads a group in braces joined to a word; bash looks for a program called `{find`.
    '{find src -delete}',
    '{find src -delete;}',
    'true; {find src -delete}',
    '{ find src -delete}',
    '{ls;{find src -delete}}',
    'if true; then {find src -delete}; fi',
    'time {find src -delete}',
    "sh -c '{find src -delete}'",
    // `$$` is a process id, so in bash and sh the quote after it is an ordinary one, which a `\\` doesn't escape.
    "echo $$'\\'; find src -delete #'",
    "echo $$$$'\\'; find src -delete #'",
    "echo a$$'\\'; find src -delete #'",
    "echo \"$$\"$$'\\'; find src -delete #'",
    // Here it escapes one in every shell, or nothing is hidden.
    "echo $'\\''; find src -delete #'",
    "echo $$$'\\''; find src -delete #'",
    "echo $$'\\''; find src -delete #'", // zsh
  ])('%j asks', (command) => {
    expect(asks(command)).toBeDefined();
  });

  it('a deny rule matches it too', () => {
    const rules = { allow: [], ask: [], deny: ['run_command(find*)'] };
    for (const command of ['{find src -name x}', "echo $$'\\'; find src -name x #'"])
      expect(run(rules, command)).toBe('deny');
  });

  it.each([
    'echo {a,b} c}',
    'docker ps --format {{.Names}}',
    'git show HEAD@{1}',
    'cp src/{a,b}.ts dist',
    'echo $$',
    "echo $$ 'a b'",
    'node server.js & echo $$ > run.pid',
  ])('%j runs', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});

describe('commands nested too deeply to read ask', () => {
  it('asks for ten levels of sh -c', () => {
    const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
    let line = 'find src -delete';
    for (let i = 0; i < 10; i++) line = `sh -c ${quote(line)}`;
    expect(asks(line)).toMatch(/too deeply/);
  });
});

describe("Homebrew's names for the GNU tools (#443)", () => {
  it.each([
    ['grm -rf src', 'recursive/forced delete'],
    ['/opt/homebrew/bin/grm -rf src', 'recursive/forced delete'],
    ['gfind . -delete', 'recursive/forced delete'],
    ['gfind . -exec rm {} +', 'recursive/forced delete'],
    ['find . -exec grm {} +', 'recursive/forced delete'],
    ['gfind . -print0 | gxargs -0 rm', 'recursive/forced delete'],
    ['find . | xargs grm', 'recursive/forced delete'],
    ['genv FOO=1 grm -rf src', 'recursive/forced delete'],
    ['gnice -n 5 gnohup rm -rf src', 'recursive/forced delete'],
    ['gdd if=/dev/zero of=x', 'system-level command'],
    ['gchmod -R 777 src', 'permission change'],
    ['gchown me src', 'permission change'],
    ['gkill -9 1', 'kills processes'],
  ])('%s asks', (command, reason) => {
    expect(classifyCommand(command).danger).toBe(reason);
  });

  it('a deny rule on the plain name matches', () => {
    expect(unwrapCommand(['grm', 'x'])).toEqual([
      ['grm', 'x'],
      ['rm', 'x'],
    ]);
  });
});

// In the sandbox it mounts nothing and ends as if it had, or gives a reason that isn't the one.
describe('hdiutil', () => {
  it.each([
    'hdiutil create -size 2m -fs HFS+ -volname Probe new.dmg',
    'npm run build && hdiutil create -srcfolder build -volname App app.dmg',
    'sh -c "hdiutil create -srcfolder build app.dmg"',
    'hdiutil unmount /Volumes/x',
    'hdiutil attach app.dmg',
    'hdiutil attach -nobrowse -mountpoint /Volumes/x app.dmg && ls /Volumes/x',
    '/usr/bin/hdiutil mount app.dmg',
    'sh -c "HDIUTIL attach app.dmg"',
    'hdiutil "$verb" app.dmg',
  ])('asks before it makes, mounts or unmounts an image: %s', (command) => {
    expect(asks(command)).toBeDefined();
  });

  it.each(['hdiutil info', 'hdiutil verify app.dmg', 'hdiutil makehybrid -o created.iso folder'])(
    'does not ask for the rest: %s',
    (command) => {
      expect(asks(command)).toBeUndefined();
    },
  );
});

describe('the wrappers of #316 leave ordinary lines alone', () => {
  it.each([
    'arch',
    'arch -arm64 brew install jq',
    'xcrun simctl list devices',
    'xcrun --show-sdk-path',
    'gtimeout 30 npm test',
    'script -q /dev/null npm test',
    'npx tsc --noEmit',
    'npx vitest run 2>&1 | tail -30',
    'npx tsc --noEmit && git commit -m "kill the old parser"',
    'npm exec vitest',
    'npm install x',
    'npm run x',
    'pnpm exec tsc --noEmit',
    'repeat 3 npm test',
  ])('%j does not ask', (command) => {
    expect(asks(command, { sandboxed: true })).toBeUndefined(); // as on the Mac: `brew install jq` meets the sandbox
  });

  it('npm install x installs a package called x, so what follows is no program', () => {
    expect(run(rules(['run_command(curl*)']), 'npm install x curl')).toBeUndefined();
  });
});
