import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CONFIG_TEMPLATE, loadConfig, parseConfigText } from '../src/config';
import { flagProblem, settingLine } from '../src/config/rules';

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
    expect(read('[permissions]', 'deny = ["run_command(python -c \'f(1), g(2)\'*)"]').said).toEqual([]);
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

  it('quotes a name that has more than letters in it, so it can’t draw on a terminal', () => {
    const { said } = read('[permissions]', '"de\\u001bny" = ["fake"]');
    expect(said).toEqual([
      'permissions."de\\u001bny" is not a setting, so its rules don\'t apply. Did you mean `permissions.deny`?',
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

describe('settingLine', () => {
  const at = (path: (string | number)[], ...text: string[]) => settingLine(lines(...text), path);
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
    expect(settingLine('[a]\r\n\r\ndeny = 3\r\n', ['a', 'deny'])).toBe(3);
  });
  it('gives up rather than read a huge file again and again', () => {
    expect(at(['a', 'deny'], ...Array(5000).fill('# deny'), '[a]', 'deny = 1')).toBeUndefined();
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
