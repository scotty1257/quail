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
