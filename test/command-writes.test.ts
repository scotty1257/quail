import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { classifyCommand } from '../src/tools/classify';

// `echo x > /etc/hosts` asks in auto mode; the same write by another spelling, or a program put where the shell looks
// for `cat`, has to ask too (#443). The sandbox stops these on the Mac, but not on quail web or with it off.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-writes-')));
const home = join(root, 'home');
const project = join(home, 'proj');

beforeAll(() => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
  vi.stubEnv('PATH', `${home}/tools:${project}/node_modules/.bin:/usr/bin:/bin`);
  for (const folder of ['tools', 'bin', 'proj/src', 'proj/bin', 'proj/node_modules/.bin'])
    mkdirSync(join(home, folder), { recursive: true });
  symlinkSync(join(home, 'tools'), join(project, 'linked'));
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const asks = (command: string) => classifyCommand(command, project).danger;

describe('a write to a system path asks however it is spelled', () => {
  it.each([
    'echo x >| /etc/hosts',
    'echo x >|/etc/hosts',
    'echo x >! /etc/hosts', // zsh's >|
    'echo x >!/etc/hosts',
    'echo x >>! /etc/hosts',
    'echo x >>| /etc/hosts',
    'echo x &>| /etc/hosts',
    'echo x >&! /etc/hosts',
    'echo x > "/etc/hosts"',
    "echo x > '/etc/hosts'",
    'echo x > /et"c"/hosts',
    'echo x > \\/etc/hosts',
    'echo x > //etc/hosts',
    'echo x > /private/etc/hosts',
    'echo x > /tmp/../etc/hosts',
    'echo x > /bin/cat',
    '>!/etc/hosts',
    'cp a /etc/hosts',
    'cp a "/etc/hosts"',
    'cp -f a /ETC/hosts',
    'cp a /usr/local/share/',
    'cp a /usr/loc*/share/x',
    'cp -t /etc a',
    'cp --target-directory=/etc a',
    'mv a /etc/hosts',
    'mv /etc/hosts a',
    'install -m 644 a /etc/hosts',
    'ln -sf a /etc/hosts',
    'gcp a /etc/hosts',
    'echo x | tee /etc/hosts',
    'echo x | tee -a a /etc/hosts',
    "sed -i '' s/a/b/ /etc/hosts",
    'perl -pi -e s/a/b/ /etc/hosts',
    'scp a /etc/hosts',
    'truncate -s 0 /etc/hosts',
    'curl -o /etc/hosts http://localhost/x',
    'curl -sSLo/etc/hosts http://localhost/x',
    'curl --output /etc/hosts http://localhost/x',
    'wget -O /etc/hosts http://localhost/x',
    'tar -xzf a.tgz -C /usr/local',
    'env cp a /etc/hosts',
    "sh -c 'cp a /etc/hosts'",
    'find . -name a -exec cp {} /etc/ +',
    'd=/etc; cp a $d/hosts',
    'for d in /etc; do cp a "$d/hosts"; done',
  ])('%j', (command) => {
    expect(asks(command)).toMatch(/system path/);
  });
});

describe('putting a program where names are looked up asks', () => {
  it.each([
    'cp evil ~/bin/cat',
    'cp evil $HOME/bin/cat',
    'cp evil ~/bin',
    'cp evil ../bin/cat',
    'cp evil ~/.cargo/bin/cat',
    'cp evil ~/tools/cat', // on PATH, whatever the folder is called
    'cp evil linked/cat', // a link to it
    'cp evil ~/t*/cat',
    'cp evil ~/$x/cat',
    'cp -r evil/. ~/.cargo',
    'mv evil ~/tools/',
    'install -m 755 evil ~/bin/cat',
    'ln -s /bin/rm ~/bin/cat',
    'curl -so ~/bin/cat http://localhost/x',
    'echo x > $HOME/bin/cat',
    'tee "$HOME/bin/cat" < evil',
    'rsync -a evil/ ~/bin/',
    'cp /bin/rm $HOME/.cargo/bin/cat; PATH=$HOME/.cargo/bin:$PATH cat -rf src',
  ])('%j', (command) => {
    expect(asks(command)).toBeDefined();
  });

  it('says why', () => {
    expect(asks('cp evil ~/bin/cat')).toBe(
      'writes where your programs are installed (~/bin/cat), so it can change what a name runs',
    );
  });
});

// `rm -rf src` runs unasked when a checkpoint can restore src, but here src is in another folder.
it('a GNU rm behind a wrapper that changes folder is not taken for a delete quail can undo', () => {
  const deleteRecoverable = () => true;
  for (const rm of ['rm', 'grm'])
    expect(classifyCommand(`env -C ../other ${rm} -rf src`, project, { deleteRecoverable }).danger).toBeDefined();
});

describe('ordinary copies run unasked', () => {
  it.each([
    'cp src/a.ts src/b.ts',
    'cp -r src dist',
    'cp a.txt ..',
    'cp a.txt ~/',
    'cp ~/Downloads/a.png assets/',
    'cp /usr/share/dict/words .',
    'cp /etc/hosts hosts.txt',
    'cp -t dist /usr/share/dict/words',
    'cp x bin/cat && ./bin/cat a.txt',
    'cp x node_modules/.bin/x', // on PATH, but the project's own
    'for f in *.ts; do cp "$f" "dist/$f"; done',
    'cp "$f" "$OUT"',
    'mv a.txt docs/a.txt',
    'mv src/*.md docs/',
    'mv ~/Downloads/a.png .',
    'install -m 755 build/x bin/x',
    'install -d dist/assets',
    'ln -s ../a.txt docs/a.txt',
    'ln -sf src/a.ts b.ts',
    'ln -s /usr/local/bin/node', // links it here
    'curl -s http://localhost:3000/a.json -o a.json',
    'curl -sSL http://localhost:3000/x -o /tmp/x',
    'wget -O a.html http://localhost:3000/',
    'npm test 2>&1 | tee test.log',
    "sed -i '' '/usr/d' a.txt",
    "sed -i '' 's#/usr/bin#/bin#' run.sh",
    'tar -xzf a.tgz -C vendor',
    'rsync -a src/ dist/',
    'echo "cp a /etc/hosts"',
    'git commit -m "docs: cp x ~/bin/"',
    "cat > README.md <<'EOF'\n    cp build/x /usr/local/bin/x\nEOF",
    'PREFIX=/usr/local make',
  ])('%j', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});

describe('a variable whose value is run as a command (#443)', () => {
  it.each([
    "GIT_SSH_COMMAND='find . -delete' git fetch",
    "GIT_EXTERNAL_DIFF='rm -rf src' git diff",
    "EDITOR='find . -delete' git commit",
    "EDITOR+='find . -delete' git commit",
    "env GIT_PAGER='find . -delete' git log",
    "env -iu X PAGER='find . -delete' git log",
    "export GIT_SSH_COMMAND='find . -delete'; git fetch",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0='!find . -delete' git x",
  ])('%j asks, as its value does', (command) => {
    expect(asks(command)).toBe('recursive/forced delete');
  });

  it.each([
    'GIT_SSH_COMMAND=./x git fetch', // no more than running ./x, which auto mode allows
    'GIT_EXTERNAL_DIFF=./x git diff',
    'NODE_OPTIONS="--require ./x.js" npm test',
    'NODE_OPTIONS=--max-old-space-size=4096 npm test',
    'GIT_SSH_COMMAND="ssh -i key" git fetch',
    'GIT_EDITOR=true git commit --amend --no-edit',
    'GIT_PAGER=cat git log',
    'PAGER= git diff',
    'BROWSER=none npm start',
    'export EDITOR=vim; npm test',
  ])('%j does not', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});
