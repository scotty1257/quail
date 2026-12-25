import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredMessage } from '../src/agent/request';
import { typedWords } from '../src/attachments';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { createSession } from '../src/modes';
import { commandsDir, skillsDir } from '../src/paths';
import { serverAddress, startServer } from '../src/serve';
import * as store from '../src/store/db';
import { App } from '../src/ui/app';
import { loadHistory } from '../src/ui/history';
import { FakeOllama, type FakeRequest } from './fake-ollama';
import { tempDir, watchWrites } from './helpers';

/**
 * With `grounding = "always"` a search is planned before each answer, and its query leaves the machine. The planner
 * was shown all of a custom command or a skill, with the output of the commands in it; it gets the line that was
 * typed (#515). The planner here never asks for a search.
 */
const fake = new FakeOllama();
const isPlanner = (r: FakeRequest) =>
  !!(r.format as { properties?: { query?: unknown } } | undefined)?.properties?.query;
const planned = () => fake.requests.filter(isPlanner).map((r) => r.messages.at(-1)?.content);

beforeAll(() => fake.start());
afterAll(async () => {
  await fake.close();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  vi.stubEnv('QUAIL_DATA_DIR', tempDir('command-search-data'));
  vi.stubEnv('QUAIL_CONFIG_DIR', tempDir('command-search-config'));
  mkdirSync(commandsDir(), { recursive: true });
  writeFileSync(join(commandsDir(), 'news.md'), 'Tell me the news about $ARGUMENTS.\n!`echo build-key-7`\n');
  mkdirSync(join(skillsDir(), 'digest'), { recursive: true });
  const skill = '---\nname: digest\ndescription: A digest\n---\nWrite the digest for the Heron team.\n';
  writeFileSync(join(skillsDir(), 'digest', 'SKILL.md'), skill);
  fake.reset();
  fake.responder = (r) => ({ content: isPlanner(r) ? '{"search":false,"query":""}' : 'the answer' });
});

const config = (): Config => ({
  ...structuredClone(DEFAULTS),
  host: fake.host,
  grounding: 'always',
  checkpoints: false,
  web: { ...DEFAULTS.web, provider: 'duckduckgo' },
  models: Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'],
  memory: { ...DEFAULTS.memory, capture: 'off' },
});

const LINES = ['/news quails', '/digest today'];
const PLANNED = LINES.map((line) => `Latest message: ${line}`);

