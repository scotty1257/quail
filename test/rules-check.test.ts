import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIG_TEMPLATE, loadConfig, parseConfigText } from '../src/config';
import { checkCommands } from '../src/config/commands';
import { checkHookMatches } from '../src/config/hookmatch';
import { knownTools } from '../src/config/namedtools';
import { checkRules, flagProblem, lineFinder } from '../src/config/rules';
import { installPlugins } from './fake-plugins';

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
afterEach(() => vi.unstubAllEnvs());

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

describe('a rule for a tool quail doesn’t have', () => {
  const EXACT =
    'Write its exact name, such as run_command, or <server>_<tool> for a tool of one of your MCP servers; * alone means every tool.';

  it.each([
    ['run_comand(fake *)', 'Did you mean run_command?'],
    ['Run_Command(fake *)', 'Did you mean run_command?'],
    ['run-command(fake *)', 'Did you mean run_command?'],
    ['Bash(fake *)', 'Did you mean run_command?'],
    ['Read(fake)', 'Did you mean read_file?'],
    ['WebSearch', 'Did you mean web_search?'],
    ['touch', EXACT],
    ['rm', EXACT],
    ['mcp__fake__delete', EXACT],
    ['fake_delete', EXACT],
    // Only a * on its own stands for tools: this one matches none, not even those of a server called fake.
    ['fake_*', EXACT],
  ])('is said, with the name to write, and kept: %s', (rule, advice) => {
    const { raw, said } = read('[permissions]', `deny = ["read_file(a)", "${rule}"]`);
    expect(raw).toEqual({ permissions: { deny: ['read_file(a)', rule] } });
    expect(said).toEqual([
      `permissions.deny names a tool quail doesn't have (line 2; rule 2), so that rule doesn't apply. ${advice}`,
    ]);
    expect(flagProblem('--deny', [rule])).toBe(
      `--deny names a tool quail doesn't have, so quail did not start. ${advice}`,
    );
    expect(flagProblem('--allow', ['read_file', rule])).toBe(
      `--allow names a tool quail doesn't have (rule 2), so it doesn't apply. ${advice}`,
    );
  });

  it('is said once for a list, beside its other mistakes', () => {
    const { said } = read('[permissions]', 'ask = ["Bash(fake)", "fake rule", "Edit", "sh(fake)"]');
    expect(said).toEqual([
      'permissions.ask has a rule quail can\'t use (line 2; rule 2), so it doesn\'t apply. Write it as "tool" or "tool(pattern)".',
      "permissions.ask names tools quail doesn't have (line 2; rules 1, 3 and 4), so those rules don't apply. Did you mean run_command, edit_file?",
    ]);
    expect(flagProblem('--deny', ['fake rule', 'Bash', 'sh'])).toMatch(
      /^--deny has a rule quail can't use \(rule 1\), .* --deny names tools quail doesn't have \(rules 2 and 3\), so quail did not start\. Did/,
    );
  });

  it('is not said of a tool of an MCP server in the config, on or off', () => {
    const servers = [
      '[mcp.servers.run]',
      'command = "x"',
      'enabled = false',
      '[mcp.servers."my.srv"]',
      'command = "x"',
    ];
    const { said, raw } = read('[permissions]', 'deny = ["run_comand", "my_srv_look(fake)"]', ...servers);
    expect(said).toEqual([]);
    expect(flagProblem('--deny', ['run_comand', 'my_srv_look(fake)'], raw)).toBeUndefined();
    expect(flagProblem('--deny', ['run_*'], raw)).toContain("names a tool quail doesn't have");
  });

  it('is not said of a tool of a Claude Code plugin’s MCP server, whether quail has the plugin on or not', () => {
    vi.stubEnv('HOME', mkdtempSync(join(tmpdir(), 'quail-rules-home-')));
    expect(flagProblem('--deny', ['gh-api_delete'])).toBeDefined();
    installPlugins({ gh: { mcp: { mcpServers: { api: { command: 'x' } } } } });
    expect(flagProblem('--deny', ['gh-api_delete'])).toBeUndefined();
    expect(read('[permissions]', 'deny = ["gh-api_delete"]').said).toEqual([]);
  });
});

