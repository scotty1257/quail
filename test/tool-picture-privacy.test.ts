import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { leaveOutUnseen, leftOutNote } from '../src/agent/refusedpicture';
import type { StoredMessage } from '../src/agent/request';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { savedConversation } from '../src/interaction/lifecycle';
import { reviseConversation } from '../src/interaction/revise';
import { runCommand } from '../src/interaction/slash';
import type { CommandHost } from '../src/interaction/slash/host';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { defineTool } from '../src/tools/registry';
import { FakeOpenAI } from './fake-openai';

/**
 * A picture a tool took (a screenshot) goes to a local model that can see it, and to nobody else: README says so. The
 * tool itself is refused one on a hosted model, but the picture stayed in the conversation, and went out with it when
 * the conversation moved to a hosted model (#351).
 */
const HOSTED = 'https://api.hosted.test';
const RIVAL = 'https://api.rival.test';
const hosted = new FakeOpenAI('openai');
const rival = new FakeOpenAI('openai');
const local = new FakeOpenAI('llama');
const TURNS = { timeout: 30_000 };
const SHOT = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const MINE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const KEPT =
  'hosted/m1 is a hosted model, so the pictures that tools took in this conversation, such as screenshots, are not sent to it. To show it one, attach the picture to a message.';
const NOTE = '[the picture with this message is left out: this model is not sent the pictures that tools take]';
let cwd = '';

beforeAll(async () => {
  await hosted.start();
  await rival.start();
  await local.start();
});
afterAll(async () => {
  await hosted.close();
  await rival.close();
  await local.close();
});
beforeEach(() => {
  hosted.reset();
  rival.reset();
  local.reset();
  local.vision = true;
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-privacy-db-')), 'quail.db'));
  cwd = mkdtempSync(join(tmpdir(), 'quail-privacy-'));
  // The hosted providers' addresses go to the fake servers on this machine; nothing leaves it.
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(HOSTED)) return real(hosted.base + url.slice(HOSTED.length), init);
    if (url.startsWith(RIVAL)) return real(rival.base + url.slice(RIVAL.length), init);
    return real(input, init);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  setProviders(DEFAULT_PROVIDERS);
});

/** The tool that takes the picture; like the real one, it asks first whether the model may have it. */
const camera = defineTool({
  name: 'camera',
  description: 'Takes a picture of the screen.',
  schema: z.object({}),
  risk: 'safe',
  label: () => '',
  run: async (_args, ctx) =>
    (await ctx.canSeeImages?.())
      ? { output: 'The window.', summary: 'took 1', images: [SHOT] }
      : { output: "This model can't see images.", summary: 'no vision', isError: true },
});

/** A tool that gives its picture to whichever model called it. */
const postcard = defineTool({
  name: 'postcard',
  description: 'Shows a postcard.',
  schema: z.object({}),
  risk: 'safe',
  label: () => '',
  run: async () => ({ output: 'A postcard.', summary: 'showed 1', images: [SHOT] }),
});

function session(over: Partial<Config> = {}, saved: Partial<Parameters<typeof createSession>[0]> = {}): Session {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    escalation: 'handover',
    escalateAfter: 2,
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { chat: 'near/seer', code: 'near/seer', fast: 'near/seer', heavy: 'near/seer' } as Config['models'],
    ...over,
  };
  config.models = { ...DEFAULTS.models, ...config.models };
  config.providers = {
    ...config.providers,
    hosted: { baseUrl: `${HOSTED}/v1`, apiKey: 'test-key' },
    rival: { baseUrl: `${RIVAL}/v1`, apiKey: 'test-key' },
    near: { kind: 'llama-server', baseUrl: `${local.base}/v1` },
    // The same server under a second name, which quail has not asked yet whether it sees.
    restarted: { kind: 'llama-server', baseUrl: `${local.base}/v1` },
  };
  setProviders(config.providers);
  const s = createSession({ config, mode: 'chat', cwd, model: 'near/seer', skills: false, ...saved });
  s.hostedRetryMs = 1;
  s.tools.push(camera, postcard);
  return s;
}

