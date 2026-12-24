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
  symlinkSync(join(project, 'src/mine'), join(home, 'tools/mine'));
  symlinkSync('/usr/bin/python3', join(project, 'bin/python'));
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

describe('the target is found wherever the command names it (#469)', () => {
  it.each([
    // Another user's home, and zsh's name for the program cat: neither is a folder of the project.
    'cp evil ~root/bin/cat',
    'cp evil =cat',
    'echo x >=node',
    '((n>=node)); echo x >=node',
    'mv evil ~root/a',
    'rm ~root/bin/cat',
    // The last word belongs to an option.
    'rsync -a src/ /etc/ -e ssh',
    'rsync -a src/ /etc/ --exclude x -e ssh',
    'cp a /etc/hosts -S bak',
    'install a /etc/hosts -m 644',
    'scp a /etc/hosts -P 22',
    // Every file named is edited.
    'sed -i s/a/b/ /etc/hosts a.txt',
    "sed -i '' s/a/b/ /etc/hosts a.txt",
    'sed -i -e s/a/b/ /etc/hosts a.txt',
    'sed -i -e s/a/b/ -E /etc/hosts',
    'sed -i --expr=s/a/b/ /etc/hosts',
    "sed -I '' s/a/b/ /etc/hosts",
    'perl -pi -e s/a/b/ /etc/hosts a.txt',
    'perl -0pi -e s/a/b/ /etc/hosts',
    'install -d /etc/x dist',
    // An option's name cut short, as getopt allows.
    'cp --target-dir=/etc a',
    'cp --target /etc a',
    'wget --output-doc=/etc/hosts http://localhost/x',
    'tar xf a.tgz --direc=/usr/local',
    // tar without a `-`: its options take the next words in order.
    'tar xCf /usr/local a.tgz',
    'tar xfC a.tgz /usr/local',
    // The archive, when tar makes one.
    'tar czf /usr/local/x.tgz a',
    'tar -czf /usr/local/x.tgz a',
    'tar --create --file=/usr/local/x.tgz a',
    'tar -rf /usr/local/x.tar a',
    // Programs that write what `-o` names.
    'gcc -o /usr/local/bin/cat a.c',
    'gcc-14 a.c -o/usr/local/bin/cat',
    'clang++ -O2 a.cc -o /usr/local/bin/cat',
    'go build -o /usr/local/bin/cat .',
    'rustc a.rs -o /usr/local/bin/cat',
    'sort -o /etc/hosts a',
    'sort -uo /etc/hosts a',
    'sort --output=/etc/hosts a',
  ])('%j', (command) => {
    expect(asks(command)).toMatch(/system path|programs are installed|can't tell which folder/);
  });

  it.each(['gcc -o ~/bin/cat a.c', 'go build -o ~/tools/cat .', 'cp evil ~/bin/cat -S bak'])('%j', (command) => {
    expect(asks(command)).toContain('writes files where your programs are installed');
  });

  it.each([
    'rsync -a src/ dist/ -e ssh',
    'rsync -a /usr/share/dict/ dist/ --exclude x',
    'cp a.txt b.txt -S bak',
    'cp /etc/hosts -v hosts.txt',
    'cp a.txt a.txt~',
    'install -d dist/a dist/b',
    "sed -i '' s/a/b/ a.txt b.txt",
    "sed -i.bak '/etc/d' a.txt",
    "sed -i .bak '/etc/d' a.txt",
    "sed -i -e '/usr/d' -e '/etc/d' a.txt b.txt",
    "sed -E -i '' '/usr/d' a.txt",
    'sed -n /usr/p a.txt',
    "perl -pi -e '/usr/ && s/a/b/' a.txt",
    'perl -Mstrict -ne print /etc/hosts',
    'perl -Ilib x.pl /etc/hosts',
    'tar czf x.tgz src',
    'tar czf - src',
    'tar xzf /usr/share/x.tgz',
    'tar -xf /usr/share/x.tgz -C vendor',
    'tar xCf vendor /usr/share/x.tgz',
    'gcc -o app a.c',
    'gcc -I/usr/include -L/usr/lib a.c /usr/lib/x.a -o app',
    'go build -o bin/app ./cmd/app',
    'sort -o a.txt a.txt',
    'sort /usr/share/dict/words -o words.txt',
    'chmod =r a.txt',
    'chmod u=rw,go= a.txt',
    // `>=` compares in arithmetic, and a version names no program.
    'for ((i=10;i>=0;i--)); do echo $i; done',
    'for ((i=n;i>=max;i--)); do echo $i; done',
    'until ((tries>=5)); do ((tries++)); done',
    'pip install requests>=2.0',
  ])('%j does not', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});

describe('changing what is in a system folder or a folder on PATH asks (#458)', () => {
  it.each([
    ['rm /usr/local/bin/cat', 'changes a system path'],
    ['rm "/etc/hosts"', 'changes a system path'],
    ['unlink /usr/local/bin/cat', 'changes a system path'],
    ['chmod +x /usr/local/bin/cat', 'changes a system path'],
    ['chmod 777 /etc', 'changes a system path'],
    ['mkdir -p /usr/local/x', 'changes a system path'],
    ['touch /etc/x', 'changes a system path'],
    ['gtouch /etc/x', 'changes a system path'],
    ['d=/etc; touch "$d/hosts"', 'changes a system path'],
    ['rm ~/tools/mine', 'removes files where your programs are installed'], // a link into the project
    ['rm ~/bin/cat', 'removes files where your programs are installed'],
    ['chmod +x ~/tools/cat', 'changes files where your programs are installed'],
    ['touch ../bin/cat', 'changes files where your programs are installed'],
  ])('%j', (command, reason) => {
    expect(asks(command)).toContain(reason);
  });

  it.each([
    'rm a.txt src/b.ts',
    'touch "$f"',
    'unlink a.txt',
    'chmod +x bin/x node_modules/.bin/x',
    'mkdir -p build/usr/local/bin ~/notes /tmp/x',
    'touch a.txt /tmp/x',
    'rm ~/Downloads/a.png',
    'rm bin/python', // the project's own link to a program outside it
    'mkdir -p .venv; source .venv/bin/activate',
  ])('%j does not', (command) => {
    expect(asks(command)).toBeUndefined();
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
      'writes files where your programs are installed (~/bin/cat), so it can change what a name runs',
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

describe('a git -c option whose value git runs as a command (#458)', () => {
  it.each([
    "git -c core.pager='find . -delete' log",
    "git -c core.editor='find . -delete' commit",
    "git -c core.sshCommand='find . -delete' fetch",
    "git -c CORE.SSHCOMMAND='find . -delete' fetch", // git ignores the case of a key
    "git -c core.fsmonitor='find . -delete' status",
    "git -c diff.external='find . -delete' diff",
    "git -c diff.x.textconv='find . -delete' diff",
    "git -c filter.x.clean='find . -delete' add a",
    "git -c pager.log='find . -delete' log",
    "git -c credential.helper='!find . -delete' fetch",
    "git -c credential.https://x.helper='!find . -delete' fetch",
    "git -c alias.x='!find . -delete' x",
    "git --no-pager -C . -c alias.x='!find . -delete' x",
    "git clone -c core.sshCommand='find . -delete' x",
    "git clone --config=core.sshCommand='find . -delete' x",
    "git clone -qccore.sshCommand='find . -delete' x",
    "git -c hook.x.command='find . -delete' commit",
    "env git -c core.pager='find . -delete' log",
  ])('%j asks, as its value does', (command) => {
    expect(asks(command)).toBe('recursive/forced delete');
  });

  it('reads an alias without a ! as the git command it stands for', () => {
    expect(asks("git -c alias.x='branch -f main HEAD~5' x")).toBe('destructive or outward git command');
    expect(asks("git -c alias.x='log --oneline' x")).toBeUndefined();
  });

  it('asks when the value comes from a variable quail cannot read', () => {
    expect(asks('git --config-env=core.pager=X log')).toBeDefined();
    expect(asks('git --config-env=user.name=X log')).toBeUndefined();
  });

  it.each([
    'git -c user.name=x -c user.email=x@y commit -m "z"',
    "git -c user.name='find . -delete' log", // a name is never run
    'git -c color.ui=false log',
    'git -c core.pager=cat log',
    'git -c core.pager= log',
    'git -c core.fsmonitor=false status',
    'git -c core.editor=true commit --amend',
    'git -c core.sshCommand="ssh -i key" fetch',
    'git -c credential.helper=store fetch',
    'git -c core.pager=./x log',
    'git -c init.defaultBranch=main init',
    'git commit -c HEAD',
  ])('%j does not', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});