describe('a pattern on a tool that has nothing to match it with', () => {
  const ALONE = "Write the tool's name alone: that covers every call of it.";

  it.each(['memory(forget*)', 'skill(deploy*)', 'jobs(kill)', 'weather(fake)'])('is said, and kept: %s', (rule) => {
    const { raw, said } = read('[permissions]', `deny = ["read_file(a)", "${rule}"]`);
    expect(raw).toEqual({ permissions: { deny: ['read_file(a)', rule] } });
    expect(said).toEqual([
      `permissions.deny has a pattern on a tool with nothing to match it with (line 2; rule 2), so that rule doesn't apply. ${ALONE}`,
    ]);
    expect(flagProblem('--deny', [rule])).toBe(
      `--deny has a pattern on a tool with nothing to match it with, so quail did not start. ${ALONE}`,
    );
    expect(flagProblem('--allow', ['read_file', rule])).toBe(
      `--allow has a pattern on a tool with nothing to match it with (rule 2), so it doesn't apply. ${ALONE}`,
    );
  });

  it('is said once for a list', () => {
    expect(read('[permissions]', 'ask = ["memory(a)", "skill(b)", "grep(c)"]').said).toEqual([
      "permissions.ask has patterns on tools with nothing to match them with (line 2; rules 1 and 2), so those rules don't apply. Write each tool's name alone: that covers every call of it.",
    ]);
  });

  it.each(['memory', 'memory()', 'memory(*)', 'skill( ** )', '*(secrets/**)', 'task(explore)', 'web_search(fake*)'])(
    'is not said of a rule that applies: %s',
    (rule) => {
      expect(read('[permissions]', `deny = ["${rule}"]`).said).toEqual([]);
      expect(flagProblem('--deny', [rule])).toBeUndefined();
    },
  );

  it('is not said of the tool of an MCP server that has not run yet: it may take a path', () => {
    const rule = 'deny = ["fs_read(secrets/**)"]';
    expect(read('[permissions]', rule, '[mcp.servers.fs]', 'command = "x"').said).toEqual([]);
  });
});

