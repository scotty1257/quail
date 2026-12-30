import { z } from 'zod';
import type { DraftIntent } from '../../autonomy/background';
import { QUAIL_SAID, UNLABELLED } from '../../autonomy/label';
import { parseDraft } from '../../store/assistant';
import { getDb } from '../../store/db';
import { headText, holdsUnseen, isBlank, plainLine } from '../../util/text';
import { defineTool, traitsFor } from '../registry';
import { inItem, NOT_HERE, refused } from './records';

/**
 * Has a reply written to a thread, by a session that sees the thread and nothing its caller read (docs/superpowers/
 * specs/2026-12-27-assistant/01-core.md, section 8). Security-sensitive: what the caller can put into it is an intent,
 * times as free_time wrote them, and a note that gives the draft the caller's label as well. The draft is a row of
 * `drafts`, which mail names by its number (src/tools/assistant/mail.ts).
 */

const INTENTS = [
  'yes',
  'no',
  'thanks',
  'ask_for_time',
  'offer_times',
  'received',
  'follow_up',
] as const satisfies readonly DraftIntent[];

const LONGEST_NOTE = 200;
const MOST_TIMES = 6;

/** How the draft is sent: mail names a mail's, and a message's has no tool yet. */
function nextStep(id: number): string {
  const kind = parseDraft(getDb().prepare('SELECT * FROM drafts WHERE id = ?').get(id))?.kind;
  return kind === 'mail.send'
    ? `To propose it, call mail with action "send" and draft ${id}; with action "draft" it waits in the owner's Drafts.`
    : 'Quail has no way yet to send it.';
}

export const draftReplyTool = defineTool({
  name: 'draft_reply',
  description: [
    'Has a reply written to a thread, from that thread alone. It is not sent: it gets a number for mail.',
    'intent says what it says. For offer_times, give in when the times free_time found, as it wrote them.',
    `note: anything else it has to say, at most ${LONGEST_NOTE} characters.`,
  ].join(' '),
  schema: z.object({
    thread: z.string().describe('The thread, as inbox shows it'),
    intent: z.enum(INTENTS),
    when: z.array(z.string()).optional().describe('Times from free_time, as YYYY-MM-DD HH:MM'),
    note: z.string().optional(),
  }),
  risk: 'safe',
  traits: traitsFor({ planMode: 'hidden', runRecord: true }),
  // A refusal is quail's words; the draft's label comes with the result.
  brings: () => QUAIL_SAID,
  label: (a) => `${a.intent} in ${headText(plainLine(a.thread), 60)}`,
  async run({ thread, intent, when, note }, ctx) {
    if (!ctx.background) return NOT_HERE;
    if (isBlank(thread)) return refused('thread is required: the thread, as inbox shows it.');
    if ((when?.length ?? 0) > MOST_TIMES) return refused(`when has at most ${MOST_TIMES} times.`);
    const noted = note === undefined || isBlank(note) ? undefined : note.trim();
    if (noted && noted.length > LONGEST_NOTE) return refused(`note is at most ${LONGEST_NOTE} characters.`);
    if (noted && holdsUnseen(noted))
      return refused('note holds characters that nobody can see. Write it without them.');
    const made = await ctx.background.draft({
      thread: thread.trim(),
      intent,
      ...(when?.length && { when }),
      // What the caller read can be in a note, so the draft has the caller's label too.
      ...(noted && { note: { text: noted, label: ctx.hasRead ?? UNLABELLED } }),
    });
    if ('problem' in made) return refused(made.problem, 'not written');
    return {
      output: [`Draft #${made.id}:`, inItem(made.text), nextStep(made.id)].join('\n'),
      summary: `draft #${made.id}`,
      brings: made.label,
    };
  },
});
