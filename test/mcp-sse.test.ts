import { describe, expect, it } from 'vitest';
import { sseData } from '../src/mcp/http';

async function* chunks(...parts: string[]) {
  for (const p of parts) yield new TextEncoder().encode(p);
}

describe('MCP server-sent events', () => {
  it('joins data lines per event across chunk boundaries and skips events without data', async () => {
    const out: string[] = [];
    for await (const d of sseData(chunks('event: ping\r\n\r\ndata: {"a":', '1}\n\ndata: x\ndata:y\n\n', 'data: tail')))
      out.push(d);
    expect(out).toEqual(['{"a":1}', 'x\ny']);
  });
});
