import { describe, expect, it } from 'vitest';
import { expandBraces, parseShellLine, runnableText, stopsUnfinished, unwrapCommand } from '../src/tools/shellwords';

const argvs = (line: string) => parseShellLine(line).statements.map((s) => s.argv);
const raws = (line: string) => parseShellLine(line).statements.map((s) => s.raw);
const commands = (line: string) => parseShellLine(line).commands.map((c) => c.argv.join(' '));
const opaque = (line: string) => parseShellLine(line).opaque;
const forms = (line: string) => unwrapCommand(argvs(line)[0]).map((f) => f.join(' '));

/** Single-quotes a string for sh, the way a model (or an attacker) would nest `sh -c`. */
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

describe('parseShellLine: words', () => {
  it('splits words on blanks', () => {
    expect(argvs('ls  -la\tsrc')).toEqual([['ls', '-la', 'src']]);
  });
  it('keeps single-quoted text literally', () => {
    expect(argvs(`rg 'a|b; $x \\' src`)).toEqual([['rg', 'a|b; $x \\', 'src']]);
  });
  it('removes double quotes and the escapes they allow', () => {
    expect(argvs('echo "a \\"b\\" \\\\ c\\d"')).toEqual([['echo', 'a "b" \\ c\\d']]);
  });
  it('joins the quoted parts of one word', () => {
    expect(argvs(`cat 'a b'".txt"`)).toEqual([['cat', 'a b.txt']]);
  });
  it('reads backslash escapes outside quotes', () => {
    expect(argvs('cat a\\ b r\\m \\;')).toEqual([['cat', 'a b', 'rm', ';']]);
  });
  it("decodes $'…' (ANSI-C quoting) outside double quotes", () => {
    expect(argvs("$'rm' $'\\x72m' $'\\162m' $'\\u0072m' $'a\\'b' $'\\n'")).toEqual([
      ['rm', 'rm', 'rm', 'rm', "a'b", '\n'],
    ]);
    expect(argvs(`$"rm" x`)).toEqual([['rm', 'x']]);
    expect(() => parseShellLine("$'\\UFFFFFFFF'")).not.toThrow();
  });
  it("leaves $' alone inside double quotes", () => {
    expect(argvs(`echo "$'"; rm x`)).toEqual([
      ['echo', "$'"],
      ['rm', 'x'],
    ]);
  });
  it('gives each statement its raw text', () => {
    expect(raws(" npm test -- 'x y' &&  git status ;")).toEqual(["npm test -- 'x y'", 'git status']);
  });
  it('keeps redirections in the raw text but not in the words', () => {
    const [s] = parseShellLine('cat a > b 2>&1').statements;
    expect(s).toEqual({ argv: ['cat', 'a'], raw: 'cat a > b 2>&1' });
  });
});

describe('parseShellLine: redirections', () => {
  const redirects = (line: string) => parseShellLine(line).redirects.map((r) => `${r.operator} ${r.target}`);
  it('lists each file with its operator, quotes removed', () => {
    expect(redirects(`cat < in > 'out file' 2>> err.log`)).toEqual(['< in', '> out file', '>> err.log']);
    expect(redirects('cmd &> all 2>&1 >| forced')).toEqual(['&> all', '>& 1', '>| forced']);
  });
  it('finds redirections inside substitutions and sh -c', () => {
    expect(redirects(`echo $(echo x > a) \`echo y > b\`; sh -c 'echo z > c'`)).toEqual(['> a', '> b', '> c']);
  });
  it("reads zsh's forced writes, and `>!` both as zsh and as bash does", () => {
    expect(redirects('a >>| b')).toEqual(['>>| b']);
    expect(redirects('a &>| b')).toEqual(['&>| b']);
    expect(redirects('a >! b')).toEqual(['> !', '>| b']);
    expect(redirects('a >>!b')).toEqual(['>> !b', '>>| b']);
    expect(redirects('echo "🙂🙂" >! b')).toEqual(['> !', '>| b']);
    expect(commands('>! a b c')).toEqual(['b c', 'a b c']);
  });
  it('leaves out here-doc delimiters and here-strings', () => {
    expect(redirects('cat <<EOF > out\nx\nEOF')).toEqual(['> out']);
    expect(redirects('cat <<< text')).toEqual([]);
  });
});

describe('parseShellLine: statements', () => {
  it.each(['a; b', 'a && b', 'a || b', 'a | b', 'a |& b', 'a & b', 'a\nb', 'a\rb', 'a\r\nb', 'a;;b'])(
    'splits %j into two statements',
    (line) => {
      expect(argvs(line)).toEqual([['a'], ['b']]);
    },
  );
  it('drops empty statements', () => {
    expect(argvs('a;\n\n b ;  ')).toEqual([['a'], ['b']]);
    expect(argvs('')).toEqual([]);
    expect(argvs('   ')).toEqual([]);
  });
  it('does not split on quoted or escaped operators', () => {
    expect(argvs(`echo 'a;b' "c&&d" e\\|f`)).toEqual([['echo', 'a;b', 'c&&d', 'e|f']]);
  });
});

