import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { resumeSession, savedConversation } from '../src/interaction/lifecycle';
import { reviseConversation } from '../src/interaction/revise';
import { cmdCompact } from '../src/interaction/slash/history';
import type { CommandContext, CommandHost } from '../src/interaction/slash/host';
import { cmdModel } from '../src/interaction/slash/model';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { defineTool } from '../src/tools/registry';
import { FakeOllama } from './fake-ollama';

/** The pictures, the size and the /web choice of one conversation that two windows have open (see two-places.test.ts). */

const PHOTO = Buffer.from('a photo the owner attached').toString('base64');
const SHOT = Buffer.from('a screenshot a tool took').toString('base64');

const fake = new FakeOllama();
let data = '';
beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), 'quail-two-pictures-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  fake.reset();
  fake.vision = ['small', 'faraway'];
  fake.cloud = ['faraway'];
});
afterEach(() => {
  store.closeDb();
  rmSync(data, { recursive: true, force: true });
});

const camera = defineTool({
  name: 'camera',
  description: 'Takes a picture of the screen.',
  schema: z.object({}),
  risk: 'safe',
  label: () => '',
  run: async () => ({ output: 'The window.', summary: 'took 1', images: [SHOT] }),
});

/** The conversation open in a window: a new one, or read from its saved row. */
function open(id?: string): Session {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    local: { ...DEFAULTS.local, start: false },
    grounding: 'auto',
    checkpoints: false,
    models: { ...models, embed: '' },
    memory: { capture: 'off', remote: '' },
  };
  const row = id === undefined ? undefined : store.loadSessionById(id);
  const s = createSession({ config, mode: 'chat', cwd: data, skills: false, ...savedConversation(row) });
  s.tools.push(camera);
  return s;
}

/** A message typed in a window, which first takes in what the other one added; returns the notices of its turn. */
async function type(s: Session, text: string, images?: string[]): Promise<string[]> {
  s.catchUp();
  return say(s, text, images);
}

/** One turn; returns the notices it showed. `during` runs while the model's answer is awaited. */
async function say(s: Session, text: string, images?: string[], during?: () => unknown): Promise<string[]> {
  const notices: string[] = [];
  let waiting = during;
  const opts = { signal: new AbortController().signal, approve: async () => 'yes' as const, images };
  for await (const e of s.run(text, opts)) {
    if (e.type === 'notice') notices.push(e.text);
    if (e.type !== 'request' || !waiting) continue;
    const other = waiting;
    waiting = undefined;
    await other();
  }
  return notices;
}

/** As much of a front end as /model and /compact need. */
const windowOf = (s: Session) => ({
  session: () => s,
  notice: vi.fn(),
  refresh: () => {},
  busy: () => false,
  resetTranscript: async () => {},
  working: (_: string, work: (signal: AbortSignal) => Promise<void>) => work(new AbortController().signal),
});

const lastSent = () => JSON.stringify(fake.requests.at(-1)?.messages);
const picturesUnder = (id: string) =>
  store.getDb().prepare('SELECT COUNT(*) AS n FROM session_images WHERE session = ?').get(id);

describe('pictures in turns that another window added', () => {
  it('go to the model with the next message here, after the same bytes as before', async () => {
    const here = open();
    await type(here, 'What is this?', [PHOTO]);
    const before = lastSent();
    const other = open(here.id);
    const second = Buffer.from('a second photo').toString('base64');
    await type(other, 'And this?', [second]);
    expect(await type(here, 'Which is larger?')).toEqual([]);
    expect(lastSent()).toContain(second);
    expect(lastSent().startsWith(before.slice(0, -1))).toBe(true);
    // Taken in as turns added at the end, so the size the server counted still stands.
    expect(here.savedId).toBe(here.id);
  });

  it('stay here when a tool took them and this window’s model runs in Ollama’s cloud, and the owner is told', async () => {
    const here = open();
    await type(here, 'Hello.');
    const other = open(here.id);
    fake.script = [{ tool_calls: [{ function: { name: 'camera', arguments: {} } }] }, { content: 'A window.' }];
    await type(other, 'Look at my screen.');
    expect(lastSent()).toContain(SHOT);

    here.model = 'faraway';
    expect(await type(here, 'What did you see?')).toEqual([expect.stringMatching(/tools took.*are not sent to it/)]);
    expect(lastSent()).not.toContain(SHOT);
    // Back on the model of this machine, it goes again.
    here.model = 'small';
    await type(here, 'And now?');
    expect(lastSent()).toContain(SHOT);
  });
});

