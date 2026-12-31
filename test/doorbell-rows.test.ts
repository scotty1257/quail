import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesk, type Desk } from '../src/autonomy/desk';
import type { EffectRow } from '../src/autonomy/effect';
import type { DEFAULTS } from '../src/config';
import { saveKey } from '../src/config/credentials';
import { macDoorbell, rowInDatabase } from '../src/doorbell/mac';
import type { PhoneAnswer, Posted } from '../src/doorbell/types';
import {
  ADD_REMINDERS,
  ask,
  assistantAtWork,
  assistantConfig,
  assistantGone,
  became,
  goingOut,
  mayDo,
  propose,
  reminder,
  stateOf,
} from './fakes/assistant-rows';
import { standIn } from './fakes/performers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('../src/tools/assistant/effecttools', async (real) =>
  (await import('./fakes/effect-tools')).withFakeTools(await real()),
);
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

/*
 * Which row a card of the phone stands for, in a real database (src/doorbell/mac.ts). A Stop from the phone finds only
 * what is held, or what was stopped or ran out: never what went out, where the desk's takeBack would undo it. A No or a
 * yes finds only a card that still waits.
 */

const held = (row: EffectRow): Pick<Posted, 'name' | 'what'> => ({ name: row.digest, what: 'held' });
const waiting = (row: EffectRow): Pick<Posted, 'name' | 'what'> => ({ name: row.digest, what: 'waiting' });

let undone: number;

/**
 * A server in memory, for a doorbell on the real desk: it takes each list, and hands the answers given to the next
 * request for them.
 */
function serverInMemory() {
  const answers: { n: number; answer: PhoneAnswer }[] = [];
  let listed: Posted[] = [];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      listed = (JSON.parse(String(init.body)) as { cards: Posted[] }).cards;
      return Response.json({ taken: listed.length, phones: [] });
    }
    const after = Number(new URL(String(url)).searchParams.get('after'));
    await new Promise((r) => setTimeout(r, 20));
    const ready = answers.filter((a) => a.n > after);
    return Response.json({ answers: ready, next: ready.at(-1)?.n ?? after, phones: [] });
  }) as typeof globalThis.fetch;
  return {
    fetch,
    listed: () => listed,
    give: (answer: PhoneAnswer) => answers.push({ n: answers.length + 1, answer }),
  };
}

/** Says Stop on the phone to a card the Mac posted, through a doorbell on the real desk; gives what the Mac said. */
async function stopOnThePhone(card: Posted, desk: Desk): Promise<string> {
  const server = serverInMemory();
  const logged: string[] = [];
  const config: typeof DEFAULTS = { ...assistantConfig() };
  config.assistant = { ...config.assistant, phone: true, quietHours: '' };
  config.memory = { ...config.memory, remote: 'https://quail.example' };
  saveKey('quail-remote', 'token');
  const bell = macDoorbell(config, desk, { fetch: server.fetch, log: (l) => logged.push(l), tickMs: 20 });
  try {
    bell.post([card]);
    while (!server.listed().length) await new Promise((r) => setTimeout(r, 5));
    server.give({ name: card.name, say: 'stop' });
    while (!logged.some((l) => l.startsWith('The phone'))) await new Promise((r) => setTimeout(r, 5));
    return logged.find((l) => l.startsWith('The phone')) ?? '';
  } finally {
    await bell.stop();
  }
}

const heldCard = (row: EffectRow): Posted => ({
  name: row.digest,
  what: 'held',
  shown: row.shown,
  because: [],
  until: Date.now() + 3_600_000,
});

beforeEach(() => {
  assistantAtWork();
  // The doorbell waits for its server with real timers; the rows are made at the real time.
  vi.useRealTimers();
  undone = 0;
  standIn('reminder.add').undo = async () => {
    undone++;
    return 'undone';
  };
});
afterEach(assistantGone);

describe('a held card', () => {
  it('is the row while it is held, and the desk stops it', async () => {
    const row = goingOut(reminder('Milk'), mayDo(ADD_REMINDERS));
    const id = rowInDatabase(held(row));
    expect(id).toBe(row.id);
    expect(await createDesk(assistantConfig()).takeBack(id as number, 'phone')).toMatchObject({ ok: true });
    expect(stateOf(row.id)).toBe('stopped');
    // Pressed again: the desk says it was stopped.
    expect(rowInDatabase(held(row))).toBe(row.id);
  });

  it('is stopped by a Stop on the phone', async () => {
    const row = goingOut(reminder('Milk'), mayDo(ADD_REMINDERS));
    const said = await stopOnThePhone(heldCard(row), createDesk(assistantConfig()));
    expect(said).toMatch(/^The phone: Stopped/);
    expect(stateOf(row.id)).toBe('stopped');
  });

  it.each(['done', 'sending', 'unknown'] as const)('is no row once it is %s, so nothing is undone', async (state) => {
    const row = goingOut(reminder('Milk'), mayDo(ADD_REMINDERS));
    became(row, state);
    expect(rowInDatabase(held(row))).toBeUndefined();
    const desk: Desk = createDesk(assistantConfig());
    const takeBack = vi.spyOn(desk, 'takeBack');
    expect(await stopOnThePhone(heldCard(row), desk)).toMatch(/not done: it had already gone out/);
    expect(takeBack).not.toHaveBeenCalled();
    expect(stateOf(row.id)).toBe(state);
    expect(undone).toBe(0);
  });

  it('is the row once its time ran out, for the desk to say so', async () => {
    const row = goingOut(reminder('Milk'), mayDo(ADD_REMINDERS));
    became(row, 'expired');
    expect(rowInDatabase(held(row))).toBe(row.id);
    expect(await createDesk(assistantConfig()).takeBack(row.id, 'phone')).toEqual({
      ok: false,
      text: "This didn't go out: its time was over.",
    });
  });
});

describe('a card that waits', () => {
  it('is the row only while it waits', () => {
    const row = propose(reminder('Bread'));
    expect(rowInDatabase(waiting(row))).toBe(row.id);
    became(row, 'declined');
    expect(rowInDatabase(waiting(row))).toBeUndefined();
  });
});

describe('a question', () => {
  it('is the question its name says', () => {
    const id = ask('Which day?');
    expect(rowInDatabase({ name: `question:${id}`, what: 'question' })).toBe(id);
    expect(rowInDatabase({ name: 'question:x', what: 'question' })).toBeUndefined();
    expect(rowInDatabase({ name: `question:${id} `, what: 'question' })).toBeUndefined();
  });
});
