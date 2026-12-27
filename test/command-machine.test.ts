import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { canSandbox } from '../src/sandbox';
import { classifyCommand } from '../src/tools/classify';
import { schedulesText } from '../src/tools/installs';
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

describe('a command that changes quail’s own schedules asks, in the sandbox too', () => {
  it.each([
    'quail schedule add "weekdays 8:00" "What is due?"',
    'quail schedule add hourly today',
    'quail schedule rm 1',
    'quail schedule run 1',
    'quail schedule fire 1',
    'quail schedule list rm 1',
    'quail schedule $WORDS',
    '/opt/homebrew/bin/quail schedule rm 1',
    'QUAIL schedule rm 1',
    'quail --model local/x schedule add hourly today',
    'quail --auto -m=local/x schedule add hourly today',
    'quail -- schedule rm 1',
    'quail "schedule" \'rm\' 1',
    'quail sche\\dule rm 1',
    'node dist/quail.js schedule rm 1',
    'node --no-warnings ./dist/quail.js --model x schedule add hourly today',
    'node "$PWD/dist/quail.js" schedule rm 1',
    'node dist/app.js schedule rm 1',
    'node22 /opt/homebrew/bin/quail schedule rm 1',
    'node --import tsx src/cli.tsx schedule rm 1',
    'npx tsx src/cli.tsx schedule rm 1',
    'bun src/cli.tsx schedule rm 1',
    'npx quail schedule rm 1',
    'npx --yes quail@latest schedule rm 1',
    'npm exec quail -- schedule rm 1',
    'yarn quail schedule rm 1',
    'pnpm dlx quail schedule rm 1',
    'env A=1 quail schedule rm 1',
    'A=1 quail schedule rm 1',
    'nohup quail schedule rm 1 &',
    'timeout 5 quail schedule rm 1',
    "bash -c 'quail schedule rm 1'",
    'npm test && quail schedule rm 1',
    'parallel quail schedule rm ::: 1 2',
  ])('%s', (command) => {
    expect(asks(command)).toMatch(/^changes your scheduled runs \(quail schedule\)/);
    expect(asksInSandbox(command)).toMatch(/^changes your scheduled runs/);
  });

  // Programs quail doesn't know start another, and names of its own that it can't recognise: by the text.
  it.each([
    'screen -dm quail schedule rm 1',
    'screen -dm quail schedule $WORDS',
    'screen -dm quail --model x schedule --auto rm 1',
    "tmux new -d 'quail schedule rm 1'",
    "tmux send-keys -t 0 'quail schedule run 1' Enter",
    "expect -c 'spawn quail schedule rm 1'",
    'mise exec -- quail schedule rm 1',
    'direnv exec . quail schedule rm 1',
    'fd -x quail schedule rm 1',
    'python3 -c "import os; os.system(\'quail schedule rm 1\')"',
    `python3 -c "import subprocess; subprocess.run(['quail', 'schedule', 'rm', '1'])"`,
    `node -e 'require("child_process").execFileSync("quail", ["schedule","add","hourly","today"])'`,
    'npx tsx src/cli schedule rm 1',
    'node . schedule rm 1',
    'npm run dev -- schedule add hourly today',
    'npm start -- schedule fire 1',
    'ELECTRON_RUN_AS_NODE=1 /Applications/Quail.app/Contents/MacOS/Quail x.js schedule rm 1',
    'q schedule rm 1',
    'quail -p "/schedule rm 1"',
    'echo "/schedule rm 1" | q',
    'tmux send-keys -t 0 "/schedule rm 1" Enter',
    "tmux new -d 'node . schedule rm 1'",
    'screen -dm npx tsx src/cli schedule rm 1',
    'npm run dev -- -m local/x schedule add hourly today',
    `python3 -c "import subprocess; subprocess.run(['node', '.', 'schedule', 'rm', '1'])"`,
    '/Applications/Other.app/Contents/MacOS/Other x.js schedule rm 1',
    'npm test; A=1 ./dev schedule rm 1',
    'node . "schedule" \'rm\' 1',
    './z -m x schedule rm 1',
    'q --cwd /x schedule rm 1',
    'q --auto -m=x -- schedule --auto rm 1',
    'screen -dm ./q schedule rm 1',
    'screen -dm ~/bin/q --cwd /x schedule rm 1',
    'mise exec -- ./q schedule rm 1',
    'mise exec -- q schedule rm 1',
    'tmux new -d ./q schedule rm 1',
    'fd -x ./q schedule rm 1',
    `python3 -c "import os; os.system('./q schedule rm 1')"`,
    `python3 -c "import subprocess; subprocess.run(['q', 'schedule', 'rm', '1'])"`,
    `perl -e 'system("q schedule rm 1")'`,
    `perl -e 'system("q", "schedule", "rm", "1")'`,
    'tmux send-keys -t 0 "q schedule rm 1" Enter',
    'tmux send-keys -t 0 "q --cwd /x schedule rm 1" Enter',
    '"/Users/me/my tools/q" schedule rm 1',
    'A=1 ./q schedule rm 1 > out.txt',
    'node . -t x schedule rm 1',
    'node . --grep x schedule rm 1',
    'npm run dev -- -t x schedule add hourly today',
    'npm run dev -- --testNamePattern x schedule add hourly today',
    './q schedule RM "#1"',
    'screen -dm ./q schedule --model x rm "$N"',
    './q schedule add mon,thu 18:00 "what is due"',
    'screen -dm ./q sche"dule" add d"aily" 8:00 today',
    './q schedule add d$X 8:00 today',
    `./q 'a;b' "schedule" 'rm' 1`,
    'echo 1 | xargs -I num ./q schedule run num',
    // Programs that make one command of their words: a string in quotes is not all there is.
    `zsh -c "node . $*" _ "schedule rm" 1`,
    `zsh -c "node . $*" _ "schedule add" hourly today`,
    'tmux send-keys -t 0 "q " "schedule rm" " 1" Enter',
    'tmux send-keys -t 0 "/schedule rm" Space 1 Enter',
    'tmux send-keys -t 0 "/schedule add" Space "hourly x" Enter',
    'tmux send-keys -t 0 "/schedule rm"; tmux send-keys -t 0 " 1" Enter',
    'echo "schedule rm" | xargs -I{} sh -c "node . {} 1"',
    `bash -c 'node . $0 1' "schedule rm"`,
    `zsh -c 'node . $1 $2 $4' _ schedule rm x 1`,
    'zargs -i n -- 1 -- node . schedule rm n',
    'echo 1 | xargs ./q schedule run',
  ])('%s, by its text', (command) => {
    expect(asks(command)).toMatch(/scheduled runs/);
    expect(asksInSandbox(command)).toMatch(/scheduled runs/);
  });

  it.each(['(a=', 'ELECTRON_RUN_AS_NODE=', '.app/Contents/MacOS/', '--auto ', ' ', '"', "'"])(
    'finds it behind any amount of %s',
    (padding) => {
      const long = padding.repeat(50_000);
      expect(schedulesText(`x ${long} ./q schedule rm 1`)).toBeTruthy();
      expect(schedulesText(`${long}/q schedule rm 1`)).toBeTruthy();
      expect(schedulesText(`q ${long} schedule rm 1`)).toBeTruthy();
      if (/^(?:--| |["'])/.test(padding)) expect(schedulesText(`q schedule ${long} rm 1`)).toBeTruthy();
    },
  );

  it('reads a long line of quotes and dashes at once', () => {
    const began = performance.now();
    for (const filler of [`'`, `-'`, ` -`, `',`, 'quail ', 'node ', `'node', `, 'a=b ']) {
      schedulesText(`quail ${filler.repeat(3000)} x`);
      schedulesText(`schedule ${filler.repeat(3000)} x`);
    }
    expect(performance.now() - began).toBeLessThan(2000);
  });

  it.each([
    'echo schedule rm 1 | xargs quail',
    'echo rm 1 | xargs quail schedule',
    'quail $WORDS',
    'quail sched$X rm 1',
    'quail sched* rm 1',
    'node dist/quail.js $WORDS',
  ])('%s, whose words are not on the line', (command) => {
    expect(asks(command)).toMatch(/^starts quail with words that aren't on the line.*\(quail schedule\)/);
  });

  it.each([
    'Q=quail; $Q schedule rm 1',
    '$(which quail) schedule rm 1',
    'echo "$(quail schedule rm 1)"',
    'node $Q schedule rm 1',
    'quail schedule "$(cat words)"',
    'quail --model x $(cat words)',
    'quail {schedule,rm} 1',
    'cat numbers | xargs -n1 quail schedule rm',
  ])('%s, for one reason or another', (command) => {
    expect(asks(command)).toBeTruthy();
    expect(asksInSandbox(command)).toBeTruthy();
  });

  it.each([
    'quail schedule',
    'quail schedule list',
    'quail schedule --help',
    'node dist/quail.js schedule list',
    'quail schedule | grep 8:00',
    'quail -p "what is due?"',
    'quail ask "what is on my schedule?"',
    'quail stats',
    'grep -rn "quail schedule add" docs',
    'grep -rn quail schedule add',
    'echo quail schedule rm 1',
    'git commit -m "feat: quail schedule add"',
    'node scripts/build.mjs schedule',
    'git log --oneline --grep "schedule run"',
    'rg "schedule (add|rm)" src',
    'ls src/schedule && cat src/schedule/run.ts',
    'npx vitest run test/schedule-manage.test.ts -t "adding a schedule"',
    'cat docs/quail schedule.md',
    'node $SCRIPT "$FILE"',
    'npx vitest run test/schedule-run.test.ts',
    'npx vitest run test/schedule-room.test.ts -t "schedule add"',
    'vitest -t "schedule add"',
    'npx vitest -t "the schedule run works"',
    'npx vitest --testNamePattern="schedule add"',
    'npm test -- -t "schedule add"',
    'npm run lint && gh issue list --search "schedule run"',
    "sed -n '/schedule add/p' README.md",
    "sed -n '/quail schedule add/,/^$/p' README.md",
    "sed -i '' 's/quail schedule add/quail schedule new/' README.md",
    "sed -i '' 's/schedule add/schedule rm/' README.md",
    'awk "/schedule add/" README.md',
    'npm test | grep schedule run.ts',
    'npx vitest run test/a.test.ts -t "schedule add" > out.txt',
    'npx vitest run ./test/a.test.ts -t "the schedule run works" 2>&1 | tail -5',
    'npm test -- --grep "the schedule run works"',
    'git add src/schedule/run.ts && git commit -m "fix: the schedule run waits"',
    'mv src/schedule run',
    './q schedule list',
    'gh issue create --title "The schedule run waits for nobody" --body-file /tmp/body.md',
    'gh issue list -R me/quokka --search "schedule run" --limit 5',
    'gh issue list --search "schedule run" 2>/dev/null | head',
    '(npx vitest -t "schedule add")',
    'npx vitest -t "schedule rm" test/schedule-manage.test.ts',
    'screen -dm npx vitest -t "schedule add refuses a time it can\'t read"',
    'ls | xargs wc -l',
    "cat > notes.md <<'EOF'\nquail schedule rm 1\nEOF",
    'ls # quail schedule rm 1',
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
