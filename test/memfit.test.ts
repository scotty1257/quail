import { describe, expect, it } from 'vitest';
import { fitHint, modelFit } from '../src/memfit';

const GiB = 2 ** 30;
describe('modelFit', () => {
  it('matches what a 24 GB Mac can load', () => {
    const ram = 24 * GiB;
    expect(modelFit(6.6e9, ram)).toBe('ok'); // a 9B Q4
    expect(modelFit(12e9, ram)).toBe('tight');
    expect(modelFit(13.8e9, ram)).toBe('tight'); // gpt-oss:20b: loads fully on the GPU at 32k context
    expect(modelFit(18e9, ram)).toBe('too-big'); // the 27B that ran out of memory
    expect(fitHint(18e9, ram)).toBe('too big for 24 GB RAM');
    expect(fitHint(2e9, ram)).toBe('');
  });
});
