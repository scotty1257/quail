import { z } from 'zod';
import { defineTool, givenNumber, type PlanStep, traitsFor } from './registry';

const mark: Record<PlanStep['status'], string> = { pending: '[ ]', in_progress: '[>]', done: '[x]' };

export function renderPlan(steps: PlanStep[]): string {
  return steps.map((s, i) => `${mark[s.status]} ${i + 1}. ${s.text}`).join('\n');
}

export function planProgress(steps: PlanStep[]): { done: number; total: number; current?: number } {
  const cur = steps.findIndex((s) => s.status === 'in_progress');
  return {
    done: steps.filter((s) => s.status === 'done').length,
    total: steps.length,
    current: cur >= 0 ? cur + 1 : undefined,
  };
}

/**
 * The `rows` steps of a plan to show where it doesn't fit whole: those around the current one, which is the one in
 * progress or else the first not done. `at` is its number, from 1.
 */
export function planWindow(steps: PlanStep[], rows: number): { at: number; steps: PlanStep[] } {
  const at = planProgress(steps).current ?? steps.findIndex((s) => s.status !== 'done') + 1;
  const from = Math.max(0, Math.min(at - 1 - Math.floor(rows / 2), steps.length - rows));
  return { at, steps: steps.slice(from, from + rows) };
}

/**
 * A list line: indent, optional heading hashes and bold markers, then a number ("1.", "1)", "Step 1:") or a bullet,
 * then an optional checkbox. Group 2 is set only for numbered items.
 */
