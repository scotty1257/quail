import { describe, expect, it } from 'vitest';
import { memoryLine } from '../src/modes';

describe('memoryLine', () => {
  it('prints a short memory whole', () => {
    expect(memoryLine({ text: 'Lives in Leeds.', id: 7 })).toBe('- Lives in Leeds. (#7)');
  });

  it('cuts a long memory to 1000 characters and says so', () => {
    const line = memoryLine({ text: 'x'.repeat(20_000), id: 8 });
    expect(line).toBe(`- ${'x'.repeat(1000)}… (shortened) (#8)`);
  });
});
