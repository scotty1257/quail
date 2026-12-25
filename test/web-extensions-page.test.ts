import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { setMcpServer } from '../src/config/mcpedit';
import { parseSkill } from '../src/custom/skills';
import type { McpServerDefinition } from '../src/engine/protocol/results';
import { serializeSkill } from '../src/extensions/skillfile';
import {
  emptyServerDraft,
  emptyText,
  envNameFor,
  filterExtensions,
  holdsServer,
  holdsSkill,
  LOCKED_SERVER_TEXT,
  looksLikeSecret,
  noteText,
  originLabel,
  parseTable,
  pluginCountsLine,
  pluginTarget,
  restartLine,
  type ServerDraft,
  secretWarnings,
  serverChangeText,
  serverDraftFrom,
  serverSaveParams,
  serverStatusLine,
  serverTarget,
  skillDraftProblem,
  skillEnableId,
  skillGroups,
  skillSaveParams,
  skillTarget,
} from '../web/src/extensionspage';
import { pluginRow, serverRow, skillRow } from './fake-extensions';

describe('skill groups', () => {
  it('names each origin as the owner knows the folder, and a plugin by its own name', () => {
    expect(originLabel('user')).toBe('Your skills (~/.config/quail/skills)');
    expect(originLabel('claude')).toBe('~/.claude/skills');
    expect(originLabel('agents')).toBe('~/.agents/skills');
    expect(originLabel('project')).toBe('This project');
    expect(originLabel('plugin:superpowers@market', [pluginRow()])).toBe('Plugin superpowers');
    // A plugin the list doesn't hold any more is named by its id rather than left blank.
    expect(originLabel('plugin:gone@market')).toBe('Plugin gone@market');
  });

  it('groups in the order the loader reads: user, claude, agents, plugins by id, project', () => {
    const skills = [
      skillRow({ name: 'a', origin: 'project' }),
      skillRow({ name: 'b', origin: 'plugin:zeta@m' }),
      skillRow({ name: 'c', origin: 'claude' }),
      skillRow({ name: 'd', origin: 'plugin:alpha@m' }),
      skillRow({ name: 'e', origin: 'user' }),
      skillRow({ name: 'f', origin: 'agents' }),
      skillRow({ name: 'g', origin: 'claude' }),
    ];
    const groups = skillGroups(skills);
    expect(groups.map((g) => g.origin)).toEqual([
      'user',
      'claude',
      'agents',
      'plugin:alpha@m',
      'plugin:zeta@m',
      'project',
    ]);
    expect(groups[1].skills.map((s) => s.name)).toEqual(['c', 'g']);
  });
});

describe('status lines', () => {
  it("says how a server is running, or that it is off or hasn't started", () => {
    expect(serverStatusLine({ enabled: true, state: 'running', tools: 3 })).toBe('Running · 3 tools');
    expect(serverStatusLine({ enabled: true, state: 'running', tools: 1 })).toBe('Running · 1 tool');
    expect(serverStatusLine({ enabled: true, state: 'starting' })).toBe('Starting');
    expect(serverStatusLine({ enabled: true, state: 'failed', error: 'npx not found' })).toBe('Failed: npx not found');
    expect(serverStatusLine({ enabled: true, state: 'stopped' })).toBe('Stopped');
    expect(serverStatusLine({ enabled: true })).toBe('Not started');
    // Off wins over a running state the engine still reports until Restart servers.
    expect(serverStatusLine({ enabled: false, state: 'running', tools: 3 })).toBe('Off');
  });

  it('names each server after a restart', () => {
    const status = { name: 'github', state: 'running' as const, tools: 2, resources: 0, prompts: 0, warnings: [] };
    expect(restartLine(status)).toBe('github: Running · 2 tools');
    expect(restartLine({ ...status, name: 'git\nhub' })).toBe('git\\nhub: Running · 2 tools');
  });

  it("counts what a plugin brings, leaving out what it doesn't", () => {
    expect(pluginCountsLine({ skills: 2, commands: 1, agents: 0, servers: 1 })).toBe(
      '2 skills · 1 command · 1 MCP server',
    );
    expect(pluginCountsLine({ skills: 0, commands: 0, agents: 3, servers: 0 })).toBe('3 agents');
    expect(pluginCountsLine({ skills: 0, commands: 0, agents: 0, servers: 0 })).toBe('Nothing quail loads');
  });

  it('says where a server change went, and offers Restart servers where the engine runs them', () => {
    expect(serverChangeText('saved', true)).toBe(
      'Saved to config.toml. Restart servers to start it with these settings.',
    );
    expect(serverChangeText('removed', true)).toBe('Removed from config.toml. Restart servers to stop it.');
    expect(serverChangeText('removed', false)).toBe('Removed from config.toml.');
  });

  it('starts a note with a capital', () => {
    expect(noteText('skipped: no description')).toBe('Skipped: no description');
  });
});