describe('parseShellLine: zsh syntax (#316)', () => {
  it.each(['a &!b', 'a &|b', 'a &! b'])('splits %j in two, calls it & and marks the line opaque', (line) => {
    expect(argvs(line)).toEqual([['a'], ['b']]);
    expect(parseShellLine(line).connectors).toEqual(['&']);
    expect(opaque(line)).toBe(true);
  });
  it('still reads &&! as && and a word', () => {
    expect(argvs('a &&!b')).toEqual([['a'], ['!b']]);
    expect(opaque('a &&!b')).toBe(false);
  });
  it.each([
    'repeat 2 rm x',
    "repeat '2' do rm x; done",
    'time repeat 2 rm x',
    'time ! rm x',
    'if [[ a == b ]] rm x',
    'if [[ -n a && -n b ]] rm x',
    'if [[ -n a ]] if [[ -n b ]] ! rm x',
  ])('finds the command in %j', (line) => {
    expect(commands(line)).toContain('rm x');
  });
  it('only adds to what it finds when ]] is an ordinary word', () => {
    expect(commands('find a ]] -delete')).toEqual(expect.arrayContaining(['find a ]] -delete', '-delete']));
  });
  it('adds nothing for a test that ends its statement', () => {
    expect(commands('[[ -f a ]] && ls')).toEqual(['[[ -f a ]]', 'ls']);
  });
});

describe('runnableText', () => {
  it.each([
    ['ls', 'ls'],
    ['ls # all of it()', 'ls '],
    ["cat <<'EOF' > a\nf() {}\nEOF\nls", "cat <<'EOF' > a\nEOF\nls"],
    ['cat <<A <<B\n1\nA\n2\nB\nls', 'cat <<A <<B\nA\nB\nls'],
    // Not closed, or the shell may read the << or the # as something else: the text stays.
    ['cat <<EOF\nf() {}', 'cat <<EOF\nf() {}'],
    ['((1 <<B ))\nf()\nB', '((1 <<B ))\nf()\nB'],
    ['[[ x =~ (#) ]] # f()', '[[ x =~ (#) ]] # f()'],
    ['[[ "a ]]" <<B ]]\nf()\nB', '[[ "a ]]" <<B ]]\nf()\nB'],
    // A plain test, group or subscript can't do that.
    ['(ls) # f()', '(ls) '],
    ['x=(a b); [[ -d "$x" ]] || cat > [id]/a <<B\nf()\nB', 'x=(a b); [[ -d "$x" ]] || cat > [id]/a <<B\nB'],
    ['a[1 <<B ]=1\nf()\nB', 'a[1 <<B ]=1\nf()\nB'],
    ['a &!# f()', 'a &!# f()'],
    ["echo '# f()'", "echo '# f()'"],
  ])('%j gives %j', (line, text) => {
    expect(runnableText(line)).toBe(text);
  });
});

describe('stopsUnfinished (#490)', () => {
  it.each([
    'echo "',
    "grep -c '",
    'cat > t.xml <<E',
    'cat > p.md <<E\nend it with',
    "cat <<'E' > a\nx",
    'echo `ls',
    "echo $'a",
    'cat <<A <<B\n1\nA\n2',
  ])('%j stops in the middle', (line) => expect(stopsUnfinished(line)).toBe(true));

  it.each([
    'ls',
    `echo 'it' "is"`,
    "cat <<E\ndon't\nE",
    "# don't\nls",
    "echo it\\'s",
    'cat <<E | sh\necho "a\nE',
    'cat <<-E\n\tx\n\tE',
    `python3 - <<'PY'\nprint("it's")\nPY`,
    'echo $((1<<2))',
    'x="a\\"b"; ls',
  ])('%j is whole', (line) => expect(stopsUnfinished(line)).toBe(false));
});

