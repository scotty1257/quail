import { hasAdded } from '../apple';
import {
  CANT_TELL,
  goesOutAt,
  NOT_DONE,
  NOT_WRITTEN_DOWN,
  NOTHING_WRITTEN,
  PROPOSED_ALREADY,
  TOO_LATE,
  TOO_MANY_WAIT,
  WAITS_FOR_YOU,
} from '../interaction/refusals';
import { effectTool } from '../tools/assistant/effecttools';
import { plainLine } from '../util/text';
import type { Answered, Proposed } from './actions';
import type { EffectRow } from './effect';
import { join } from './label';
import { clockSaid } from './said';

/**
 * What the model is told of an act, in the words of docs/superpowers/specs/2026-12-27-assistant/01-core.md, 6.3.
 * src/interaction/refusals.ts knows each of them again when a conversation is reopened, and test/refused-replay.test.ts
 * holds the two together.
 */

/** The call, as the other answers of the tool runner name one: the tool, and what it was called on. */
function callSaid({ tool, args, shown }: Pick<Proposed, 'tool' | 'args' | 'shown'>): string {
  const label = plainLine(effectTool(tool)?.label?.({ ...args } as never) ?? '');
  return `${tool} ${label || shown.title}`;
}

/**
 * What an answer about a row has beside its words. It names what the row holds, so the session has read that, and the
 * row by its id and its key: an id alone names another row once a database was put back from an older copy.
 */
const about = ({ id, key, control, content }: EffectRow) => ({
  effect: id,
  effectKey: key,
  brings: join(control, content),
});

/** An error's sentence in the middle of one of quail's. */
const inside = (why: string | null): string => (why ?? 'quail did not note why').replace(/\.$/, '');

export const NOT_WRITTEN: Answered = { output: NOTHING_WRITTEN, summary: NOT_WRITTEN_DOWN, isError: true };

export const tooMany = (n: number, p: Proposed): Answered => ({
  output: `There are already ${n} actions waiting for the owner: ${callSaid(p)} was not run and not added. Say in your answer what you would have done.`,
  summary: TOO_MANY_WAIT,
});

/** The owner's yes came when it was no use any more. */
export const tooLate = (row: EffectRow): Answered => ({
  ...about(row),
  output: `Nothing was done: ${row.shown.title}. Its time had passed before the owner answered. Give a later time, or ask the user.`,
  summary: TOO_LATE,
  isError: true,
});

/** What a done row's summary says, by the end of its kind: as the tools word it that need no row. */
const DONE: ReadonlyMap<string, string> = new Map([
  ['add', 'added'],
  ['save', 'saved'],
  ['send', 'sent'],
  ['sendFiles', 'sent'],
]);
const doneSaid = (kind: string): string => DONE.get(kind.slice(kind.indexOf('.') + 1)) ?? 'done';

/** An invitation is a mail and nothing else. The model alone is told how the event gets in the owner's calendar. */
const ADD_IT_TOO = "If it isn't in the calendar yet, add it there with add_event, without invite.";

/** What the model is told of a done row: its receipt, and for an invitation whose event quail hasn't added, how to. */
function doneTold({ kind, args, receipt, shown }: EffectRow): string {
  const said = receipt?.text ?? shown.title;
  return kind === 'event.invite' && hasAdded(args) === false ? `${said} ${ADD_IT_TOO}` : said;
}

/** How a row stands, after "It". */
function standing({ state, due, changed, why }: EffectRow, now: number): string {
  switch (state) {
    case 'waiting':
      return 'is waiting for the owner';
    case 'held':
      return `goes out at ${clockSaid(due ?? now, now)}`;
    case 'sending':
      return 'is being done now';
    case 'done':
      return `was done at ${clockSaid(changed, now)}`;
    case 'failed':
      return `failed: ${inside(why)}`;
    case 'unknown':
      return 'was begun, and nobody can tell yet whether it was done';
    case 'declined':
      return 'was turned down';
    case 'edited':
      return 'was changed by the owner';
    case 'stopped':
      return 'was stopped';
    case 'expired':
      return `was not done: ${inside(why)}`;
    case 'undone':
      return 'was done, and then taken back';
  }
}

/** The act was proposed before: by an earlier try of the run, by this one, or in the same words by another. */
export const already = (row: EffectRow, now: number): Answered => ({
  ...about(row),
  output: `This was already proposed at ${clockSaid(row.made, now)}: ${row.shown.title}. It ${standing(row, now)}. Do not make the call again.`,
  summary: PROPOSED_ALREADY,
});

/**
 * Earlier tries proposed these of the call's kind in other words, and only the model can tell whether one of them is what
 * it means. It is told of each how it stands, since "already" alone reads as done.
 */
export function alreadyOne(rows: readonly EffectRow[], now: number): Answered {
  const each = rows.map((row) => `at ${clockSaid(row.made, now)}: ${row.shown.title}. It ${standing(row, now)}.`);
  const [first, ...more] = rows.map(about);
  return {
    // With several, nobody has said yet which of them it would be.
    ...(more.length ? {} : first),
    brings: join(first.brings, ...more.map((row) => row.brings)),
    output: [
      `An earlier try of this run already proposed one of these ${each.join(' Another one ')}`,
      `If ${more.length ? 'one of them' : 'that'} is what you meant, go on. If yours is another one, make the call again.`,
    ].join(' '),
    summary: PROPOSED_ALREADY,
  };
}

function waits(row: EffectRow): Answered {
  const output = [
    `Waiting for the owner: ${callSaid(row)} has not run.`,
    'They will answer later, so this is not a no.',
    'Do not make the call again or try another way.',
    'Go on with the rest, and say in your answer that it waits for them.',
  ].join(' ');
  return { ...about(row), output, summary: WAITS_FOR_YOU };
}

function held(row: EffectRow, now: number): Answered {
  const time = clockSaid(row.due ?? now, now);
  return {
    ...about(row),
    output: `Held until ${time}: ${callSaid(row)} goes out then unless the owner stops it. Do not make the call again. Say in your answer that it goes out at ${time}.`,
    summary: goesOutAt(time),
  };
}

/** It began, and quail can't say whether it happened. "Not done" would have the model do it twice. */
const cantTell = (row: EffectRow): Answered => ({
  ...about(row),
  output: `Quail can't tell whether this was done: ${row.shown.title}. ${row.why ? `${row.why} ` : ''}Do not make the call again, since it could then happen twice. Say so in your answer.`,
  summary: CANT_TELL,
  isError: true,
});

const notDone = (row: EffectRow): Answered => ({
  ...about(row),
  output: `Not done: ${row.shown.title}. ${inside(row.why)}.`,
  summary: NOT_DONE,
  isError: true,
});

/** What became of a row that was just written, for the call that wrote it. */
export function toldOf(row: EffectRow, now: number): Answered {
  switch (row.state) {
    case 'waiting':
      return waits(row);
    case 'held':
      return held(row, now);
    case 'done':
      return { ...about(row), output: doneTold(row), summary: doneSaid(row.kind) };
    case 'failed':
    case 'expired':
      return notDone(row);
    case 'sending':
    case 'unknown':
      return cantTell(row);
    default:
      return already(row, now);
  }
}
