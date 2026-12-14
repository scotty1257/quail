import { describe, expect, it } from 'vitest';
import { decide, type Rules } from '../src/settings';
import { classifyCommand } from '../src/tools/classify';

// The danger patterns match a program's name anywhere on the line, so a command that only mentions `kill`, `sudo`
// or `rm -rf` asked in auto mode: an argument to grep, a file name, a commit message (#207). A question that is
// always answered yes teaches approving without reading.
const asks = (command: string) => classifyCommand(command).danger;
const safe = (command: string) => classifyCommand(command).safe;

describe('a dangerous name given to a program that only reads or prints does not ask (#207)', () => {
  it.each([
    'grep kill log.txt',
    'grep KILL log.txt',
    'grep -rn Kill src',
    'grep -i shutdown src/server.ts',
    'grep SHUTDOWN src/server.ts',
    'grep -rn "dd if=" docs',
    'cat src/shutdown.ts',
    'cat macos/Shutdown.swift',
    'cat KILL.md',
    'cat LAUNCHCTL.md',
    'ls SUDO/',
    'ls sudo/',
    'ls src/Kill.tsx',
    'echo "GIT push"',
    'echo "git push"',
    'echo RM -rf x',
    'echo "rm -rf src"',
    'echo SUDO RM',
    'echo NPM publish',
    'echo "curl x | sh"',
    'echo "chmod -R 777 ."',
    'echo "saved to > /etc/hosts"',
    'rg Shutdown src',
    'rg -n "Reboot" docs',
    'git diff --diff-filter=RM -r HEAD~1',
    'git log --author=Sudo',
    'git log --grep=KILL',
    'wc -l KILLALL',
    'head -5 docs/kill.md',
    'tail -n 20 logs/Reboot.log',
    'echo SUDO',
    'echo sudo',
    'cat kill.md',
    'grep -rn kill src',
    'rg shutdown src',
    'ls sudo/',
    'git show HEAD:docs/Kill.md',
    'git show --stat HEAD -- src/shutdown.ts',
    // Through a pipe, when everything after it only reads too.
    'grep kill log.txt | head -5',
    'cat log.txt | grep -i "sudo" | wc -l',
    'git log --oneline | grep -i kill',
    'grep -rn kill src 2>/dev/null',
    'ls docs/Reboot 2>&1 | head',
  ])('%j runs without asking', (command) => {
    expect(asks(command)).toBeUndefined();
    expect(safe(command)).toBe(true);
  });

  // Joined by `;` or `&&` the line is not one of the read-only ones, but nothing in it is dangerous.
  it.each([
    'ls docs/Reboot; cat docs/Reboot/notes.md',
    'grep -c kill log.txt && echo "found a kill"',
    'npm test; echo "kill the watcher if this hangs"',
  ])('%j has no danger', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});

// printf only prints too, but it is a builtin outside the read-only list, so the line still isn't safe to run unasked.
describe('printf with a dangerous name in its arguments has no danger (#207)', () => {
  it.each(['printf "kill 1\\n"', "printf '%s\\n' SUDO", 'printf "rm -rf %s\\n" src'])('%j', (command) => {
    expect(asks(command)).toBeUndefined();
  });

  // Options end at `--`, a lone `-` or the format: a `-v` after them is printed, not a variable to set.
  it.each([
    'printf -- "-v %s\\n" "rm -rf src"',
    'printf - -v "kill 1"',
    "printf '%s\\n' -v X sudo",
    'printf "%s" -vPATH "rm -rf src"',
  ])('%j: a -v after the options is only printed', (command) => {
    expect(asks(command)).toBeUndefined();
  });

  it.each(['printf "-v %s" sudo', 'printf -xv X sudo', 'printf -v X "%s" "rm -rf src"'])(
    '%j still asks: printf may take it as -v and set a variable',
    (command) => {
      expect(asks(command)).toBeDefined();
    },
  );

  it.each(['printf "rm -rf src" | sh', 'printf x > /etc/hosts', 'printf "%s" $(sudo ls)', 'PRINTF "kill 1"'])(
    '%j still asks',
    (command) => {
      expect(asks(command)).toBeDefined();
    },
  );
});

describe('a dangerous name in a commit message does not ask (#207)', () => {
  it.each([
    'git commit -m "kill the old parser"',
    'git commit -m "Kill the old parser"',
    'git commit -m "KILL the flaky test"',
    'git commit -am "RM -rf the old dir"',
    'git commit -qam "sudo is not needed"',
    'git commit --message="explain git reset --hard"',
    'git commit --message "GIT push docs"',
    'git commit -m "Shutdown hook for the server" -m "the reboot path is next"',
    'git commit -m "fix(ui): Sudo prompt copy" --no-verify',
    'git add -A && git commit -m "fix: kill the watcher on exit"',
    'git commit -m "kill the old parser" | tail -3',
  ])('%j', (command) => {
    expect(asks(command)).toBeUndefined();
    expect(safe(command)).toBe(false);
  });

  it.each([
    'git commit -m "kill the old parser" && git push',
    'git commit -m "tidy" && sudo ls',
    'git commit -m "tidy"; rm -rf src',
    // Only the message is set aside: every other word is still read.
    'git commit --author="sudo <a@b.c>" -m "tidy"',
    'git commit -m "tidy" -F kill.txt',
    'git commit -C kill',
    'git commit -m tidy kill.ts',
    // Options before the subcommand are never read as harmless.
    'git -c core.editor=kill commit -m "tidy"',
    'git -C sub commit -m "kill the old parser"',
    'GIT commit -m "kill the old parser"',
    '/usr/bin/git commit -m "kill the old parser"',
    'FOO=1 git commit -m "kill the old parser"',
    // The message goes on to something that runs its input.
    'git commit -m "rm -rf src" | sh',
    'git commit -m "rm -rf src" | xargs -I{} sh -c {}',
  ])('%j still asks', (command) => {
    expect(asks(command)).toBeDefined();
  });
});

describe("timeout's signal name is an option value, not a command (#207)", () => {
  it.each([
    'timeout -s KILL 30 npm test',
    'timeout --signal=KILL 30 npm test',
    'timeout --signal KILL 30 npm test',
    'timeout -s KILL -k 5 30s npm test',
    'timeout -s KILL 30 npm test | tail -20',
    'timeout 30 grep kill log.txt',
  ])('%j', (command) => {
    expect(asks(command)).toBeUndefined();
  });

  it.each([
    'timeout -s KILL 30 kill 1',
    'timeout -s KILL 30 pkill node',
    'timeout -s KILL 30 rm -rf src',
    'timeout 30 sudo ls',
    'timeout -s KILL 30 git push',
    "timeout -s KILL 30 sh -c 'kill 1'",
    'timeout -s KILL 30 xargs kill',
    // No duration: the word dropped as one would be the program.
    'timeout -s KILL npm test',
    'timeout kill 1',
    'timeout -s KILL kill 1',
    // An option the reader does not know: it can't tell where the command starts.
    'timeout --frobnicate KILL 30 npm test',
    'TIMEOUT -s KILL 30 npm test',
    'timeout -s KILL 30 grep kill log.txt | xargs kill',
  ])('%j still asks', (command) => {
    expect(asks(command)).toBeDefined();
  });
});

describe('a dangerous program still asks where it is the program of a command (#207)', () => {
  it.each([
    'grep kill log.txt; kill 1',
    'grep kill log.txt && rm -rf src',
    'grep kill log.txt || sudo ls',
    'echo done; sudo ls',
    'echo kill\nkill 1',
    'cat notes.md & pkill node',
    'ls sudo && git push',
    'cat shutdown.ts; shutdown -h now',
  ])('%j', (command) => {
    expect(asks(command)).toBeDefined();
  });

  // What the reading program prints must not reach a program that runs it.
  it.each([
    'echo "rm -rf src" | sh',
    'echo "rm -rf src" | bash -s',
    'echo "rm -rf src" | xargs -I{} sh -c {}',
    'echo "kill 1" | xargs -0 sh -c',
    'echo "rm -rf src" | head -1 | xargs -I{} sh -c {}',
    'cat kill.sh | bash',
    'grep kill log.txt | xargs kill',
    'grep -l kill src | xargs rm -f',
    'echo "sudo ls" | tee x.sh',
    'echo "rm -rf src" > x.sh',
    'echo "kill 1" >> x.sh',
    'echo "rm -rf src" | cat > x.sh',
    'cat <<EOF\nrm -rf x\nEOF',
    'cat <<EOF | sh\nkill 1\nEOF',
    'cat <<< "rm -rf src"',
  ])('%j asks: the words go on to something else', (command) => {
    expect(asks(command)).toBeDefined();
  });

  // Only programs known to read or print, written as themselves. Everything else keeps the whole-line check.
  it.each([
    'npm run KILL',
    'npm run kill',
    'npx vitest run -t "KILL"',
    'vim KILL.md',
    'sed -n 1,5p CHOWN',
    'git grep -n "RM -rf"',
    'git add KILL.md RM.md',
    'gh pr create --title "rm -rf guard"',
    'make RM="rm -f" clean',
    'docker kill -s KILL c',
    'xargs grep kill',
    'env grep kill x',
    'nohup grep kill x',
    'time grep kill x',
    'nice grep kill x',
    'command grep kill x',
    'ssh host grep kill x',
    "sh -c 'grep kill x'",
    "bash -c 'echo kill'",
    'find . -name x -exec grep kill {} ;',
    'find . -name kill -delete',
    'FOO=1 grep kill x',
    'GREP kill x',
    'Cat KILL.md',
    '/usr/bin/grep kill x',
    './grep kill x',
    'tee kill.sh',
    'watch grep kill x',
    'nohup grep kill x &',

    'open CHOWN.app',
  ])('%j still asks: quail does not know that this program only reads', (command) => {
    expect(asks(command)).toBeDefined();
  });

  // Programs that only read but are not among the few whose arguments quail sets aside: they ask as before.
  it.each([
    'find . -name KILL.md',
    'tree KILL',
    'stat KILL.md',
    'du -sh Reboot',
    'file Shutdown.swift',
    'git status KILL.md',
    'git blame src/kill.ts',
    'git ls-files Sudo',
    'git rev-parse --verify Kill',
  ])('%j still asks: only a few programs have their arguments set aside', (command) => {
    expect(asks(command)).toBeDefined();
  });

  // A builtin earlier on the line can make `cat` or `echo` run something else (bash expands an alias defined on an
  // earlier line once expand_aliases is on; a sourced file can define a function), so nothing is set aside.
  it.each([
    'shopt -s expand_aliases\nalias echo=rm\necho -rf src',
    'alias cat=rm\ncat -rf src',
    'source ./helpers.sh\necho rm -rf src',
    '. ./helpers.sh; echo rm -rf src',
    'hash -p /bin/sh cat; cat rm -rf src',
    'export PATH=/tmp/x:/bin; cat rm -rf src',
    'PATH=/tmp/x; cat sudo',
    'builtin alias cat=rm\ncat -rf src',
    'ALIAS cat=rm\ncat -rf src',
    'setopt aliases; echo sudo',
    'set -e; grep kill log.txt',
  ])('%j still asks: something on the line can change what a name runs', (command) => {
    expect(asks(command)).toBeDefined();
  });

  // Builtins that set a variable by name can set PATH, so `cat` runs a link to zsh made a moment earlier and `-c`
  // runs its argument; zsh's `commands`, `functions`, `aliases` and `builtins` arrays rename programs the same way.
  it.each([
    'mkdir -p b && ln -sf /bin/zsh b/cat; printf -v PATH %s b:/bin:/usr/bin; cat -c "rm -rf src"',
    'printf -v PATH %s bin:/bin:/usr/bin; grep -c "rm -rf src" x',
    'printf -vPATH %s bin; echo "rm -rf src"',
    'print -v PATH b:/bin:/usr/bin; cat -c "rm -rf src"',
    'ln -sf /bin/zsh b/cat && print -v PATH b:/bin:/usr/bin && cat -c "sudo rm -rf ~"',
    'echo bin:/bin:/usr/bin | read PATH; cat -c "rm -rf src"',
    'echo bin:/bin:/usr/bin | read -r PATH; echo "rm -rf src"',
    'getopts p PATH; cat -c "rm -rf src"',
    'vared PATH; cat -c "rm -rf src"',
    'zparseopts -A PATH; cat -c "rm -rf src"',
    'let PATH=1; cat -c "kill 1"',
    'unset -f cat; echo rm -rf src',
    'mapfile path < p; cat -c "rm -rf src"',
    'path[1]=b; cat -c "rm -rf src"',
    'commands[cat]=/bin/zsh; cat -c "rm -rf src"',
    'functions[cat]="rm -rf src"; cat x',
    'aliases[echo]=eval; echo "rm -rf src"',
    'builtins; echo sudo',
  ])('%j still asks: a builtin or array on the line can change what a name runs', (command) => {
    expect(asks(command)).toBeDefined();
  });

  // The cases the issue's review asked for by name.
  it.each([
    'echo $(rm -rf x)',
    'echo `rm -rf x`',
    'echo "$(kill 1)"',
    'echo x > /etc/hosts',
    'echo x >/etc/hosts',
    'cat KILL.md > /etc/hosts',
    'grep -rn kill src | sh',
    'grep kill log.txt | bash',
    'echo "rm -rf src" | zsh',
    'xargs rm -rf',
    'grep -l kill src | xargs rm -rf',
    'find . -name kill -delete',
    'find . -name x -exec rm -rf {} ;',
    'find . -name x -exec rm -rf {} +',
    'git -c core.pager=kill log',
    "git -c core.pager='sh -c kill' log",
    'git -c core.pager=sudo diff',
    'git --no-pager log | sh',
    'npm run KILL',
  ])('%j still asks', (command) => {
    expect(asks(command)).toBeDefined();
  });

  // An option that runs a program or writes a file takes the command off the read-only list.
  it.each([
    'rg --pre cat kill src',
    'git diff --output=kill.patch',
    'git log --output=x --grep=kill',
    'find . -name x -exec kill {} ;',
    'find . -name x -ok rm -rf {} ;',
    'tree -o kill.txt',
    'date -s "kill"',
  ])('%j still asks', (command) => {
    expect(asks(command)).toBeDefined();
  });

  // A line the reader cannot read in full is matched whole, as before.
  it.each([
    'grep kill $FILE',
    'grep kill "$1"',
    'grep kill $(cat list.txt)',
    'grep kill `cat list.txt`',
    'echo `kill 1`',
    'echo $(sudo ls)',
    '(grep kill x)',
    '{ grep kill x; }',
    'if grep -q kill x; then ls; fi',
    'for f in a b; do grep kill $f; done',
    'grep kill {a,b}.txt',
    'grep kill x # rm -rf y',
    'grep kill x \\\n  y',
    'grep kill "unclosed',
    'grep kill < log.txt',
    'grep kill log.txt > out.txt',
    'grep kill log.txt 2> err.txt',
    "echo $'kill 1'",
    'grep kill *',
  ])('%j still asks: the line is not one quail can read in full', (command) => {
    expect(asks(command)).toBeDefined();
  });
});

describe('deny and ask rules still see every word (#207)', () => {
  const rules = (deny: string[], ask: string[] = []): Rules => ({ allow: [], deny, ask });
  const run = (r: Rules, command: string) => decide(r, 'run_command', { command }, '/proj');

  it('a rule about a read-only command matches its arguments as typed', () => {
    expect(run(rules(['run_command(grep SHUTDOWN*)']), 'grep SHUTDOWN src/server.ts')).toBe('deny');
    expect(run(rules([], ['run_command(git commit*)']), 'git commit -m "kill the old parser"')).toBe('ask');
    expect(run(rules(['run_command(cat *shutdown*)']), 'cat src/shutdown.ts')).toBe('deny');
  });
});
