import { readState } from '../autonomy/state';
import type { Config } from '../config';
import { getDb, inTransaction } from '../store/db';
import { addWant, dropNudge, endWant, type NewWant, openWants, parseWant, type Want } from '../store/nudges';
import { isOwners } from './look';
import { endingKey, keptUntil, MOST_WISHES, type Said, understood, untilDay, whatHolds } from './wants';

/**
 * Keeping and ending a wish (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 7), for /tell-me-when, the
 * page and a terminal alike. Security-sensitive: a wish can wake the owner at night, and this is the only file that
 * stores one (test/layering.test.ts). What is stored is made here from the words themselves, and only after the owner
 * read the lines of that very row.
 */

const ASSISTANT_OFF =
  "Nothing would watch for it: the assistant isn't on. Turn it on with quail assistant setup, then try again.";
const INITIATIVE_OFF =
  'Nothing would watch for it: quail says nothing by itself. Turn on assistant.initiative in /settings, then try again.';
const NO_MAIL =
  'Nothing would watch for it: quail reads no mail. Set up your mail with quail mail setup, turn on sources.mail in /settings, then try again.';
const TOO_MANY = `Quail watches for ${MOST_WISHES} things already, which is the most it can. End one, or try again once one of them has come.`;
const DAY_PASSED = 'Nothing was kept: the day it was to come by has passed. Type it again.';
const KEPT = 'Quail watches for it.';
const PAUSED = 'The assistant is paused, so quail begins once you resume it.';
const NO_SUCH_WISH = 'Quail watches for nothing of that number.';
/** What is said of a wish whose label can't be read: it goes before no model, so nothing would come of it. */
export const UNUSABLE = "Quail can't use this wish any more. Write it again.";

/** Why nothing would come of a wish now; undefined when quail would watch for it. */
export function unwatched(config: Config): string | undefined {
  const state = readState();
  if (!config.assistant.on || (!state.running && !state.paused)) return ASSISTANT_OFF;
  if (!config.assistant.initiative) return INITIATIVE_OFF;
  if (!config.sources.mail || !config.mail.address.trim()) return NO_MAIL;
  return openWants().length >= MOST_WISHES ? TOO_MANY : undefined;
}

export type Kept = { ok: boolean; text: string };
const no = (text: string): Kept => ({ ok: false, text });

/** Stores the very row the owner said yes to. They may have read its lines for hours, so what holds is asked again. */
export function keepWish(want: NewWant, config: Config, now: number): Kept {
  return inTransaction(() => {
    const late = want.missingBy !== undefined && want.missingBy <= now ? DAY_PASSED : unwatched(config);
    if (late) return no(late);
    addWant(want, now);
    return { ok: true, text: readState().paused ? `${KEPT} ${PAUSED}` : KEPT };
  });
}

/**
 * The same for a yes that comes back without the row, from the page or a terminal: with the words, what the model had
 * read in them, and the lines the owner read. Code makes the row of them once more, as strictly as the first time, and
 * stores it only when its lines are still those. `said`: the lines they have to read first.
 */
export function keepRead(
  o: { words: string; form: Said; read: string | undefined },
  config: Config,
  now: number,
): Kept & { said?: string } {
  const found = understood(o.words, o.form, { ...whatHolds(config), now });
  if ('problem' in found) return no(found.problem);
  const said = found.lines.join('\n');
  if (said !== o.read) return { ...no('Read what quail would watch for, then say yes again.'), said };
  return keepWish(found.want, config, now);
}

const wishOf = (id: number): Want | undefined => openWants().find((w) => w.id === id);

/** Forgets the line that says that quail is about to stop, so that it can be said again at the next end. */
function endWarning(id: number, now: number): void {
  const key = endingKey(id);
  const row = getDb().prepare('SELECT id FROM nudges WHERE key = ?').get(key);
  if (!row) return;
  dropNudge(Number(row.id), 'You answered this.', now);
  getDb()
    .prepare('UPDATE nudges SET key = :over WHERE id = :id')
    .run({ over: `${key}|${row.id}`, id: row.id ?? null });
}

/** Stops watching, as the owner said. */
export function endWish(id: number, now: number): Kept {
  return inTransaction(() => {
    if (!endWant(id, 'ended', now)) return no(NO_SUCH_WISH);
    endWarning(id, now);
    return { ok: true, text: 'Quail no longer watches for it.' };
  });
}

/** Watches for as long again as for a new one. */
export function keepWatching(id: number, now: number): Kept {
  return inTransaction(() => {
    const want = wishOf(id);
    if (!want) return no(NO_SUCH_WISH);
    if (!isOwners(want)) return no(UNUSABLE);
    const until = Math.max(want.until, keptUntil(now));
    const row = getDb()
      .prepare("UPDATE wants SET until = :until, changed = :now WHERE id = :id AND state = 'open' RETURNING *")
      .get({ id, until, now });
    const kept = parseWant(row);
    if (!kept) return no(NO_SUCH_WISH);
    endWarning(id, now);
    return { ok: true, text: `Quail watches for it until ${untilDay(kept)}.` };
  });
}
