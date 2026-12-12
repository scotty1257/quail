import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { planTool } from '../src/tools/plan';
import type { PlanStep } from '../src/tools/registry';

type Result = { output: string; isError?: boolean };

/** Runs the plan tool against a plan with the given statuses and returns the new statuses and the output. */
async function runPlan(statuses: PlanStep['status'][], args: { start?: number; done?: number }) {
  let plan: PlanStep[] = statuses.map((status, i) => ({ text: `step ${i + 1}`, status }));
  const ctx = {
    cwd: '/',
    config: DEFAULTS,
    signal: new AbortController().signal,
    plan,
    setPlan: (p: PlanStep[]) => {
      plan = p;
    },
  };
  const result = (await planTool.run(args, ctx)) as Result;
  return { statuses: plan.map((s) => s.status), output: result.output };
}

describe('plan tool start', () => {
  it('ticks the earlier steps when the model starts a later one without marking them done', async () => {
    const r = await runPlan(['pending', 'pending', 'pending', 'pending'], { start: 3 });
    expect(r.statuses).toEqual(['done', 'done', 'in_progress', 'pending']);
  });

  it('shows the ticks in the output the model reads', async () => {
    const r = await runPlan(['in_progress', 'pending', 'pending'], { start: 3 });
    expect(r.output).toContain('[x] 1. step 1');
    expect(r.output).toContain('[x] 2. step 2');
    expect(r.output).toContain('[>] 3. step 3');
  });

  it('puts a later in-progress step back to pending', async () => {
    const r = await runPlan(['pending', 'pending', 'in_progress', 'pending'], { start: 2 });
    expect(r.statuses).toEqual(['done', 'in_progress', 'pending', 'pending']);
  });

  it('going back to an earlier step keeps later done steps ticked', async () => {
    const r = await runPlan(['done', 'done', 'done', 'in_progress'], { start: 2 });
    expect(r.statuses).toEqual(['done', 'in_progress', 'done', 'pending']);
  });

  it('works with done and start together', async () => {
    const r = await runPlan(['in_progress', 'pending', 'pending', 'pending'], { done: 1, start: 3 });
    expect(r.statuses).toEqual(['done', 'done', 'in_progress', 'pending']);
  });
});

describe('plan tool done', () => {
  it('marks only that step done and moves on to the next pending step', async () => {
    const r = await runPlan(['pending', 'pending', 'pending'], { done: 2 });
    expect(r.statuses).toEqual(['in_progress', 'done', 'pending']);
  });

  it('keeps the current step when another one is finished', async () => {
    const r = await runPlan(['in_progress', 'pending', 'pending'], { done: 3 });
    expect(r.statuses).toEqual(['in_progress', 'pending', 'done']);
  });
});
