import { z } from 'zod';
import type { Finished } from '../../autonomy/background';
import { QUAIL_SAID } from '../../autonomy/label';
import { holdsUnseen, isBlank } from '../../util/text';
import { defineTool, traitsFor } from '../registry';
import { NOT_HERE, refused } from './records';

/**
 * Ends a background run (docs/superpowers/specs/2026-12-27-assistant/01-core.md, 9.3): what it says goes to the row of
 * `runs`, and in a mission's step what it came to goes to RunEnd.finished. The schema is the same bytes for every
 * purpose, so a run that isn't a mission's is refused what is a mission's.
 */

const OUTCOMES = ['done', 'more', 'waiting', 'blocked'] as const satisfies readonly Finished['outcome'][];
const LONGEST_SAID = 2000;
const LONGEST_WHY = 200;
const MOST_PICKS = 10;

export const FINISHED = 'Finished.';
export const ONLY_A_MISSION = "outcome, why and picks are for a mission's step. Leave them out.";

export const finishTool = defineTool({
  name: 'finish',
  description:
    'Ends this run. said: what you did or found, in a few plain sentences for the owner. In a mission also outcome, and why when it is blocked.',
  schema: z.object({
    said: z.string().optional(),
    outcome: z.enum(OUTCOMES).optional(),
    why: z.string().optional(),
    picks: z.array(z.string()).optional(),
  }),
  risk: 'safe',
  traits: traitsFor({ planMode: 'hidden', runRecord: true }),
  brings: () => QUAIL_SAID,
  label: (a) => a.outcome ?? '',
  async run({ said = '', outcome, why, picks }, ctx) {
    const host = ctx.background;
    if (!host) return NOT_HERE;
    const isMission = !!host.run.mission || host.run.purpose === 'mission';
    // A small model fills in what it doesn't use with "" or []: that says nothing.
    const asMission = outcome !== undefined || !isBlank(why ?? '') || !!picks?.length;
    if (asMission && !isMission) return refused(ONLY_A_MISSION);
    if (asMission && outcome === undefined) return refused('outcome is required with why or picks.');
    const text = said.trim();
    if (text.length > LONGEST_SAID) return refused(`said is at most ${LONGEST_SAID} characters.`);
    if (holdsUnseen(text) || holdsUnseen(why ?? '')) return refused('Write it without characters that nobody can see.');
    if ((why?.length ?? 0) > LONGEST_WHY) return refused(`why is at most ${LONGEST_WHY} characters.`);
    if ((picks?.length ?? 0) > MOST_PICKS) return refused(`picks has at most ${MOST_PICKS}.`);
    const as: Finished | undefined = outcome && {
      outcome,
      ...(why?.trim() && { why: why.trim() }),
      picks: picks ?? [],
    };
    host.finish(text, as);
    return { output: FINISHED, summary: outcome ?? 'finished' };
  },
});