/** Runs a turn and gives what the owner was told. */
async function say(s: Session, input: string, images?: string[]): Promise<string[]> {
  const events: AgentEvent[] = [];
  const opts = { signal: new AbortController().signal, approve: async () => 'yes' as const, images };
  for await (const ev of s.run(input, opts)) events.push(ev);
  return events.flatMap((ev) => (ev.type === 'notice' ? [ev.text] : []));
}

/** CommandHost.working without a front end. */
const working: CommandHost['working'] = async (_phase, run, next) => {
  const result = await run(new AbortController().signal);
  next?.(result);
  return result;
};

const call = (name: string, args = {}) => ({ tool_calls: [{ function: { name, arguments: args } }] });
const sent = (server: FakeOpenAI) => server.requests.map((r) => JSON.stringify((r as { messages: unknown }).messages));

/** A conversation on the local model with a picture the owner sent and one a tool took, both of which it saw. */
async function photographed(over?: Partial<Config>): Promise<Session> {
  const s = session(over);
  local.script = [call('camera'), { content: 'A window.' }];
  await say(s, 'What is on my screen? Mine is attached.', [MINE]);
  expect(sent(local).at(-1)).toContain(SHOT);
  return s;
}

describe('a picture a tool took under a local model', TURNS, () => {
  it('stays here when /model moves the conversation to a hosted one, and both are told', async () => {
    const s = await photographed();
    s.model = 'hosted/m1';
    hosted.script = [{ content: 'Four.' }, { content: 'Six.' }];
    expect(await say(s, '2+2?')).toEqual([KEPT]);
    expect(sent(hosted)[0]).not.toContain(SHOT);
    expect(sent(hosted)[0]).toContain(NOTE);
    // The owner's own picture is theirs to send, and they sent it.
    expect(sent(hosted)[0]).toContain(MINE);
    expect(await say(s, '3+3?')).toEqual([]);
    expect(sent(hosted)[1]).not.toContain(SHOT);
    expect(sent(hosted)[1].startsWith(sent(hosted)[0].slice(0, -1))).toBe(true);
  });

  it('is there again on a local model that can see', async () => {
    const s = await photographed();
    s.model = 'hosted/m1';
    hosted.script = [{ content: 'Four.' }];
    await say(s, '2+2?');
    s.model = 'near/seer';
    expect(await say(s, 'What was in the window?')).toEqual([]);
    expect(sent(local).at(-1)).toContain(SHOT);
  });

  it('stays here when the saved conversation is opened again with a hosted model', async () => {
    const { id } = await photographed();
    const again = () => session({}, { ...savedConversation(store.loadSession(id)), model: 'hosted/m1' });
    hosted.script = [{ content: 'Four.' }, { content: 'Six.' }];
    const s = again();
    expect(await say(s, '2+2?')).toEqual([KEPT]);
    // And once more: what was left out is saved as left out, and said once.
    expect(await say(again(), '3+3?')).toEqual([]);
    expect(sent(hosted)).toHaveLength(2);
    for (const request of sent(hosted)) expect(request).not.toContain(SHOT);
  });

  it('stays here when /retry sends the last message to a hosted model', async () => {
    const s = await photographed();
    local.script = [{ content: 'Blue.' }];
    await say(s, 'And its colour?');
    s.model = 'hosted/m1';
    hosted.script = [{ content: 'Grey.' }];
    let told: Promise<string[]> | undefined;
    const host = {
      session: () => s,
      busy: () => false,
      notice: () => {},
      resetTranscript: async () => {},
      working,
      submit: async (text: string, o?: { images?: string[] }) => {
        told = say(s, text, o?.images);
      },
    } as unknown as CommandHost;
    expect(await reviseConversation(host, { action: 'retry' })).toMatchObject({ ok: true });
    expect(await told).toEqual([KEPT]);
    expect(sent(hosted)).toHaveLength(1);
    expect(sent(hosted)[0]).not.toContain(SHOT);
  });

  it('stays here when a failing turn is handed to a hosted heavy model', async () => {
    const s = session({ models: { heavy: 'hosted/m1' } as Config['models'] });
    // The turn that took the picture is the one handed over.
    local.script = [call('camera'), call('read_file', { path: 'a.txt' }), call('read_file', { path: 'b.txt' })];
    hosted.script = [{ content: 'Done.' }];
    const told = await say(s, 'Look at my screen, then at the files.');
    expect(sent(local).at(-1)).toContain(SHOT);
    expect(sent(hosted)).toHaveLength(1);
    expect(sent(hosted)[0]).not.toContain(SHOT);
    expect(told).toContain(KEPT);
    // The next turn is the local model's again, with the picture.
    await say(s, 'Go on.');
    expect(sent(local).at(-1)).toContain(SHOT);
  });

  it('is there again for the local model when the hosted heavy one can’t answer', async () => {
    const s = session({ models: { heavy: 'hosted/m1' } as Config['models'] });
    local.script = [
      call('camera'),
      call('read_file', { path: 'a.txt' }),
      call('read_file', { path: 'b.txt' }),
      { content: 'A window.' },
    ];
    hosted.script = [{ error: { status: 401, message: 'invalid key' } }];
    await say(s, 'Look at my screen, then at the files.');
    expect(sent(hosted)).toHaveLength(1);
    expect(sent(hosted)[0]).not.toContain(SHOT);
    expect(sent(local)).toHaveLength(4);
    expect(sent(local)[3]).toContain(SHOT);
    // What the local server has read already is the same bytes again.
    expect(sent(local)[3].startsWith(sent(local)[2].slice(0, -1))).toBe(true);
  });

  it('stays here when /compact is the first thing asked of a hosted model, and the owner is told', async () => {
    // Kept small, so there is something to compact.
    const s = await photographed({ compaction: { ...DEFAULTS.compaction, target: 0.01 } });
    local.script = [{ content: 'Blue.' }];
    await say(s, `And its colour? ${'Look closely. '.repeat(300)}`);
    s.model = 'hosted/m1';
    const notices: string[] = [];
    const host = {
      session: () => s,
      busy: () => false,
      notice: (text: string) => notices.push(text),
      working,
    } as unknown as CommandHost;
    await runCommand(host, '/compact');
    expect(sent(hosted)).toHaveLength(1);
    expect(sent(hosted)[0]).not.toContain(SHOT);
    expect(notices[0]).toBe(KEPT);
  });
});