describe('the pictures of a saved conversation', () => {
  it('go with it when /clear on a page moves it to another id', async () => {
    const here = open();
    await type(here, 'What is this?', [PHOTO]);
    expect(store.archiveSession(here.id, 'moved')).toBe(true);
    expect(picturesUnder(here.id)).toEqual({ n: 0 });
    expect(await type(open('moved'), 'And its colour?')).toEqual([]);
    expect(lastSent()).toContain(PHOTO);
  });

  it('are in both when it goes on as two, also once the first is deleted', async () => {
    const first = open();
    await type(first, 'What is this?', [PHOTO]);
    const other = open(first.id);
    await say(first, 'mine', undefined, () => say(other, 'theirs'));
    const copy = other.savedId ?? '';
    expect(copy).not.toBe(first.id);
    store.deleteSessionsById([first.id]);
    expect(picturesUnder(first.id)).toEqual({ n: 0 });
    expect(await type(open(copy), 'And its colour?')).toEqual([]);
    expect(lastSent()).toContain(PHOTO);
  });
});

describe('what goes with turns that another window added', () => {
  it('is the size its server counted', async () => {
    const here = open();
    await type(here, 'Hello.');
    const other = open(here.id);
    await type(other, 'What is this?', [PHOTO]);
    here.catchUp();
    expect(here.lastPromptTokens).toBe(other.lastPromptTokens);
  });

  it('is /web off, so this window doesn’t search either', async () => {
    const here = open();
    await type(here, 'Hello.');
    const other = open(here.id);
    other.chooseWeb('off');
    await type(other, 'What is a quail?');
    here.catchUp();
    expect(here.grounding).toBe('off');
    here.save();
    expect(open(here.id).grounding).toBe('off');
  });

  it('is not /web always, where /web off was typed in this window', async () => {
    const here = open();
    await type(here, 'Hello.');
    const other = open(here.id);
    here.chooseWeb('off');
    other.chooseWeb('always');
    await type(other, 'What is a quail?');
    here.catchUp();
    expect(here.grounding).toBe('off');
    here.chooseWeb('auto');
    expect(here.grounding).toBe('auto');
  });

  it('is not an older /web always, where the database refused to save the /web off of this window', async () => {
    const first = open();
    first.chooseWeb('always');
    await type(first, 'Hello.');
    const here = open(first.id);
    const other = open(first.id);
    const locked = vi.spyOn(store.getDb(), 'prepare').mockImplementation(() => {
      throw new Error('database is locked');
    });
    here.chooseWeb('off');
    locked.mockRestore();
    await type(other, 'What is a quail?');
    await type(here, 'And a partridge?');
    expect(here.grounding).toBe('off');
    expect(open(first.id).grounding).toBe('off');
  });

  it('is not /web auto, where the conversation was resumed in a run that is off', async () => {
    const first = open();
    await type(first, 'Hello.');
    const run = open();
    run.chooseWeb('off');
    const saved = store.loadSessionById(first.id);
    if (!saved) throw new Error('not saved');
    const here = resumeSession(run, saved);
    const other = open(first.id);
    other.chooseWeb('auto');
    await type(other, 'What is a quail?');
    here.catchUp();
    expect(here.grounding).toBe('off');
  });
});

describe('the size a conversation is reopened with', () => {
  it('passes for the server’s count after a reply, and not in the middle of a turn, where part is an estimate', async () => {
    // What decides how much room is kept free for a summary on Ollama, which cuts a longer request (summaryRoom).
    const counted = (s: Session) => (s as unknown as { ownCount: number }).ownCount;
    const here = open();
    await type(here, 'Hello.');
    const first = here.lastPromptTokens;
    expect(counted(open(here.id))).toBe(first);
    let midTurn: Session | undefined;
    await say(here, 'const x = 0x3fa9; '.repeat(3000), undefined, () => {
      midTurn = open(here.id);
    });
    expect(midTurn?.lastPromptTokens).toBeGreaterThan(first);
    expect(midTurn && counted(midTurn)).toBe(0);
  });
});

