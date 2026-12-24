import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import type { Frame as ReplayFrame } from '../src/interaction/blocks';
import { replay } from '../src/interaction/reduce';
import { FakeOllama } from './fake-ollama';

/*
 * A project whose .quail/settings.toml can't be read, over the hub: its deny and ask rules are off, and the page and
 * the desktop app have only the conversation to say so in. test/project-trust.test.ts covers the settings themselves.
 */

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;
type ModelRequest = { messages: { role: string; content: string }[]; tools?: unknown };

const RULES = '[permissions]\ndeny = ["read_file(a.txt)"]\n';
const BROKEN = `${RULES}mode = fake-value\n`;
const RULES_OFF =
  /^quail can't read .*settings\.toml, so this project's deny and ask rules don't apply .*\(line 3, `mode = …`\)/;

const fake = new FakeOllama();
let root = '';
let hub: SessionHub;
let nextId = 0;

beforeAll(() => fake.start());
afterAll(() => fake.close());

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

function newHub(eventBuffer?: number) {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models,
    memory: { capture: 'off', remote: '' },
  };
  config.local = { ...config.local, start: false };
  return new SessionHub({ config, roots: [root], ...(eventBuffer ? { eventBuffer } : {}) });
}

beforeEach(async () => {
  await fake.idle();
  fake.reset();
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-hubset-config-'));
  const data = temp('quail-hubset-data-');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  root = temp('quail-hubset-root-');
  hub = newHub();
});
afterEach(() => hub.closeAll());

function client() {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
  async function result(method: string, params: Record<string, unknown>) {
    const requestId = `r${++nextId}`;
    await conn.handle({ kind: 'request', requestId, method, params } as RequestFrame);
    const reply = frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === requestId);
    if (!reply?.ok) throw new Error(`${method}: ${reply ? reply.error.message : 'no reply'}`);
    return reply.result as Record<string, unknown>;
  }
  /** The notices in the transcript a page draws from the frames it has: a reset takes the earlier ones away. */
  const notices = () => {
    const drawn = events().map((f) => ({
      seq: f.seq,
      ...(f.event ? { event: f.event } : { controller: f.controller }),
    }));
    return replay(drawn as ReplayFrame[]).blocks.flatMap((b) => (b.kind === 'notice' ? [b.text] : []));
  };
  /** Sends a message and waits until its turn has ended. */
  async function ask(sessionId: string, text: string) {
    const ended = () => events().filter((f) => f.controller?.kind === 'turn.ended').length;
    const before = ended();
    await result('turn.submit', { sessionId, text });
    await vi.waitFor(() => expect(ended()).toBe(before + 1), { timeout: 15_000 });
  }
  return { events, result, notices, ask };
}

function project(settings: string) {
  const dir = join(root, `p${++nextId}`);
  mkdirSync(join(dir, '.quail'), { recursive: true });
  writeFileSync(join(dir, 'a.txt'), 'alpha\n');
  const write = (text: string) => writeFileSync(join(dir, '.quail', 'settings.toml'), text);
  write(settings);
  return { dir, write };
}

const readsFile = { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] };
const sent = (n: number) => fake.requests[n] as unknown as ModelRequest;

describe('a project settings file quail can’t read, in a page', () => {
  it('is said as the conversation opens, as a warning, and never to the model', async () => {
    const { dir } = project(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    expect(a.notices()).toEqual([expect.stringMatching(RULES_OFF)]);
    expect(a.notices()[0]).not.toMatch(/\/trust|fake-value/);
    expect(a.events().find((f) => f.event?.type === 'notice')?.event).not.toHaveProperty('tone');

    fake.script = [{ content: 'Hello.' }];
    await a.ask(sessionId, 'hi');
    expect(a.notices()).toHaveLength(1);
    expect(JSON.stringify(sent(0))).not.toMatch(/can't read|deny and ask rules/);
  });

  it('is not said when the file is fine', async () => {
    const a = client();
    await a.result('session.open', { cwd: project(RULES).dir, mode: 'code' });
    expect(a.notices()).toEqual([]);
  });

  it('is said again once /clear has emptied the transcript, and to a page that has to start over', async () => {
    await hub.closeAll();
    hub = newHub(2);
    const { dir } = project(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    await a.result('command.invoke', { sessionId, line: '/clear' });
    expect(a.notices()).toEqual([expect.stringMatching(RULES_OFF)]);

    fake.script = [{ content: 'Hello.' }];
    await a.ask(sessionId, 'hi');
    const late = client();
    expect((await late.result('session.attach', { sessionId, afterSeq: 0 })).reset).toBe(true);
    expect(late.notices()).toEqual([expect.stringMatching(RULES_OFF)]);
  });

  it('is said when a saved conversation is opened again', async () => {
    const { dir, write } = project(RULES);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    fake.script = [{ content: 'Hello.' }];
    await a.ask(sessionId, 'hi');
    await hub.closeAll(); // as a restart does
    hub = newHub();
    write(BROKEN);
    const b = client();
    await b.result('session.attach', { sessionId, afterSeq: 0 });
    expect(b.notices().filter((text) => RULES_OFF.test(text))).toHaveLength(1);
  });

  it('is said when a switch of mode finds the file newly broken, and not repeated by the next switch', async () => {
    const { dir, write } = project(RULES);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    const offs = () => a.notices().filter((text) => RULES_OFF.test(text));
    write(BROKEN);
    await a.result('command.invoke', { sessionId, line: '/work' });
    expect(offs()).toHaveLength(1);
    await a.result('command.invoke', { sessionId, line: '/code' });
    expect(offs()).toHaveLength(1);
  });

  it('is over with the next message after the fix: the rules apply, and the prefix stays as it was', async () => {
    const { dir, write } = project(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    fake.script = [readsFile, { content: 'It says alpha.' }];
    await a.ask(sessionId, 'read a.txt');
    expect(sent(1).messages.at(-1)?.content).toContain('alpha');

    write(RULES);
    fake.script = [readsFile, { content: 'I may not read it.' }];
    await a.ask(sessionId, 'read it again');
    expect(sent(3).messages.at(-1)?.content).not.toContain('alpha');
    expect(a.notices()).toEqual([expect.stringMatching(RULES_OFF), expect.stringContaining('rules apply now')]);
    expect(sent(3).messages[0]).toEqual(sent(0).messages[0]);
    expect(sent(3).tools).toEqual(sent(0).tools);
  });

  it('is said again, with the new line, when the fix has a mistake of its own', async () => {
    const { dir, write } = project(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    write(`${RULES}\nmode = "x\n`);
    fake.script = [{ content: 'Hello.' }];
    await a.ask(sessionId, 'hi');
    expect(a.notices()).toHaveLength(2);
    expect(a.notices()[1]).toMatch(/don't apply .*line 4/);
  });
});