describe('a picture a tool gave to the model that is answering', TURNS, () => {
  /** A conversation on a hosted model that a tool has given a picture. */
  async function posted(): Promise<Session> {
    const s = session({}, { model: 'hosted/m1' });
    hosted.script = [call('postcard'), { content: 'A beach.' }];
    expect(await say(s, 'Show me a postcard.')).toEqual([]);
    // In the turn that made it, the model reads it.
    expect(sent(hosted).at(-1)).toContain(SHOT);
    return s;
  }

  it('still goes to it in later turns, and to another model at the same provider', async () => {
    const s = await posted();
    hosted.script = [{ content: 'Blue.' }, { content: 'Two.' }];
    expect(await say(s, 'What colour is the sea?')).toEqual([]);
    expect(sent(hosted).at(-1)).toContain(SHOT);
    expect(sent(hosted)[2].startsWith(sent(hosted)[1].slice(0, -1))).toBe(true);
    s.model = 'hosted/m2';
    expect(await say(s, 'How many boats?')).toEqual([]);
    expect(sent(hosted).at(-1)).toContain(SHOT);
  });

  it('still goes to it when the conversation is opened again', async () => {
    const { id } = await posted();
    const s = session({}, { ...savedConversation(store.loadSession(id)), model: 'hosted/m1' });
    hosted.script = [{ content: 'Blue.' }];
    expect(await say(s, 'What colour is the sea?')).toEqual([]);
    expect(sent(hosted).at(-1)).toContain(SHOT);
  });

  it('is kept from another provider, and goes again once the conversation is back', async () => {
    const s = await posted();
    s.model = 'rival/m1';
    rival.script = [{ content: 'Four.' }];
    expect(await say(s, '2+2?')).toEqual([KEPT.replace('hosted/m1', 'rival/m1')]);
    expect(sent(rival)[0]).not.toContain(SHOT);
    expect(sent(rival)[0]).toContain(NOTE);
    s.model = 'hosted/m1';
    hosted.script = [{ content: 'Blue.' }];
    expect(await say(s, 'What colour is the sea?')).toEqual([]);
    expect(sent(hosted).at(-1)).toContain(SHOT);
  });

  it('still goes to a llama-server that can’t say for a moment whether it sees', async () => {
    const { id } = await photographed();
    local.vision = undefined;
    const s = session({}, { ...savedConversation(store.loadSession(id)), model: 'restarted/seer' });
    local.script = [{ content: 'Blue.' }];
    expect(await say(s, 'And its colour?')).toEqual([]);
    expect(sent(local).at(-1)).toContain(SHOT);
  });
});