describe('switch ids', () => {
  it('sends a skill as <origin>/<name>, a server by its name and a plugin by its id', () => {
    expect(skillEnableId({ origin: 'claude', name: 'pdf' })).toBe('claude/pdf');
    expect(skillTarget(skillRow({ origin: 'plugin:superpowers@market', name: 'tdd' }))).toEqual({
      kind: 'skill',
      id: 'plugin:superpowers@market/tdd',
    });
    expect(serverTarget(serverRow({ name: 'superpowers-db' }))).toEqual({ kind: 'server', id: 'superpowers-db' });
    expect(pluginTarget(pluginRow())).toEqual({ kind: 'plugin', id: 'superpowers@market' });
  });
});

describe('search', () => {
  const list = {
    skills: [skillRow({ name: 'pdf', description: 'Read PDFs' }), skillRow({ name: 'tdd', description: 'Test first' })],
    servers: [
      serverRow({ name: 'github', summary: 'npx · 2 arguments' }),
      serverRow({ name: 'web', summary: 'https://x' }),
    ],
    plugins: [pluginRow()],
  };

  it('keeps everything for a blank query', () => {
    expect(filterExtensions(list, '  ')).toEqual(list);
  });

  it('keeps rows holding every word, case ignored, across name, description and summary', () => {
    const shown = filterExtensions(list, 'TEST first');
    expect(shown.skills.map((s) => s.name)).toEqual(['tdd']);
    expect(shown.servers).toEqual([]);
    expect(filterExtensions(list, 'npx').servers.map((s) => s.name)).toEqual(['github']);
    expect(filterExtensions(list, 'market').plugins).toHaveLength(1);
    const cafe = { ...list, skills: [{ ...list.skills[0], description: 'Plans a café'.normalize('NFD') }] };
    expect(filterExtensions(cafe, 'café'.normalize('NFC')).skills).toHaveLength(1);
  });
});

describe('empty states', () => {
  it('says what to do where the client can do it, and only what it can see where it cannot', () => {
    expect(emptyText('skills', true)).toContain('Add one here');
    expect(emptyText('skills', false)).not.toContain('Add one here');
    expect(emptyText('servers', true)).toBe('No MCP servers yet. Add one to give Quail more tools.');
    expect(emptyText('servers', false)).toBe('No MCP servers are set up.');
    expect(emptyText('plugins', true)).toContain('Install one with Claude Code');
  });
});

describe('the skill form', () => {
  const ok = { name: 'pdf-tools', description: 'Read PDFs', body: 'Use pdftotext.' };

  it('takes a good draft, with the engine its trimmed name and description', () => {
    expect(skillDraftProblem(ok)).toBeUndefined();
    expect(skillSaveParams({ ...ok, name: ' pdf-tools ', description: ' Read PDFs ' }, true)).toEqual({
      ...ok,
      create: true,
    });
  });

  it("refuses what the loader wouldn't load, in the engine's words", () => {
    expect(skillDraftProblem({ ...ok, name: 'PDF' })).toBe(
      'A skill name is 1 to 64 lowercase letters, digits and hyphens, starting with a letter or digit.',
    );
    expect(skillDraftProblem({ ...ok, name: '-x' })).toMatch(/^A skill name/);
    expect(skillDraftProblem({ ...ok, name: 'a'.repeat(65) })).toMatch(/^A skill name/);
    expect(skillDraftProblem({ ...ok, description: 'one\ntwo' })).toBe('The description must be one line.');
    expect(skillDraftProblem({ ...ok, description: '  ' })).toBe(
      'Add a description: it tells the model when to use the skill.',
    );
    expect(skillDraftProblem({ ...ok, description: 'x'.repeat(201) })).toBe(
      'The description is 201 characters; keep it to 200.',
    );
    expect(skillDraftProblem({ ...ok, description: 'x'.repeat(200) })).toBeUndefined();
  });
});

