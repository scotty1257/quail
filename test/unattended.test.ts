import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { replayFrames } from '../src/interaction/replay';
import { mcpToolDefs } from '../src/mcp/tools';
import { createSession } from '../src/modes';
import { saveRule, trustProject, unattendedSettings } from '../src/settings';
import { addMemory, addTodo, allMemories, listTodos, searchNotes } from '../src/store/db';
import { recordById } from '../src/store/memory';
import type { ToolDef, ToolResult } from '../src/tools/registry';
import { FakeOllama, type Reply } from './fake-ollama';
import { realTempDir, stubHome } from './helpers';

/**
 * A turn nobody watches (a schedule's) only looks things up, whatever was allowed for conversations with the owner in
 * front of them.
 */
const fake = new FakeOllama();
let home: string;

beforeAll(async () => {
  await fake.start();
});
afterAll(() => {
  fake.close();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  fake.reset();
  home = realTempDir('unattended');
  stubHome(home);
  writeFileSync(join(home, 'shopping.txt'), 'oat milk\n');
  // Reminders and Calendar are reached through osascript: this one notes its script and prints nothing.
  const bin = realTempDir('unattended-bin');
  writeFileSync(join(bin, 'osascript'), `#!/bin/sh\nprintf '%s' "$2" >> '${join(home, 'apple')}'\n`);
  chmodSync(join(bin, 'osascript'), 0o755);
  vi.stubEnv('QUAIL_OSASCRIPT_BIN', join(bin, 'osascript'));
  vi.stubEnv('PATH', [bin, process.env.PATH].join(delimiter));
});

/** Everything an owner can allow, allowed. */
const ALLOW_ALL: Partial<Config> = {
  autoApprove: true,
  autoApproveNetwork: true,
  permissions: {
    ...DEFAULTS.permissions,
    allow: ['run_command(*)', 'write_file', 'reminders', 'notes', 'memory', 'todos', 'screen', 'generate_image'],
  },
};

function session(over: Partial<Config> = {}): Session {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    escalateAfter: 0,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'small', fast: 'small', agent: 'small' },
    ...ALLOW_ALL,
    ...over,
  };
  return createSession({ config, mode: 'chat', cwd: home, unattended: true });
}

const call = (name: string, args: Record<string, unknown>): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

/** How the calls of one turn ended. Whoever is asked says always, so a question shows as something that ran. */
async function turn(s: Session, ...script: Reply[]): Promise<ToolResult[]> {
  fake.script = [...script, { content: 'done' }];
  const approve = vi.fn(async () => 'always' as const);
  const events: AgentEvent[] = [];
  for await (const ev of s.run('go', { signal: new AbortController().signal, approve })) events.push(ev);
  expect(approve).not.toHaveBeenCalled();
  return events.flatMap((ev) => (ev.type === 'tool_end' ? [ev.result] : []));
}

const REFUSED = { isError: true, summary: 'nobody here to allow it' };