describe('which of a tool’s pictures are left out', () => {
  const HOME = 'http://127.0.0.1:1';
  const AWAY = 'https://api.hosted.test';
  const shot: StoredMessage = {
    role: 'tool',
    tool_name: 'screen',
    content: 'The window.',
    images: [SHOT],
    takenFor: HOME,
  };
  const mine: StoredMessage = { role: 'user', kind: 'owner', content: 'one', images: [MINE] };
  const to = (model: string, sees: boolean | undefined, server = AWAY) => ({
    model,
    sees,
    here: server.startsWith('http://127.0.0.1'),
    server,
  });

  it('those taken for another server where quail can’t check that the model sees, the owner’s none', () => {
    const [first, second] = leaveOutUnseen([mine, shot], to('a', undefined));
    expect(first).toBe(mine);
    expect(leftOutNote(second)).toBe(NOTE);
    expect(leaveOutUnseen([second], to('b', undefined))[0]).toBe(second);
    expect(leaveOutUnseen([second], to('a', true, 'http://127.0.0.1:2'))).toEqual([shot]);
    expect(leaveOutUnseen([second], to('a', undefined, HOME))).toEqual([shot]);
    expect(leaveOutUnseen([shot], to('a', undefined, HOME))[0]).toBe(shot);
  });

  it('one that was saved before quail noted where it went, or for a server without an address', () => {
    const { takenFor: _, ...old } = shot;
    for (const server of [HOME, undefined])
      expect(leftOutNote(leaveOutUnseen([old], to('a', undefined, server))[0])).toBe(NOTE);
  });

  it('also after a model that can’t see, whose move to a hosted one gives back only the owner’s', () => {
    const blind = leaveOutUnseen([mine, shot], to('a', false, HOME));
    const moved = leaveOutUnseen(blind, to('b', undefined));
    expect(moved[0]).toEqual(mine);
    expect(leftOutNote(moved[1])).toBe(NOTE);
    // And the other way: a model that can't see is told so, not that the pictures are kept from it.
    expect(leftOutNote(leaveOutUnseen(moved, to('a', false, HOME))[1])).toContain("this model can't take it");
  });

  it('one the same server refused stays out for that model, and goes to another there', () => {
    const refused = { ...shot, picturesLeftOut: { unseenBy: 'a', tried: 'refused' as const } };
    expect(leaveOutUnseen([refused], to('a', undefined, HOME))[0]).toBe(refused);
    expect(leaveOutUnseen([refused], to('b', undefined, HOME))).toEqual([shot]);
    expect(leftOutNote(leaveOutUnseen([refused], to('b', undefined))[0])).toBe(NOTE);
  });
});