describe('a secret that was read in the other window', () => {
  /** The conversation open twice, where the other window's model just read a .env file. */
  async function secretRead(): Promise<Session> {
    const here = open();
    await type(here, 'Hello.');
    const other = open(here.id);
    writeFileSync(join(data, '.env'), 'KEY=abc-secret-1\n');
    const read = { function: { name: 'read_file', arguments: { path: join(data, '.env') } } };
    fake.script = [{ tool_calls: [read] }, { content: 'Read.' }];
    await type(other, 'Read it.');
    expect(lastSent()).toContain('abc-secret-1');
    return here;
  }

  it('does not go to this window’s model in Ollama’s cloud until the owner chooses the model again', async () => {
    const here = await secretRead();
    here.model = 'faraway';
    const { length } = fake.requests;
    expect(await type(here, 'Thanks.')).toEqual([
      expect.stringMatching(/^Nothing was sent: in the other window .*\.env.* faraway runs in Ollama's cloud/),
    ]);
    expect(here.unsent).toBe(true);
    expect(fake.requests).toHaveLength(length);
    expect(await type(here, 'Thanks.')).toHaveLength(1);
    expect(fake.requests).toHaveLength(length);
    await cmdModel({ host: windowOf(here), arg: 'faraway' } as unknown as CommandContext);
    await type(here, 'Thanks.');
    expect(here.unsent).toBe(false);
    expect(lastSent()).toContain('abc-secret-1');
  });

  it('does not go there with /compact either', async () => {
    const here = await secretRead();
    here.model = 'faraway';
    const { length } = fake.requests;
    const host = windowOf(here);
    await cmdCompact({ host, arg: '' } as unknown as CommandContext);
    expect(host.notice).toHaveBeenLastCalledWith(expect.stringMatching(/^Nothing was sent/), 'warn');
    expect(fake.requests).toHaveLength(length);
  });

  it('names the model on one line where the owner decides on it', async () => {
    const here = await secretRead();
    here.model = 'far\naway\u202e';
    fake.cloud = [here.model];
    expect(await type(here, 'Thanks.')).toEqual([expect.stringContaining('and far\\naway\\u202e runs')]);
  });

  it('is not cut out of the conversation by a /retry or an edit that would only be held back', async () => {
    const here = await secretRead();
    here.catchUp();
    here.model = 'faraway';
    const { messages } = here.conversation.view;
    const host = windowOf(here) as unknown as CommandHost;
    for (const ask of [{ action: 'retry' }, { action: 'edit', turn: 1, text: 'Hi.' }] as const)
      expect(await reviseConversation(host, ask)).toMatchObject({ ok: false, message: /^Nothing was sent/ });
    expect(here.conversation.view.messages).toEqual(messages);
  });

  it('stops nothing where the model of this window read one itself', async () => {
    const here = open();
    here.model = 'faraway';
    writeFileSync(join(data, '.env'), 'KEY=abc-secret-1\n');
    fake.script = [
      { tool_calls: [{ function: { name: 'read_file', arguments: { path: join(data, '.env') } } }] },
      { content: 'Read.' },
    ];
    await type(here, 'Read it.');
    await type(open(here.id), 'And this window?');
    expect(await type(here, 'Thanks.')).not.toContainEqual(expect.stringMatching(/^Nothing was sent/));
    expect(here.unsent).toBe(false);
    expect(lastSent()).toContain('Thanks.');
  });

  it('is asked about once: a choice of the model holds for what the other window does next', async () => {
    const here = await secretRead();
    here.model = 'faraway';
    await type(here, 'Thanks.');
    await cmdModel({ host: windowOf(here), arg: 'faraway' } as unknown as CommandContext);
    await type(open(here.id), 'One more.');
    expect(await type(here, 'Thanks.')).not.toContainEqual(expect.stringMatching(/^Nothing was sent/));
    expect(here.unsent).toBe(false);
  });

  it('goes to a model of this machine as before', async () => {
    const here = await secretRead();
    expect(await type(here, 'Thanks.')).toEqual([]);
    expect(lastSent()).toContain('abc-secret-1');
  });

  it('does not go to a heavy or a command’s model elsewhere either', async () => {
    const here = await secretRead();
    here.catchUp();
    await here.learnWhereModelsRun();
    expect(here.sendsOutTo('faraway')).toEqual({
      taint: expect.stringContaining('.env'),
      place: "in Ollama's cloud",
      remedy: expect.stringContaining('askNetworkAfterSecrets'),
    });
    expect(here.sendsOutTo('small')).toBeUndefined();
  });
});
