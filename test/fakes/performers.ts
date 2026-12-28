import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { type EffectRow, NotDone, type Performer, type Receipt } from '../../src/autonomy/effect';
import type { Kind } from '../../src/autonomy/kinds';

/**
 * Performers that act on a list, for a test of what stands above them. A test file puts them in the place of quail's own:
 *
 *   vi.mock('../src/autonomy/perform', async (real) =>
 *     (await import('./fakes/performers')).withStandIns(await real()),
 *   );
 *   const mail = standIn('mail.send');
 */

/** What comes of being asked to act. The ones that hang end with an error when they are told to stop. */
export type Acting =
  | 'does it'
  | 'refuses'
  | 'breaks before'
  | 'breaks after'
  | 'hangs before'
  | 'hangs after'
  /** It hangs, and doesn't listen when it is told to stop. */
  | 'is deaf';

/** What comes of being asked whether it happened. */
export type Seeing = 'what is there' | 'unsure' | 'breaks' | 'hangs';

export interface FakePerformer extends Performer {
  /** What happened, once for each time it did. */
  did: EffectRow[];
  /** What it was asked to do, and what it was asked to look for. */
  asked: EffectRow[];
  looked: EffectRow[];
  /** Called as soon as it is asked to act, before anything comes of it. */
  onAct?: (e: EffectRow, o: { signal: AbortSignal; now: number }) => void;
  acting: Acting;
  seeing: Seeing;
}

/** Ends with an error once `signal` stops it, as a program does that is killed. */
const untilKilled = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('killed')), { once: true });
  });
const forEver = () => new Promise<never>(() => {});

const receiptFor = (e: EffectRow): Receipt => ({ text: `Done: ${e.shown.title}.`, ref: { key: e.key } });

export function fakePerformer(): FakePerformer {
  const fake: FakePerformer = {
    did: [],
    asked: [],
    looked: [],
    acting: 'does it',
    seeing: 'what is there',
    async act(e, o) {
      fake.asked.push(e);
      fake.onAct?.(e, o);
      const { acting } = fake;
      if (acting === 'refuses') throw new NotDone('There is no such place.');
      if (acting === 'breaks before') throw new Error('the line went dead');
      if (acting === 'is deaf') return forEver();
      if (acting === 'hangs before') return untilKilled(o.signal);
      fake.did.push(e);
      if (acting === 'breaks after') throw new Error('the line went dead');
      if (acting === 'hangs after') return untilKilled(o.signal);
      return receiptFor(e);
    },
    async look(e) {
      fake.looked.push(e);
      if (fake.seeing === 'breaks') throw new Error('nobody answers');
      if (fake.seeing === 'hangs') return forEver();
      if (fake.seeing === 'unsure') return 'unsure';
      return fake.did.some(({ key }) => key === e.key) ? receiptFor(e) : 'no';
    },
  };
  return fake;
}

/**
 * A performer whose acts are lines in a file, so that they are there after the process that did them was killed. `step`
 * is called just before and just after one, for a test that ends the process there.
 */
export function outboxPerformer(outbox: string, step: () => void = () => {}): Performer {
  const sent = () => (existsSync(outbox) ? readFileSync(outbox, 'utf8').split('\n') : []);
  return {
    async act(e) {
      step();
      appendFileSync(outbox, `${e.key}\n`);
      step();
      return receiptFor(e);
    },
    look: async (e) => (sent().includes(e.key) ? receiptFor(e) : 'no'),
  };
}

const standIns = new Map<string, Performer>();

/** Makes a fake performer and puts it in the place of the one for `kind`, until noStandIns(). */
export function standIn(kind: Kind): FakePerformer {
  const fake = fakePerformer();
  putInPlace(kind, fake);
  return fake;
}

/** Has `performer` do what is of this kind, until noStandIns(). */
export const putInPlace = (kind: Kind, performer: Performer): void => void standIns.set(kind, performer);

/** Puts quail's own performers back. */
export const noStandIns = (): void => standIns.clear();

/** src/autonomy/perform as it is, but for the kinds that have a stand-in. */
export const withStandIns = <T extends { performerOf(kind: Kind): Performer }>(real: T): T => ({
  ...real,
  performerOf: (kind: Kind) => standIns.get(kind) ?? real.performerOf(kind),
});
