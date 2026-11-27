import { z } from 'zod';
import { defineTool, type PlanStep } from './registry';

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

/** Pull steps out of a Markdown plan: numbered or bulleted lines (checkboxes allowed). */
export function stepsFromText(text: string): PlanStep[] {
  const lines = text.split('\n');
  const items = lines
    .map((l) => l.match(/^\s{0,3}(?:\d+[.)]|[-*+])\s+(?:\[[ xX>]\]\s+)?(.+)$/)?.[1]?.trim())
    .filter((x): x is string => !!x);
  return items.slice(0, 20).map((text) => ({ text: text.replace(/\*\*/g, ''), status: 'pending' }));
}

/**
 * A plan the harness keeps outside the model's head. Small models lose the thread after a few
 * tool calls; quail re-shows the plan on every step and the model just ticks steps off.
 */
export const planTool = defineTool({
  name: 'plan',
  description:
    'Track a multi-step task. First call with steps (one short line each) to write the plan. Then call with start=N when you begin step N and done=N when it is finished. Use it for any task with 3+ steps.',
  schema: z.object({
    steps: z.array(z.string()).optional().describe('The full list of steps (replaces the plan)'),
    start: z.number().optional().describe('Step number you are starting now'),
    done: z.number().optional().describe('Step number you just finished'),
  }),
  risk: 'safe',
  label: (a) =>
    a.steps
      ? `${a.steps.length} steps`
      : [a.done && `✓ ${a.done}`, a.start && `→ ${a.start}`].filter(Boolean).join(' '),
  async run({ steps, start, done }, ctx) {
    let plan = [...(ctx.plan ?? [])].map((s) => ({ ...s }));
    if (steps?.length)
      plan = steps.map((text) => ({ text: String(text).trim(), status: 'pending' as const })).filter((s) => s.text);
    if (!plan.length)
      return { output: 'There is no plan yet. Call plan with steps first.', isError: true, summary: 'no plan' };
    const bad = [done, start].find((n) => n !== undefined && (n < 1 || n > plan.length));
    if (bad !== undefined)
      return {
        output: `There is no step ${bad}; the plan has ${plan.length} steps.`,
        isError: true,
        summary: 'no such step',
      };
    if (done) plan[done - 1].status = 'done';
    if (start) {
      for (const s of plan) if (s.status === 'in_progress') s.status = 'pending';
      plan[start - 1].status = 'in_progress';
    } else if (done) {
      // Moving on: the next pending step becomes current.
      const next = plan.findIndex((s) => s.status === 'pending');
      if (next >= 0 && !plan.some((s) => s.status === 'in_progress')) plan[next].status = 'in_progress';
    }
    ctx.setPlan?.(plan);
    const p = planProgress(plan);
    const finished = p.done === p.total;
    return {
      output: `${renderPlan(plan)}\n${finished ? 'All steps done — verify the result and summarize for the user.' : `Next: step ${p.current ?? plan.findIndex((s) => s.status !== 'done') + 1}.`}`,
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
  label: () => 'present plan',
  async run({ plan }) {
    return { output: plan, summary: 'plan' };
  },
});
