import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { classifyCommand, commandReadTaint, commandRunsCode } from '../src/tools/classify';
import { parseShellLine } from '../src/tools/shellwords';

// `source .env` asked every time, because a file loaded into the shell can change what a name runs (#505). quail now
// reads the file and judges the line as if the file's lines stood in it; what it can't read still asks.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-loads-')));
const home = join(root, 'home');
const project = join(home, 'proj');
const SECRET = 'sk-0123456789-do-not-show';

const FILES = {
  '.env': `# the app's settings\nOPENAI_API_KEY=${SECRET}\nexport PORT=4000\nNAME="a b"\n\nURL='http://localhost:4000/x'\n`,
  '.env.local': 'PORT=4001\n',
  'env.sh': 'export NODE_ENV=test\n',
  'scripts/helpers.sh': '#!/bin/bash\nsay_hi() {\n  echo "hi $1"\n}\nbuild_all() { npm run build; }\n',
  'scripts/both.sh': '. ./.env\nsource env.sh\n',
  // None of these may run unasked.
  'bad/path': 'PATH=./bin:$PATH\n',
  'bad/alias': "alias cat='./x'\n",
  'bad/function': 'cat() { ./x "$1"; }\n',
  'bad/hash': 'hash -p /bin/rm cat\n',
  'bad/delete': `KEY=${SECRET}\nrm -rf src\n`,
  'bad/find': 'find src -delete\n',
  'bad/system': 'cp x /etc/hosts\n',
  'bad/folder': 'cd ..\n',
  'bad/keyword': 'set -k\n',
  'bad/publish': 'npm publish\n',
  'bad/loads': `KEY=${SECRET}\n. bad/delete\n`,
  'bad/missing': 'source ./nowhere.sh\n',
  'bad/itself': 'source bad/itself\nrm -rf src\n',
  'bad/quote': "A=1\nB='never closed\n",
  'bad/heredoc': 'cat <<EOF\n$(./x)\nEOF\n',
  'bad/return': 'A=1\r\nB=2\r\n',
  'bad/long': `A=${'x'.repeat(64 * 1024)}\n`,
  'bad/writes': 'cp x .env.local\n. ./.env.local\n',
  'where.sh': 'D=/etc\n',
  'home.sh': 'HOME=.\n',
  'split.sh': 'export "NVM_""DIR=./x"\n',
  'linked.sh': 'A=1\n',
  'long.sh': Array.from({ length: 30 }, (_, i) => `export V${i}="$V/a"\ncheck${i}() { npm run c${i}; }\n`).join(''),
};

beforeAll(() => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
  vi.stubEnv('PATH', `${join(root, 'tools')}:/usr/bin:/bin`);
  vi.stubEnv('NVM_DIR', undefined);
  for (const folder of ['proj/scripts', 'proj/bad', 'proj/src', 'proj/sub'])
    mkdirSync(join(home, folder), { recursive: true });
  mkdirSync(join(root, 'tools'));
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(project, name), text);
  writeFileSync(join(project, 'sub/.env'), 'PORT=1\n');
  writeFileSync(join(root, 'outside.sh'), 'A=1\n');
  writeFileSync(join(project, 'onpath.sh'), 'A=1\n');
  writeFileSync(join(root, 'tools/onpath.sh'), 'hash -p /bin/rm cat\n');
  symlinkSync(join(root, 'outside.sh'), join(project, 'outside.sh'));
  symlinkSync(join(project, '.env'), join(project, 'settings'));
  linkSync(join(project, 'linked.sh'), join(project, 'other-name.sh'));
  execFileSync('/usr/bin/mkfifo', [join(project, 'fifo')]);
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const asks = (command: string) => classifyCommand(command, project).danger;

