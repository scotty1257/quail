import { describe, expect, it } from 'vitest';
import { parseReport } from '../src/agent/report';

describe('parseReport', () => {
  it('reads a report that is almost JSON: a trailing comma, a raw line break, a code fence', () => {
    const raw = '```json\n{"conclusion":"it leaks\nin close()","evidence":["a.ts:4",],"files":["a.ts"]}\n```';
    expect(parseReport(raw)).toEqual({ conclusion: 'it leaks\nin close()', evidence: ['a.ts:4'], files: ['a.ts'] });
  });

  it('is undefined for a report that was cut off, or that is no JSON at all', () => {
    expect(parseReport('{"conclusion":"it leaks","evidence":["a.ts:4"')).toBeUndefined();
    expect(parseReport('It leaks.')).toBeUndefined();
  });
});
