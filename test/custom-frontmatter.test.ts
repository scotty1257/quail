import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentDef, loadAgents } from '../src/custom/agents';
import { type CustomCommand, loadCommands } from '../src/custom/commands';
import { setPluginEnabled } from '../src/extensions/state';
import { cmdAgents } from '../src/interaction/slash/general';
import { agentsDir, commandsDir } from '../src/paths';
import { installPlugins } from './fake-plugins';

/* The frontmatter of command and agent files, written the ways YAML allows. Skills have their own in skills.test.ts. */

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

beforeEach(() => {
  vi.stubEnv('HOME', temp('quail-fm-home-'));
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-fm-config-'));
  vi.stubEnv('QUAIL_DATA_DIR', temp('quail-fm-data-'));
});
afterEach(() => vi.unstubAllEnvs());

/** The command a user file with this text gives. */
function command(text: string): CustomCommand | undefined {
  mkdirSync(commandsDir(), { recursive: true });
  writeFileSync(join(commandsDir(), 'mine.md'), text);
  return loadCommands().find((c) => c.name === '/mine');
}

/** The agent a user file with this text gives. */
function agent(text: string): AgentDef | undefined {
  mkdirSync(agentsDir(), { recursive: true });
  writeFileSync(join(agentsDir(), 'mine.md'), text);
  return loadAgents('/nowhere').find((a) => a.name === 'mine');
}

/** The tools of an agent whose frontmatter holds these lines. */
const toolsOf = (...lines: string[]) => agent(['---', ...lines, '---', 'Review.'].join('\n'))?.tools;

/** What an agent that names no tools gets. */
const readOnly = () => loadAgents('/nowhere').find((a) => a.name === 'explore')?.tools;

describe.each([
  ['command', command, 'body'],
  ['agent', agent, 'prompt'],
] as const)('a %s file', (_kind, read, text) => {
  const loaded = (file: string) => read(file) as (Record<string, unknown> & { description: string }) | undefined;

  it('shows a folded or literal description as one line of its text', () => {
    expect(loaded('---\ndescription: >\n  Reviews a diff\n  for bugs\n---\nGo.')?.description).toBe(
      'Reviews a diff for bugs',
    );
    expect(loaded('---\ndescription: |-\n  Reviews a diff\n  for bugs\n---\nGo.')?.description).toBe(
      'Reviews a diff for bugs',
    );
    expect(loaded('---\ndescription: Reviews a diff\n  for bugs\n---\nGo.')?.description).toBe(
      'Reviews a diff for bugs',
    );
  });

  it('keeps its settings with Windows line endings or a byte-order mark', () => {
    for (const file of [
      '---\r\ndescription: Reviews\r\nmodel: big\r\nthink: true\r\n---\r\nGo.\r\nOn.\r\n',
      '\uFEFF---\ndescription: Reviews\nmodel: big\nthink: true\n---\nGo.\nOn.\n',
    ])
      expect(loaded(file)).toMatchObject({ description: 'Reviews', model: 'big', think: true, [text]: 'Go.\nOn.' });
  });

  it('reads every way YAML writes true and false', () => {
    const think = (value: string) => loaded(`---\nthink: ${value}\n---\nGo.`)?.think;
    for (const on of ['true', 'yes', 'on', 'True', '"true"', 'yes # slow']) expect(think(on), on).toBe(true);
    for (const off of ['false', 'no', 'off', 'False # fast']) expect(think(off), off).toBe(false);
    expect(think('')).toBeUndefined();
  });

  it('leaves a comment out of the model, and keeps a # in the description', () => {
    const file = '---\ndescription: Closes issue #12 # and more\nmodel: "big:8b" # the large one\n---\nGo.';
    expect(loaded(file)).toMatchObject({ description: 'Closes issue #12 # and more', model: 'big:8b' });
  });
});

describe('an agent’s tools', () => {
  it('are read from each way YAML writes a list', () => {
    const want = ['read_file', 'grep'];
    expect(toolsOf('tools: read_file, grep')).toEqual(want);
    expect(toolsOf('tools: "read_file, grep"')).toEqual(want);
    expect(toolsOf('tools: [read_file, "grep"]')).toEqual(want);
    expect(toolsOf('tools:', '  - read_file', "  - 'grep'", 'model: big')).toEqual(want);
    expect(toolsOf('tools:', '- read_file', '- grep', 'model: big')).toEqual(want);
    expect(toolsOf('tools: [', '  read_file,', '  grep,', ']')).toEqual(want);
    expect(toolsOf('tools: >', '  read_file,', '  grep')).toEqual(want);
    expect(toolsOf('tools: read_file,', '  grep')).toEqual(want);
  });

  it('end where the list does, whatever stray lines follow it', () => {
    expect(toolsOf('tools: read_file, grep', 'not YAML, run_command, jobs')).toEqual(['read_file', 'grep']);
    expect(toolsOf('tools: [read_file, grep]', 'denied.tools: >', '  a, run_command, b')).toEqual([
      'read_file',
      'grep',
    ]);
  });

  it('leave out one that is commented out', () => {
    expect(toolsOf('tools:', '  - read_file # look', '  # - run_command', '# - write_file', '  - grep')).toEqual([
      'read_file',
      'grep',
    ]);
    expect(toolsOf('tools: read_file # not yet: grep, run_command, jobs')).toEqual(['read_file']);
    expect(toolsOf('tools: [read_file, # run_command, jobs,', '  grep]')).toEqual(['read_file', 'grep']);
  });

  it('are the read-only ones when the file names none', () => {
    expect(toolsOf('description: Reviews')).toEqual(readOnly());
    expect(toolsOf('tools:', 'model: big')).toEqual(readOnly());
  });

  it('are none, never the read-only ones, when the list is empty or can’t be read', () => {
    expect(toolsOf('tools: []')).toEqual([]);
    expect(toolsOf('tools:', '  run_command: false', '  read_file: true')).toEqual([]);
    expect(toolsOf('tools: {write_file: false, run_command: false, grep: true}')).toEqual([]);
    expect(toolsOf('tools:', '  not: [write_file, run_command, jobs]')).toEqual([]);
    expect(toolsOf('tools:', '  deny:', '    - run_command', '    - write_file')).toEqual([]);
    expect(toolsOf('tools:', '  - grep', 'denied.tools:', '  - run_command')).toEqual([]);
    expect(agent('---\ntools: grep\nReview.')?.tools).toEqual([]);
  });

  it('that came to none are said to be none by /agents', () => {
    agent('---\ndescription: Reviews\ntools:\n  grep: true\n---\nReview.');
    const said: string[] = [];
    const host = { session: () => ({ cwd: '/nowhere' }), say: (text: string) => said.push(text) };
    cmdAgents({ host } as unknown as Parameters<typeof cmdAgents>[0]);
    expect(said.join('')).toMatch(
      /`mine`.*Reviews.*\n\s+tools: none \(check `tools:` and `disallowedTools:` in its file\)/,
    );
  });
});