describe('a file loaded into the shell is judged by what it holds (#505)', () => {
  it.each([
    'source .env',
    '. ./.env',
    'source .env && npm test',
    'set -a; source .env; set +a; npm test',
    'set -a && . ./.env && set +a && node server.js',
    '[ -f .env ] && source .env; npm test 2>&1 | tail -5',
    'if [ -f .env ]; then source .env; fi; npm test',
    "bash -c 'source .env && npm test'",
    'source .env && npm run dev &',
    'source .env; source .env.local; npm test',
    'source ~/proj/.env; npm test',
    `source ${project}/.env; npm test`,
    'cd sub && source .env && npm start',
    'source settings; npm test',
    '# load the settings\nsource .env\nnpm test',
    'source .env; npm run build > build.log',
    'source .env; for f in a b; do node $f.js; done || echo no',
    'NODE_ENV=x; source ./env.sh; make',
    'source scripts/helpers.sh; say_hi you; build_all',
    'source scripts/both.sh && npm test',
  ])('%j runs', (command) => {
    expect(asks(command)).toBeUndefined();
  });

  it.each([...Object.keys(FILES).filter((name) => name.startsWith('bad/')), 'fifo', 'scripts', 'outside.sh'])(
    'loading %s asks',
    (name) => {
      expect(asks(`source ./${name}; cat x`)).toMatch(/^loads a file into the shell/);
    },
  );

  it.each([
    'source ./nowhere.sh',
    'source ../../outside.sh',
    'source .env x', // a word more is `$1` in the file
    'source "$f"',
    'source sub/../.env',
    'source linked.sh', // another name of the same file could have been written
    'source onpath.sh', // bash looks along PATH first
    'cat .env | source /dev/stdin',
  ])('%j asks', (command) => {
    expect(asks(command)).toBeDefined();
  });

  it.each([
    'echo A=1 > .env; source .env',
    'echo A=1 >> ./.env && . ./.env',
    'echo A=1 > settings; source .env', // the same file by another name
    'echo A=1 | tee .env; source .env',
    '> .env; source .env',
    '{ echo A=1; } > .env; source .env',
    'echo A=1 > .en*; source .env',
    'cp x .env; source .env',
    'node gen.js; source .env',
    'npm run env && source .env && npm test',
    'git checkout main; source .env',
    './gen.sh & source .env',
    'source .env & ./gen.sh',
    'source .env && echo a & ./gen.sh',
    'source .env | ./gen.sh',
    '{ sleep 1; source .env; } | ./gen.sh',
    "bash -c 'source .env' | ./gen.sh",
    'source .env <(./gen.sh)',
    "bash -c 'source .env &'; ./gen.sh",
    'for i in 1 2; do source .env; ./gen.sh; done',
    'while :; do . ./.env; ./gen.sh; done',
    'repeat 2 { source .env; ./gen.sh; }',
    'load() { source .env; }; ./gen.sh; load',
    "trap 'source .env' EXIT; ./gen.sh",
    'source bad/writes',
  ])('%j asks, since the file may have changed by then', (command) => {
    expect(asks(command)).toBeDefined();
  });

  it.each(['source where.sh; cp x "$D/hosts"', 'source home.sh; zsh y.sh', 'source home.sh; source ~/.cargo/env'])(
    '%j asks, for what the file and the line do together',
    (command) => {
      expect(asks(command)).toBeDefined();
    },
  );

  it('asks about a line that loads files again and again, which takes long to check', () => {
    expect(asks('. ./.env; '.repeat(10))).toBeUndefined();
    expect(asks('. ./.env; '.repeat(40))).toMatch(/loads a file into the shell/);
  });

  it('never shows what the file holds', () => {
    for (const name of Object.keys(FILES)) {
      const { danger = '' } = classifyCommand(`source ./${name}; cat x`, project);
      for (const word of [SECRET, 'rm', '/etc', 'publish', 'nowhere', 'KEY']) expect(danger).not.toContain(word);
    }
    // Rules are matched against the line's texts, which hold only the line.
    expect(parseShellLine('source .env').texts).toEqual(['source .env']);
  });

  it('counts as code to the egress guard, and loading an environment file as reading it', () => {
    expect(commandRunsCode('source ./env.sh')).toBeDefined();
    expect(commandRunsCode('. ./env.sh')).toBeDefined();
    expect(commandReadTaint('source .env; echo "$OPENAI_API_KEY"', project)).toBeDefined();
  });
});

