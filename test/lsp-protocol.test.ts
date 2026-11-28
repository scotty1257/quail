import { describe, expect, it } from 'vitest';
import { frame, takeFrames } from '../src/lsp/protocol';

describe('LSP framing', () => {
  it('reads back what it frames, keeping a partial message for the next read', () => {
    const a = frame({ id: 1, result: 'é' });
    const b = frame({ method: 'x' });
    const { bodies, rest } = takeFrames(Buffer.concat([a, b.subarray(0, 10)]));
    expect(bodies.map((s) => JSON.parse(s))).toEqual([{ jsonrpc: '2.0', id: 1, result: 'é' }]);
    expect(takeFrames(Buffer.concat([rest, b.subarray(10)])).bodies).toEqual([
      JSON.stringify({ jsonrpc: '2.0', method: 'x' }),
    ]);
  });

  it('skips a header block without a Content-Length', () => {
    const { bodies, rest } = takeFrames(Buffer.concat([Buffer.from('X-Junk: 1\r\n\r\n'), frame({ id: 2 })]));
    expect(bodies).toHaveLength(1);
    expect(rest.length).toBe(0);
  });
});