it('a rule for call_tool is a mistake: rules and hooks are asked about the tool it runs', () => {
  expect(read('[permissions]', 'deny = ["call_tool"]').said).toEqual([
    expect.stringMatching(
      /^permissions\.deny names a tool quail doesn't have \(line 2; rule 1\).* Write its exact name/,
    ),
  ]);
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
    [['[permissions]', 'deny = ["*", "read_file", " run_command(a (b) c) "]']],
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
    expect(flagProblem('--deny', ['read_file', 'run_command(rm *)', '*'])).toBeUndefined();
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

describe('the hooks of config.toml', () => {
  /** What is said of a hook with this `match`, after its name. */
  const said = (match: string, ...more: string[]) =>
    read('[[hooks]]', 'event = "PreToolUse"', 'command = "fake"', `match = ${JSON.stringify(match)}`, ...more).said;
  const EXACT = `Write the tools' exact names, such as "edit_file|write_file".`;
  const OF_SERVER =
    'A tool of an MCP server is called <server>_<tool>: "github_.*" is every tool of a server called github.';
  const SERVER = ['[mcp.servers.fs]', 'command = "x"'];

  it.each([
    ['Edit|Write', 'names tools quail doesn\'t have, so the hook never runs. Did you mean "edit_file|write_file"?'],
    ['bash', 'names a tool quail doesn\'t have, so the hook never runs. Did you mean "run_command"?'],
    [
      'edit_file | write_file',
      "names tools quail doesn't have, so the hook never runs. Take out the spaces: they count as part of a name.",
    ],
    [
      'edit_file|Write',
      'names a tool quail doesn\'t have, so the hook doesn\'t run for it. Did you mean "write_file"?',
    ],
    ['touch', `names a tool quail doesn't have, so the hook never runs. ${EXACT}`],
    ['fs_read', `names a tool quail doesn't have, so the hook never runs. ${EXACT}`],
    ['(Edit|Write)', `matches no tool quail has, so the hook never runs. ${EXACT}`],
    ['Edit.*', `matches no tool quail has, so the hook never runs. ${EXACT}`],
    ['mcp_.*', `matches no tool quail has, so the hook never runs. ${OF_SERVER}`],
    ['mcp__fake__delete', `names a tool quail doesn't have, so the hook never runs. ${OF_SERVER}`],
    ['edit_file|mcp__.*', `has a part that matches no tool quail has, so the hook doesn't run for it. ${OF_SERVER}`],
    [
      'edit_file|(Edit|Write)|Read.*',
      `has parts that match no tool quail has, so the hook doesn't run for them. ${EXACT}`,
    ],
    ['call_tool', `names a tool quail doesn't have, so the hook never runs. ${EXACT}`],
  ])('say so when their match names no tool: %s', (match, sentence) => {
    expect(said(match)).toEqual([`hooks[0].match (line 4) ${sentence}`]);
  });

  it.each([
    'mcp__.*',
    'Edit.*',
    'mcp__fs__(read|write)',
    '^(?:Edit|Write)$',
    'Notebook\\w+',
    'fs-.*',
    '[A-Z].*',
    'f_.+',
    'f\\d_read',
    'fs(?=x).*',
    '(?!fs|[a-z]+_).*xq', // .*x would fit inbox
    '(?<!f)s_.*',
    'fs(?<=Fs)_.*',
  ])('say so of a pattern that fits no tool of the MCP servers there are either: %s', (match) => {
    expect(said(match, ...SERVER)).toEqual([
      expect.stringMatching(/^hooks\[0\]\.match \(line 4\) matches no tool quail has, so the hook never runs\. /),
    ]);
  });

  it.each([
    'fs_read|fs_write',
    '(fs_read|fs_write)',
    '.*_delete',
    'fs_.*',
    '^fs_(read|write)$',
    '(?:edit_file|fs)_?.*',
    '[a-z]+_read',
    'f.{1,3}read',
    '(?!mcp).*',
    '(?!fs_read).+_write',
    '(?<server>fs|db)_.*',
    '(f)s_\\1oo',
    'fs_\\bx|.*\\Bread',
    'edit_file|fs_[^|)r].*',
    'fs_\\(|fs_\\||fs_x',
    // What comes after the start decides these.
    'fs_.*(?<=_file)',
    'fs_.*(?<!fs_)',
    'fs_(?!$).+',
    '(?!.*_$)fs_.*',
    'fs(?!_$)_x',
    'fs_(\\w)(?!\\1).*',
    // A group of one alternative that another refers to: apart, the second isn't valid.
    '(Edit)|\\1fs_x',
    '(?<a>Edit)|(?<b>fs)_\\k<a>x',
  ])('say nothing of a pattern that a tool of an MCP server can match: %s', (match) => {
    expect(said(match, ...SERVER)).toEqual([]);
  });

  it('say nothing of mcp__.* when a server is called mcp, on or off', () => {
    expect(said('mcp__.*', '[mcp.servers.mcp]', 'command = "x"', 'enabled = false')).toEqual([]);
  });

  it.each([
    ['edit_file,write_file', `names a tool quail doesn't have, so the hook never runs. ${EXACT}`],
    ['fs_read, fs_write', `names a tool quail doesn't have, so the hook never runs. ${EXACT}`],
    [
      'fs_read | fs_write',
      "names tools quail doesn't have, so the hook never runs. Take out the spaces: they count as part of a name.",
    ],
  ])('say so of names that are not divided by a | alone, with MCP servers too: %s', (match, sentence) => {
    expect(said(match, ...SERVER)).toEqual([`hooks[0].match (line 4) ${sentence}`]);
  });

  it.each(['edit_file|write_file', '', '.*', '(edit|write)_file', 'edit_file|'])('say nothing of %j', (match) => {
    expect(said(match)).toEqual([]);
  });

  it('have only the lines of those that are reported looked up, which took seconds for thousands of them', () => {
    const lineOf = vi.fn(() => 7);
    const hooks = Array.from({ length: 2000 }, () => ({ event: 'PreToolUse', command: 'fake', match: 'Edit' }));
    expect(checkHookMatches(hooks, knownTools(), lineOf, true)).toHaveLength(10);
    expect(lineOf).toHaveBeenCalledTimes(10);
  });

  it('say nothing of a match that is not for a tool, or that is reported as no pattern', () => {
    expect(read('[[hooks]]', 'event = "Stop"', 'command = "fake"', 'match = "Edit"').said).toEqual([]);
    for (const match of ['Edit(', 'write_*']) expect(said(match)).toEqual([]);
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
