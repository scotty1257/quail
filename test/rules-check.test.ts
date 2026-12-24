import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it, vi } from 'vitest';
import { CONFIG_TEMPLATE, loadConfig, parseConfigText } from '../src/config';
import { checkCommands } from '../src/config/commands';
import { checkRules, flagProblem, lineFinder } from '../src/config/rules';

/** How much text the TOML parser was given, to see that a file made for it can't keep quail busy. */
const parser = vi.hoisted(() => ({ read: 0 }));
vi.mock('smol-toml', async (original) => {
  const toml = await original<typeof import('smol-toml')>();
  const parse: typeof toml.parse = (text, ...rest) => {
    parser.read += text.length;
    return toml.parse(text, ...rest);
  };
  return { ...toml, parse };
});

/*
 * Mistakes in [permissions] that parse and would otherwise drop a rule without a word (#475). config.toml and a
 * project's settings.toml share the check; test/project-trust.test.ts covers the project's side.
 */

const lines = (...text: string[]) => `${text.join('\n')}\n`;
/** What parseConfigText makes of config text: its rules, and each issue as the sentence people read. */
function read(...text: string[]) {
  const { raw, skipped } = parseConfigText(lines(...text));
  return { raw, said: skipped.map((i) => `${i.path} ${i.message}`), issues: skipped };
}

describe('the rule lists of [permissions]', () => {
  it('take one text for deny or ask as a list of one', () => {
    const { raw, said } = read('[permissions]', 'deny = "run_command(rm *)"', 'ask = "write_file"');
    expect(raw).toEqual({ permissions: { deny: ['run_command(rm *)'], ask: ['write_file'] } });
    expect(said).toEqual([]);
  });

  it('never take text for allow, which would loosen what the file does today', () => {
    const { raw, said } = read('[permissions]', 'allow = "run_command(fake*)"');
    expect(raw).toEqual({ permissions: {} });
    expect(said).toEqual([
      'permissions.allow should be a list (line 2), so it doesn\'t apply. Write it as allow = ["tool(pattern)"].',
    ]);
  });

  it.each(['5', 'true', '2024-06-01', '{ run_command = "fake" }'])('say so when they are no list: %s', (value) => {
    const { raw, said } = read('# deny = none', '', '[permissions]', `deny = ${value}`);
    expect(raw).toEqual({ permissions: {} });
    expect(said).toEqual([
      'permissions.deny should be a list (line 4), so it doesn\'t apply. Write it as deny = ["tool(pattern)"].',
    ]);
  });

  it('keep the good rules, and say which of the others can’t apply', () => {
    const { raw, said } = read(
      '[permissions]',
      'deny = [',
      '  "read_file(a)",',
      '  "run_command(fake",',
      '  5,',
      '  "write_file",',
      ']',
      'ask = "run_command fake"',
    );
    expect(raw).toEqual({ permissions: { deny: ['read_file(a)', 'write_file'], ask: [] } });
    expect(said).toEqual([
      'permissions.deny has rules quail can\'t use (line 2; rules 2 and 3), so they don\'t apply. Write each as "tool" or "tool(pattern)".',
      'permissions.ask has a rule quail can\'t use (line 8), so it doesn\'t apply. Write it as "tool" or "tool(pattern)".',
    ]);
  });

  it('say so when one text holds several rules, and keep it as it was', () => {
    const both = 'run_command(fake *), read_file(fake)';
    const { raw, said } = read('[permissions]', `deny = "${both}"`);
    expect(raw).toEqual({ permissions: { deny: [both] } });
    expect(said).toEqual([
      'permissions.deny has several rules in one text (line 2), so they don\'t apply. Write each in its own quotes: deny = ["…", "…"].',
    ]);
  });

  it.each([
    "run_command(python -c 'f(1), g(2)'*)",
    "run_command(python -c 'foo(1), my_func(2)')",
    'run_command(awk {f(x) g_h(y)}*)',
  ])('take a command with brackets of its own as the one rule it is: %s', (rule) => {
    const { raw, said } = read('[permissions]', `deny = ["${rule}"]`);
    expect(raw).toEqual({ permissions: { deny: [rule] } });
    expect(said).toEqual([]);
    expect(flagProblem('--deny', [rule])).toBeUndefined();
  });
});

