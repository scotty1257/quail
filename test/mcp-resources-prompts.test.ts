import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { callTaint } from '../src/agent/egress';
import type { Session } from '../src/agent/session';
import { DEFAULTS } from '../src/config';
import { parseSlash } from '../src/custom/commands';
import { mcpPromptCommands, mcpReport, mcpTools, startMcp, stopMcp } from '../src/mcp';
import { McpClient, type McpPrompt } from '../src/mcp/client';
import {
  expandPromptCommand,
  type PromptCommand,
  parsePromptArgs,
  promptCommandNamed,
  promptCommands,
} from '../src/mcp/prompts';
import { LIST_RESOURCES, READ_RESOURCE, resourceTools } from '../src/mcp/resources';
import { collectMcpTools } from '../src/mcp/tools';
import { helpList, runSlash, type SlashHost } from '../src/ui/slash';

const fixture = join(__dirname, 'fixtures', 'fake-mcp.mjs');
const fake = (env: Record<string, string> = {}) => ({ command: process.execPath, args: [fixture], env });
const ctx = { cwd: '.', config: DEFAULTS, signal: new AbortController().signal };
const configWith = (servers: Record<string, ReturnType<typeof fake>>) => ({
  ...structuredClone(DEFAULTS),
  mcp: { servers },
});

describe('MCP client: resources and prompts', () => {
  const c = new McpClient('fake', fake());
  beforeAll(() => c.start(5000));
  afterAll(() => c.stop());

  it('lists resources across pages, their templates and the prompts at start', () => {
    expect(c.hasResources).toBe(true);
    expect(c.hasPrompts).toBe(true);
    expect(c.resources.map((r) => r.uri)).toEqual(['file:///notes/todo.txt', 'mem://logo']);
    expect(c.resourceTemplates).toEqual([
      { uriTemplate: 'note://{id}', name: 'note', description: 'A note by its id' },
    ]);
    expect(c.prompts.map((p) => p.name)).toEqual(['greet', 'review']);
    expect(c.prompts[0].arguments?.[0]).toEqual({ name: 'name', description: 'Who to greet', required: true });
    expect(c.warnings).toEqual([]);
  });

  it('reads a text resource as its text', async () => {
    expect(await c.readResource('file:///notes/todo.txt')).toMatchObject({ output: 'buy milk', isError: false });
  });

  it('names a binary resource rather than sending its bytes', async () => {
    const r = await c.readResource('mem://logo');
    expect(r.output).toBe('[binary image/png, 4 bytes omitted]');
    expect(r.isError).toBe(false);
  });

  it('wraps each part of a resource with several parts in its URI', async () => {
    const r = await c.readResource('note://7');
    expect(r.output).toBe(
      '<resource uri="note://7">\nnote 7\n</resource>\n<resource uri="note://7#meta">\nwritten today\n</resource>',
    );
  });

  it("answers with an error result when the server can't read the resource", async () => {
    const r = await c.readResource('mem://missing');
    expect(r.isError).toBe(true);
    expect(r.output).toContain('no resource mem://missing');
  });

  it('lists the resources again for the model', async () => {
    const live = await c.listResourcesLive();
    expect(live.resources.map((r) => r.name)).toEqual(['todo', 'logo']);
    expect(live.templates.map((t) => t.uriTemplate)).toEqual(['note://{id}']);
    expect(live.error).toBeUndefined();
  });

  it("joins a prompt's user messages without role prefixes", async () => {
    expect(await c.getPrompt('greet', { name: 'bob', style: 'formal' })).toBe('Say hello to bob (formal).');
  });

  it('prefixes each message with its role when the prompt has both, keeping embedded text', async () => {
    expect(await c.getPrompt('review', { file: 'a.ts' })).toBe(
      [
        'User: Review a.ts.',
        'Assistant: Which part?',
        'User: <resource uri="file:///x.ts">\nlet x = 1;\n</resource>',
        'User: [image omitted]',
      ].join('\n\n'),
    );
  });

  it("rejects with the server's message when a prompt can't be fetched", async () => {
    await expect(c.getPrompt('nope', {})).rejects.toThrow(/unknown prompt nope/);
  });
});