describe('whether the engine holds what a form does', () => {
  it('knows a skill it wrote, though it closes up the spaces', () => {
    const typed = {
      name: 'pdf-tools',
      description: ' Read  "PDFs": all ',
      body: '\nUse pdftotext.\r\n  - then check\n\n',
    };
    const saved = parseSkill(typed.name, '/skills/pdf-tools', serializeSkill(typed), 'user');
    if ('reason' in saved) throw new Error(saved.reason);
    expect(holdsSkill(saved, typed)).toBe(true);
    expect(holdsSkill(saved, { ...typed, body: `${typed.body}more` })).toBe(false);
    expect(holdsSkill(saved, { ...typed, description: 'Read' })).toBe(false);
  });

  it.each<[string, Partial<ServerDraft>]>([
    [
      'program',
      { command: ' npx ', args: '-y\n two \n', env: 'B=$B\n A = 1 \n\n2=x\n1=y', cwd: '~/mcp', startupTimeout: '0.5' },
    ],
    ['address', { transport: 'http', url: 'https://x.test/mcp ', headers: 'Authorization=Bearer $T', trust: true }],
  ])('knows a server it wrote to config.toml: a %s', (_kind, over) => {
    const typed = { ...emptyServerDraft(), name: 'gh', ...over };
    const params = serverSaveParams(typed, true);
    if ('problem' in params) throw new Error(params.problem);
    const { name, create, ...cfg } = params;
    const file = parse(setMcpServer('', name, cfg)) as { mcp: { servers: Record<string, McpServerDefinition> } };
    expect(holdsServer(file.mcp.servers.gh, typed)).toBe(true);
    expect(holdsServer(file.mcp.servers.gh, { ...typed, trust: !typed.trust })).toBe(false);
    expect(holdsServer({ command: 'uvx' }, typed)).toBe(false);
  });
});

