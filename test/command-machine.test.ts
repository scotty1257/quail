import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { canSandbox } from '../src/sandbox';
import { classifyCommand } from '../src/tools/classify';
import type { ToolContext } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';

// Commands that change the machine and not only the project: jobs that run later, and programs installed for every
// project. They ran without a question (#527).
const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-machine-')));
const home = join(root, 'home');
const project = join(home, 'proj');

beforeAll(() => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
  vi.stubEnv('PATH', `${home}/.cargo/bin:/usr/bin:/bin`);
  for (const folder of ['.cargo/bin', 'proj/src']) mkdirSync(join(home, folder), { recursive: true });
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const asks = (command: string) => classifyCommand(command, project).danger;
const asksInSandbox = (command: string) => classifyCommand(command, project, { sandboxed: true }).danger;

describe('a command that changes the jobs that run later asks, in the sandbox too', () => {
  it.each([
    ['crontab -r', /removes all your scheduled jobs/],
    ['crontab -ri', /removes all/],
    ['crontab -u me -r', /removes all/],
    ['/usr/bin/crontab -r', /removes all/],
    ['CRONTAB -r', /removes all/], // the Mac's volume finds crontab for it
    ['crontab jobs.txt', /replaces your scheduled jobs/],
    ['crontab - < jobs.txt', /replaces/],
    ["echo '0 3 * * * npm run backup' | crontab -", /replaces/],
    ["(crontab -l 2>/dev/null; echo '@daily ./backup.sh') | crontab -", /replaces/],
    ["{ crontab -l; echo '@daily x'; } | crontab", /replaces/],
    ['crontab -e', /replaces/],
    ['crontab $FLAG', /replaces/],
    ["bash -c 'crontab jobs.txt'", /replaces/],
    ['cat jobs.txt | xargs crontab', /replaces/],
    ['at now', /schedules a command/],
    ["echo 'npm test' | at now + 1 minute", /schedules a command/],
    ['at -f job.sh 10pm', /schedules a command/],
    ['at noon tomorrow < job.sh', /schedules a command/],
    ['at $WHEN < job.sh', /schedules a command/],
    ['batch < job.sh', /schedules a command/],
    ['atrm 3', /removes a scheduled command/],
    ['at -r 3', /removes a scheduled command/],
    ['at -d 3', /removes a scheduled command/],
    ['brew services start postgresql', /background service/],
    ['brew services stop postgresql', /background service/],
  ])('%s', (command, reason) => {
    expect(asks(command)).toMatch(reason);
    expect(asksInSandbox(command)).toMatch(reason);
  });

  it.each([
    'crontab -l',
    'crontab -l 2>/dev/null | grep backup',
    'crontab -u me -l',
    'crontab -l > jobs.txt',
    'atq',
    'at -l',
    'at -c 3',
    'grep -rn crontab src',
    'echo "add it with crontab -e"',
    'cat docs/crontab.md',
    'git commit -m "docs: look at crontab -r"',
    'npx --quiet some-cli look at this', // the reader tries every word as the command
    "cat > notes.md <<'EOF'\ncrontab -r\nEOF",
    'ls # crontab -r',
  ])('not %s', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});

describe('an install for the whole machine asks where nothing else stops it', () => {
  it.each([
    'npm i -g typescript',
    'npm install --global typescript',
    'npm -g install typescript',
    'npm install --location=global typescript',
    'npm install --location global typescript',
    'npm uninstall -g typescript',
    'npm update -g',
    'npm link',
    'pnpm add -g tsx',
    'yarn global add tsx',
    'bun add --global tsx',
    'corepack enable',
    'pip install --user requests',
    'pip install --break-system-packages requests',
    'python3 -m pip install --user requests',
    'pip install --root-user-action=ignore --user requests',
    'uv pip install --system requests',
    'uv tool install ruff',
    'pipx install ruff',
    'cargo install ripgrep',
    'cargo +nightly install --path .',
    'go install ./cmd/tool',
    'go install example.com/tool@latest',
    'gem install bundler',
    'brew install jq',
    'brew upgrade',
    'brew uninstall jq',
    'apt-get install -y jq',
    'apt install jq',
    'dpkg -i tool.deb',
    'make install',
    'make -C sub install',
    'make -j8 && make install',
    'make install PREFIX=/usr/local',
    'make uninstall',
    'ninja -C build install',
    'cmake --install build',
    'cmake --build build --target install',
    'meson install -C build',
    'python setup.py install',
    'deno install -g jsr:@std/http',
    'npm i --global=true typescript',
    'npm i -g=true typescript',
    'npm_config_global=true npm i typescript', // npm reads its options from the environment too
    'env NPM_CONFIG_LOCATION=global npm i typescript',
    'npm --prefix web link',
    'yarn --cwd web global add tsx',
    'uv --directory tools tool install ruff',
    'uv --quiet pip install --system requests',
    'cargo --color always --config a=b install ripgrep',
    // `--list` and `--help` are only cargo's here, and what follows `--` or deno's script is for another program.
    'npm i -g typescript --list',
    'npm i -g typescript --simulate',
    'gem install nokogiri -- --help',
    'deno install -g jsr:@std/http --help',
    "deno install -g jsr:@std/http ''",
    'yarn global add tsx --dry-run',
    // A folder named by a variable with nothing in it is no folder.
    'make install DESTDIR=$UNSET',
    'make install DESTDIR="$UNSET"',
    'X=; make install PREFIX=$X',
    'GOBIN=$UNSET go install ./cmd/tool',
    'DESTDIR=$UNSET make install',
    'read X; make install DESTDIR=$X',
    "sh -c 'npm i -g typescript'",
    'cd src && npm i -g typescript',
  ])('%s', (command) => {
    expect(asks(command)).toBeTruthy();
  });

  it('says what it changes', () => {
    expect(asks('npm i -g typescript')).toBe(
      'uses npm to install or remove programs for the whole machine, not only this project',
    );
  });

  // The sandbox stops the write and quail then asks whether to run it again outside, so asking first would be twice.
  it.skipIf(!canSandbox)('leaves it to the sandbox where there is one', () => {
    const ask = (command: string, sandbox: boolean) => {
      const ctx = { cwd: project, config: { ...DEFAULTS, sandbox } } as ToolContext;
      return runCommandTool.alwaysAsk?.({ command }, ctx);
    };
    expect(ask('npm i -g typescript', false)).toMatch(/whole machine/);
    expect(ask('npm i -g typescript', true)).toBeUndefined();
    expect(ask('crontab -r', true)).toMatch(/scheduled jobs/);
  });

  it.each([
    'npm install',
    'npm ci',
    'npm i typescript',
    'npm install --save-dev tsx',
    'npm ls -g',
    'npm root -g',
    'npm outdated -g',
    'npm i -g --prefix ./tools typescript',
    'npm --prefix web install',
    'yarn global list',
    'yarn add tsx',
    'pip install -r requirements.txt',
    'pip install --target vendor requests',
    'pip install -t vendor requests',
    'python3 -m pip install -e .',
    'uv pip install requests',
    'uv sync',
    'cargo build --release',
    'cargo install --list',
    'cargo install --path . --root out',
    'go build ./...',
    'GOBIN=out/bin go install ./cmd/tool',
    'gem list',
    'brew list',
    'brew info jq',
    'brew services list',
    'apt list --installed',
    'make',
    'make install-deps',
    'make -n install',
    'make install DESTDIR=out',
    'make install DESTDIR=out PREFIX=/usr',
    'DESTDIR=out make install',
    'DESTDIR=out make install PREFIX=/usr',
    'DESTDIR=$PWD/out cmake --install build --prefix /usr',
    'DESTDIR=out ninja -C build install',
    'DESTDIR=$PWD/out cmake --install build',
    'make install PREFIX=$PWD/out',
    'cmake --install build --prefix out',
    'cmake --build build',
    'npm install --dry-run -g typescript',
    'npm i --global=false typescript',
    'npm_config_global=false npm i typescript',
    'npm_config_global=true npm test',
    'npm i -g --help',
    'npm --prefix web run link',
    'yarn --cwd web add tsx',
    'yarn --cwd web global list',
    'yarn global add --help',
    'uv --directory web run install',
    'cargo --color always build',
    'cargo install ripgrep --list',
    'brew install --dry-run jq',
    'apt-get install --simulate jq',
    'make install --just-print',
    'X=out; make install DESTDIR=$X',
    'make install DESTDIR=$PWD/$UNSET',
    'echo "run npm i -g typescript first"',
    'grep -rn "npm i -g" README.md',
    "cat > README.md <<'EOF'\nnpm i -g typescript\nmake install\nEOF",
  ])('not %s', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});

describe('an install into a system folder asks by the folder, in the sandbox too', () => {
  it.each([
    'pip install --target /usr/local/lib/x requests',
    'pip install -t /usr/local/lib/x requests',
    'pip install --prefix=/usr/local requests',
    'npm i -g --prefix /usr/local typescript',
    'make install DESTDIR=/usr/local',
    'DESTDIR=/usr/local make install',
    'DESTDIR=out make install DESTDIR=/usr/local', // make goes by its own words first
    'DESTDIR=out meson install --destdir /usr/local',
    'cmake --install build --prefix /opt/tool',
    'cargo install --path . --root ~/.cargo',
    'GOBIN=/usr/local/bin go install ./cmd/tool',
    "yq -i '.a = 1' /etc/app.yml",
    "yq eval --inplace '.a = 1' /etc/app.yml",
    "yq -yi '.a = 1' /etc/app.yml",
    'sort hosts | sponge /etc/hosts',
    'sd old new /etc/hosts',
    'openssl req -x509 -newkey rsa:2048 -keyout /etc/ssl/private/a.key -out a.crt',
    "echo '@daily x' >> /var/spool/cron/crontabs/me",
  ])('%s', (command) => {
    // On Linux /etc/ssl/private and /var/spool/cron can't be looked into, which is a reason to ask as well.
    expect(asksInSandbox(command)).toMatch(/system path|programs are installed|can't tell where \/(etc|var)\//);
  });

  it.each([
    "yq -i '.a = 1' config.yml",
    'yq . /etc/app.yml',
    "yq '.path' /etc/app.yml > out.yml",
    'yq -o=json . /etc/app.yml',
    'yq -i \'.dir = "/etc/app"\' config.yml',
    'sort notes.txt | sponge notes.txt',
    'sd /usr/bin /usr/local/bin src/run.sh',
  ])('not %s', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});