/** The terminal app on a chat of its own, driven by keys. */
function terminal() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  Object.assign(stdout, { columns: 100, rows: 40 });
  let screen = '';
  watchWrites(stdout, (chunk) => {
    screen = chunk.replace(/\x1b\[[0-9;]*m/g, '');
  });
  const session = createSession({ config: config(), mode: 'chat', cwd: tempDir('command-search'), model: 'small' });
  const app = render(createElement(App, { session, version: 'test', showBanner: false }), {
    stdin,
    stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const shows = (text: string) => vi.waitFor(() => expect(screen).toContain(text), { timeout: 10_000 });
  return {
    shows,
    /** Types a line, waits until the prompt box has it, and presses Enter. */
    async type(line: string) {
      await vi.waitFor(() => expect(screen).not.toBe(''));
      stdin.push(line);
      await shows(line.trim());
      stdin.push('\r');
    },
    /** Waits until the model has answered `turns` messages and the prompt takes the next one. */
    async idle(turns: number) {
      const answered = () => fake.requests.filter((r) => !isPlanner(r)).length;
      await vi.waitFor(() => expect(answered()).toBe(turns), { timeout: 10_000 });
      // The banner says how to interrupt too, so only what is under the answer counts.
      const under = () => screen.split('the answer').slice(1).at(-1);
      await vi.waitFor(() => expect(under()).not.toMatch(/esc to interrupt/i), { timeout: 10_000 });
    },
    /** Takes the newest line of the history into the prompt box and sends it. */
    async sendNewestAgain() {
      stdin.push('\x1b[A');
      await new Promise((r) => setTimeout(r, 100));
      stdin.push('\r');
    },
    shown: () => screen,
    close: () => app.unmount(),
  };
}

/** A page connected to the hub. */
function client(hub: SessionHub) {
  const frames: Frame[] = [];
  const page = hub.attach({ send: (f) => frames.push(f) });
  let asked = 0;
  return {
    async ask(method: string, params: object) {
      const requestId = `r${++asked}`;
      await page.handle({ kind: 'request', requestId, method, params } as Extract<Frame, { kind: 'request' }>);
      const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
      return (reply as { result?: { sessionId?: string } } | undefined)?.result;
    },
    async ended(turns: number) {
      const ended = () => frames.filter((f) => f.kind === 'event' && f.controller?.kind === 'turn.ended').length;
      await vi.waitFor(() => expect(ended()).toBe(turns), { timeout: 10_000 });
    },
  };
}

describe('a search for a command or a skill is planned from the line that was typed', () => {
  it('in the terminal', async () => {
    for (const [i, line] of LINES.entries()) {
      const t = terminal();
      try {
        await t.type(line);
        await t.idle(i + 1);
      } finally {
        t.close();
      }
    }
    expect(planned()).toEqual(PLANNED);
    expect(fake.requests.some((r) => JSON.stringify(r.messages).includes('build-key-7'))).toBe(true);
  }, 30_000);

  it('from a page', async () => {
    const root = realpathSync(tempDir('command-search-root'));
    const hub = new SessionHub({ config: config(), roots: [root] });
    try {
      for (const line of LINES) {
        const page = client(hub);
        const sessionId = (await page.ask('session.open', { cwd: root, mode: 'chat' }))?.sessionId;
        await page.ask('command.invoke', { sessionId, line });
        await page.ended(1);
      }
    } finally {
      await hub.closeAll();
    }
    expect(planned()).toEqual(PLANNED);
  }, 30_000);
});

/** What the planner is shown for /news, sent again and then edited, and for the message after that. */
const AGAIN = [
  'Latest message: /news quails',
  'Latest message: /news quails',
  'Latest message: /news quails\nand cranes',
  'Conversation so far:\nuser: /news quails\nand cranes\n\nLatest message: thanks',
];
const EXPANDED = 'Tell me the news about quails.\nbuild-key-7';

const LINE_KEPT = { title: '/news quails', typedLine: '/news quails', label: undefined };

/** What the newest conversation keeps of its first message. The line typed for a command is there once. */
function firstKept() {
  const { id } = store.listSessions(undefined, 1)[0];
  const saved = store.loadSessionById(id);
  const first = saved?.messages.find((m): m is StoredMessage => m.role === 'user');
  return { title: saved?.title, typedLine: first?.typedLine, label: first?.label };
}

describe('a search for a command that is sent again or edited is planned from the typed line too', () => {
  it('in the terminal', async () => {
    const t = terminal();
    try {
      await t.type('/news quails');
      await vi.waitFor(() => expect(planned()).toHaveLength(1), { timeout: 10_000 });
      await t.idle(1);
      await t.type('/retry');
      await t.idle(2);
      expect(firstKept()).toEqual(LINE_KEPT);
      await t.type('/edit');
      await t.shows('Editing message 1');
      await t.type(' and cranes');
      await t.idle(3);
      await t.type('thanks');
      await t.idle(4);
    } finally {
      t.close();
    }
    expect(planned()).toEqual(AGAIN);
  }, 60_000);

  it('from a page', async () => {
    const root = realpathSync(tempDir('command-search-again'));
    const hub = new SessionHub({ config: config(), roots: [root] });
    try {
      const page = client(hub);
      const sessionId = (await page.ask('session.open', { cwd: root, mode: 'chat' }))?.sessionId;
      await page.ask('command.invoke', { sessionId, line: '/news quails' });
      await page.ended(1);
      expect(firstKept()).toEqual(LINE_KEPT);
      await page.ask('session.revise', { sessionId, action: 'retry' });
      await page.ended(2);
      expect(firstKept()).toEqual(LINE_KEPT);
      await page.ask('session.revise', { sessionId, action: 'edit', turn: 1, text: `${EXPANDED} and cranes` });
      await page.ended(3);
      await page.ask('turn.submit', { sessionId, text: 'thanks' });
      await page.ended(4);
    } finally {
      await hub.closeAll();
    }
    expect(planned()).toEqual(AGAIN);
  }, 60_000);
});

it('an edited command’s output is not offered by ↑, where Enter would send it as typed', async () => {
  const t = terminal();
  try {
    await t.type('/news quails');
    await t.idle(1);
    await t.type('/edit');
    await t.shows('Editing message 1');
    await t.type(' and cranes');
    await t.idle(2);
    await t.sendNewestAgain();
    // Before /edit there is nothing newer to offer, so its box opens again; the edit itself would be planned from.
    await vi.waitFor(() => expect(planned().length > 2 || t.shown().includes('Editing message 1')).toBe(true), {
      timeout: 10_000,
    });
  } finally {
    t.close();
  }
  expect(planned().join('\n')).not.toContain('build-key-7');
  expect(loadHistory()).toEqual(['/news quails', '/edit']);
}, 30_000);

it('a search for an API client’s message is planned from that message, which memory does not take for yours', async () => {
  const root = realpathSync(tempDir('command-search-api'));
  const server = await startServer(config(), { port: 0, token: 'test-token', root });
  const post = (path: string, body: object) =>
    fetch(`${serverAddress(server)}${path}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  try {
    const { id } = await (await post('/sessions', { mode: 'chat', cwd: root })).json();
    await (await post(`/sessions/${id}/messages`, { input: 'any news about quails?' })).text();
    // The conversation can go on in the terminal, where memory reads what was typed in it.
    const sent = store.loadSessionById(id)?.messages.find((m) => m.role === 'user');
    expect(sent?.content).toContain('any news about quails?');
    expect(typedWords(sent as StoredMessage)).toBe('');
  } finally {
    server.close();
  }
  expect(planned()).toEqual(['Latest message: any news about quails?']);
}, 30_000);