describe('rules under a name quail doesn’t read', () => {
  it.each([
    [['[permission]', 'deny = ["fake"]'], 'permission', 'line 1', 'Did you mean [permissions]?'],
    [['maxSteps = 5', '[Permissions]', 'deny = "fake"'], 'Permissions', 'line 2', 'Did you mean [permissions]?'],
    [['[permissions]', 'DENY = ["fake"]'], 'permissions.DENY', 'line 2', 'Did you mean `permissions.deny`?'],
    [['permissions.asks = "fake"'], 'permissions.asks', 'line 1', 'Did you mean `permissions.ask`?'],
  ])('%j names the setting, the line and the fix', (text, path, line, advice) => {
    const { said, raw } = read(...text);
    expect(said).toEqual([`${path} is not a setting (${line}), so its rules don't apply. ${advice}`]);
    expect(JSON.stringify(raw)).not.toContain('fake');
  });

  it.each([
    [['deny = ["fake"]'], 'deny', 'line 1', 'Move it there.'],
    [['[checks]', 'verify = "x"', 'deny = "fake"'], 'deny', 'line 3', 'Move it there.'],
    [
      ['[[hooks]]', 'event = "Stop"', 'command = "x"', '[[hooks]]', 'event = "Stop"', 'command = "x"', 'ask = "fake"'],
      'ask',
      'line 7',
      'Move it there.',
    ],
    [['[rules]', 'Allow = ["fake"]'], 'Allow', 'line 2', 'Move it there as allow.'],
  ])('%j says to move the list', (text, path, line, advice) => {
    const { said } = read(...text);
    expect(said).toEqual([`${path} is not under [permissions] (${line}), so its rules don't apply. ${advice}`]);
  });

  it.each([
    [['permissions = "fake"'], 'line 1'],
    [['[[permissions]]', 'deny = ["fake"]'], 'line 1'],
  ])('%j says how to write the table', (text, line) => {
    const { said, raw } = read(...text);
    expect(said).toEqual([
      `permissions should be a table (${line}), so its rules don't apply. Write [permissions] on a line of its own, with the rules under it.`,
    ]);
    expect(raw).toEqual({});
  });

  it('is said of a list in [permissions] whose name is no near miss, without repeating the name', () => {
    expect(read('[permissions]', 'fake_name = ["fake"]').said).toEqual([
      "permissions has a list quail doesn't know (line 2), so its rules don't apply. Name it deny, ask or allow.",
    ]);
  });

  it.each([
    ['an escape', '\\u001b'],
    ['text that runs the other way', '\u202e'],
    ['a space of no width', '\u200b'],
    ['a letter that looks like another', '\u0435'],
  ])('leaves out a name with characters that don’t show or mislead: %s', (_what, odd) => {
    const { said } = read('[permissions]', `"de${odd}ny" = ["fake"]`, `["permission${odd}"]`, 'deny = ["fake"]');
    expect(said).toEqual([
      expect.stringMatching(/^a table with an odd name is not a setting.* Did you mean \[permissions\]\?$/),
      expect.stringMatching(/^an odd name in permissions is not a setting.* Did you mean `permissions\.deny`\?$/),
    ]);
    expect(said.join()).toMatch(/^[ -~]*$/);
  });

  it('quotes a name with a space in it', () => {
    expect(read('[permissions]', '"deny " = ["fake"]').said).toEqual([
      'permissions."deny " is not a setting (line 2), so its rules don\'t apply. Did you mean `permissions.deny`?',
    ]);
  });

  it('stops at ten, however many a file has', () => {
    const many = Array.from({ length: 300 }, (_, i) => `[t${i}]\ndeny = ["fake"]`);
    expect(read(...many).said).toHaveLength(10);
  });
});

describe('what is no mistake', () => {
  it.each([
    [['[permissions]', 'deny = []', 'ask = ""', 'allow = ["  "]', 'askNetworkAfterSecrets = false']],
    [['[models]', 'ask = "m"', '[think]', 'ask = true']],
    [['[mcp.servers.fs]', 'command = "x"', '[mcp.servers.fs.env]', 'DENY = "a(b)"', 'ALLOW = "x"']],
    [['[permissions]', 'deny = ["mcp_fs_*", "*", "read_file", " run_command(a (b) c) "]']],
  ])('%j says nothing', (text) => {
    expect(read(...text).said).toEqual([]);
  });

  it('is the template quail writes', () => {
    expect(CONFIG_TEMPLATE).toContain('[permissions]');
    expect(parseConfigText(CONFIG_TEMPLATE).skipped).toEqual([]);
  });
});

describe('the rules of --allow and --deny', () => {
  it('say nothing when each can apply', () => {
    expect(flagProblem('--deny', undefined)).toBeUndefined();
    expect(flagProblem('--deny', ['read_file', 'run_command(rm *)', 'mcp_fs_*'])).toBeUndefined();
  });

  it.each(['fake rule', 'run_command(fake', 'read_file,write_file', '', ' ', 'run_command(fake), read_file(fake)'])(
    'say what to write, and not what was written: %j',
    (rule) => {
      expect(flagProblem('--deny', [rule])).toBe(
        '--deny has a rule quail can\'t use, so quail did not start. Write each rule as "tool" or "tool(pattern)", in a flag of its own: --deny "run_command(rm *)".',
      );
      expect(flagProblem('--allow', [rule])).toBe(
        '--allow has a rule quail can\'t use, so it doesn\'t apply. Write each rule as "tool" or "tool(pattern)", in a flag of its own: --allow "run_command(npm test*)".',
      );
    },
  );

  it('say which of several flags it is', () => {
    expect(flagProblem('--deny', ['read_file', 'fake rule'])).toContain(
      "a rule quail can't use (rule 2), so quail did",
    );
    expect(flagProblem('--allow', ['fake rule', 'read_file', ''])).toContain(
      "has rules quail can't use (rules 1 and 3), so they don't apply. Write",
    );
  });
});

