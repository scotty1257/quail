import { describe, expect, it } from 'vitest';
import { DEFAULTS, MODES } from '../src/config';
import type { GraphCard } from '../src/interaction/card';
import { readCardDisplay } from '../src/interaction/card';
import { createSession, toolsFor } from '../src/modes';
import { graphTool } from '../src/tools/graph';
import { parseArgs, type ToolResult } from '../src/tools/registry';
import { tempDir, toolCtx } from './helpers';

async function graph(given: Record<string, unknown>): Promise<ToolResult> {
  const read = parseArgs(graphTool, given);
  if (!read.ok) throw new Error(read.error);
  return (await graphTool.run(read.args as never, toolCtx(tempDir('graph')))) as ToolResult;
}

describe('graph', () => {
  it('tells the model what each curve does, where they cross, and that the user sees them', async () => {
    const r = await graph({ formulas: 'y = sin(x); x^2/4', from: -5, to: 5 });
    expect(r.output.split('\n')).toEqual([
      'sin(x), for x from -5 to 5: zeros near x = -3.142, 0 and 3.142; peaks near (-4.712, 1) and (1.571, 1); lows near (-1.571, -1) and (4.712, -1).',
      'x^2/4, for x from -5 to 5: a zero near x = 0; no peaks; a low near (0, 0).',
      'sin(x) and x^2/4 cross near (0, 0) and (1.934, 0.9349).',
      'The graph is already on the user’s screen. Don’t call graph for it again. Answer now, in a sentence or two, without naming colours.',
    ]);
    expect(r.isError).toBeFalsy();
    expect(r.summary).toBe('x from -5 to 5');
  });

  it('carries the formulas and both ranges on its card', async () => {
    const { card } = await graph({ formulas: 'f(x) = x^2;\n2x' });
    expect(card).toEqual({ kind: 'graph', formulas: ['x^2', '2x'], x: [-10, 10], y: [-26, 106] });
    expect(readCardDisplay(card)).toEqual(card);
    const { y } = (await graph({ formulas: '1/x' })).card as GraphCard;
    expect(y[1] - y[0]).toBeLessThan(10);
  });

  it('says so when there may be more than it lists, and when there is nothing to list', async () => {
    expect((await graph({ formulas: 'sin(5x)' })).output).toContain('-6.283 and maybe more; peaks');
    expect((await graph({ formulas: 'e^x' })).output).toContain('e^x, for x from -10 to 10: no zeros, peaks or lows.');
  });

  it('lists numbers that read the same once', async () => {
    expect((await graph({ formulas: 'x^2-6.2x+9.61' })).output).toContain(
      ': a zero near x = 3.1; no peaks; a low near',
    );
  });

  it('says where a curve lies on 0, and not that it has no zeros', async () => {
    const said = async (formulas: string) => (await graph({ formulas })).output.split('\n')[0].split(': ')[1];
    expect(await said('max(x,0)')).toBe('on 0 from x = -10 to 0; no peaks; no lows.');
    expect(await said('floor(x)')).toBe('on 0 from x = 0 to 1; no peaks; no lows.');
    expect(await said('0')).toBe('on 0 from x = -10 to 10; no peaks; no lows.');
    expect(await said('max(x,0)*(x-5)')).toMatch(/^on 0 from x = -10 to 0; a zero near x = 5; no peaks; a low near/);
  });

  it('says at which x a curve runs off, and which way on each side', async () => {
    const said = async (formulas: string, more = {}) =>
      (await graph({ formulas, ...more })).output.split('\n')[0].split(': ')[1];
    expect(await said('1/(x-2)')).toBe(
      'no zeros, peaks or lows; runs off at x = 2, down on the left and up on the right.',
    );
    expect(await said('1/x^2')).toBe('no zeros, peaks or lows; runs off at x = 0, up on both sides.');
    expect(await said('tan(x)', { from: -3, to: 3 })).toBe(
      'a zero near x = 0; no peaks; no lows; runs off at x = -1.5708 and 1.5708, up on the left and down on the right.',
    );
    expect(await said('1/(x^2-4)')).toContain(
      '; runs off at x = -2, up on the left and down on the right, and at x = 2, down on the left and up on the right.',
    );
    expect(await said('tan(x)', { from: -50, to: 50 })).toContain(' and maybe more, up on the left');
  });

  it.each(['floor(x)', 'sqrt(x)', 'x^3', 'exp(x)', 'abs(x)/x', 'x!'])('does not say that %s runs off', async (f) => {
    expect((await graph({ formulas: f })).output).not.toContain('runs off');
  });

  it('tells a model how to graph a circle', () => {
    expect(graphTool.description).toContain('"sqrt(4-x^2); -sqrt(4-x^2)"');
  });

  it('answers soon for four formulas that never settle', async () => {
    const wild = (n: number) => `sin(1e9x)${'+sin(9x)'.repeat(18)}+${n}`;
    const started = performance.now();
    const r = await graph({ formulas: [1, 2, 3, 4].map(wild).join(';') });
    expect(r.card).toBeDefined();
    // About 0.1 s on a quiet Mac, and 4 s before the curves shared one allowance. The rest is for a busy one.
    expect(performance.now() - started).toBeLessThan(2500);
  });

  it.each([
    [{ from: 0, to: 20 }, [0, 20]],
    [{ from: 5, to: -5 }, [-5, 5]],
    [{ from: 30 }, [30, 50]],
    [{ from: 2 }, [2, 10]],
    [{ from: 0 }, [0, 10]],
    [{ to: 0 }, [-10, 0]],
    [{ to: -30 }, [-50, -30]],
    [{ to: 3 }, [-10, 3]],
    // Models that fill in every argument send 0 for the ones they don't use.
    [{ from: 0, to: 0 }, [-10, 10]],
    [{ from: '-5', to: '5' }, [-5, 5]],
  ])('draws x over %j', async (range, x) => {
    expect((await graph({ formulas: 'x', ...range })).card).toMatchObject({ x });
  });

  it.each([
    [
      { formulas: 'sqrt(-1-x^2)' },
      'sqrt(-1-x^2) has no value for x from -10 to 10, so there is nothing to draw. Graph another range with from and to, or another formula.',
    ],
    [
      { formulas: 'x; ln(-x^2)' },
      'ln(-x^2) has no value for x from -10 to 10, so there is nothing to draw. Graph another range with from and to, or another formula.',
    ],
    [{ formulas: ' ; ' }, 'There is no formula to graph. Write one, such as x^2.'],
    [
      { formulas: 'x; x+1; x+2; x+3; x+4' },
      'A graph has room for 4 formulas, and these are 5. Leave some out, or call graph again for the rest.',
    ],
    [{ formulas: 'x; t^2' }, 'In "t^2": A graph is drawn against x, and this formula uses "t". Write it with x.'],
    [
      { formulas: 'x^2+y^2=1' },
      'Only formulas of the form y = f(x) can be graphed. Write a circle as two halves, such as sqrt(1-x^2); -sqrt(1-x^2).',
    ],
    [{ formulas: 'x', from: 3, to: 3 }, 'from and to are too close together. Set them further apart.'],
    [{ formulas: 'x', from: 0, to: 1e9 }, 'from and to can be from -1000000 to 1000000. Set them within that.'],
  ])('refuses %j, and says why', async (args, sentence) => {
    const r = await graph(args);
    expect(r).toMatchObject({ output: sentence, summary: sentence, isError: true });
    expect(r.card).toBeUndefined();
  });

  it('keeps a hostile formula out of its answer whole', async () => {
    const r = await graph({ formulas: `x; ${'('.repeat(100_000)}` });
    expect(r.output.length).toBeLessThan(300);
  });

  it('is a tool of chat alone, after calculate, and chat’s prompt says when to use it', () => {
    for (const mode of MODES) {
      const names = toolsFor(mode, DEFAULTS).map((t) => t.name);
      expect(names.includes('graph'), mode).toBe(mode === 'chat');
      if (mode === 'chat') expect(names[names.indexOf('calculate') + 1]).toBe('graph');
      const config = { ...structuredClone(DEFAULTS), local: { ...DEFAULTS.local, start: false } };
      const s = createSession({ config, mode, cwd: tempDir('graph-tool'), model: 'small', skills: false });
      expect(/^- graph: /m.test(String(s.system().content)), mode).toBe(mode === 'chat');
    }
  });
});