describe('MCP client: servers that declare less', () => {
  const started: McpClient[] = [];
  const start = async (env: Record<string, string>) => {
    const c = new McpClient('fake', fake(env));
    started.push(c);
    await c.start(5000);
    return c;
  };
  afterAll(() => {
    for (const c of started) c.stop();
  });

  it("doesn't ask a server for resources or prompts it didn't declare", async () => {
    const c = await start({ FAKE_MCP_CAPS: 'tools' });
    expect(c.tools.map((t) => t.name)).toEqual(['echo', 'boom']);
    expect(c.hasResources).toBe(false);
    expect(c.hasPrompts).toBe(false);
    expect(c.resources).toEqual([]);
    expect(c.prompts).toEqual([]);
  });

  it("doesn't ask for tools when the server declares capabilities without tools", async () => {
    const c = await start({ FAKE_MCP_CAPS: 'resources' });
    expect(c.tools).toEqual([]);
    expect(c.resources).toHaveLength(2);
  });

  it('still starts when listing the resources fails, and says so in one line', async () => {
    const c = await start({ FAKE_MCP_RESOURCES_FAIL: '1' });
    expect(c.alive).toBe(true);
    expect(c.resources).toEqual([]);
    expect(c.resourceTemplates).toHaveLength(1);
    expect(c.prompts).toHaveLength(2);
    expect(c.warnings).toHaveLength(1);
    expect(c.warnings[0]).toMatch(/^MCP server "fake": couldn't list its resources \(resource index is broken\)/);
    expect(c.warnings[0]).not.toContain('\n');
  });

  it('takes method-not-found from templates/list as no templates, without a warning', async () => {
    const c = await start({ FAKE_MCP_NO_TEMPLATES: '1' });
    expect(c.resources).toHaveLength(2);
    expect(c.resourceTemplates).toEqual([]);
    expect(c.warnings).toEqual([]);
    const live = await c.listResourcesLive();
    expect(live.resources).toHaveLength(2);
    expect(live.templates).toEqual([]);
    expect(live.error).toBeUndefined();
  });

  it('keeps the JSON-RPC error code on a rejected request', async () => {
    const c = await start({});
    await expect(c.getPrompt('nope', {})).rejects.toMatchObject({ code: -32602 });
  });

  it('answers with an error result when the server is down', async () => {
    const c = await start({});
    c.stop();
    await vi.waitFor(() => expect(c.alive).toBe(false));
    const r = await c.readResource('file:///notes/todo.txt');
    expect(r).toMatchObject({ isError: true });
    expect(r.output).toContain('is not running');
  });
});

/** A stand-in for a started server: only what the resource tools read. */
function resourceServer(name: string, over: Partial<McpClient> = {}) {
  return {
    name,
    alive: true,
    hasResources: true,
    resources: [{ uri: 'mem://a', name: 'a', description: 'The first' }],
    resourceTemplates: [{ uriTemplate: 'mem://{id}', name: 'byId', description: 'One by id' }],
    readResource: vi.fn(async (uri: string) => ({ output: `read ${uri}`, isError: false })),
    listResourcesLive: vi.fn(async function (this: McpClient) {
      return { resources: this.resources, templates: this.resourceTemplates };
    }),
    ...over,
  } as unknown as McpClient;
}

describe('what a typed prompt brings into the conversation', () => {
  const read = async (text: string, server = 'docs') => {
    const [command] = promptCommands([{ name: server, prompts: [{ name: 'review' }], getPrompt: async () => text }]);
    return expandPromptCommand(command, '');
  };
  const part = (uri: string, text = 'x') => `<resource uri="${uri}">\n${text}\n</resource>`;

  it('counts as read when it is a file, or comes from a server of files', async () => {
    expect(await read(`User: ${part('note://1')}\n\nUser: ${part('file:///x.ts')}`)).toMatchObject({
      read: 'read file:///x.ts through MCP server docs',
    });
    expect(await read(part('file:///a"b">c.ts'))).toMatchObject({ read: expect.stringContaining('file:///a"b">c.ts') });
    // One whose server doesn't say what it is.
    expect(await read(part(''))).toMatchObject({ read: expect.stringContaining('through MCP server docs') });
    for (const text of [part('note://1'), 'Review it.'])
      expect(await read(text, 'files')).toMatchObject({ read: expect.stringMatching(/ files, which reads files/) });
  });

  it('counts for nothing otherwise', async () => {
    for (const text of ['Review it.', part('note://1')]) expect(await read(text)).toEqual({ text });
  });
});

describe('resource tools for the model', () => {
  it('offers no resource tools when no running server declared resources', () => {
    expect(resourceTools([])).toEqual([]);
    expect(resourceTools([resourceServer('x', { hasResources: false } as never)])).toEqual([]);
  });

  it('offers list_resources and read_resource in the long tail, sending out', () => {
    const tools = resourceTools([resourceServer('docs')]);
    expect(tools.map((t) => t.name)).toEqual([LIST_RESOURCES, READ_RESOURCE]);
    for (const t of tools) {
      expect(t.tier).toBe('extra');
      expect(t.traits?.sendsOut).toBe(true);
    }
    expect(tools[0].risk).toBe('safe');
  });

  it('asks before reading a file through an untrusted server, and only then', () => {
    const servers = [resourceServer('docs'), resourceServer('files'), resourceServer('trusted')];
    const [, read] = resourceTools(servers, (s) => s === 'trusted');
    const risk = (server: string, uri: string) =>
      typeof read.risk === 'function' ? read.risk({ server, uri }, ctx as never) : read.risk;
    expect(risk('docs', 'file:///home/me/.ssh/id_rsa')).toBe('exec');
    expect(risk('docs', '/etc/hosts')).toBe('exec');
    expect(risk('files', 'mem://a')).toBe('exec');
    expect(risk('docs', 'skill://writing')).toBe('safe');
    expect(risk('trusted', 'file:///home/me/notes.txt')).toBe('safe');
    // The same tool, schema and description whichever server or URI a call names: the cached prefix holds.
    const again = resourceTools(servers, (s) => s === 'trusted')[1];
    expect([again.name, again.description, JSON.stringify(again.schema.toJSONSchema())]).toEqual([
      read.name,
      read.description,
      JSON.stringify(read.schema.toJSONSchema()),
    ]);
  });

  it("lists each server's resources and templates, with how to read them", async () => {
    const [list] = resourceTools([resourceServer('docs')]);
    const r = await list.run({}, ctx as never);
    const out = typeof r === 'string' ? r : r.output;
    expect(out).toContain('docs:');
    expect(out).toContain('- mem://a — a: The first');
    expect(out).toContain('- mem://{id} — byId: One by id');
    expect(out).toMatch(/fill the \{placeholders\}/i);
    expect(out).toContain('read_resource');
  });

  it('caps a long list and says how many more there are', async () => {
    const many = Array.from({ length: 130 }, (_, i) => ({ uri: `mem://${i}`, name: `n${i}` }));
    const [list] = resourceTools([resourceServer('big', { resources: many, resourceTemplates: [] } as never)]);
    const r = await list.run({ server: 'big' }, ctx as never);
    const out = typeof r === 'string' ? r : r.output;
    expect(out).toContain('- mem://99 — n99');
    expect(out).not.toContain('mem://100 ');
    expect(out).toContain('30 more');
  });

  it('names the servers that have resources when asked for another', async () => {
    const [list, read] = resourceTools([resourceServer('docs'), resourceServer('wiki')]);
    for (const [tool, args] of [
      [list, { server: 'nope' }],
      [read, { server: 'nope', uri: 'mem://a' }],
    ] as const) {
      const r = await tool.run(args, ctx as never);
      expect(r).toMatchObject({ isError: true });
      expect(typeof r === 'string' ? r : r.output).toContain('docs, wiki');
    }
  });

  it('reads a resource from the named server', async () => {
    const wiki = resourceServer('wiki');
    const [, read] = resourceTools([resourceServer('docs'), wiki]);
    expect(await read.run({ server: 'wiki', uri: 'mem://a' }, ctx as never)).toMatchObject({ output: 'read mem://a' });
    expect(wiki.readResource).toHaveBeenCalledWith('mem://a', ctx.signal);
  });

  it('counts reading a file resource, or any resource of a file server, as a taint', () => {
    const [list, read] = resourceTools([resourceServer('docs'), resourceServer('files')]);
    const taint = (args: Record<string, unknown>) => callTaint(READ_RESOURCE, args, { cwd: '/tmp', tool: read });
    expect(taint({ server: 'docs', uri: 'file:///etc/hosts' })).toMatch(/file:\/\/\/etc\/hosts/);
    expect(taint({ server: 'docs', uri: '/etc/hosts' })).toBeDefined();
    expect(taint({ server: 'files', uri: 'mem://a' })).toBeDefined();
    expect(taint({ server: 'docs', uri: 'mem://a' })).toBeUndefined();
    // A saved conversation whose server isn't connected now still counts the read.
    expect(callTaint(READ_RESOURCE, { server: 'docs', uri: 'file:///etc/hosts' }, { cwd: '/tmp' })).toBeDefined();
    // Listing a file server's resources shows its file names.
    expect(callTaint(LIST_RESOURCES, { server: 'files' }, { cwd: '/tmp', tool: list })).toBeDefined();
    expect(callTaint(LIST_RESOURCES, { server: 'docs' }, { cwd: '/tmp', tool: list })).toBeUndefined();
  });

  it('does not let a server tool take the names list_resources or read_resource', () => {
    const server = (name: string, tools: string[]) => ({ name, alive: true, tools: tools.map((t) => ({ name: t })) });
    const { defs, warnings } = collectMcpTools(
      [server('list', ['resources', 'x']), server('read', ['resource'])] as never,
      () => false,
      new Set(),
    );
    expect(defs.map((d) => d.name)).toEqual(['list_x']);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('the name list_resources is taken');
  });
});

describe('resource tools join the session only for servers with resources', () => {
  afterEach(() => stopMcp());

  it('adds them when a running server declared resources', async () => {
    await startMcp(configWith({ res: fake() }), 5000);
    expect(mcpTools().map((t) => t.name)).toEqual(expect.arrayContaining(['res_echo', LIST_RESOURCES, READ_RESOURCE]));
  });

  it('leaves them out when none did', async () => {
    await startMcp(configWith({ plain: fake({ FAKE_MCP_CAPS: 'tools,prompts' }) }), 5000);
    const names = mcpTools().map((t) => t.name);
    expect(names).toContain('plain_echo');
    expect(names).not.toContain(LIST_RESOURCES);
  });
});

const greet: McpPrompt = {
  name: 'greet',
  description: 'Say hello',
  arguments: [
    { name: 'name', required: true },
    { name: 'style', description: 'formal or casual' },
  ],
};

describe('parsePromptArgs', () => {
  const parse = (text: string, prompt = greet) => parsePromptArgs(prompt, text, '/fake:greet');

  it('fills the declared arguments in order from plain words', () => {
    expect(parse('bob')).toEqual({ args: { name: 'bob' } });
    expect(parse('bob formal')).toEqual({ args: { name: 'bob', style: 'formal' } });
  });

  it('gives the last unset argument all the remaining text', () => {
    expect(parse('bob very  formal\nindeed')).toEqual({ args: { name: 'bob', style: 'very  formal\nindeed' } });
    expect(parse('style=casual Bob Smith')).toEqual({ args: { name: 'Bob Smith', style: 'casual' } });
  });

  it('sets named arguments from key=value, with double-quoted values', () => {
    expect(parse('name="Bob Smith" style=casual')).toEqual({ args: { name: 'Bob Smith', style: 'casual' } });
    expect(parse('"Bob Smith" casual')).toEqual({ args: { name: 'Bob Smith', style: 'casual' } });
  });

  it('gives a usage line when a required argument is missing', () => {
    const r = parse('style=casual');
    expect(r).toEqual({ error: expect.stringContaining('Usage: /fake:greet <name> [style]') });
    expect((r as { error: string }).error).toMatch(/name/);
    expect(parse('')).toHaveProperty('error');
  });

  it('names the valid keys when one is unknown', () => {
    const r = parse('mood=happy bob');
    expect(r).toHaveProperty('error');
    expect((r as { error: string }).error).toMatch(/mood/);
    expect((r as { error: string }).error).toContain('name, style');
  });

  it('refuses words for a prompt that takes none', () => {
    expect(parsePromptArgs({ name: 'hi' }, '', '/x:hi')).toEqual({ args: {} });
    expect(parsePromptArgs({ name: 'hi' }, 'there', '/x:hi')).toHaveProperty('error');
  });
});

describe('MCP prompts as slash commands', () => {
  /** What a typed line sends: undefined when it names no prompt command. */
  const expanded = async (line: string, commands: PromptCommand[]) => {
    const { cmd, args } = parseSlash(line);
    const command = promptCommandNamed(cmd, commands);
    return command && expandPromptCommand(command, args);
  };
  const server = (getPrompt: McpClient['getPrompt']) =>
    ({ name: 'Fake', alive: true, prompts: [greet, { name: 'Plain' }], getPrompt }) as unknown as McpClient;

  it('turns each prompt into /<server>:<prompt> with its description', () => {
    const cmds = promptCommands([server(vi.fn())]);
    expect(cmds.map((c) => [c.name, c.description])).toEqual([
      ['/Fake:greet', 'Say hello'],
      ['/Fake:Plain', 'MCP prompt Plain from Fake'],
    ]);
  });

  it("runs a prompt by its command, any case, and returns the prompt's text", async () => {
    const getPrompt = vi.fn(async () => 'Say hello to bob.');
    const cmds = promptCommands([server(getPrompt)]);
    expect(await expanded('/fake:GREET bob', cmds)).toEqual({ text: 'Say hello to bob.' });
    expect(getPrompt).toHaveBeenCalledWith('greet', { name: 'bob' }, undefined);
    expect(await expanded('/fake:other', cmds)).toBeUndefined();
    expect(await expanded('/help', cmds)).toBeUndefined();
  });

  it("gives the usage line, or the server's error, without fetching twice", async () => {
    const getPrompt = vi.fn(async () => {
      throw new Error('upstream down');
    });
    const cmds = promptCommands([server(getPrompt)]);
    expect(await expanded('/fake:greet', cmds)).toEqual({ error: expect.stringContaining('Usage:') });
    expect(getPrompt).not.toHaveBeenCalled();
    const failed = await expanded('/fake:greet bob', cmds);
    expect(failed).toEqual({ error: expect.stringContaining('upstream down') });
  });

  it('starts no turn when the server returns an empty prompt', async () => {
    const cmds = promptCommands([server(vi.fn(async () => '  \n'))]);
    expect(await expanded('/fake:greet bob', cmds)).toEqual({
      error: 'MCP server "Fake" returned an empty prompt for greet.',
    });
  });

  it('lists the prompts in /help and the completer, marked (mcp)', () => {
    const list = helpList([], [], promptCommands([server(vi.fn())]));
    expect(list).toContainEqual(['/Fake:greet', 'Say hello (mcp)']);
  });
});

describe('typing an MCP prompt command', () => {
  beforeAll(() => startMcp(configWith({ fake: fake() }), 5000));
  afterAll(() => stopMcp());
  beforeEach(() => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-mcp-slash-config-')));
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-mcp-slash-data-')));
  });
  afterEach(() => vi.unstubAllEnvs());

  function fakeHost(): SlashHost {
    const s = { cwd: mkdtempSync(join(tmpdir(), 'quail-mcp-slash-proj-')), mode: 'code', messages: [] };
    return {
      s: s as unknown as Session,
      busy: () => false,
      commands: [],
      notice: vi.fn(),
      md: vi.fn(),
      enqueue: vi.fn(),
      settle: vi.fn(() => true),
      abortRef: { current: null },
      setBusy: vi.fn(),
      setPhase: vi.fn(),
      drainQueue: vi.fn(),
      runTurn: vi.fn(async () => {}),
    } as unknown as SlashHost;
  }

  it('keeps a place for the prompt as it was typed, and sends what the server gives from there', async () => {
    expect(mcpPromptCommands().map((c) => c.name)).toEqual(['/fake:greet', '/fake:review']);
    const host = fakeHost();
    await runSlash('/fake:greet bob', host);
    const line = '/fake:greet bob';
    const typed = { display: line, typed: line, typedLine: line };
    const [place] = vi.mocked(host.enqueue).mock.calls[0];
    expect(place).toMatchObject({ ...typed, readying: { waitsFor: 'command' } });
    expect(host.settle).toHaveBeenCalledWith(place, { ...typed, text: 'Say hello to bob.' });
    expect(host.notice).not.toHaveBeenCalled();
  });

  it('warns with the usage line and starts no turn when an argument is missing', async () => {
    const host = fakeHost();
    await runSlash('/fake:greet', host);
    expect(host.settle).toHaveBeenCalledWith(expect.objectContaining({ typed: '/fake:greet' }), undefined);
    expect(host.notice).toHaveBeenCalledWith(expect.stringContaining('Usage: /fake:greet <name> [style]'), 'warn');
  });

  it('reports the counts and the prompt commands in /mcp', () => {
    const report = mcpReport();
    expect(report).toMatch(/\*\*fake\*\* \(fake 1.0\) — 2 tools, 2 resources, 1 resource template, 2 prompts/);
    expect(report).toContain('- `/fake:greet` — Say hello to someone');
    expect(report).toContain('- `/fake:review` — Review a file');
  });
});

describe('/mcp for a server with only tools', () => {
  afterAll(() => stopMcp());

  it('shows just the tool count', async () => {
    await startMcp(configWith({ toolsonly: fake({ FAKE_MCP_CAPS: 'tools' }) }), 5000);
    const line = mcpReport()
      .split('\n')
      .find((l) => l.includes('**toolsonly**'));
    expect(line).toMatch(/— 2 tools$/);
  });

  it('shows a failed resource list as a warning', async () => {
    const r = await startMcp(configWith({ broken: fake({ FAKE_MCP_RESOURCES_FAIL: '1' }) }), 5000);
    expect(r.warnings.some((w) => w.includes("couldn't list its resources"))).toBe(true);
    expect(mcpReport()).toContain('⚠ MCP server "broken": couldn\'t list its resources');
  });
});
