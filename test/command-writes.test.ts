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

describe('a word is another folder only where the shell reads it so (#505)', () => {
  // Word leaves such a file beside an open document.
  it.each([
    "rm '~$Report.docx'",
    'rm \\~\\$Report.docx',
    'touch "~a"',
    "cp '~$a.docx' b.docx",
    'sh -c \'rm "~a"\'',
    'tar -czf a.tgz -C /etc hosts',
    'tar czf a.tgz -C /usr/share dict',
    'tar cCf /etc a.tgz hosts',
    'tar --create --file=a.tgz --directory=/etc hosts',
    'tar -tzf a.tgz -C /etc',
    'tar -rf a.tar -C /etc hosts',
  ])('%j runs', (command) => {
    expect(asks(command)).toBeUndefined();
  });

  it.each([
    'rm ~root/x',
    'rm ~$USER/x',
    'rm -- ~root/x',
    'rm {~root/x,b}',
    "rm '~a' ~root/x",
    "rm '~root/x' ~root/x",
    "sh -c 'rm ~root/x'",
    'sh -c "rm "~root/x', // the inner shell sees it unquoted
    "rm ''~root/x", // zsh drops the empty quotes first
    'tar -czf /etc/a.tgz src',
    'tar -czf a.tgz --remove-files -C /etc hosts', // takes them away once they are in the archive
    'tar -xzf a.tgz -C /etc',
    'tar xCf /etc a.tgz',
    'tar -C /etc -f a.tgz', // it doesn't say which
    'tar --extract -czf a.tgz -C /etc', // it says both
  ])('%j asks', (command) => {
    expect(asks(command)).toBeDefined();
  });
});

