import { z } from 'zod';
import { QUAIL_SAID, savable, UNLABELLED } from '../../autonomy/label';
import { getDb } from '../../store/db';
import { holdsUnseen, isBlank, plainLine } from '../../util/text';
import { defineTool, type ToolResult, traitsFor } from '../registry';
import { NOT_HERE, ONLY_IN_THE_BACKGROUND, refused, runnerOf } from './records';

/**
 * Asks the owner something, for them to answer when they come by (docs/superpowers/specs/2026-12-27-assistant/01-core.md,
 * section 8): a row of `questions`, which the Assistant page shows and the desk answers. The run doesn't wait for it: an
 * answer is an inbox row that wakes its feature again. The schema is the same bytes for every purpose; what belongs to a
 * mission alone is refused elsewhere (spec-missions 7.4).
 */

export const ASKED = 'Asked. The owner will answer later; do not wait for it in this run.';
export const NOT_IN_A_MISSION = 'people and look_for are for the questions of a mission. Leave them out.';
/** A mission asks with them once spec-missions' picks are built: until then nothing would come of them. */
export const NOT_YET = "Quail can't do this yet.";

const LONGEST_QUESTION = 400;
const LONGEST_CHOICE = 80;
const LONGEST_OTHERWISE = 200;
const DEFAULT_DAYS = 7;
const MOST_DAYS = 30;
/** Open at once: one for each run, and four for a mission. */
const MOST_OF_A_MISSION = 4;

const OPEN_OF_RUN = "SELECT count(*) AS n FROM questions WHERE state = 'open' AND run = ?";
const OPEN_OF_MISSION = "SELECT count(*) AS n FROM questions WHERE state = 'open' AND runner = 'missions' AND ref = ?";
const ASK = `INSERT INTO questions (runner, ref, run, text, choices, otherwise, label, until, made, changed)
VALUES (:runner, :ref, :run, :text, :choices, :otherwise, :label, :until, :now, :now)`;

const countOf = (sql: string, value: string): number => Number(getDb().prepare(sql).get(value)?.n);

/** A text the owner reads on the question, as one line; why it can't be, as `problem`. */
function line(name: string, text: string, most: number): string | { problem: string } {
  const said = plainLine(text).trim();
  if (holdsUnseen(text)) return { problem: `${name} holds characters that nobody can see. Write it without them.` };
  if (!said) return { problem: `${name} is empty.` };
  return said.length > most ? { problem: `${name} is at most ${most} characters.` } : said;
}

type Asked = { question: string; choices?: string[]; otherwise?: string; days?: number };

/** The question as it is kept, or why it can't be asked. */
function kept({ question, choices = [], otherwise, days = DEFAULT_DAYS }: Asked) {
  if (holdsUnseen(question))
    return { problem: 'question holds characters that nobody can see. Write it without them.' };
  const text = question.trim();
  if (!text) return { problem: 'question is required.' };
  if (text.length > LONGEST_QUESTION) return { problem: `question is at most ${LONGEST_QUESTION} characters.` };
  if (choices.length === 1 || choices.length > 5) return { problem: 'choices are 2 to 5, or none.' };
  const said = choices.map((choice, i) => line(`choice ${i + 1}`, choice, LONGEST_CHOICE));
  const wrong = said.find((choice) => typeof choice !== 'string');
  if (wrong) return wrong as { problem: string };
  const other =
    otherwise === undefined || isBlank(otherwise) ? undefined : line('otherwise', otherwise, LONGEST_OTHERWISE);
  if (other && typeof other !== 'string') return other;
  if (!Number.isInteger(days) || days < 1 || days > MOST_DAYS) return { problem: `days is 1 to ${MOST_DAYS}.` };
  return { text, choices: said as string[], otherwise: other, days };
}

export const askLaterTool = defineTool({
  name: 'ask_later',
  description: [
    'Asks the owner a question they answer later, on the Assistant page. This run does not get the answer.',
    'choices: 2 to 5 short answers to pick from, or none. otherwise: what quail does when nobody answers in days days.',
  ].join(' '),
  schema: z.object({
    question: z.string(),
    choices: z.array(z.string()).optional(),
    otherwise: z.string().optional(),
    days: z.number().int().optional().describe(`How long the owner has to answer; ${DEFAULT_DAYS} when left out`),
    people: z.array(z.string()).optional().describe('In a mission: for each choice, the handle it is about, or ""'),
    look_for: z.string().optional().describe('In a mission: a web search to agree to, in place of choices'),
  }),
  risk: 'safe',
  traits: traitsFor({ planMode: 'hidden', runRecord: true }),
  brings: () => QUAIL_SAID,
  label: (a) => plainLine(a.question).slice(0, 60),
  async run(a, ctx): Promise<ToolResult> {
    const run = ctx.background?.run;
    if (!run) return NOT_HERE;
    const runner = runnerOf(run);
    if (!runner) return refused(ONLY_IN_THE_BACKGROUND, 'not here');
    const isMission = runner === 'missions';
    const extra = !!a.people?.some((handle) => !isBlank(handle)) || !isBlank(a.look_for ?? '');
    if (extra) return refused(isMission ? NOT_YET : NOT_IN_A_MISSION);
    const question = kept(a);
    if ('problem' in question) return refused(question.problem);
    if (countOf(OPEN_OF_RUN, run.id)) return refused('This run has asked its question already. Go on without another.');
    if (isMission && countOf(OPEN_OF_MISSION, run.ref) >= MOST_OF_A_MISSION)
      return refused(
        `${MOST_OF_A_MISSION} questions of this mission wait for the owner already. Go on without another.`,
      );
    const now = Date.now();
    getDb()
      .prepare(ASK)
      .run({
        ...{ runner, ref: run.ref, run: run.id, text: question.text, choices: JSON.stringify(question.choices) },
        ...{ otherwise: question.otherwise ?? null, now, until: now + question.days * 86_400_000 },
        // Whose words led to it: the owner is told before they answer.
        label: JSON.stringify(savable(ctx.hasRead ?? UNLABELLED)),
      });
    return { output: ASKED, summary: 'asked' };
  },
});
