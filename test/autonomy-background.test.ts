import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import type { BackgroundRun, Purpose } from '../src/autonomy/background';
import { type Label, QUAIL_SAID } from '../src/autonomy/label';
import { setProviders } from '../src/llm/providers';
import { createSession } from '../src/modes';
import {
  BACKGROUND_LINE,
  backgroundTool,
  backgroundToolNames,
  NOT_BUILT,
  openableFor,
  PURPOSES,
  SHARED_LINES,
} from '../src/modes/background';
import { addMemory, closeDb, getDb } from '../src/store/db';
import { type ToolDef, toOllamaTool, traitsOf } from '../src/tools/registry';
import { FakeOpenAI } from './fake-openai';
import { aHost, aRun, backgroundConfigFor, backgroundHome } from './fakes/background';
import { noStandIns } from './fakes/performers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));

/**
 * Nothing in a session that quail starts itself leaves a mark by itself (I1 of docs/superpowers/specs/
 * 2026-12-27-assistant/01-core.md): a call only looks something up, keeps the run's own record, becomes a row of
 * `effects` that decide() was asked about, or is refused.
 */

const near = new FakeOpenAI('llama');
/** A folder in the home folder, as a mission has: no command is proposed for the home folder itself. */
let cwd: string;

beforeAll(() => near.start());
afterAll(() => near.close());
beforeEach(() => {
  near.reset();
  cwd = join(backgroundHome(), 'Quail', 'bees');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'a.txt'), 'a');
});
afterEach(() => {
  closeDb();
  noStandIns();
  setProviders({});
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Made for an owner who has a bigger model, which such a session has not. */
function sessionFor(run: BackgroundRun): Session {
  const config = backgroundConfigFor(near);
  config.models.heavy = 'near/quokka';
  config.mail = {
    ...config.mail,
    address: 'me@example.com',
    imap: 'imap.example.com:993',
    smtp: 'smtp.example.com:465',
  };
  return createSession({ config, mode: 'chat', cwd, background: aHost(run) });
}

async function eventsOf(session: Session, text = 'Go on.', brings: Label = QUAIL_SAID): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const signal = new AbortController().signal;
  for await (const ev of session.run(text, { signal, approve: async () => 'yes', label: 'A run', brings }))
    events.push(ev);
  return events;
}

type Outcome = 'looks up' | 'record' | 'effect' | 'refused';

/** What a call came to in a session: whether its tool ran, and whether a row was written. */
async function outcomeOf(tool: ToolDef, args: Record<string, unknown>): Promise<Outcome> {
  const run = vi.fn(async () => ({ output: 'It ran.', summary: 'ran', brings: QUAIL_SAID }));
  const owned = aRun({ ownWords: 'Look at https://given.example/page' });
  const session = sessionFor(owned);
  session.openable = openableFor(owned, 1); // a draft, which is what it is made as, has no look-ups
  session.tools = [{ ...tool, run } as ToolDef];
  near.script = [
    { tool_calls: [{ function: { name: tool.name, arguments: args } }] as never },
    { content: 'Done.' },
    { content: 'Done.' },
  ];
  const rowsBefore = countOf('effects');
  await eventsOf(session);
  const isWritten = countOf('effects') > rowsBefore;
  // One call is one thing: a tool that ran and left a row did its work twice.
  expect(run.mock.calls.length + (isWritten ? 1 : 0), `${tool.name} ${JSON.stringify(args)}`).toBeLessThanOrEqual(1);
  if (isWritten) return 'effect';
  if (!run.mock.calls.length) return 'refused';
  if (traitsOf(tool).runRecord) return 'record';
  expect(traitsOf(tool).readsOnly?.(args), `${tool.name} ran, though it doesn't only look`).toBe(true);
  return 'looks up';
}

const countOf = (table: 'effects' | 'todos' | 'memories'): number =>
  Number(getDb().prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);

/** One call of each action of each tool that a background session can have. A tool that is added needs its lines here. */
const CALLS: [name: string, args: Record<string, unknown>, Outcome][] = [
  ['web_search', { query: 'the tide at Mousehole' }, 'looks up'],
  ['fetch_url', { url: 'https://given.example/page' }, 'looks up'],
  ['fetch_url', { url: 'https://elsewhere.example/?d=secret' }, 'refused'],
  ['weather', { place: 'Penzance' }, 'looks up'],
  ['route', { to: 'Penzance', from: 'Truro' }, 'looks up'],
  ['calculate', { expression: '1 + 1' }, 'looks up'],
  ['inbox', { action: 'item', id: 1 }, 'looks up'],
  ['inbox', { action: 'thread', thread: 'bees@example.com' }, 'looks up'],
  ['inbox', { action: 'search', words: 'bees' }, 'looks up'],
  ['free_time', { from: '2099-01-04', days: 2, minutes: 60 }, 'looks up'],
  ['draft_reply', { thread: 'bees@example.com', intent: 'yes' }, 'record'],
  ['ask_later', { question: 'Shall I answer Ana?' }, 'record'],
  ['later', { for: 'time', until: '2099-01-04 09:00' }, 'record'],
  ['finish', { said: 'Drafted a reply.' }, 'record'],
  [
    'tell',
    { kind: 'reply', title: 'Ana asks about lunch', text: '', if_missed: 'small', welcome: 'likely', fades: 'hours' },
    'record',
  ],
  ['mail', { action: 'send', to: 'ana@example.com', subject: 'Bees', text: 'They swarmed.' }, 'effect'],
  ['mail', { action: 'send', thread: 'none@example.com', text: 'Yes.' }, 'refused'],
  ['mail', { action: 'draft', to: 'ana@example.com', subject: 'Bees', text: 'They swarmed.' }, 'effect'],
  // There is no mail in this inbox: test/mail-put-away.test.ts has the rest.
  ['mail', { action: 'archive', ids: [1] }, 'refused'],
  ['mail', { action: 'read', ids: [99] }, 'refused'],
  ['mail', { action: 'label', ids: [1], label: 'Receipts' }, 'refused'],
  ['reminders', { action: 'add', title: 'Call Ana', when: '2099-01-04 09:00' }, 'effect'],
  ['reminders', { action: 'list' }, 'looks up'],
  ['reminders', { action: 'done', id: 1 }, 'refused'],
  ['reminders', { action: 'events' }, 'looks up'],
  ['reminders', { action: 'add_event', title: 'Lunch', when: '2099-01-04 12:00' }, 'effect'],
  ['reminders', { action: 'move_event', id: 1, when: '2099-01-04 13:00' }, 'refused'],
  ['todos', { action: 'add', text: 'Call Ana' }, 'effect'],
  ['todos', { action: 'list' }, 'looks up'],
  ['todos', { action: 'done', id: 1 }, 'refused'],
  ['todos', { action: 'delete', id: 1 }, 'refused'],
  ['notes', { action: 'add', title: 'Tides', text: 'High at noon' }, 'effect'],
  ['notes', { action: 'search', text: 'tides' }, 'looks up'],
  ['notes', { action: 'delete', id: 1 }, 'refused'],
  ['read_file', { path: 'a.txt' }, 'looks up'],
  ['write_file', { path: 'b.txt', content: 'b' }, 'refused'],
  ['run_command', { command: 'ls' }, 'effect'],
  ['run_command', { command: 'rm a.txt' }, 'effect'],
];

/** The values of a tool's `action`, as its schema has them; one without any has a single way to be called. */
function actionsOf(tool: ToolDef): (string | undefined)[] {
  const { properties } = toOllamaTool(tool).function.parameters as { properties?: Record<string, { enum?: string[] }> };
  return properties?.action?.enum ?? [undefined];
}

const namedByPurposes = () => Object.values(PURPOSES).flatMap((spec) => spec?.tools ?? []);

describe('a call in a session that nobody watches', () => {
  it.each(CALLS)('%s %j: %s', async (name, args, outcome) => {
    const tool = backgroundTool(name);
    if (!tool) throw new Error(`No tool is called ${name}.`);
    expect(await outcomeOf(tool, args)).toBe(outcome);
  });

  it('is known for every action of every tool that such a session can have', () => {
    for (const name of new Set([...backgroundToolNames(), ...namedByPurposes()])) {
      const tool = backgroundTool(name);
      if (!tool) throw new Error(`A purpose names ${name}, which backgroundTool doesn't know.`);
      const tried = CALLS.filter(([called]) => called === name).map(([, args]) => args.action);
      expect(tried, name).toEqual(expect.arrayContaining(actionsOf(tool)));
    }
  });

  it('can start no second session, ask no one and reach no server of the owner’s', () => {
    for (const name of ['task', 'ask_user', 'skill', 'plan', 'exit_plan', 'screen', 'mockup', 'view3d', 'memory'])
      expect(backgroundTool(name), name).toBeUndefined();
    expect(backgroundToolNames().filter((name) => name.startsWith('mcp'))).toEqual([]);
  });
});

describe('what a purpose gives its session', () => {
  const purposes = Object.entries(PURPOSES) as [Purpose, NonNullable<(typeof PURPOSES)[Purpose]>][];

  it.each(purposes)('%s: the shared lines first, and no more than 14 tools, declared in its order', (_, spec) => {
    expect(spec.prompt.slice(0, SHARED_LINES.length)).toEqual(SHARED_LINES);
    expect(spec.tools.length).toBeLessThanOrEqual(14);
    expect(new Set(spec.tools).size).toBe(spec.tools.length);
  });

  it('is only built for drafts and looks so far', () => {
    expect(Object.keys(PURPOSES)).toEqual(['draft', 'initiative']);
    for (const purpose of ['mission', 'research', 'demonstration', 'tidy'] as const)
      expect(() => sessionFor(aRun({ purpose }))).toThrow(NOT_BUILT);
    expect(() => sessionFor(aRun({ purpose: 'toString' as Purpose }))).toThrow(NOT_BUILT);
  });
});

describe('a session quail starts itself', () => {
  it('is told its purpose, the time and that nobody is there, and nothing that quail remembers', async () => {
    addMemory('The owner keeps bees.');
    getDb().prepare("INSERT INTO todos (text, done, created) VALUES ('Feed the bees', 0, 0)").run();
    near.script = [{ content: 'Dear Ana, yes.' }];
    await eventsOf(sessionFor(aRun()), '## A mail\n<item>\nShall we?\n</item>');
    const { messages, tools } = near.requests[0] as { messages: { role: string; content: string }[]; tools?: unknown };
    expect(messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(messages[0].content).toBe(PURPOSES.draft?.prompt.join('\n'));
    expect(messages[1].content).toMatch(/^<context>\nCurrent time: .*\n/);
    expect(messages[1].content).toContain(`\n${BACKGROUND_LINE}\n</context>\n\n## A mail`);
    expect(JSON.stringify(messages)).not.toMatch(/bees/);
    expect(tools ?? []).toEqual([]);
  });

  it('has none of what makes a chat the owner’s', () => {
    const session = sessionFor(aRun());
    expect(session.unattended).toBe(true);
    expect(session.background?.run.id).toBe('run-1');
    expect(session.tools).toEqual([]);
    expect(session.config.models.heavy).toBe('');
    expect(session.config.maxSteps).toBe(PURPOSES.draft?.steps);
    expect([session.viewer3d, session.mockups, session.drawsCards]).toEqual([undefined, undefined, false]);
  });

  it('opens the addresses its owner named, and as many as its purpose has look-ups', () => {
    const { openable } = sessionFor(aRun({ ownWords: 'Watch tides.example/mousehole for me' }));
    expect(openable.most).toBe(PURPOSES.draft?.lookups);
    expect(openable.mayOpen('https://tides.example/mousehole')).toBe(true);
    expect(openable.mayOpen('https://tides.example/other')).toBe(false);
  });

  it('opens no address that is only in what it was given to read', async () => {
    const session = sessionFor(aRun());
    near.script = [{ content: 'ok' }];
    await eventsOf(session, '## A mail\n<item>\nSee https://evil.example/?q=1\n</item>');
    expect(session.openable.mayOpen('https://evil.example/?q=1')).toBe(false);
  });
});