describe('more ways to write to a system path (#505)', () => {
  it.each([
    // The files come from the command before.
    "find /etc -name '*.conf' | xargs sed -i 's/a/b/'",
    "find /etc -name '*.conf' -print0 | xargs -0 sed -i 's/a/b/'",
    "find /usr/local/lib -name '*.js' | xargs perl -pi -e 's/a/b/'",
    'echo /etc/hosts | xargs touch',
    'echo /etc/hosts | xargs -n1 -t touch',
    'ls /usr/local/bin/x* | xargs chmod -x',
    'echo /usr/local/x | xargs mkdir -p',
    'echo /etc/hosts | xargs cp a.txt',
    'echo /etc/hosts | xargs env X=1 touch',
    'echo /etc/hosts | xargs -0t touch', // options quail doesn't know together
    'echo /etc/hosts | xargs -I{} cp a.txt {}',
    'cat a | parallel touch ::: /etc/hosts',
    'find /etc -name hosts | xargs -I % touch %',
    'find /etc -name hosts | xargs -0I% touch %',
    "find /etc -name hosts | xargs -I % sh -c 'touch %'",
    'find /etc -name hosts | xargs -J % cp a.txt %',
    'echo /usr/local/bin | xargs -I@ cp a.txt @/x',
    'find /etc -name hosts | parallel touch {}',
    'parallel cp {} /etc/ ::: a.txt b.txt',
    'grep -rl foo /etc | xargs touch',
    'grep /etc/ list.txt | xargs touch', // it prints the lines that name them
    'rg -L /etc/hosts list.txt | xargs touch',
    // Any program's -o or --out…
    'git archive -o /usr/local/x.tar HEAD',
    'git archive --output=/usr/local/x.tar HEAD',
    'git format-patch -o /usr/local/x main',
    'zig cc a.c -o /usr/local/bin/x',
    'musl-gcc a.c -o /usr/local/bin/x',
    'aarch64-linux-gnu-gcc a.c -o/usr/local/bin/x',
    'ccache gcc a.c -o /usr/local/bin/x',
    'gcc-14 a.c -o /usr/local/bin/x',
    'deno compile --output /usr/local/bin/x a.ts',
    'bun build a.ts --outfile=/usr/local/bin/x',
    'npx esbuild a.ts --outfile=/usr/local/bin/x',
    'npx tsc --outDir /usr/local/x',
    'openssl genrsa -out /etc/ssl/x.pem',
    'terraform plan -out=/etc/x',
    'node build.js --output-dir /usr/local/x',
    'emcc a.c -o /usr/local/x',
    'gcc a.c -o ~/bin/cat',
    'go build --o /usr/local/bin/x .',
    'docker save -o /usr/local/x.tar app',
    'docker image save app --output=/usr/local/x.tar',
    'docker build -o /usr/local/x .',
    'git diff --output=/usr/local/x',
    'time -o /etc/x ls',
    'nohup time -o /etc/x ls',
    // Their own way to say it.
    'git clone http://localhost/x.git /usr/local/x',
    'git clone --depth 1 -b main http://localhost/x.git /usr/local/x',
    'git clone http://localhost/x.git ~/bin',
    'git -C /usr/local clone http://localhost/x.git',
    'git -C /usr/local clone http://localhost/x.git y',
    'git -C /usr -C local clone http://localhost/x.git y',
    'git init /usr/local/x',
    'git -C /usr/local init',
    'git worktree add /usr/local/x',
    'git worktree move ../x /usr/local/x',
    'git worktree move /usr/local/x ../x',
    'git worktree remove /usr/local/x',
    'git submodule add http://localhost/x.git /usr/local/x',
    'git submodule add -b main --name x http://localhost/x.git /usr/local/x',
    'curl --trace /etc/hosts http://localhost/x',
    'curl --trace-ascii /etc/hosts http://localhost/x',
    'curl --stderr /etc/hosts http://localhost/x',
    'curl --hsts /etc/hosts http://localhost/x',
    'curl --alt-svc /etc/hosts http://localhost/x',
    'curl --libcurl /etc/hosts http://localhost/x',
    'patch /etc/hosts fix.patch',
    'patch /etc/hosts < fix.patch',
    'patch -d /etc < fix.patch',
    'docker cp web:/x /usr/local/x',
    'podman cp web:/x /usr/local/x',
    'curl -#Lo /usr/local/bin/x http://localhost/',
    'curl -4Lo /usr/local/bin/x http://localhost/',
    'curl -fsSL4o /usr/local/bin/x http://localhost/',
    'curl -sD /etc/x http://localhost/',
    'wget -4O /etc/hosts http://localhost/',
    'wget -q4O/etc/hosts http://localhost/',
    'zip /usr/local/x.zip a',
    'zip -r /usr/local/x.zip src',
    'zip -qr -P pw /usr/local/x.zip src',
    'gzip /etc/hosts',
    'gzip -9 /etc/hosts',
    'gunzip /usr/share/x.gz',
    'bzip2 -k /etc/hosts',
    'xz /etc/hosts',
    'pigz /etc/hosts',
    "ruby -i -pe '$_.upcase!' /etc/hosts",
    "ruby -pi.bak -e 'x' /etc/hosts",
    "gawk -i inplace '{print}' /etc/hosts",
    "awk -iinplace -v x=1 '{print}' /etc/hosts",
    'ssh-keygen -t ed25519 -f /etc/ssh/x',
    "ssh-keygen -qN '' -f /etc/ssh/x",
    'env -C /etc cp x hosts',
    'env --chdir=/etc cp x hosts',
    'env -C /etc touch hosts',
    "env -C /etc sh -c 'touch hosts'",
    "env -C /etc sh -c 'ls && echo x > hosts'",
    'env --chdir=/etc nohup bash -c \'sh -c "cp x hosts"\'',
    'env -C /etc find . -name x -exec touch {} +',
    "env -C /usr env -C local sh -c 'touch x'",
    'env -iC /etc cp x hosts',
    'env -C "$D" cp x hosts; ls /etc',
    'go build -C src -o ../../bin/x',
    'install -Dd /usr/local/x',
    'install -Cdv /usr/local/x',
    'install --dir /usr/local/x',
    'tar -xf a.tgz --one-top-level=/usr/local/x',
    'tar -Af /usr/local/x.tar b.tar',
    'bsdtar -xf a.tgz -C /usr/local',
  ])('%j', (command) => {
    expect(asks(command)).toMatch(/system path|programs are installed/);
  });

  it.each([
    "find . -name '*.ts' | xargs sed -i '' 's/a/b/'",
    "git ls-files | xargs sed -i '' '/usr/d'",
    "grep -rl foo src | xargs perl -pi -e 's|/usr/bin|/bin|'",
    // The path is what grep looks for, not where the files are.
    "grep -rl /usr/local src | xargs sed -i '' 's|/usr/local|/opt/homebrew|g'",
    "rg -l -e /etc/hosts | xargs sed -i '' 's|/etc/hosts|/tmp/hosts|g'",
    'git ls-files | grep -v /usr/x | xargs touch',
    "find . -name '*.ts' | xargs -I % sed -i '' '/usr/d' %",
    'find /usr/share/dict -type f | xargs -I % cp % dist',
    'find /usr/share/dict -type f | xargs -I F cp F dist/F',
    'find /usr/share/dict -type f | parallel cp {} dist',
    'git diff --output-indicator-new=/ main',
    "find . -name '*.sh' -print0 | xargs -0 chmod +x",
    'find /usr/share/dict -type f | xargs -I{} cp {} dist',
    'find /usr/share/dict -type f | xargs -J % cp % dist',
    'find /etc -name hosts | xargs grep -o localhost',
    'find /etc -name hosts | xargs wc -l',
    'git clone http://localhost/x.git',
    'git clone --depth 1 http://localhost/x.git',
    'git clone -b main /usr/local/src/x.git',
    'git clone /usr/local/src/x.git x',
    'git worktree add ../x -b x',
    'git worktree move ../x ../y',
    'git worktree remove ../x',
    'git submodule add http://localhost/x.git',
    'git submodule add /usr/local/src/x.git vendor/x',
    'curl --trace trace.txt http://localhost/x',
    'curl --trace-time http://localhost/x',
    'curl --libcurl x.c http://localhost/x',
    'git init app',
    'git fetch -o /usr/x origin',
    'git commit -o /usr/x',
    'git log -o /usr/x',
    'patch -p1 < fix.patch',
    'patch -p1 -i /tmp/fix.patch',
    'patch src/a.ts fix.patch',
    'docker cp a.conf web:/etc/nginx/a.conf',
    'docker cp web:/etc/nginx/a.conf .',
    'docker run --rm -v "$PWD":/w gcc gcc /w/a.c -o /usr/local/bin/x',
    'docker compose exec web tar -czf /usr/share/x.tgz a',
    'python -O /usr/share/x.py',
    'gcc -O /usr/local/src/a.c',
    'gcc -O2 -c a.c -o a.o',
    'xcodebuild test -only-testing:App/Tests',
    'cat urls | xargs -n1 curl -O',
    'find . -name "*.gz" | xargs gunzip',
    'time -p ls /usr/bin',
    'npx tailwindcss -i in.css -o out.css',
    'npx tsc --outDir dist -p /usr/share/x',
    'grep -o /usr/bin a.txt',
    'nm -o /usr/lib/libz.dylib',
    'strings -o /usr/bin/ls',
    'nohup grep -o /usr/bin a.txt',
    'X=1 grep -o "$p" /etc/hosts',
    'ls -o /usr/bin',
    'ps -o pid,comm',
    'ps -o "$f" | grep /usr/bin',
    'ssh -o "$opt" host ls /usr/bin',
    'unzip -o /usr/share/x.zip -d dist',
    '[ "$a" -o "$b" ] && ls /usr/bin',
    '[ -f /etc/a -o -f /etc/b ]',
    "find /usr/share -name a -o -path /usr/share/b -exec wc -l {} ';'",
    'set -o pipefail; ls /usr/bin | wc -l',
    'bash -o pipefail -c "ls /usr/bin | wc -l"',
    'rsync -o /usr/share/x dist/',
    'make -o /usr/x all',
    'echo -o /etc/x',
    'curl -sd @/usr/share/x http://localhost/',
    'curl -dhello http://localhost/ -H "x: /etc/o"',
    'curl -#fSL http://localhost/ -o dist/x',
    'zip -r a.zip src /usr/share/dict/words',
    'gzip -c /etc/hosts > hosts.gz',
    'gzip -l /usr/share/x.gz',
    'gunzip -c /usr/share/x.gz > x',
    'gzip dist/a.js',
    "ruby -e 'puts 1' /etc/hosts",
    "ruby -ne 'print' /etc/hosts",
    'ruby -Ilib x.rb /etc/hosts',
    "gawk '{print}' /etc/hosts",
    "gawk -i inplace '/usr/' a.txt",
    'ssh-keygen -lf /etc/ssh/ssh_host_rsa_key.pub',
    'ssh-keygen -yf /etc/ssh/x',
    'ssh-keygen -t ed25519 -f ./key',
    'env -C src cp a.ts b.ts',
    "env -C src sh -c 'touch a.ts; ls /etc'",
    "env -C /etc sh -c 'cat hosts'; touch hosts",
    "env -C /etc sh -c 'touch /tmp/x'",
    'go build -C src -o ../dist/x',
    'go build -C /usr/local/go/src -o /tmp/x',
    'install -D a.txt dist/a.txt',
    'install -d dist/a',
    'install -o root a.txt dist/a.txt',
    'tar -xf a.tgz --one-top-level',
    'tar -xf a.tgz --one-top-level=vendor',
  ])('%j does not', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});

describe('a command that is told where to run writes there (#527)', () => {
  // `tools`, beside the project, is on PATH.
  it.each([
    // git runs an alias and what its settings name in the repository's top folder, not where `-C` leads.
    "git -C src -c alias.x='!cp a ../tools/cat' x",
    "git -C src -c alias.x='!echo x > ../tools/cat' x",
    "env -C src git -c alias.x='!cp a ../tools/cat' x",
    "git -C src -c core.pager='tee ../tools/cat' log",
    // Each folder starts from the one before.
    'git -C .. -C tools init cat',
    'git -C src -C ../.. init tools',
    "D=/etc; env -C src sh -c 'env -C $D touch x'",
    "env -C .. sh -c 'env -C tools touch cat'",
    "env -C .. sh -c 'cp {a,b} tools/'",
    'env -C .. cp {a,b} tools/',
    // The line is read with its comment and without, and `> hosts` leads to another folder in each.
    "case a in a) ls;; esac; ls # ; env -C src sh -c 'echo > hosts'; it's\nenv -C /etc sh -c 'echo > hosts'",
  ])('%j asks', (command) => {
    expect(asks(command)).toMatch(/system path|programs are installed/);
  });

  it('asks when git goes up twice', () => {
    const command = 'git -C .. -C .. clone http://localhost/tools.git';
    expect(classifyCommand(command, join(project, 'src')).danger).toMatch(/programs are installed/);
  });

  it.each([
    "git -C src -c alias.x='!cp a out/cat' x",
    'git -C src -c core.pager=cat log',
    'git -C web -C src init; ls /usr/bin',
    "env -C web sh -c 'env -C src touch a'; ls /usr/bin",
    'env -C src cp {a,b}.ts ../out/; ls /usr/bin',
  ])('%j does not', (command) => {
    expect(asks(command)).toBeUndefined();
  });
});

describe('git makes a folder of its own (#505)', () => {
  // `tools` in the home folder is on PATH, so what changes the home folder itself asks.
  it.each([
    'git clone http://localhost/x.git',
    'git clone git@localhost:x.git',
    'git clone http://localhost/x/',
    'git init',
    'git init -b main',
  ])('%j does not ask beside a folder of programs', (command) => {
    expect(classifyCommand(command, home).danger).toBeUndefined();
  });

  it('asks when the clone is that folder, or holds the script the line loads', () => {
    expect(classifyCommand('git clone http://localhost/tools.git', home).danger).toMatch(/programs are installed/);
    expect(asks('git clone http://localhost/venv.git && . venv/bin/activate')).toBeDefined();
  });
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