describe('lineFinder', () => {
  const at = (path: (string | number)[], ...text: string[]) => lineFinder(lines(...text))(path);
  it('finds the statement, not a comment, a text or another table that has the name', () => {
    const text = [
      '# deny = 1',
      'note = """',
      'deny = 2',
      '"""',
      '[a]',
      'deny = 3 # deny',
      '[b]',
      'deny = [',
      '"deny"',
      ']',
    ];
    expect(at(['a', 'deny'], ...text)).toBe(6);
    expect(at(['b', 'deny'], ...text)).toBe(8);
    expect(at(['c', 'deny'], ...text)).toBeUndefined();
  });
  it('finds a table of a list by its place in it', () => {
    const text = [
      '[[hooks]]',
      'event = "a"',
      '',
      '[[hooks]] # 1',
      'event = "b"',
      '[x]',
      'hooks = [',
      '{ a = 1 },',
      ']',
    ];
    expect(at(['hooks', 0], ...text)).toBe(1);
    expect(at(['hooks', 1], ...text)).toBe(4);
    expect(at(['hooks', 1, 'event'], ...text)).toBe(5);
    expect(at(['x', 'hooks', 0], ...text)).toBe(7);
  });
  it('counts lines that end the Windows way', () => {
    expect(lineFinder('[a]\r\n\r\ndeny = 3\r\n')(['a', 'deny'])).toBe(3);
  });
  it('gives up rather than read a huge file again and again', () => {
    expect(at(['a', 'deny'], ...Array(5000).fill('# deny'), '[a]', 'deny = 1')).toBeUndefined();
  });
});

describe('a file made to keep quail busy', () => {
  /** A file about as long as quail reads one, with `table` in it ten times. */
  const long = (table: string) => `${table}\n#${'x'.repeat(25_000)}\n`.repeat(10);
  /** The issues of a file, and how much the parser read to find their lines. */
  function look(text: string, check: typeof checkRules | typeof checkCommands) {
    const raw = parse(text);
    parser.read = 0;
    return { issues: check(raw, text), read: parser.read };
  }

  it.each([
    ['rules', long('# deny\n[[t]]\ndeny = ["fake"]'), checkRules],
    ['hooks', long('# hooks\n[[hooks]]\nevent = "fake"'), checkCommands],
  ])('is parsed a few times, not again for every line that could be one of its %s', (_what, text, check) => {
    const { issues, read } = look(text, check);
    expect(issues).toHaveLength(10);
    expect(read).toBeLessThan(12 * text.length);
  });

  it('has one limit for its rules, checks and hooks together', () => {
    const text = long('# deny hooks\n[[t]]\ndeny = ["fake"]\n[[hooks]]\nevent = "fake"');
    const raw = parse(text);
    parser.read = 0;
    const lineOf = lineFinder(text);
    expect([...checkRules(raw, text, lineOf), ...checkCommands(raw, text, lineOf)]).toHaveLength(20);
    expect(parser.read).toBeLessThan(12 * text.length);
  });

  it('is told apart from one with a few comments, whose mistakes have their lines', () => {
    const { issues } = look(`${'# deny\n'.repeat(10)}[a]\ndeny = ["fake"]\n`, checkRules);
    expect(issues[0].message).toContain('(line 12)');
  });
});

describe('config.toml with such a mistake', () => {
  it('loads with the good rules, and an issue every surface shows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-rules-config-'));
    mkdirSync(dir, { recursive: true });
    vi.stubEnv('QUAIL_CONFIG_DIR', dir);
    const text = lines(
      '[permissions]',
      'deny = "run_command(rm *)"',
      'ask = ["write_file", 5]',
      '[local]',
      'start = false',
    );
    writeFileSync(join(dir, 'config.toml'), text);
    const config = loadConfig();
    expect(config.permissions).toMatchObject({ deny: ['run_command(rm *)'], ask: ['write_file'], allow: [] });
    expect(config.configIssues).toEqual([
      { path: 'permissions.ask', message: expect.stringContaining('(line 3; rule 2)'), rule: true },
    ]);
    expect(readFileSync(join(dir, 'config.toml'), 'utf8')).toBe(text);
  });
});
