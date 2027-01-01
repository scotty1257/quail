import { QUAIL_SAID } from '../autonomy/label';
import { readState } from '../autonomy/state';
import type { Config } from '../config';
import { addToInbox, ofLiveMission, parseInbox, wake } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import type { Nudge } from '../store/nudges';
import type { NudgeKind } from './kinds';
import { LOOK, lookModel } from './look';
import { DRAFT_PRESSED, draftButton } from './pressed';

/**
 * Draft an answer, pressed on a line (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 5.4): asks for a
 * look into that conversation now, whoever it is from. It allows nothing: what comes of it is a card that waits for the
 * owner's yes. But a model reads a mail for it that none would have read, so the desk takes it only at the Mac.
 */

const KINDS: readonly NudgeKind[] = ['reply', 'date', 'money', 'follow'];

const OFF =
  "Quail can't draft it now: it says nothing by itself. Turn on the assistant and assistant.initiative first.";
const NO_MODEL =
  "Quail can't draft it: your mail stays on this Mac, and no model runs here. Change it with share.mail in /settings.";
const NOTHING_TO_DRAFT = "There is nothing to draft for this one, or quail doesn't have the mail any more.";
const HAS_CARD = 'There is a card for this already. Answer that one first.';
const AT_IT = 'Quail is drafting it already.';
const BEGUN = 'Quail drafts it now, and tells you when it is ready. Nothing is sent before your yes.';
const PAUSED = 'Quail is paused. It drafts it once you resume it.';

const OPEN_CARD =
  "SELECT 1 FROM effects WHERE cause = ? AND state IN ('waiting', 'held', 'sending', 'unknown') LIMIT 1";
const MAILS = `SELECT * FROM inbox WHERE id IN (SELECT value FROM json_each(?)) AND source = 'mail'
  AND kind IN ('mail.new', 'mail.old', 'mail.sent') AND trimmed IS NULL ORDER BY id`;
const DRAFTING = `SELECT 1 FROM jobs j, json_each(CASE WHEN json_valid(j.woke) THEN j.woke ELSE '[]' END) w
  JOIN inbox i ON i.id = w.value
  WHERE j.runner = 'initiative' AND j.ref = ? AND j.state IN ('waiting', 'running') AND i.kind = '${DRAFT_PRESSED}' LIMIT 1`;

/** The mails a draft would be about: those behind the line that quail still has, and that are no mission's. */
const mailsOf = (n: Nudge): number[] =>
  getDb()
    .prepare(MAILS)
    .all(JSON.stringify(n.woke))
    .flatMap((row) => parseInbox(row) ?? [])
    .filter(({ id }) => !ofLiveMission(id))
    .map(({ id }) => id);

const hasCard = ({ cause }: Nudge): boolean =>
  cause !== undefined && getDb().prepare(OPEN_CARD).get(cause) !== undefined;

/** Why nothing can be drafted for it; undefined when it can. */
function whyNot(n: Nudge, config: Config): string | undefined {
  if (!config.assistant.on || !config.assistant.initiative) return OFF;
  const isOver = n.state !== 'shown' && n.state !== 'ready';
  // A mail that came back has nobody to write to at that address.
  if (isOver || !KINDS.includes(n.kind) || !n.topic.startsWith(LOOK) || n.key.startsWith('bounce|'))
    return NOTHING_TO_DRAFT;
  if (hasCard(n)) return HAS_CARD;
  if (!lookModel(config)) return NO_MODEL;
  return mailsOf(n).length ? undefined : NOTHING_TO_DRAFT;
}

export const canDraft = (n: Nudge, config: Config): boolean => whyNot(n, config) === undefined;

export function askDraft(n: Nudge, config: Config, now: number): { ok: boolean; text: string } {
  return inTransaction(() => {
    const why = whyNot(n, config);
    if (why) return { ok: false, text: why };
    if (getDb().prepare(DRAFTING).get(n.topic)) return { ok: true, text: AT_IT };
    const external = `draft:${n.id}`;
    const press = { source: 'quail', external, rev: String(now), kind: DRAFT_PRESSED } as const;
    const title = `You pressed ${draftButton(n)}`;
    if (!addToInbox({ ...press, at: now, title, data: { nudge: n.id }, label: QUAIL_SAID }, now))
      return { ok: true, text: AT_IT };
    const row = getDb()
      .prepare("SELECT id FROM inbox WHERE source = 'quail' AND external = ? AND rev = ?")
      .get(external, press.rev);
    for (const inbox of [Number(row?.id), ...mailsOf(n)])
      wake('initiative', n.topic, { due: now, who: 'owner', inbox }, now);
    return { ok: true, text: readState().paused ? PAUSED : BEGUN };
  });
}
