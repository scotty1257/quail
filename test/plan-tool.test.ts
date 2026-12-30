import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { planTool } from '../src/tools/plan';
import type { PlanStep } from '../src/tools/registry';
import { HOLDS_NOTHING } from './helpers';

type Result = { output: string; isError?: boolean };

/** Runs the plan tool against a plan with the given statuses and returns the new statuses and the output. */
async function runPlan(statuses: PlanStep['status'][], args: { start?: number; done?: number }) {
  let plan: PlanStep[] = statuses.map((status, i) => ({ text: `step ${i + 1}`, status }));
  const ctx = {
    cwd: '/',
    config: DEFAULTS,
    signal: new AbortController().signal,
    ...HOLDS_NOTHING,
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

/** A plan context that keeps what the tool sets, so a test can make several calls in a row. */
function planSession() {
  const ctx = {
    cwd: '/',
    config: DEFAULTS,
    signal: new AbortController().signal,
    ...HOLDS_NOTHING,
    plan: undefined as PlanStep[] | undefined,
    setPlan: (p: PlanStep[]) => {
      ctx.plan = p;
    },
  };
  const call = async (args: { steps?: string[]; start?: number; done?: number }) =>
    (await planTool.run(args, ctx)) as Result;
  return { ctx, call };
}

describe('plan tool sent the same plan again', () => {
  it('the same steps again leave the plan as it is', async () => {
    const { ctx, call } = planSession();
    await call({ steps: ['A', 'B'] });
    await call({ start: 1 });
    const r = await call({ steps: ['A', 'B'] });
    expect(ctx.plan?.map((s) => s.status)).toEqual(['in_progress', 'pending']);
    expect(r.output.startsWith('Plan unchanged.')).toBe(true);
    expect(r.isError).toBeFalsy();
  });

  it('compares the steps after trimming them', async () => {
    const { ctx, call } = planSession();
    await call({ steps: ['A', 'B'] });
    await call({ done: 1 });
    const r = await call({ steps: [' A ', 'B\n'] });
    expect(ctx.plan?.map((s) => s.status)).toEqual(['done', 'in_progress']);
    expect(r.output.startsWith('Plan unchanged.')).toBe(true);
  });

  it('different steps still replace the plan', async () => {
    const { ctx, call } = planSession();
    await call({ steps: ['A', 'B'] });
    await call({ start: 2 });
    const r = await call({ steps: ['A', 'C'] });
    expect(ctx.plan?.map((s) => s.text)).toEqual(['A', 'C']);
    expect(ctx.plan?.map((s) => s.status)).toEqual(['pending', 'pending']);
    expect(r.output).not.toContain('Plan unchanged.');
  });

  it('the same steps with start still move to that step', async () => {
    const { ctx, call } = planSession();
    await call({ steps: ['A', 'B'] });
    await call({ start: 1 });
    await call({ steps: ['A', 'B'], start: 2 });
    expect(ctx.plan?.map((s) => s.status)).toEqual(['done', 'in_progress']);
  });

  it('start on the step already in progress says so', async () => {
    const { ctx, call } = planSession();
    await call({ steps: ['A', 'B'] });
    await call({ start: 1 });
    const r = await call({ start: 1 });
    expect(r.isError).toBeFalsy();
    expect(r.output.startsWith('Step 1 is already in progress.')).toBe(true);
    expect(ctx.plan?.map((s) => s.status)).toEqual(['in_progress', 'pending']);
  });
});

// Models that fill in every parameter send 0 for the ones they don't use, and some number sub-steps 1.5 (#319).
describe('plan tool sent a number that is no step', () => {
  it.each([0, -1])('start and done %d count as left out, so the new plan is saved', async (n) => {
    const { ctx, call } = planSession();
    const r = await call({ steps: ['A', 'B'], start: n, done: n });
    expect(r.isError).toBeFalsy();
    expect(r.output).toContain('[ ] 1. A');
    expect(ctx.plan?.map((s) => s.text)).toEqual(['A', 'B']);
  });

  it('0 beside a real step number leaves only the real one', async () => {
    const { ctx, call } = planSession();
    await call({ steps: ['A', 'B'], start: 1, done: 0 });
    expect(ctx.plan?.map((s) => s.status)).toEqual(['in_progress', 'pending']);
    await call({ start: 0, done: 1 });
    expect(ctx.plan?.map((s) => s.status)).toEqual(['done', 'in_progress']);
  });

  it('the same steps with start and done 0 are still "unchanged"', async () => {
    const { call } = planSession();
    await call({ steps: ['A', 'B'], start: 1 });
    expect((await call({ steps: ['A', 'B'], start: 0, done: 0 })).output.startsWith('Plan unchanged.')).toBe(true);
  });

  it.each([{ start: 1.5 }, { done: 1.5 }, { start: 0.5 }, { start: 3 }, { done: 1, start: 2.5 }])(
    '%j is refused with the valid range, and the plan stays as it was',
    async (args) => {
      const { ctx, call } = planSession();
      await call({ steps: ['A', 'B'], start: 1 });
      const before = structuredClone(ctx.plan);
      const r = await call(args);
      expect(r.isError).toBe(true);
      expect(r.output).toMatch(/^There is no step [\d.]+: the steps are numbered 1 to 2\./);
      expect(ctx.plan).toEqual(before);
    },
  );

  it('new steps sent with a bad number are not saved, and the answer says so', async () => {
    const { ctx, call } = planSession();
    const r = await call({ steps: ['A', 'B', 'C'], start: 1.5 });
    expect(r.output).toBe(
      'There is no step 1.5: the steps are numbered 1 to 3. Nothing was changed; send the call again with a step from 1 to 3, or leave that number out.',
    );
    expect(ctx.plan).toBeUndefined();
  });
});

describe('plan tool description', () => {
  it('says when to use it without a step count', () => {
    expect(planTool.description).not.toContain('3+ steps');
    expect(planTool.description).toContain('Use it when the task has several separate parts.');
  });
});
