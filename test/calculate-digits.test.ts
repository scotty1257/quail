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
    ['7^300 % 10', '= 1'],
    ['(2^500+1) - 2^500', '= 1'],
    ['10^400 - 10^400', '= 0'],
    ['2^4090 % 7', '= 2'],
    ['10^100', '= 1e+100'],
    ['-(10^120)', '= -1e+120'],
    ['1e999', '= 1e+999'],
    // Cents
    ['12345678901234 / 100', '= 123456789012.34'],
    ['100000000.123456 + 0', '= 100000000.123456'],
    ['1234567890123456 / 7', '= 176366841446208'],
    ['1234567890123450 / 7', '≈ 176366841446207.142857'],
    ['round(1.005, 2)', '= 1.01'],
    ['1,234,567.89 * 1000', '= 1234567890'],
    // Decimals without a double's noise
    ['0.1 * 3', '= 0.3'],
    ['0.3 - 0.1 * 3', '= 0'],
    ['1/3', '≈ 0.333333333333'],
    ['2/3', '≈ 0.666666666667'],
    ['-(1/3)', '≈ -0.333333333333'],
    ['1/3 * 3', '= 1'],
    ['100 * 1.1^10', '= 259.37424601'],
    ['-1/1024', '= -0.0009765625'],
    ['2^-1', '= 0.5'],
    ['1/10^20', '= 1e-20'],
    ['0.5^2000', '≈ 8.70980981622e-603'],
    // Functions work on doubles, and their result is exact only when undoing them gives the argument
    ['sqrt(16) + 1', '= 5'],
    ['sqrt(1.21)', '= 1.1'],
    ['cbrt(-27)', '= -3'],
    ['8^(1/3)', '= 2'],
    ['log(1000, 10)', '= 3'],
    ['log2(1/8)', '= -3'],
    ['hypot(3, 4)', '= 5'],
    ['exp(0) + cos(0) + ln(1)', '= 2'],
    ['cos(1e-9)', '≈ 1'],
    ['2^0.5', '≈ 1.41421356237'],
    ['sqrt(2)^2', '≈ 2'],
    ['sqrt(2) * 10^12', '≈ 1414213562373.1'],
    ['pi*2', '≈ 6.28318530718'],
    // Rounding
    ['round(-2.5)', '= -2'],
    ['round(pi, 2)', '= 3.14'],
    ['round(1000 * 1.05^10.5, 2)', '= 1669.12'],
    ['floor(sqrt(50))', '= 7'],
    ['floor(sqrt(2)^2)', '≈ 2'],
    // Nothing times a rounded number is still nothing, as in the interest on an empty account
    ['ceil(0 * pi)', '= 0'],
    ['floor((500 - 500) * (1 + 0.0425/12)^360)', '= 0'],
    ['floor(ln(1) / ln(2))', '= 0'],
    // These are 0, but come out as a tiny number on one side of it, so the 1 may be wrong
    ['ceil(sin(pi))', '≈ 1'],
    ['ceil(sqrt(2) * sqrt(2) - 2)', '≈ 1'],
    ['ceil(1000000 * (1.05^0.5)^2 - 1050000)', '≈ 1'],
    ['abs((3 - 10) / 10^400)', '= 7e-400'],
  ])('%s %s', async (expression, shown) => {
    expect((await calculate(expression)).output).toBe(`${expression} ${shown}`);
  });

  it.each([
    ['exp(50)', '≈ 5.18470552859e+21'],
    ['floor(exp(50))', '≈ 5.18470552859e+21'],
    ['2^2000 / 2^1000', '≈ 1.07150860719e+301'],
    ['2^2000', '≈ 1.14813069527e+602'],
    ['170!', '≈ 7.25741561531e+306'],
    ['sqrt(2) * 10^17', '≈ 1.41421356237e+17'],
  ])('%s is marked as approximate', async (expression, shown) => {
    expect((await calculate(expression)).output).toBe(`${expression} ${shown}`);
  });
});

describe('calculate on what has no result', () => {
  it.each([
    ['1/0', "Can't divide by zero"],
    ['5 % 0', "Can't divide by zero"],
    ['0^-1', "Can't divide by zero"],
    ['1/sin(0)', "Can't divide by zero"],
    ['(-8)^(1/3)', 'no real result'],
    ['sqrt(-1)', 'sqrt has no real result for -1'],
    ['ln(0)', 'ln has no real result for 0'],
    ['log(8, 1)', 'log has no real result for 8, 1'],
    ['exp(1000)', 'too large'],
    ['9^9^9', 'too large'],
    ['1e9999', 'too large'],
    ['2^5000', 'too large'],
    ['ln(10^400)', "ln can't work with a number this large"],
    ['ln(0.5^2000)', "ln can't work with a number this small"],
    // Only the first digits of these are known, so a digit at the other end would be made up
    ['exp(50) % 10', 'No remainder can be taken of a number this large'],
    ['10^30 % pi', 'No remainder can be taken of a number this large'],
    ['(exp(50) + 1) - exp(50)', 'too large and too close to each other'],
    ['1/(sqrt(2) - sqrt(2))', 'too small to tell from zero'],
    ['ceil((0.00000024**16)**21)', "ceil can't work with a number too small to tell from zero"],
    ['floor(-(0.5^5000))', 'too small to tell from zero'],
  ])('%s is an error that says why', async (expression, reason) => {
    const r = await calculate(expression);
    expect(r).toMatchObject({ isError: true });
    expect(r.output).toContain(reason);
    expect(r.output).toContain(`in "${expression}"`);
    // The one line the owner sees says why too, and not that the expression is invalid.
    expect(r.output).toContain(`${r.summary} at position`);
    expect(r.summary).toContain(reason);
  });
});
