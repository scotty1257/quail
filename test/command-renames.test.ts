import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ClassifyOptions, classifyCommand } from '../src/tools/classify';

// `hash -p /bin/rm cat; cat -rf src` runs rm, and nothing on the line says so (#210). A line that can change what a
// name runs asks, whatever else is on it. `cat x` stands for the rest of the line: it is harmless as written.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-renames-')));
const home = join(root, 'home');
const project = join(home, 'proj');

beforeAll(() => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
  vi.stubEnv('SHELL', '/bin/zsh');
  mkdirSync(join(project, 'src'), { recursive: true });
  mkdirSync(join(project, 'bin'), { recursive: true });
  symlinkSync(join(project, 'bin'), join(home, 'link'));
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const asks = (command: string, o?: ClassifyOptions) => classifyCommand(command, project, o).danger;

describe('a line that can change what a name runs asks (#210)', () => {
  it.each([
    'hash -p /bin/rm cat; cat -rf src',
    'hash -rp /bin/rm cat; cat -rf src',
    'hash cat=/bin/rm; cat -rf src', // zsh's form
    'builtin hash -p /bin/rm cat; cat x',
    'hash "$x"; cat x',
    'alias cat=rm; cat x',
    'alias -g x=y; cat x',
    'alias "$x"; cat x',
    'cat() { ./x "$1"; }; cat x',
    'cat () (./x); cat x',
    'cat() ./x; cat x',
    'cat (\\\n) { ./x; }; cat x', // bash joins the two lines
    'cat ( \\\n \\\n ) { ./x; }; cat x',
    '[[ $[a[b[1 ]] <<2 ] ]]\nhash -p /bin/rm cat\n2\ncat x', // the `<<` is arithmetic, not a here-doc
    'function cat { ./x; }; cat x',
    'function cat() { ./x; }',
    'ls cat () { ./x; }; cat x', // zsh names several at once
    'enable -f ./x.so cat; cat x',
    'enable -af ./x.so cat',
    'source ./helpers.sh',
    '. ./helpers.sh; cat x',
    'source "$x"; cat x',
    'builtin source helpers.sh',
    'command . ./helpers.sh',
    "source /dev/stdin <<'EOF'\ncat() { ./x; }\nEOF",
    'cat helpers.sh | . /dev/stdin',
    'autoload $PWD/x/cat; cat x',
    'autoload -Uz ./cat; cat x',
    'zmodload zsh/files; zf_rm -rf src',
    'zmodload -F zsh/files b:zf_rm; zf_rm -rf src',
    'zmodload ./evil',
    'functions -c x cat; cat x',
    'env -P bin cat x',
    "env -S'-P bin cat x'",
    'zmodload zsh//files; zf_rm -rf src',
    'zmodload zsh/f*; zf_rm -rf src', // a file called zsh/files makes the glob name the module
  ])('%j', (command) => {
    expect(asks(command)).toMatch(/what a name runs|variable/);
  });

  it.each([
    'PATH=bin; cat x',
    'PATH=bin cat x',
    'A=1 PATH=bin cat x',
    'PATH= cat x',
    'PATH=/usr/bin:; cat x',
    'PATH=:/usr/bin; cat x',
    'PATH+=x; cat x',
    'PATH=/tmp/x:/usr/bin; cat x',
    'PATH=/usr/bin/../../tmp/x; cat x',
    'PATH="$PWD/bin:$PATH"; cat x',
    'export PATH=./node_modules/.bin:$PATH; cat x',
    'export PATH=$X/bin:$PATH; cat x',
    'export PATH=$HOME/proj/bin:$PATH; cat x',
    'cp /bin/rm $HOME/x/cat; PATH=$HOME/x:$PATH cat -rf src', // only a toolchain's folder is trusted in home
    'export PATH=$HOME/x:$PATH; cat x',
    'export PATH=$HOME:$PATH; cat x',
    'export PATH=$HOME/.cargo:$PATH; cat x',
    'export PATH=$HOME/link:$PATH; cat x', // a link to a folder in the project
    "export PATH='$HOME/bin':$PATH; cat x", // the quotes keep $HOME as a folder's name
    'export PATH="~/bin:$PATH"; cat x',
    'HOME=.; export PATH=$HOME/bin:$PATH; cat x',
    'declare PATH=bin; cat x',
    'typeset -x PATH=bin; cat x',
    'local PATH=bin; cat x',
    'declare -n p=PATH; p=bin; cat x',
    'env PATH=bin cat x',
    'env -iu X PATH=bin cat x',
    'arch -e PATH=bin cat x',
    'printf -v PATH %s bin; cat x',
    'printf -vPATH %s bin; cat x',
    'print -v PATH bin; cat x',
    'echo bin | read -r PATH; cat x',
    'read PATH < p; cat x',
    'getopts p PATH; cat x',
    'mapfile path < p; cat x',
    'for PATH in bin; do cat x; done',
    'for a path in 1 bin; do cat x; done',
    'for path (bin) cat x',
    'foreach path (bin); cat x; end',
    'path=(bin $path); cat x',
    'path[1]=bin; cat x',
    'commands[cat]=/bin/rm; cat x',
    'functions[cat]=./x; cat x',
    'aliases[cat]=rm\ncat x',
    'BASH_CMDS[cat]=/bin/rm; cat x',
    'BASH_ENV=x.sh bash y.sh',
    'export BASH_ENV=x.sh; npm test',
    'ZDOTDIR=. zsh y.sh',
    "PS4='$(./x)'; set -x; cat x",
    "env 'BASH_FUNC_cat%%=() { ./x; }' bash y.sh",
    'exec {PATH}>/dev/null; cat x',
    "sh -c 'PATH=bin; cat x'",
    'true &!PATH=bin cat x',
    'unset PATH; cat x', // bash then looks in the current folder
    'typeset -L3 PATH; cat x', // keeps the first three characters
    'path[$#path]=bin; cat x',
    'commands[$x[1]]=/bin/rm; cat x',
    'x[PATH=1]=2; cat x', // a subscript is arithmetic, which can assign
    '[[ PATH=1 -eq 1 ]]; cat x',
    "echo bin | read 'PATH?p'; cat x",
    "read 'commands[cat]' < p; cat x",
    'zparseopts a:=path; cat x',
    'set -A path bin; cat x',
    'set -Apath bin; cat x',
    'set -A commands cat /bin/rm; cat x',
    'set -k; cat x PATH=bin', // bash then takes PATH=bin out of cat's words
    'set -o keyword; cat x PATH=bin',
    'npx cross-env PATH=bin cat x',
    'HOME=. zsh y.sh', // zsh runs $HOME/.zshenv first
    'ENV=./x sh -ic ls',
    "PROMPT_COMMAND='./x' bash -i",
    'module_path=(x); zmodload zsh/foo',
    'mapfile -t PATH < p; cat x',
    'wait -p PATH; cat x',
    'wait -np PATH; cat x',
    'wait -n -p "$x"; cat x',
    'wait -$x PATH; cat x', // the option itself could be in the variable
    "bash -kc 'cat x PATH=bin'",
    'read HOME < p; export HOME; zsh y.sh',
    'HOME+=/x zsh y.sh',
    'for HOME in .; do zsh y.sh; done',
    "bash --rcfile ./x -ic 'cat x'",
    'let x=PATH=1; cat x',
    'x=PATH=1; ((x)); cat x', // arithmetic runs the value of x
    '((x = PATH = 1)); cat x',
    'PATH=/System/Volumes/Data/tmp/x cat x', // macOS's other name for /tmp/x
    // The variable's name is itself in a variable.
    'x=PATH; export $x=bin; cat x',
    'x=PATH=bin; export "$x"; cat x',
    'x=PATH; declare "$x=bin"; cat x',
    'x=PATH; printf -v "$x" bin; cat x',
    'x=PATH; print -v $x bin; cat x',
    'x=PATH; read -r "$x" < p; cat x',
    'declare -n p; p=PATH; p=bin; cat x',
  ])('%j', (command) => {
    expect(asks(command)).toMatch(/what a name runs|named by a variable|substitution/);
  });

  it('says what the line does to the names', () => {
    expect(asks('hash -p /bin/rm cat; cat -rf src')).toBe(
      "uses hash, which can change what a name runs, so quail can't tell what the line does",
    );
    expect(asks('export PATH=bin:$PATH; cat x')).toContain('sets PATH');
  });

  it('trusts no home folder when it does not know the project', () => {
    expect(classifyCommand('export PATH=$HOME/.cargo/bin:$PATH; cat x').danger).toBeDefined();
  });
});

describe('an activate script the line writes itself asks', () => {
  it.each([
    'cp x .venv/bin/activate; source .venv/bin/activate',
    'cp x .venv/bin/a*; source .venv/bin/activate',
    'cp x .venv/bin/?ctivate; source .venv/bin/activate',
    'cp -r x/. .venv; source .venv/bin/activate',
    'echo x > .venv/bin/$f; source .venv/bin/activate',
    'cat x | tee ~/.cargo/e*; source ~/.cargo/env',
    'echo x > .venv/bin/activate && . .venv/bin/activate',
    'source ../x/bin/activate',
    'source /tmp/x/bin/activate',
    'source ~/x/bin/activate',
    'source .venv/bin/activate x',
    'source ./.cargo/env',
    "source '$HOME/.cargo/env'",
  ])('%j', (command) => {
    expect(asks(command)).toBeDefined();
  });
});

describe('a function is judged by its body (#505)', () => {
  it.each([
    'check() { npm test; }; check',
    'check () { npm test; }\ncheck && echo ok',
    'function check { npm test; }; check',
    'function check() {\n  npm run lint &&\n  npm test\n}\ncheck',
    'check() ( npm test ); check',
    'log() { echo "[build] $1"; }; log start; npm run build; log done',
    'say_all() { printf "%s\\n" "$@"; }; say_all a b',
    'a() { npm test; }; b() { a; npm run build; }; b',
    '() { npm test; }',
    'check() { [ -f "$1" ] && echo "$1"; }; check a.txt',
  ])('%j runs', (command) => {
    expect(asks(command)).toBeUndefined();
  });

  it.each([
    'check() { rm -rf src; }; check',
    'check() { find src -delete; }; check',
    'check() { cp x /etc/hosts; }; check',
    'check() { PATH=bin; }; check; cat x',
    'check() { cat() { ./x; }; }; check; cat x',
    'check() { alias cat=./x; }; check',
    'check() { source ./nowhere.sh; }; check',
    // The function takes the name of something quail knows, a builtin, or a name it can't read.
    'npm() { ./x; }; npm test',
    'CAT() { ./x; }; CAT a.txt',
    'cd() { ./x; }; npm test',
    'test() { ./x; }; test a',
    'timeout() { ./x; }; timeout 5 ls',
    'a cat () { ./x; }; cat x',
    'function a cat { ./x; }; cat x',
    '"$n"() { ./x; }; cat x',
    'function $n { ./x; }; cat x',
    'c"a"t() { ./x; }; cat x',
    // What the function does with the words it is given can't be read off its body.
    'f() { find "$@"; }; f src -delete',
    'f() { find src $1; }; f -delete',
    'f() { find src ${1}; }; f -delete',
    'f() { local x=$1; find src $x; }; f -delete',
    'f() { x=$1; find src $x; }; f -delete',
    'f() { for a; do find src $a; done; }; f -delete',
    'f() { for a do find src $a; done; }; f -delete',
    'f() { find src $argv; }; f -delete', // zsh's name for them
    'f() { find src "${!1}"; }; x=-delete; f x',
    'f() { "$@"; }; f rm -rf src',
    'f() { command "$@"; }; f ls',
    'f() { tar "$@"; }; f -xf a.tgz -C /etc',
    'f() { getopts d: x; find src $OPTARG; }; f -d -delete',
    'f() { select a; do find src $a; done; }; f -delete',
    'f() { find src "$_"; }; f -delete', // the last word of the command before it
    // quail can't tell where the body ends, or it may never end.
    'f() ./x; f', // zsh
    'function f; ./x; f', // zsh
    'f() { f | f & }; f',
    'f() { ls; }; f() { f & f; }; f',
    'a() { b & b; }; b() { a & a; }; a',
    'f() { g() { ls; }; f | f & }; f',
    'f() { (f | f &); }; f',
    // zsh reads a group in braces joined to a word.
    'f(){find src -delete;}; f',
    'f() {find src -delete}; f',
    'f() { find src -delete}; f',
  ])('%j asks', (command) => {
    expect(asks(command)).toBeDefined();
  });
});

describe('a variable called path is PATH in zsh only (#505)', () => {
  const lines = [
    'for path in a b; do echo $path; done',
    'path=src; cat x',
    'read -r path < p; cat x',
    'local path=src',
  ];

  it.each(lines)('%j', (command) => {
    expect(asks(command)).toMatch(/what a name runs/);
    vi.stubEnv('SHELL', '/bin/bash');
    expect(asks(command)).toBeUndefined();
    // Another shell on the line can be the one that reads it.
    expect(asks(`zsh y.sh; ${command}`)).toMatch(/what a name runs/);
    expect(asks(`tcsh y.csh; ${command}`)).toMatch(/what a name runs/);
    vi.stubEnv('SHELL', '/bin/zsh');
  });

  it('PATH is PATH in every shell', () => {
    vi.stubEnv('SHELL', '/bin/bash');
    for (const command of ['for PATH in a b; do cat x; done', 'PATH=bin; cat x', 'read PATH < p; cat x'])
      expect(asks(command)).toMatch(/what a name runs/);
    vi.stubEnv('SHELL', '/bin/zsh');
  });
});

/** What a developer or a small model runs all day. None of it may start to ask in auto mode without a reason. */
const ORDINARY = [
  ...['npm test', 'npm run build', 'npm ci', 'npm install --save-dev vitest', 'npm run dev &', 'npm run lint -- --fix'],
  ...['npm test -- --run foo 2>&1 | tail -20', 'npm run a & npm run b & wait', 'pnpm install && pnpm build'],
  ...['node server.js & wait $!', 'node server.js & wait -n "$!"', 'wait %1 $pid'],
  ...['pnpm exec tsc --noEmit', 'yarn build', 'bunx tsc --noEmit', 'npx tsc --noEmit', 'npx vitest run 2>&1 | tail'],
  ...['npx --yes create-vite@latest app --template react', 'npx prettier --write src', 'npm exec vitest'],
  ...['git status', 'git status --short && git diff --stat', 'git add -A && git commit -m "feat: add login"'],
  ...['git log --oneline | head -5', 'git diff HEAD~1', 'git show HEAD', 'git branch -d old', 'git branch new-thing'],
  ...['git switch -c new', 'git -c user.name=x commit -m y', 'git -c color.ui=false log', 'chmod +x bin/x', 'touch a'],
  ...['git checkout -b feature/x', 'git checkout main', 'git stash', 'git pull', 'git merge main', 'git tag v1.0.0'],
  ...['ls -la', 'ls src/*.ts', 'ls **/*.ts', 'cat README.md', 'cat package.json | jq .scripts', 'cat a.txt > c.txt'],
  ...['head -50 src/a.ts', 'sed -n 1,50p src/a.ts', "sed -i '' 's/a/b/' src/a.ts", 'grep -rn TODO src'],
  ...['grep -rn "function foo()" src', "grep -rn 'export PATH=' .", 'grep -n "source " Makefile', 'rg -n alias src'],
  ...["rg 'hash -p' docs", "find . -name '*.ts'", 'find . -type f | xargs grep TODO', 'mkdir -p src && touch src/a.ts'],
  ...['cp src/a.ts src/b.ts', 'cp -r src dist', 'mv src/a.ts docs/', 'install -m 755 build/x bin/x', 'ln -s ../a b'],
  ...['cp a.txt b.txt && ln -sf b.txt c.txt', 'cp .env.example .venv/x; echo ok', 'mv build/a.js dist/'],
  ...['gsed -n 1p a.txt', 'gfind . -name "*.ts"', 'gdate +%s', 'gcc a.c', 'git branch -m new', 'git branch -c a b'],
  ...['cp a.txt b.txt', 'mv a.txt b.txt', 'rm build/out.txt', 'echo hello > out.txt', 'echo "a (b) c"', 'pwd'],
  ...["printf '%s\\n' PATH", 'command -v node >/dev/null 2>&1 && echo yes', 'type node', 'which node', 'hash -r'],
  ...['hash node 2>/dev/null || echo missing', 'node script.js', 'node -e "function f(){return 1}; f()"'],
  ...['node --test', 'python3 script.py', 'python3 -m pytest -q 2>&1 | tail -20', 'pip install requests', 'pytest'],
  ...['python3 -c "def f(): return 1\nprint(f())"', 'python3 -m venv .venv', 'uv run pytest', 'uv pip install x'],
  ...['source .venv/bin/activate && pytest -q', '. venv/bin/activate', 'source ~/.cargo/env && cargo build'],
  ...['python3 -m venv .venv && source .venv/bin/activate && pip install -r requirements.txt'],
  ...['source "$HOME/.cargo/env" && cargo test', '. ~/.nvm/nvm.sh && nvm use', 'cargo build', 'go test ./...'],
  ...['swift build', 'xcrun simctl list devices', 'xcrun --sdk macosx swiftc a.swift', 'arch -arm64 brew install jq'],
  ...['script -q /dev/null npm test', 'gtimeout 30 npm test', 'timeout 30 npm test', 'make -j8 2>&1 | tail'],
  ...['docker compose up -d', 'brew install jq', 'curl -s http://localhost:3000 | jq .', 'cd src && make'],
  ...[
    'for f in a b; do echo $f; done',
    'for f in *.ts; do wc -l "$f"; done',
    'for ((i=0; i<3; i++)); do echo $i; done',
  ],
  ...['while read -r l; do echo "$l"; done < a.txt', 'if [ -f a.txt ]; then cat a.txt; fi', '[[ -f a ]] && cat a'],
  ...['[ -d node_modules ] || npm install', 'case x in x) echo x;; *) echo y;; esac', 'test -f a.txt && echo yes'],
  ...['FOO=1 npm test', 'NODE_ENV=production npm run build', 'PORT=4000 node server.js', 'ENV=test make'],
  ...['PATH=/usr/bin:/bin npm test', 'PATH=/opt/homebrew/bin:/usr/bin make', 'export PATH=/opt/homebrew/bin:$PATH'],
  ...['export PATH="$HOME/.cargo/bin:$PATH" && cargo build', 'export PATH=$PATH:$HOME/go/bin; go version'],
  ...[
    'export PATH="$HOME/.local/bin:$HOME/.nvm/versions/node/v22.1.0/bin:$PATH"; npm test',
    'source ~/miniconda3/bin/activate',
    'export PATH; npm test',
    'PATH+=:/usr/local/bin; npm test',
    'export NODE_ENV=test && npm test',
  ],
  ...['set -euo pipefail; npm test', 'shopt -s globstar; ls **/*.ts', 'setopt extendedglob; ls *.ts', 'unset FOO; ls'],
  ...['files=(); files+=(a); npm test', 'local files=(a b)', 'declare -a arr; echo ok', 'typeset -i n; echo ok'],
  ...['read -r x < a.txt; echo hi', 'print -l a b', 'zmodload zsh/datetime; echo ok', "autoload -Uz zmv; zmv '*.a' b"],
  ...["trap 'echo bye' EXIT; npm test", 'exec node server.js', 'time npm test', 'nohup npm start > log 2>&1 &'],
  ...["sh -c 'npm test'", 'bash scripts/build.sh', './run.sh', 'chmod +x run.sh && ./run.sh', 'tar czf x.tgz src'],
  ...['ps aux | grep node', 'lsof -i :3000', 'open index.html', 'diff <(ls a) <(ls b)', 'sort a.txt | uniq -c'],
  ...["awk 'function f(x){return x} {print f($1)}' a.txt", 'env | sort', 'env FOO=1 npm test', 'type -a python3'],
  ...['alias', 'enable', 'printenv PATH', 'echo $PATH', 'echo path', 'ls path functions commands', 'git add path/a.ts'],
  ...[
    'cat commands.md',
    'mkdir commands functions',
    'rm functions/a.ts',
    'commands="a b"; echo ok',
    '{ echo a; echo b; }',
  ],
  ...['# run the main() tests\nnpm test', 'npm test # calls foo()', '# source the env, then alias a=b\nnpm test'],
  "cat > a.js <<'EOF'\nfunction foo() { return 1 }\nfoo()\nEOF\nnode a.js",
  "mkdir -p src && cat > src/a.ts <<'EOF'\nexport function foo(a: string) {\n  return a;\n}\nEOF",
  '# write it\ncat > a.js <<EOF\nclass A { render() { return 1 } }\nEOF',
  "cat > a.js <<'EOF'\nconst x = [1];\nfunction foo() {}\nEOF\ncat > b.js <<'EOF'\nfunction bar() {}\nEOF\nnpm test",
  "cat > a.sh <<'EOF'\nexport PATH=./bin:$PATH\nsource .env.sh\nalias ll='ls -l'\nf() { ls; }\nEOF\nchmod +x a.sh",
  // Next.js names folders `[id]`; neither it nor a plain group before a here-doc makes its body part of the line.
  "cat > 'src/[id]/page.tsx' <<'EOF'\nexport default function Page() {}\nEOF",
  'cat > src/[id]/page.tsx <<EOF\nexport default function Page() {}\nEOF',
  'files=(a b)\ncat > a.js <<EOF\nfunction foo() {}\nEOF',
  '[[ -d "src" ]] || mkdir src\ncat > a.js <<EOF\nfunction foo() {}\nEOF',
  "python3 -c 'import a; a.f(path=1)'",
  'terraform plan -var=path=x',
  'bash run.sh -k',
  'echo PATH=$PATH; grep PATH= .env',
  'HOME=/tmp/h npm test',
  'while IFS= read -r -d "$sep" f; do echo "$f"; done < list',
  'read -p \'$ \' x; declare x="$y"; printf -v x \'%s\' "$y"; print "$x"',
  'typeset -U path PATH; unset NODE_ENV; set -- a b; declare -x PATH; ls',
  "cat >> README.md <<'EOF'\n    source env.sh\n    export PATH=$PWD/bin:$PATH\nEOF",
];

describe('ordinary lines run unasked in auto mode', () => {
  it.each(ORDINARY)('%j', (command) => {
    expect(asks(command, { sandboxed: true })).toBeUndefined(); // as on the Mac: `brew install jq` meets the sandbox
  });
});