describe('parseShellLine: opaque lines', () => {
  it.each([
    'echo $HOME',
    'echo ${HOME}',
    'echo "$HOME"',
    'echo $(date)',
    'echo `date`',
    "echo $'\\x72m'",
    'echo $((1+2))',
    'cat a > b',
    'cat a >> b',
    'cat < a',
    'cmd 2>&1',
    'cmd &> log',
    'cat <<EOF\nx\nEOF',
    'cat <<< x',
    'diff <(ls a) <(ls b)',
    '(ls)',
    '{ ls; }',
    'if true; then ls; fi',
    'while true; do ls; done',
    'until false; do ls; done',
    'for f in a; do ls; done',
    'case x in a) ls;; esac',
    '! ls',
    'f() { ls; }',
    "echo 'unclosed",
    'echo "unclosed',
    'echo `unclosed',
    'echo $(unclosed',
    'ls \\\n-la',
    'ls \\\r\n-la',
    'trailing \\',
    'echo {a,b}',
    'ls # comment',
    'ls *',
    'ls -*',
    'ls ?x',
    'ls [ab]*',
    '/bin/r? x',
    'FOO=1 ./*.sh',
  ])('%j is opaque', (line) => {
    expect(opaque(line)).toBe(true);
  });
  it.each([
    'ls -la',
    "rg 'a|b' src",
    `cat 'a b.txt'`,
    'grep -rn "x" .',
    "find . -name '*.ts'",
    'git diff HEAD~1',
    'ls src/*.ts',
    'echo "a;b"',
    'echo a#b',
    "sh -c 'rm $x'",
    'a && b | c',
  ])('%j is plain', (line) => {
    expect(opaque(line)).toBe(false);
  });
});

describe('parseShellLine: nested commands', () => {
  it.each([
    ['echo $(rm x)', 'rm x'],
    ['echo "$(rm x)"', 'rm x'],
    ['echo `rm x`', 'rm x'],
    ['echo "`rm x`"', 'rm x'],
    ['echo $(echo $(rm x))', 'rm x'],
    ['echo `echo \\`rm x\\``', 'rm x'],
    ['echo ${y:-$(rm x)}', 'rm x'],
    ['(rm x)', 'rm x'],
    ['(cd a && rm x)', 'rm x'],
    ['{ rm x; }', 'rm x'],
    ['if true; then rm x; fi', 'rm x'],
    ['if rm x; then :; fi', 'rm x'],
    ['while true; do rm x; done', 'rm x'],
    ['! rm x', 'rm x'],
    ["sh -c 'rm x'", 'rm x'],
    ["bash -lc 'ls; rm x'", 'rm x'],
    ["bash -o pipefail -c 'rm x'", 'rm x'],
    ['zsh -c "rm x"', 'rm x'],
    [`sh -c "bash -c 'rm x'"`, 'rm x'],
    ["sudo sh -c 'rm x'", 'rm x'],
    ["eval 'rm x'", 'rm x'],
    ["trap 'rm x' EXIT", 'rm x'],
    ["env -S 'rm x'", 'rm x'],
    ['find . -exec rm {} \\;', 'rm {}'],
    ['find . -execdir rm {} +', 'rm {}'],
    ['cat <(rm x)', 'rm x'],
    ['> out rm x', 'rm x'],
    ['2>/dev/null rm x', 'rm x'],
    ['cat <<EOF\nrm x\nEOF', 'rm x'],
  ])('%j runs %j', (line, command) => {
    expect(commands(line)).toContain(command);
  });
  it('gives up on runaway substitutions and marks the line opaque', () => {
    let line = 'rm x';
    for (let i = 0; i < 40; i++) line = `echo $(${line})`;
    expect(opaque(line)).toBe(true);
  });
  it('gives up on runaway sh -c nesting and marks the line opaque', () => {
    // Ten levels is past the limit; each level roughly triples the quotes, so don't go much higher.
    let line = 'rm x';
    for (let i = 0; i < 10; i++) line = `sh -c ${quote(line)}`;
    expect(opaque(line)).toBe(true);
    expect(parseShellLine(line).statements).toEqual([]);
  });
  it('lists every command, with wrappers stripped, for deny rules', () => {
    expect(commands('sudo FOO=1 /bin/rm x && ls')).toEqual(['sudo FOO=1 /bin/rm x', 'FOO=1 /bin/rm x', 'rm x', 'ls']);
  });
  it('matches texts cover the whole line and every command', () => {
    expect(parseShellLine("'rm' -rf x").texts).toEqual(["'rm' -rf x", 'rm -rf x']);
  });
});