describe('the server form', () => {
  const stdio = (over: Partial<ServerDraft> = {}): ServerDraft => ({
    ...emptyServerDraft(),
    name: 'github',
    command: 'npx',
    ...over,
  });

  it('sends a program with its arguments one per line and its env as a table', () => {
    const params = serverSaveParams(
      stdio({ args: '-y\n@modelcontextprotocol/server-github', env: 'GITHUB_TOKEN=$GITHUB_TOKEN\nA=b=c' }),
      true,
    );
    expect(params).toEqual({
      name: 'github',
      create: true,
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_TOKEN: '$GITHUB_TOKEN', A: 'b=c' },
      enabled: true,
      trust: false,
    });
  });

  it('sends an address with its headers, and none of the program fields', () => {
    const params = serverSaveParams(
      stdio({
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        headers: 'Authorization=Bearer $TOKEN',
        args: '-y',
      }),
      false,
    );
    expect(params).toEqual({
      name: 'github',
      create: false,
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer $TOKEN' },
      trust: false,
    });
  });

  it('sends trust, inheritEnv, a working folder and the startup timeout as set', () => {
    const params = serverSaveParams(
      stdio({ trust: true, inheritEnv: true, cwd: ' ~/mcp ', startupTimeout: '30' }),
      true,
    );
    expect(params).toMatchObject({ trust: true, inheritEnv: true, cwd: '~/mcp', startup_timeout: 30 });
  });

  it('says what to fix', () => {
    const problem = (d: ServerDraft) => (serverSaveParams(d, true) as { problem?: string }).problem;
    expect(problem(stdio({ name: 'my server' }))).toBe('Name the server with 1 to 32 letters, digits, - or _.');
    expect(problem(stdio({ name: 'x'.repeat(33) }))).toMatch(/^Name the server/);
    expect(problem(stdio({ name: '__proto__' }))).toBe("__proto__ can't be a server name; pick another.");
    expect(problem(stdio({ command: ' ' }))).toBe('Add the command that starts the server.');
    expect(problem(stdio({ transport: 'http' }))).toBe('Add the url of the server.');
    expect(problem(stdio({ transport: 'http', url: 'ftp://x' }))).toBe('The url must start with http:// or https://.');
    expect(problem(stdio({ env: 'TOKEN' }))).toBe('Line 1 of the env needs the form NAME=value.');
    expect(problem(stdio({ env: '=x' }))).toBe('Line 1 of the env needs the form NAME=value.');
    expect(problem(stdio({ transport: 'http', url: 'https://x', headers: 'A=1\nA=2' }))).toBe(
      'The headers list A twice; keep one.',
    );
    for (const t of ['0', '-1', '601', 'soon']) {
      expect(problem(stdio({ startupTimeout: t })), t).toBe(
        'The startup timeout is a number of seconds above 0, at most 600.',
      );
    }
    expect(problem(stdio({ startupTimeout: '600' }))).toBeUndefined();
  });

  it('takes any timeout above 0 up to 600, as the engine does, fractions included', () => {
    expect(serverSaveParams(stdio({ startupTimeout: '0.5' }), true)).toMatchObject({ startup_timeout: 0.5 });
    expect(serverSaveParams(stdio({ startupTimeout: '600' }), true)).toMatchObject({ startup_timeout: 600 });
  });

  it("doesn't check an edit's name, which is the server's own and can't change", () => {
    // A config.toml server can be named anything TOML allows; the form can't rename it, so it doesn't judge it.
    expect(serverSaveParams(stdio({ name: 'my.server' }), false)).toMatchObject({ name: 'my.server', create: false });
    expect(serverSaveParams(stdio({ name: 'my.server' }), true)).toEqual({
      problem: 'Name the server with 1 to 32 letters, digits, - or _.',
    });
  });

  it('keeps arguments and values exactly as written: only a name is trimmed, at the first =', () => {
    const params = serverSaveParams(stdio({ args: '-y\n\n -x \n', env: ' A =  b = c \n\nB=' }), true);
    expect(params).toMatchObject({ args: ['-y', '', ' -x ', ''], env: { A: '  b = c ', B: '' } });
    // An empty line in a table is skipped, but the line numbers are still the box's own.
    expect(parseTable('A=1\n\nnope', 'env')).toEqual({ problem: 'Line 3 of the env needs the form NAME=value.' });
  });

  it('round-trips a definition whose arguments and values have spaces or are empty', () => {
    const def = {
      command: 'npx',
      args: ['', ' -x', 'a b '],
      env: { A: ' padded ', B: '' },
      trust: false,
    };
    const draft = serverDraftFrom('github', def);
    expect(draft.locked).toBeUndefined();
    expect(serverSaveParams(draft, false)).toEqual({ name: 'github', create: false, ...def });
  });

  it("locks a definition the form can't show one per line, and won't save it", () => {
    const locked: McpServerDefinition[] = [
      { command: 'npx', args: ['two\nlines'] },
      { command: 'npx', args: [''] },
      { command: 'npx', env: { A: 'x\ny' } },
      { command: 'npx', env: { ' A': 'x' } },
      { url: 'https://x', headers: { 'A=B': 'x' } },
    ];
    for (const def of locked) {
      const draft = serverDraftFrom('github', def);
      expect(draft.locked, JSON.stringify(def)).toBe(LOCKED_SERVER_TEXT);
      expect(serverSaveParams(draft, false)).toEqual({ problem: LOCKED_SERVER_TEXT });
    }
    expect(LOCKED_SERVER_TEXT).toContain('Edit it in config.toml.');
  });

  it('refuses a name a parsed table cannot hold', () => {
    expect(parseTable('constructor=x', 'env')).toEqual({ problem: "The env can't use constructor as a name." });
  });

  it("starts an edit from the server's definition, and saves it back unchanged but for the switch, which is the row's", () => {
    const def = {
      command: 'npx',
      args: ['-y', 'server'],
      env: { TOKEN: '$TOKEN' },
      inheritEnv: true,
      cwd: '/srv',
      trust: true,
      startup_timeout: 20,
    };
    const draft = serverDraftFrom('github', { ...def, enabled: false });
    expect(draft).toMatchObject({ transport: 'stdio', args: '-y\nserver', env: 'TOKEN=$TOKEN', startupTimeout: '20' });
    expect(serverSaveParams(draft, false)).toEqual({ name: 'github', create: false, ...def });
    expect(serverDraftFrom('web', { url: 'https://x', headers: { A: '1' } })).toMatchObject({
      transport: 'http',
      url: 'https://x',
      headers: 'A=1',
    });
  });
});

describe('secrets written out', () => {
  it('flags a value that looks like a token, and not a $NAME or plain words', () => {
    expect(looksLikeSecret('ghp_abcdefghijklmnopqrstuvwxyz0123456789')).toBe(true);
    expect(looksLikeSecret('sk-ant-api03-abcdefgh')).toBe(true);
    expect(looksLikeSecret('Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0')).toBe(true);
    expect(looksLikeSecret('$GITHUB_TOKEN')).toBe(false);
    expect(looksLikeSecret('Bearer $TOKEN')).toBe(false);
    expect(looksLikeSecret('production')).toBe(false);
    expect(looksLikeSecret('/usr/local/bin/server')).toBe(false);
    expect(looksLikeSecret('')).toBe(false);
  });

  it('suggests an environment variable named for the key', () => {
    expect(envNameFor('GITHUB_TOKEN')).toBe('GITHUB_TOKEN');
    expect(envNameFor('X-Api-Key')).toBe('X_API_KEY');
    expect(secretWarnings('GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\nMODE=fast')).toEqual([
      "GITHUB_TOKEN looks like a secret written out, and config.toml would keep it in plain text. Put it in quail's environment and write $GITHUB_TOKEN here instead.",
    ]);
  });
});
