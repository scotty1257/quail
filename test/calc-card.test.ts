import { describe, expect, it } from 'vitest';
import { calculateTool } from '../src/tools/calc';
import type { ToolContext, ToolResult } from '../src/tools/registry';

const ctx = { cwd: '.', signal: new AbortController().signal } as ToolContext;
const calculate = async (expression: string) => (await calculateTool.run({ expression }, ctx)) as ToolResult;

describe('calculate carries a calc card', () => {
  it('has a line per part, with a rounded result marked and an exact one bare', async () => {
    const r = await calculate('sqrt(2); 3^10');
    expect(r.card).toEqual({
      kind: 'calc',
      lines: [
        { expression: 'sqrt(2)', result: '≈ 1.41421356237' },
        { expression: '3^10', result: '59049' },
      ],
    });
  });

  it('counts the parts past the eight it shows', async () => {
    const r = await calculate(Array.from({ length: 10 }, (_, i) => `${i}+1`).join(';'));
    expect(r.card).toMatchObject({ kind: 'calc', more: 2 });
    expect(r.output.split('\n')).toHaveLength(10);
  });

  it('leaves the text and the summary as they were', async () => {
    const two = await calculate(' sqrt(2) ; 3^10 ');
    expect(two.output).toBe('sqrt(2) ≈ 1.41421356237\n3^10 = 59049');
    expect(two.summary).toBe('2 results');
    const one = await calculate('1,200 * 2');
    expect(one.output).toBe('1,200 * 2 = 2400');
    expect(one.summary).toBe('1,200 * 2 = 2400');
    expect(one.card).toEqual({ kind: 'calc', lines: [{ expression: '1,200 * 2', result: '2400' }] });
  });

  it.each(['2 +', 'sqrt(2); nope(1)', ';'])('has no card for %j, which has no result to show', async (expression) => {
    expect((await calculate(expression)).card).toBeUndefined();
  });
});