describe('unwrapCommand', () => {
  it.each([
    ['FOO=1 rm x', 'rm x'],
    ['FOO=1 BAR+=2 rm x', 'rm x'],
    ['/bin/rm x', 'rm x'],
    ['./node_modules/.bin/rm x', 'rm x'],
    ['=rm x', 'rm x'],
    ['{rm,x}', 'rm x'],
    ['env rm x', 'rm x'],
    ['env -i FOO=1 rm x', 'rm x'],
    ['env -u HOME rm x', 'rm x'],
    ['env - rm x', 'rm x'],
    ['/usr/bin/env rm x', 'rm x'],
    ['command rm x', 'rm x'],
    ['command -p rm x', 'rm x'],
    ['builtin cd x', 'cd x'],
    ['exec -a name rm x', 'rm x'],
    ['nohup rm x', 'rm x'],
    ['time rm x', 'rm x'],
    ['time -p rm x', 'rm x'],
    ['nice -n 5 rm x', 'rm x'],
    ['nice -5 rm x', 'rm x'],
    ['sudo rm x', 'rm x'],
    ['sudo -u root rm x', 'rm x'],
    ['sudo --user=root -E rm x', 'rm x'],
    ['xargs rm', 'rm'],
    ['xargs -0 -n 1 rm', 'rm'],
    ['xargs -I {} rm {}', 'rm {}'],
    ['xargs -I{} rm {}', 'rm {}'],
    ['timeout 5 rm x', 'rm x'],
    ['timeout -s KILL 5s rm x', 'rm x'],
    ['timeout --signal=KILL 5s rm x', 'rm x'],
    ['stdbuf -oL rm x', 'rm x'],
    ['stdbuf -o L rm x', 'rm x'],
    ['noglob rm x', 'rm x'],
    ['sudo env FOO=1 nice /usr/bin/rm x', 'rm x'],
    ['command -- rm x', 'rm x'],
  ])('%j runs %j', (line, command) => {
    expect(forms(line)).toContain(command);
  });
  it('keeps every form along the way', () => {
    expect(unwrapCommand(['sudo', 'env', 'rm', 'x'])).toEqual([
      ['sudo', 'env', 'rm', 'x'],
      ['env', 'rm', 'x'],
      ['rm', 'x'],
    ]);
  });
  it('stops at the first real program', () => {
    expect(unwrapCommand(['ls', 'env', 'rm'])).toEqual([['ls', 'env', 'rm']]);
    expect(unwrapCommand(['git', 'commit', '-m', 'sudo rm'])).toEqual([['git', 'commit', '-m', 'sudo rm']]);
  });
  it('is not fooled by Object prototype names', () => {
    expect(unwrapCommand(['constructor', 'x'])).toEqual([['constructor', 'x']]);
    // As written, and as the program it names: in lower case (see the next test). No wrapper is found for either.
    expect(unwrapCommand(['toString'])).toEqual([['toString'], ['tostring']]);
  });
  it('reads the program name in lower case, and leaves the arguments as typed', () => {
    expect(unwrapCommand(['RM', '-rf', 'Src/A.TS'])).toEqual([
      ['RM', '-rf', 'Src/A.TS'],
      ['rm', '-rf', 'Src/A.TS'],
    ]);
    expect(unwrapCommand(['SUDO', 'FOO=Bar', '/BIN/Rm', 'X'])).toContainEqual(['rm', 'X']);
  });
  it('handles assignments with nothing after them', () => {
    expect(unwrapCommand(['FOO=1'])).toEqual([['FOO=1']]);
  });
});

describe('parseShellLine: robustness', () => {
  // A tiny deterministic PRNG so failures reproduce.
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const alphabet = [...'a ;&|(){}<>$`\'"\\\n\r#*'];
  it('terminates and never throws on random input', () => {
    for (let n = 0; n < 2000; n++) {
      const len = Math.floor(rand() * 30);
      let line = '';
      for (let i = 0; i < len; i++) line += alphabet[Math.floor(rand() * alphabet.length)];
      const r = parseShellLine(line);
      expect(Array.isArray(r.statements)).toBe(true);
      expect(r.texts[0]).toBe(line.trim());
    }
  });
});

describe('expandBraces', () => {
  it.each([
    ['{-rf,x}', ['-rf', 'x']],
    ['-{r,f}', ['-r', '-f']],
    ['pus{h,h}', ['push', 'push']],
    ['{{rm,a},b}', ['rm', 'a', 'b']],
    ['a{b,c}{d,e}', ['abd', 'abe', 'acd', 'ace']],
    ['r{m,}', ['rm', 'r']],
    ['{}', ['{}']],
    ['{x}', ['{x}']],
    ['{a{b,c}}', ['{ab}', '{ac}']],
    ['plain', ['plain']],
  ])('%j gives %j', (word, words) => {
    expect(expandBraces(word)).toEqual(words);
  });
  it('gives up past the limit', () => {
    expect(expandBraces('{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}')).toBeUndefined();
  });
  it('lists the expanded command for deny rules, and marks a too-big one unresolved', () => {
    expect(commands('rm -{r,f} x')).toContain('rm -r -f x');
    expect(parseShellLine('rm {a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}').commands[0].unresolved).toBe(true);
  });
});

describe('wrappers with options the reader does not know', () => {
  it('lists every later word as a possible program', () => {
    // Each later word as a program, so in lower case: X could be the program as well as -u's value.
    expect(forms('env -iu X curl x')).toEqual(expect.arrayContaining(['x curl x', 'curl x']));
    expect(forms('xargs -tn 1 curl')).toContain('curl');
  });
});
