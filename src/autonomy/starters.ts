import type { Call } from './decide';
import type { Kind } from './kinds';
import { type Label, OWNER_SAID } from './label';
import { NUMBERS } from './numbers';
import { type GrantDraft, offerFor } from './offer';
import type { OwnPlaces } from './standing';

/** Something the owner can allow before quail has ever done it, for what comes too rarely to earn it by a record. */
export interface Starter {
  name: string;
  /** What it lets quail do, as the line beside its button. */
  said: string;
  /** Setup and the page suggest it. */
  ticked: boolean;
  /** Absent: it has no place to choose. `typed`: the owner may write one that isn't in the list. */
  place?: { label: string; typed: boolean };
  /** What it gives, or why it can't be given: "Set up mail first: quail mail setup." */
  grants(
    place: string | undefined,
    o: { now: number; own: OwnPlaces; address?: string },
  ): GrantDraft[] | { problem: string };
}

/**
 * The standing yes a card for this act would offer, so that a starter can't give more than a card could. `person`: who
 * gets it, and whose mail may lead to it beside the owner's words.
 */
function allow(kind: Kind, scope: string, now: number, person?: string): GrantDraft[] {
  const words: Label = person === undefined ? OWNER_SAID : { writers: [`mail:${person}`], holds: {} };
  const recipients = person === undefined ? [] : [person];
  const call: Call = { kind, scope, recipients, control: words, content: words, mission: null };
  const draft = offerFor(call, now);
  return draft ? [draft] : [];
}

const NO_MAIL = { problem: 'Set up mail first: quail mail setup.' };

/** One address in letters that can't pass for others. A comma would make it two people, as a scope is spelled. */
const ONE_ADDRESS = /^[\w.!#$%&'*+/=?^`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

function answerTo(place: string | undefined, now: number, address: string | undefined) {
  if (!address) return NO_MAIL;
  const person = place?.trim().toLowerCase() ?? '';
  if (!ONE_ADDRESS.test(person)) return { problem: 'Give one whole address, such as ana@example.com.' };
  return allow('mail.send', `to:${person}`, now, person);
}

/**
 * What the page and `quail assistant may allow` offer, those that are ticked first. The names are also what an outcome of
 * setup asks for (outcomes.ts).
 */
export const STARTERS: readonly Starter[] = [
  {
    name: 'todos',
    said: 'Add and tick off to-dos',
    ticked: true,
    grants: (_, { now }) => [...allow('todo.add', 'todos', now), ...allow('todo.done', 'todos', now)],
  },
  {
    name: 'notes',
    said: `Write notes in the folder ${NUMBERS.own}`,
    ticked: true,
    grants: (_, { now }) => allow('note.add', `folder:${NUMBERS.own}`, now),
  },
  {
    name: 'reminders',
    said: `Add reminders to the list ${NUMBERS.own}`,
    ticked: true,
    grants: (_, { now }) => allow('reminder.add', `list:${NUMBERS.own}`, now),
  },
  {
    name: 'events',
    said: `Put events in the calendar ${NUMBERS.own}`,
    ticked: true,
    grants: (_, { now }) => allow('event.add', `calendar:${NUMBERS.own}`, now),
  },
  {
    name: 'drafts',
    said: 'Leave replies in Drafts',
    ticked: true,
    grants: (_, { now, address }) => (address ? allow('mail.draft', `drafts:${address}`, now) : NO_MAIL),
  },
  {
    name: 'files',
    said: `Keep files in ~/${NUMBERS.own}`,
    ticked: true,
    grants: (_, { now, own }) => allow('file.write', `folder:${own.files}`, now),
  },
  {
    name: 'answer',
    said: 'Answer someone by itself',
    ticked: false,
    place: { label: 'Their address', typed: true },
    grants: (place, { now, address }) => answerTo(place, now, address),
  },
  {
    name: 'tick',
    said: 'Tick off reminders',
    ticked: false,
    place: { label: 'List', typed: false },
    grants: (place, { now }) =>
      place?.trim() ? allow('reminder.done', `list:${place}`, now) : { problem: 'Choose a list first.' },
  },
  {
    name: 'move-events',
    said: 'Move events that have no guests',
    ticked: false,
    place: { label: 'Calendar', typed: false },
    grants: (place, { now }) =>
      place?.trim() ? allow('event.move', `calendar:${place}`, now) : { problem: 'Choose a calendar first.' },
  },
];