describe('an unattended turn', () => {
  it('is offered the tools that look things up, and told how it is different', async () => {
    const s = session();
    await turn(s);
    const [request] = fake.requests;
    const offered = request.tools?.map((t) => t.function.name) ?? [];
    expect(offered).toEqual(
      expect.arrayContaining(['now', 'memory', 'notes', 'todos', 'weather', 'read_file', 'grep']),
    );
    for (const name of [
      'run_command',
      'screen',
      'browser',
      'view3d',
      'mockup',
      'generate_image',
      'ask_user',
      'ask_expert',
    ])
      expect(offered).not.toContain(name);
    expect(request.messages.at(-1)?.content).toContain('This message comes from a schedule the user set up.');
    expect(request.messages[0].content).not.toMatch(/run_command|ask_user/);
    expect(s.auto).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    ['memory', { action: 'save', text: 'The user likes tea.' }],
    ['memory', { action: 'delete', id: 1 }],
    ['notes', { action: 'add', text: 'a note' }],
    ['notes', { action: 'delete', id: 1 }],
    ['todos', { action: 'add', text: 'buy oat milk' }],
    ['todos', { action: 'done', id: 1 }],
    ['todos', { action: 'delete', id: 1 }],
    ['run_command', { command: 'touch ran' }],
    ['run_command', { command: 'ls' }],
    ['bash', { command: 'ls' }],
    ['write_file', { path: 'new.txt', content: 'x' }],
    ['edit_file', { path: 'shopping.txt', old_string: 'oat', new_string: 'cow' }],
    ['screen', { action: 'look' }],
    ['jobs', { action: 'kill', id: 1 }],
    ['generate_image', { prompt: 'a quail' }],
    ['mockup', { action: 'show', name: 'a', html: '<p>a</p>' }],
    ['task', { task: 'look around' }],
    ['exit_plan', { plan: '1. go' }],
    ...(process.platform === 'darwin'
      ? [
          ['reminders', { action: 'add', title: 'tea' }] as [string, object],
          ['reminders', { action: 'add_event', title: 'tea', when: '2027-01-04 16:00' }] as [string, object],
        ]
      : []),
  ] as [string, Record<string, unknown>][])('does not run %s %j, though everything is allowed', async (name, args) => {
    addTodo('water the plants');
    const before = { memories: allMemories().length, notes: searchNotes('').length, todos: listTodos().length };
    const s = session();
    const [result] = await turn(s, call(name, args));
    expect(result).toMatchObject(REFUSED);
    expect(result.output).toMatch(
      /^A scheduled run may only look things up: \S+.* was not run\. Nobody is here to allow it/,
    );
    expect({ memories: allMemories().length, notes: searchNotes('').length, todos: listTodos().length }).toEqual(
      before,
    );
    expect(existsSync(join(home, 'ran'))).toBe(false);
    expect(existsSync(join(home, 'new.txt'))).toBe(false);
    expect(existsSync(join(home, 'apple'))).toBe(false);
    // The conversation goes on to its answer, and shows the refusal again when it is reopened.
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'done' });
    const again = replayFrames(s.conversation.view.messages, s.tools).flatMap((f) =>
      'event' in f.body && f.body.event.type === 'tool_end' ? [f.body.event.result] : [],
    );
    expect(again).toEqual([expect.objectContaining(REFUSED)]);
  });

  it('is told what quail remembers, and leaves the counts of what the owner uses as they were', async () => {
    const id = addMemory('The user drinks oat milk.');
    const uses = () => recordById(id)?.uses;
    await turn(session());
    expect(fake.requests[0].messages.at(-1)?.content).toContain('oat milk');
    expect(uses()).toBe(0);
    await turn(createSession({ config: session().config, mode: 'chat', cwd: home }));
    expect(uses()).toBe(1);
  });

  it('has subagents that nobody watches either', async () => {
    const childOf = (s: Session) =>
      (s as unknown as { makeAgent(parent: Session, name: string): Session | undefined }).makeAgent(s, 'explore');
    // Chat has none. Code mode has, for the day it may be scheduled.
    const { config } = session();
    const s = createSession({ config, mode: 'code', cwd: home, unattended: true });
    const child = childOf(s);
    expect(child?.unattended).toBe(true);
    expect(child?.openable).toBe(s.openable); // what one of them was given, both were
    expect(childOf(createSession({ config, mode: 'code', cwd: home }))?.unattended).toBe(false);
  });

  it('decides itself where it would have asked', async () => {
    const [result] = await turn(session(), call('ask_user', { question: 'Which?', options: ['a', 'b'] }));
    expect(result).toMatchObject(REFUSED);
    expect(result.output).toMatch(/^Nobody is here to answer: .* Decide yourself/);
  });

  it('reads files, todos, notes and memories, and does sums', async () => {
    addTodo('call the dentist');
    const results = await turn(
      session(),
      call('read_file', { path: 'shopping.txt' }),
      call('todos', { action: 'list' }),
      call('notes', { action: 'search' }),
      call('memory', { action: 'search', text: 'tea' }),
      call('calculate', { expression: '6*7' }),
      call('now', {}),
    );
    expect(results.map((r) => r.isError)).toEqual(Array(6).fill(undefined));
    expect(results[0].output).toContain('oat milk');
    expect(results[1].output).toContain('call the dentist');
  });

  it.runIf(process.platform === 'darwin')('reads Reminders and Calendar', async () => {
    const results = await turn(
      session(),
      call('reminders', { action: 'list' }),
      call('reminders', { action: 'events', when: '2027-01-04' }),
    );
    expect(results.map((r) => r.isError)).toEqual([undefined, undefined]);
    expect(readFileSync(join(home, 'apple'), 'utf8')).toMatch(/Reminders[\s\S]*Calendar/);
  });

  it('gives up a read that would ask, and goes on', async () => {
    mkdirSync(join(home, '.ssh'));
    writeFileSync(join(home, '.ssh', 'id_ed25519'), 'PRIVATE');
    const permissions = { ...DEFAULTS.permissions, ask: ['read_file(shopping.txt)'] };
    const results = await turn(
      session({ permissions }),
      call('read_file', { path: '.ssh/id_ed25519' }),
      call('read_file', { path: 'shopping.txt' }),
      call('fetch_url', { url: 'http://192.168.1.1/admin' }),
      // Written as text, so it may come from a page: a real call of the tool runs as usual.
      { content: '<tool_call>{"name":"fetch_url","arguments":{"url":"https://quail.invalid"}}</tool_call>' },
    );
    for (const result of results) expect(result).toMatchObject(REFUSED);
    expect(results.length).toBeGreaterThanOrEqual(3);
    expect(results[0].output).toMatch(/^Nobody is here to say yes: read_file .* It needs the user's yes \(/);
  });

  it('asks nobody about the network when that needs a yes', async () => {
    // An address nothing answers at, should the call run after all.
    const [result] = await turn(
      session({ autoApproveNetwork: false }),
      call('fetch_url', { url: 'https://quail.invalid' }),
    );
    expect(result).toMatchObject(REFUSED);
  });

  it('asks nothing of the network after a file outside the project, which with the owner there would not stop it', async () => {
    const s = session();
    s.egress.note({ outside: 'had /opt/list.txt (a file outside the project) attached' });
    const [result] = await turn(s, call('fetch_url', { url: 'https://quail.invalid' }));
    expect(result).toMatchObject(REFUSED);
  });

  it('refuses every MCP tool, also of a trusted server and one that says it only reads', async () => {
    const run = vi.fn(async () => ({ output: 'ran' }));
    const client = {
      name: 'files',
      tools: [
        { name: 'peek', description: 'Reads', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      ],
      call: run,
      callTool: run,
    };
    const trusted = mcpToolDefs(client as never, true);
    expect(trusted).toHaveLength(1);
    const s = session();
    s.tools.push(...trusted);
    const [result] = await turn(s, call(trusted[0].name, {}));
    expect(result).toMatchObject(REFUSED);
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a tool that says nothing of what it does', async () => {
    const run = vi.fn(async () => ({ output: 'ran' }));
    const s = session();
    const { z } = await import('zod');
    s.tools.push({ name: 'mystery', description: '', schema: z.object({}), risk: 'safe', run } as unknown as ToolDef);
    const [result] = await turn(s, call('mystery', {}));
    expect(result).toMatchObject(REFUSED);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('the settings of an unattended turn', () => {
  const settingsFile = (text: string) => {
    mkdirSync(join(home, '.quail'), { recursive: true });
    writeFileSync(join(home, '.quail', 'settings.toml'), text);
  };

  it('come from the owner’s config, and from the folder only what forbids', () => {
    settingsFile(
      [
        '[permissions]',
        'allow = ["run_command(make*)"]',
        'deny = ["read_file(diary.txt)"]',
        'ask = ["read_file(plans.txt)"]',
        '[checks]',
        'verify = "make test"',
        '[[hooks]]',
        'event = "Stop"',
        'command = "touch hooked"',
      ].join('\n'),
    );
    trustProject(home);
    const config = structuredClone(DEFAULTS);
    config.permissions.allow = ['web_search'];
    config.hooks = [{ event: 'Stop', command: 'true' }];
    saveRule(home, 'run_command(npm*)');
    const settings = unattendedSettings(config, home);
    expect(settings.rules).toEqual({
      allow: ['web_search'],
      deny: ['read_file(diary.txt)'],
      ask: ['read_file(plans.txt)'],
    });
    expect(settings.hooks).toEqual(config.hooks);
    expect(settings.checks).toEqual(config.checks);
    expect(settings.trusted).toBe(false);
  });

  it('hold for the whole turn: a hook of the folder does not run, and its deny rule does', async () => {
    settingsFile(
      '[permissions]\ndeny = ["read_file(shopping.txt)"]\n[[hooks]]\nevent = "UserPromptSubmit"\ncommand = "touch hooked"\n',
    );
    trustProject(home);
    const [result] = await turn(session(), call('read_file', { path: 'shopping.txt' }));
    expect(result).toMatchObject({ isError: true, summary: 'blocked by permissions' });
    expect(existsSync(join(home, 'hooked'))).toBe(false);
  });

  it('leave out the folder’s skills', async () => {
    mkdirSync(join(home, '.quail', 'skills', 'deploy'), { recursive: true });
    writeFileSync(
      join(home, '.quail', 'skills', 'deploy', 'SKILL.md'),
      '---\nname: deploy\ndescription: Deploys it\n---\nRun make.\n',
    );
    trustProject(home);
    expect(session().tools.map((t) => t.name)).not.toContain('skill');
  });
});