describe('a here-doc after the loaded file (#527)', () => {
  it.each(['source .env && psql <<SQL\nselect 1;\nSQL', '. ./.env\ncat > out.txt <<EOF\nport $PORT\nEOF\nnpm test'])(
    '%j runs',
    (command) => {
      expect(asks(command)).toBeUndefined();
    },
  );

  it.each([
    'cp x .env <<EOF\na\nEOF\nsource .env',
    'cat > .env <<EOF\nA=1\nEOF\nsource .env',
    'source .env <<EOF\na\nEOF\ncp x env.sh; . ./env.sh',
    'source .env && sh <<EOF\n./x\nEOF',
  ])('but %j asks', (command) => {
    expect(asks(command)).toBeDefined();
  });
});

describe('the disk is looked at once for a line (#527)', () => {
  /** How often each secret location, or a folder around one, is followed while `judge` runs. */
  const lookups = (judge: () => unknown) => {
    const follow = vi.spyOn(realpathSync, 'native');
    judge();
    const paths = follow.mock.calls.map(([path]) => path);
    follow.mockRestore();
    return paths.filter((path) => path === join(home, '.ssh')).length;
  };

  it('however many words a file it loads holds', () => {
    expect(lookups(() => expect(asks('. ./long.sh && npm test')).toBeUndefined())).toBe(1);
  });

  it('but again for the next line, which may follow a link made in between', () => {
    expect(asks('cat later/x')).toBeUndefined();
    symlinkSync(join(home, '.ssh'), join(project, 'later'));
    expect(asks('cat later/x')).toMatch(/SSH keys/);
  });
});

describe("nvm's own way to load itself", () => {
  it.each([
    '. "$NVM_DIR/nvm.sh"',
    'source $NVM_DIR/nvm.sh && nvm use',
    'export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && \\. "$NVM_DIR/nvm.sh"; nvm use 22 && npm test',
    'export NVM_DIR=$HOME/.nvm; . "$NVM_DIR/nvm.sh"',
    'export NVM_DIR=~/.nvm && . ~/.nvm/nvm.sh && nvm use 20',
  ])('%j runs', (command) => {
    expect(asks(command)).toBeUndefined();
  });

  it.each([
    'NVM_DIR=.; . "$NVM_DIR/nvm.sh"',
    'export NVM_DIR=$PWD/x; . "$NVM_DIR/nvm.sh"',
    'read NVM_DIR < p; . "$NVM_DIR/nvm.sh"',
    ". '$NVM_DIR/nvm.sh'",
    'HOME=.; NVM_DIR=$HOME/.nvm; . "$NVM_DIR/nvm.sh"',
    '. "$NVM_DIR/other.sh"',
    // The name is only whole once the shell has taken the quotes away.
    'export "NVM_""DIR=./x"; . "$NVM_DIR/nvm.sh"',
    'export "HO""ME=."; . ~/.nvm/nvm.sh',
    'export "HO""ME=/tmp"; source ~/proj/.env',
    'source split.sh; . "$NVM_DIR/nvm.sh"',
    '. "$X/nvm.sh"',
    'cp x ~/.nvm/nvm.sh; . "$NVM_DIR/nvm.sh"',
  ])('%j asks', (command) => {
    expect(asks(command)).toBeDefined();
  });

  it('asks when quail was started with another NVM_DIR', () => {
    vi.stubEnv('NVM_DIR', join(project, 'x'));
    expect(asks('. "$NVM_DIR/nvm.sh"')).toBeDefined();
    vi.stubEnv('NVM_DIR', join(home, '.nvm'));
    expect(asks('. "$NVM_DIR/nvm.sh"')).toBeUndefined();
  });
});
