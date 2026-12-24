import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { createSession } from '../src/modes';
import { commandsDir, skillsDir } from '../src/paths';
import { serverAddress, startServer } from '../src/serve';
import { App } from '../src/ui/app';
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

describe('a search for a command or a skill is planned from the line that was typed', () => {
  it('in the terminal', async () => {
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
    Object.assign(stdout, { columns: 100, rows: 40 });
    let screen = '';
    watchWrites(stdout, (chunk) => {
      screen = chunk.replace(/\x1b\[[0-9;]*m/g, '');
    });
    const shows = (text: string) => vi.waitFor(() => expect(screen).toContain(text), { timeout: 10_000 });
    for (const line of LINES) {
      const session = createSession({ config: config(), mode: 'chat', cwd: tempDir('command-search'), model: 'small' });
      const app = render(createElement(App, { session, version: 'test', showBanner: false }), {
        stdin,
        stdout,
        debug: true,
        patchConsole: false,
        exitOnCtrlC: false,
      });
      try {
        await vi.waitFor(() => expect(screen).not.toBe(''));
        stdin.push(line);
        await shows(line);
        stdin.push('\r');
        await shows('the answer');
      } finally {
        app.unmount();
        screen = '';
      }
    }
    expect(planned()).toEqual(PLANNED);
    expect(fake.requests.some((r) => JSON.stringify(r.messages).includes('build-key-7'))).toBe(true);
  }, 30_000);

  it('from a page', async () => {
    const root = realpathSync(tempDir('command-search-root'));
    const hub = new SessionHub({ config: config(), roots: [root] });
    try {
      for (const [i, line] of LINES.entries()) {
        const frames: Frame[] = [];
        const page = hub.attach({ send: (f) => frames.push(f) });
        const ask = async (requestId: string, method: string, params: object) => {
          await page.handle({ kind: 'request', requestId, method, params } as Extract<Frame, { kind: 'request' }>);
          const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
          return (reply as { result?: { sessionId?: string } } | undefined)?.result;
        };
        const sessionId = (await ask(`open${i}`, 'session.open', { cwd: root, mode: 'chat' }))?.sessionId;
        await ask(`run${i}`, 'command.invoke', { sessionId, line });
        const ended = () => frames.some((f) => f.kind === 'event' && f.controller?.kind === 'turn.ended');
        await vi.waitFor(() => expect(ended()).toBe(true), { timeout: 10_000 });
      }
    } finally {
      await hub.closeAll();
    }
    expect(planned()).toEqual(PLANNED);
  }, 30_000);
});

it('a search for an API client’s message is planned from that message', async () => {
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
  } finally {
    server.close();
  }
  expect(planned()).toEqual(['Latest message: any news about quails?']);
}, 30_000);
