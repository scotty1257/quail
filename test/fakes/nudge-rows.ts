import type { Json } from '../../src/autonomy/digest';
import type { Label } from '../../src/autonomy/label';
import type { DigestBody } from '../../src/initiative/digestbody';
import type { MailIn } from '../../src/mail/data';
import * as store from '../../src/store/assistant';
import { getDb } from '../../src/store/db';
import { addDigest, addNudge, chooseChannel, type NewNudge, showNudge } from '../../src/store/nudges';
import { ANA } from './assistant-rows';

/** What quail said by itself, as rows, for the tests of what the owner sees of it and can press. */

const fromAna: Label = { writers: [`mail:${ANA}`], holds: { mail: [ANA, 'me@example.com'] } };
let count = 0;

/** A mail as the mail source writes it. Gives its inbox row. */
export function mailRow(o: { from?: string; kind?: string; title?: string; body?: string; thread?: string } = {}) {
  const { from = ANA, kind = 'mail.new', title = 'Lunch?', body = 'Does Thursday at two work?', thread = 'lunch' } = o;
  count++;
  const data: MailIn = {
    ...{ uid: count, validity: 1, from, to: ['me@example.com'], cc: [], messageId: `m${count}@x` },
    ...{ references: [], files: [], proven: true },
  };
  const external = `in:${count}`;
  store.addToInbox(
    {
      ...{ source: 'mail', external, kind, at: Date.now(), thread, who: `mail:${from}` },
      ...{ title, body, data: data as never, label: { ...fromAna, writers: [`mail:${from}`] } },
    },
    Date.now(),
  );
  return Number(getDb().prepare('SELECT id FROM inbox WHERE external = ?').get(external)?.id);
}

/** A nudge the owner was told, unless `isShown` is false. Ana's question, unless `o` says otherwise. */
export function toldNudge(o: Partial<NewNudge> & { isShown?: boolean } = {}): number {
  const { isShown = true, ...over } = o;
  const now = Date.now();
  const nudge: NewNudge = {
    ...{ key: `job:n${++count}`, topic: 'mail:lunch', kind: 'reply', person: `mail:${ANA}`, label: fromAna },
    ...{ title: 'Ana asks if Thursday at two works', body: 'You are free then.', woke: [], at: now },
    said: { by: 'model', welcome: 'sure', loss: 'real', fades: 'days', model: 'local/ornith' },
    ...over,
  };
  const id = addNudge(nudge, now);
  if (id === undefined) throw new Error('nothing was written');
  if (!isShown) return id;
  chooseChannel(id, 'break', { glad: 1, most: 'break', least: 'digest' } as never, now);
  if (!showNudge(id, { now, way: 'silent', counts: false })) throw new Error('it was not shown');
  return id;
}

/** A summary that was given. */
export function summaryRow(o: Partial<DigestBody> = {}, slot = `2026-12-28 ${String(++count).padStart(5, '0')}`) {
  const body: DigestBody = {
    ...{ heading: 'Monday 28 December', day: 'today', events: [], reminders: [], moreReminders: 0, parts: [] },
    ...{ missions: [], did: [], held: [], waiting: 0, quiet: 0, unread: [], failed: [] },
    ...o,
  };
  return addDigest({ slot, since: Date.now() - 3_600_000, body: body as unknown as Json }, Date.now()) as number;
}
