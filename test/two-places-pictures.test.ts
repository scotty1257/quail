import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { resumeSession, savedConversation } from '../src/interaction/lifecycle';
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
