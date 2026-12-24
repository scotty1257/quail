import { describe, expect, it } from 'vitest';
import { calculateTool } from '../src/tools/calc';
import { tempDir, toolCtx } from './helpers';

const calculate = async (expression: string) => {
  const r = await calculateTool.run({ expression }, toolCtx(tempDir('calc')));
  return typeof r === 'string' ? { output: r } : r;
};

describe('calculate shows the digits it says it has', () => {
  it.each([
    // Whole numbers, past what a double holds
    ['2^64', '= 18446744073709551616'],
    ['9007199254740992 + 1', '= 9007199254740993'],
    ['4111111111111111 * 10', '= 41111111111111110'],
    ['-(10^20) - 1', '= -100000000000000000001'],
    ['25!', '= 15511210043330985984000000'],
    ['12345678901234567890 % 97', '= 3'],
    ['floor(10^17 / 3)', '= 33333333333333333'],
    // Cents
    ['12345678901234 / 100', '= 123456789012.34'],
    ['100000000.123456 + 0', '= 100000000.123456'],
    ['1234567890123456 / 7', '= 176366841446208'],
    ['1234567890123450 / 7', '= 176366841446207.142857'],
    ['round(1.005, 2)', '= 1.01'],
    ['1,234,567.89 * 1000', '= 1234567890'],
    // Decimals without a double's noise
    ['0.1 * 3', '= 0.3'],
    ['0.3 - 0.1 * 3', '= 0'],
    ['1/3', '= 0.333333333333'],
    ['2/3', '= 0.666666666667'],
    ['-1/1024', '= -0.0009765625'],
    ['2^-1', '= 0.5'],
    ['1/10^20', '= 1e-20'],
    // Functions work on doubles
    ['sqrt(16) + 1', '= 5'],
    ['2^0.5', '= 1.41421356237'],
    ['sqrt(2) * 10^12', '= 1414213562373.1'],
    ['pi*2', '= 6.28318530718'],
    ['round(-2.5)', '= -2'],
  ])('%s %s', async (expression, shown) => {
    expect((await calculate(expression)).output).toBe(`${expression} ${shown}`);
  });

  it.each([
    ['exp(50)', '≈ 5.18470552859e+21'],
    ['2^2000 / 2^1000', undefined],
    ['170!', '≈ 7.25741561531e+306'],
    ['sqrt(2) * 10^17', '≈ 1.41421356237e+17'],
  ])('%s is marked as approximate, or refused', async (expression, shown) => {
    const r = await calculate(expression);
    if (shown) expect(r.output).toBe(`${expression} ${shown}`);
    else expect(r).toMatchObject({ isError: true, output: expect.stringContaining('too large') });
  });
});

describe('calculate on what has no result', () => {
  it.each([
    ['1/0', 'Division by zero'],
    ['5 % 0', 'Division by zero'],
    ['0^-1', 'Division by zero'],
    ['1/sin(0)', 'Division by zero'],
    ['(-8)^(1/3)', 'no real result'],
    ['sqrt(-1)', 'sqrt has no real result for -1'],
    ['ln(0)', 'ln has no real result for 0'],
    ['log(8, 1)', 'log has no real result for 8, 1'],
    ['exp(1000)', 'too large'],
    ['9^9^9', 'too large'],
    ['10^400 - 10^400', 'too large'],
    ['1e999', 'too large'],
  ])('%s is an error that says why', async (expression, reason) => {
    const r = await calculate(expression);
    expect(r).toMatchObject({ isError: true });
    expect(r.output).toContain(reason);
    expect(r.output).toContain(`in "${expression}"`);
  });
});