const LIST_LINE = /^(\s*)(?:#{1,6}\s+)?(?:\*\*)?(?:(\d+[.)]|step\s+\d+[:.)])|[-*+])\s+(?:\[[ xX>]\]\s+)?(.+)$/i;

type ListItem = { text: string; indent: number; numbered: boolean };

function listItems(text: string): ListItem[] {
  return text.split('\n').flatMap((line) => {
    const m = line.match(LIST_LINE);
    const itemText = m?.[3].replace(/\*\*/g, '').trim();
    if (!m || !itemText) return [];
    return [{ text: itemText, indent: m[1].length, numbered: m[2] !== undefined }];
  });
}

/** The items at the smallest indent: sub-bullets under a step are details, not steps. */
function topLevelItems(items: ListItem[]): ListItem[] {
  if (!items.length) return [];
  const top = Math.min(...items.map((i) => i.indent));
  return items.filter((i) => i.indent === top);
}

/** Pull steps out of a Markdown plan: the top-level list items, numbered or bulleted (checkboxes allowed). */
export function stepsFromText(text: string): PlanStep[] {
  return topLevelItems(listItems(text))
    .slice(0, 20)
    .map((i) => ({ text: i.text, status: 'pending' }));
}

/**
 * The top-level items that carry a number ("1.", "1)", "Step 1:"). The plan-mode text fallback uses this, not
 * stepsFromText: a plain bullet list is an answer, not a plan.
 */
export function numberedSteps(text: string): PlanStep[] {
  return topLevelItems(listItems(text))
    .filter((i) => i.numbered)
    .slice(0, 20)
    .map((i) => ({ text: i.text, status: 'pending' }));
}

/** True when the new steps, trimmed, are the plan's steps in the same order. */
function sameSteps(plan: PlanStep[], steps: string[]): boolean {
  return plan.length === steps.length && plan.every((s, i) => s.text === steps[i]);
}

/**
 * The line that tells the model its call changed nothing, so it moves on instead of sending it again: a start on the
 * step already in progress, or the same steps with no start or done.
 */
function repeatNote(startedAgain: number | undefined, sameStepsOnly: boolean): string {
  if (startedAgain) return `Step ${startedAgain} is already in progress.\n`;
  return sameStepsOnly ? 'Plan unchanged.\n' : '';
}

/**
 * A plan the harness keeps outside the model's head. Small models lose the thread after a few
 * tool calls; quail re-shows the plan on every step and the model just ticks steps off. start=N also ticks every
 * earlier step, because models often skip the done calls when they move on. The calls are idempotent: local models
 * often resend the plan they already wrote, or start the step they are on, and neither should reset their progress.
 * A start or done of 0 or less counts as left out. Any other number that is no step, such as 1.5, refuses the whole
 * call and changes nothing.
 */
export const planTool = defineTool({
  name: 'plan',
  description:
    'Track a multi-step task. First call with steps (one short line each) to write the plan. Then call with start=N when you begin step N and done=N when it is finished. Use it when the task has several separate parts.',
  schema: z.object({
    steps: z.array(z.string()).optional().describe('The full list of steps (replaces the plan)'),
    start: z.number().optional().describe('Step number you are starting now'),
    done: z.number().optional().describe('Step number you just finished'),
  }),
  risk: 'safe',
  traits: traitsFor({ touchesPlan: true, planMode: 'hidden' }),
  label: (a) =>
    a.steps
      ? `${a.steps.length} steps`
      : [a.done && `✓ ${a.done}`, a.start && `→ ${a.start}`].filter(Boolean).join(' '),
  async run({ steps, ...numbers }, ctx) {
    const start = givenNumber(numbers.start);
    const done = givenNumber(numbers.done);
    let plan = [...(ctx.plan ?? [])].map((s) => ({ ...s }));
    const newSteps = (steps ?? []).map((text) => String(text).trim()).filter(Boolean);
    const unchanged = newSteps.length > 0 && sameSteps(plan, newSteps);
    if (newSteps.length && !unchanged) plan = newSteps.map((text) => ({ text, status: 'pending' as const }));
    if (!plan.length)
      return { output: 'There is no plan yet. Call plan with steps first.', isError: true, summary: 'no plan' };
    const bad = [done, start].find((n) => n !== undefined && !(Number.isInteger(n) && n <= plan.length));
    if (bad !== undefined)
      return {
        output: `There is no step ${bad}: the steps are numbered 1 to ${plan.length}. Nothing was changed; send the call again with a step from 1 to ${plan.length}, or leave that number out.`,
        isError: true,
        summary: 'no such step',
      };
    const alreadyStarted = !!start && !done && plan[start - 1].status === 'in_progress';
    if (done) plan[done - 1].status = 'done';
    if (start) {
      // Local models often start step N without ever calling done for the steps before it. Moving on means those are
      // finished, so tick them; otherwise the plan shows ○ ○ ▸ ○ and the model reads its own work as undone.
      // Going back to an earlier step leaves later done steps alone.
      plan.forEach((s, i) => {
        if (i < start - 1) s.status = 'done';
        else if (s.status === 'in_progress') s.status = 'pending';
      });
      plan[start - 1].status = 'in_progress';
    } else if (done) {
      // Moving on: the next pending step becomes current.
      const next = plan.findIndex((s) => s.status === 'pending');
      if (next >= 0 && !plan.some((s) => s.status === 'in_progress')) plan[next].status = 'in_progress';
    }
    ctx.setPlan?.(plan);
    const p = planProgress(plan);
    const finished = p.done === p.total;
    const note = repeatNote(alreadyStarted ? start : undefined, unchanged && !start && !done);
    return {
      output: `${note}${renderPlan(plan)}\n${finished ? 'All steps done — verify the result and summarize for the user.' : `Next: step ${p.current ?? plan.findIndex((s) => s.status !== 'done') + 1}.`}`,
      summary: `${p.done}/${p.total} done`,
      display: renderPlan(plan),
    };
  },
});

/** Plan mode only: hand the finished plan to the user for approval. The session handles approval. */
export const exitPlanTool = defineTool({
  name: 'exit_plan',
  description:
    'Plan mode only: when you have investigated enough, present your implementation plan (Markdown, numbered steps) for the user to approve. Nothing is changed until they do.',
  schema: z.object({
    plan: z.string().describe('The plan as Markdown: a one-line goal, then numbered steps naming the files to change'),
  }),
  risk: 'safe',
  traits: traitsFor({ touchesPlan: true, planMode: 'only' }),
  label: () => 'present plan',
  async run({ plan }) {
    return { output: plan, summary: 'plan' };
  },
});