describe('a plugin agent’s tools', () => {
  const pluginTools = (...lines: string[]) => {
    installPlugins({ sp: { agents: { 'mine.md': ['---', ...lines, '---', 'Review.'].join('\n') } } });
    setPluginEnabled('sp@market', true);
    return loadAgents('/nowhere').find((a) => a.name === 'sp:mine')?.tools;
  };

  it('are mapped from a YAML list', () => {
    expect(pluginTools('tools:', '  - Read', '  - Grep')).toEqual(['read_file', 'grep']);
  });

  it('never include one that is only part of a scoped tool', () => {
    expect(pluginTools('tools: Read, Bash(npm test, Write, Bash, ls)')).toEqual(['read_file']);
  });

  it('are none, never the read-only ones, when the list is empty or can’t be read', () => {
    expect(pluginTools('tools: []')).toEqual([]);
    expect(pluginTools('tools:', '  Read: true')).toEqual([]);
  });

  it('leave out the ones disallowedTools names, however the list is written', () => {
    const listed = 'tools: Read, Write, Edit, Bash, WebSearch';
    expect(pluginTools(listed, 'disallowedTools: Write, Bash')).toEqual(['read_file', 'edit_file', 'web_search']);
    expect(pluginTools(listed, 'disallowedTools:', '  - Write', '  - Bash')).toEqual(
      pluginTools('tools: Read, Edit, WebSearch'),
    );
    expect(pluginTools(listed, 'disallowedTools: ["Write", "Bash", "Edit"]')).toEqual(['read_file', 'web_search']);
    expect(pluginTools(listed, 'disallowedTools: write bash EDIT')).toEqual(['read_file', 'web_search']);
    expect(pluginTools(listed, 'disallowedTools: MultiEdit, NotebookEdit, mcp__x__y')).toEqual([
      'read_file',
      'write_file',
      'run_command',
      'web_search',
    ]);
    expect(pluginTools(listed, 'disallowedTools: "*"')).toEqual([]);
  });

  it('leave them out of the read-only ones an agent without a list gets', () => {
    const without = (...names: string[]) => readOnly()?.filter((t) => !names.includes(t));
    expect(pluginTools('disallowedTools: WebFetch, WebSearch, Write')).toEqual(without('fetch_url', 'web_search'));
    // Tools quail has no name for fall back to the read-only ones, which the file's own ban still covers.
    expect(pluginTools('tools: NotebookEdit', 'disallowedTools: Grep')).toEqual(without('grep'));
  });

  it('leave out the whole tool when only part of it is banned: quail can’t allow the rest', () => {
    const listed = 'tools: Read, Write, Grep, Bash';
    expect(pluginTools(listed, 'disallowedTools: Bash(git grep *)')).toEqual(['read_file', 'write_file', 'grep']);
    // A bracket that is never closed must not hide the names after it.
    expect(pluginTools(listed, 'disallowedTools: Bash(rm *, Write')).toEqual(['read_file', 'grep']);
  });

  it('are none when disallowedTools can’t be read, and all of them when it is empty', () => {
    expect(pluginTools('tools: Read', 'disallowedTools:', '  Write: true')).toEqual([]);
    expect(pluginTools('disallowedTools: [[Write], [Bash]]')).toEqual([]);
    for (const empty of ['disallowedTools:', 'disallowedTools: []', 'disallowedTools: ""', 'disallowedTools: # none'])
      expect(pluginTools('tools: Read', empty), empty).toEqual(['read_file']);
  });
});

describe('disallowedTools in an agent file of your own', () => {
  it('takes the tools it names, by quail’s names or Claude Code’s', () => {
    expect(toolsOf('tools: read_file, write_file, run_command', 'disallowedTools: run_command, Write')).toEqual([
      'read_file',
    ]);
  });

  it('is named by /agents when it leaves the agent without tools', () => {
    agent('---\ndescription: Reviews\ntools: read_file\ndisallowedTools: read_file\n---\nReview.');
    const said: string[] = [];
    const host = { session: () => ({ cwd: '/nowhere' }), say: (text: string) => said.push(text) };
    cmdAgents({ host } as unknown as Parameters<typeof cmdAgents>[0]);
    expect(said.join('')).toMatch(/`mine`.*\n\s+tools: none \(check `tools:` and `disallowedTools:` in its file\)/);
  });
});
