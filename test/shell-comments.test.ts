import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decide } from '../src/settings';
import { classifyCommand, commandReadTaint } from '../src/tools/classify';
import { parseShellLine } from '../src/tools/shellwords';

const root = mkdtempSync(join(tmpdir(), 'quail-comments-'));
const cwd = join(root, 'proj');
mkdirSync(cwd);
mkdirSync(join(root, 'other'));
writeFileSync(join(root, 'other/.env'), 'API_KEY=fake');

const danger = (command: string) => classifyCommand(command, cwd).danger;
const deny = (command: string) =>
  decide({ allow: [], ask: [], deny: ['run_command(git push*)'] }, 'run_command', { command }, cwd);
const statements = (command: string) => parseShellLine(command).statements.map((s) => s.argv.join(' '));

describe('a quote in a comment does not hide the next line (#227)', () => {
  it.each([
    "# what's here\nfind . -delete",
    "echo ok # don't worry\ngit --no-pager push",
    '# a 5" pipe\nfind . -delete',
    "ls;# what's here\nfind . -delete",
    "(# what's here\nfind . -delete)",
    "echo $(# what's here\nfind . -delete)",
    "# it's one\r more\nfind . -delete",
    "# what's here \\\nfind . -delete",
  ])('%j', (command) => {
    expect(danger(command)).toBeDefined();
  });

  it('is still refused by a deny rule', () => {
    expect(deny("# what's next\ngit push")).toBe('deny');
  });

  it('still taints what the hidden line reads', () => {
    expect(commandReadTaint("# what's set\ncat ../other/.env", cwd)).toBeDefined();
  });

  it.each(['echo a#b', "echo '# x'", `echo \${#x}`, 'echo $#', 'echo \\#x', 'echo a\\\n#b'])(
    '%j keeps its # as part of a word',
    (command) => {
      expect(statements(command)[0]).toContain('#');
    },
  );

  // The shell takes a `\r` as part of a word, so a `#` after one starts no comment and the rest of the line runs.
  it('does not start a comment after a carriage return', () => {
    expect(danger('echo a\r#; find . -delete')).toBeDefined();
  });

  it('keeps a command with a comment out of allow rules', () => {
    expect(parseShellLine('ls # x').opaque).toBe(true);
  });
});

describe('a here-doc body does not hide what follows it (#228)', () => {
  it.each([
    "cat > notes.md <<'EOF'\nIt's done\nEOF\nfind . -delete",
    "cat <<EOF > a.md\ndon't\nEOF\ngit --no-pager push",
    'cat <<-EOF\n\tsay "hi\n\tEOF\nfind . -delete',
    "cat <<A <<B\ndon't\nA\nwon't\nB\nfind . -delete",
    "cat <<\\EOF\ndon't\nEOF\nfind . -delete",
    "cat << 'END OF IT'\ndon't\nEND OF IT\nfind . -delete",
    "cat <<EOF\r\ndon't\r\nEOF\r\nfind . -delete",
    "x=$(cat <<'EOF'\ndon't\nEOF\n)\nfind . -delete",
    "cat <<EOF\ndon't $(find . -delete)\nEOF",
    "cat <<EOF\ndon't `find . -delete`\nEOF",
    "cat <<EOF\n' ${x:-$(find . -delete)}\nEOF",
    'sh <<EOF\nfind . -delete\nEOF',
    "bash <<'EOF'\ncat <<X\ndon't\nX\nfind . -delete\nEOF",
    'cat <<< "it\'s"\nfind . -delete',
    // A joined line is not the terminator in an unquoted body.
    "cat <<EOF\na \\\nEOF\ndon't\nEOF\nfind . -delete",
    // `<<` in arithmetic is a shift, so the lines after it are still commands.
    'echo $((1<<2))\nfind . -delete',
    "echo $((1<<2))\necho 'a\n2\n'; find . -delete",
    "(( x = 1 <<2 ))\necho 'a\n2\n'; find . -delete",
  ])('%j', (command) => {
    expect(danger(command)).toBeDefined();
  });

  it('is still refused by a deny rule', () => {
    expect(deny("cat <<EOF > a.md\ndon't\nEOF\ngit push")).toBe('deny');
  });

  it('reads the commands after the terminator', () => {
    expect(parseShellLine("cat <<EOF\nit's x\nEOF\nls").commands.map((c) => c.argv.join(' '))).toContain('ls');
  });

  it('keeps reading the body as commands when no line ends the here-doc', () => {
    expect(statements('cat <<EOF\nls')).toEqual(['cat', 'ls']);
  });

  it('leaves a here-doc that only writes a file without danger', () => {
    expect(danger("cat > notes.md <<'EOF'\nIt's done\nEOF\nls")).toBeUndefined();
  });
});

// The comment and here-doc reading only adds to the one that takes `#` and bodies as ordinary text, so a place where
// quail sees a comment or a here-doc and the shell does not cannot hide a command.
describe('a # or << that the shell reads differently hides nothing', () => {
  const lines = (command: string) => [
    `(( # )); ${command}`,
    `for ((i=0;i<1;i++ #)); do :; done; ${command}`,
    `[[ x =~ (#) ]]; ${command}`,
    `[[ x =~ (a|#) ]]; ${command}`,
    `echo $[1<<2]\necho "\n2]\n"; ${command}`,
    `a[1<<2]=1\necho "\n2]=1\n"; ${command}`,
  ];

  it.each([...lines('git push'), ...lines('find . -delete')])('%j asks in auto mode', (command) => {
    expect(danger(command)).toBeDefined();
  });

  it.each(lines('git push'))('%j is refused by a deny rule', (command) => {
    expect(deny(command)).toBe('deny');
  });
});
