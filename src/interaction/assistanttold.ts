import { clockSaid } from '../autonomy/said';
import { daySaid } from '../autonomy/words';
import { inOneLine } from '../util/text';
import type { AssistantView, NudgeCan, NudgeView, WantView } from './assistant';
import { type ListedRow, titleOf } from './assistantcard';

/**
 * What /assistant and `quail assistant` both print about what quail said by itself, why, and what it watches for
 * (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 1.3). A title and a wish can be a stranger's words:
 * each stands on one line with what can't be seen in it written out. `how`: the command, as it is typed here.
 */

/** A list with its heading, as a surface draws it. */
export interface ToldList {
  heading: string;
  rows: ListedRow[];
}

const withRows = (lists: ToldList[]): ToldList[] => lists.filter(({ rows }) => rows.length > 0);

/** "A yes is ready: quail assistant yes 12". */
const cardsSaid = ({ effects }: NudgeView, how: string): string =>
  effects.map((e) => `${titleOf(e)} waits for your yes: ${how} yes ${e.id}`).join(' · ');

const toldRow = (n: NudgeView, now: number, how: string): ListedRow => ({
  id: n.id,
  title: `${clockSaid(n.at, now)}  ${inOneLine(n.title)}`,
  hint: [inOneLine(n.text), cardsSaid(n, how)].filter(Boolean).join(' · '),
});

/** What quail said and the owner has not answered, what was there before it, and what it is quiet about. */
export function toldLists({ initiative, now }: AssistantView, how: string): ToldList[] {
  const { told = [], quiet = [] } = initiative ?? {};
  const rows = (some: NudgeView[]) => some.map((n) => toldRow(n, now, how));
  return withRows([
    {
      heading: `For you   (${how} why <number>, done <number>, later <number>, quiet <number>)`,
      rows: rows(told.filter(({ old }) => !old)),
    },
    { heading: 'From before quail was set up', rows: rows(told.filter(({ old }) => old)) },
    {
      heading: `What it stays quiet about, or tells you sooner   (${how} loud <number> takes one back)`,
      rows: quiet.map(({ id, said }) => ({ id, title: inOneLine(said), hint: '' })),
    },
  ]);
}

export const NOTHING_TOLD = 'Quail has told you nothing that you have not answered.';
export const NO_SUMMARY = 'There is no summary yet.';
export const noSuchNudge = (id: number, how: string): string =>
  `Quail has nothing under the number ${id}. ${how} told lists what it told you.`;

/** "2 for you", for the line that says how the assistant stands. */
export function forYouSaid({ initiative }: AssistantView, how: string): string | undefined {
  const count = initiative?.told.filter(({ old }) => !old).length;
  return count ? `${count} for you: ${how} told` : undefined;
}

/** The words that are typed for what can be pressed. Tell me sooner has none: the page has it. */
const WORD: Partial<Record<NudgeCan, string>> = { done: 'done', later: 'later', quiet: 'quiet', draft: 'draft' };

/** All of one thing quail said. */
export function toldText(n: NudgeView, now: number, how: string): string {
  const can = n.can.flatMap((c) => (WORD[c] ? [`${WORD[c]} ${n.id}`] : []));
  const rows = [
    `${clockSaid(n.at, now)}  ${inOneLine(n.title)}`,
    ...(n.text ? [`  ${inOneLine(n.text)}`] : []),
    ...(n.effects.length ? [cardsSaid(n, how)] : []),
  ];
  const parts = [rows.join('\n'), whyText(n), ...(can.length ? [`${how} ${can.join(', or ')}`] : [])];
  return parts.join('\n\n');
}

/** Why quail said it, and why then, a line each. */
export const whyText = ({ why }: NudgeView): string => why.map(inOneLine).join('\n');

const wantRow = ({ id, words, who, when, until, missingBy }: WantView): ListedRow => ({
  id,
  title: inOneLine(words),
  hint: [
    who && `From ${inOneLine(who)}.`,
    inOneLine(when),
    `Until ${daySaid(until)}.`,
    missingBy !== undefined && `Says so if it hasn't come by the end of ${daySaid(missingBy - 1)}.`,
  ]
    .filter(Boolean)
    .join(' '),
});

/** What quail watches the mail for; undefined for nothing. */
export const watchingList = ({ initiative }: AssistantView, how: string): ToldList | undefined =>
  withRows([
    { heading: `Quail watches for   (${how} unwatch <number>)`, rows: (initiative?.watching ?? []).map(wantRow) },
  ])[0];

/** What was done about how loud something is, with how to take it back. */
export const withUndo = (text: string, tone: number | undefined, how: string): string =>
  tone === undefined ? text : `${text} To undo: ${how} loud ${tone}`;
