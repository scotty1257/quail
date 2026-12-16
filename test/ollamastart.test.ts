import { describe, expect, it } from 'vitest';
import { startOllama } from '../src/models/ollamastart';
import { isLocalHost } from '../src/util/http';

describe('startOllama', () => {
  it('only starts servers on this machine', async () => {
    expect(isLocalHost('http://127.0.0.1:11434')).toBe(true);
    expect(isLocalHost('localhost:11434')).toBe(true);
    expect(isLocalHost('http://gpu-box.lan:11434')).toBe(false);
    expect(await startOllama('http://gpu-box.lan:11434')).toBe(false);
  });
});

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pullLine, pullModel } from '../src/models/ollamastart';

describe('pull', () => {
  it('formats progress', () => {
    expect(pullLine('m', { status: 'pulling manifest' })).toBe('m  pulling manifest');
    expect(pullLine('m', { status: 'pulling abc', completed: 1e9, total: 2e9 }, 10)).toBe(
      'm  ▕█████░░░░░▏ 50% · 1.0/2.0 GB',
    );
  });
  it('streams progress from the server', async () => {
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/x-ndjson');
      for (const ev of [
        { status: 'pulling manifest' },
        { status: 'pulling x', completed: 5, total: 10 },
        { status: 'success' },
      ])
        res.write(JSON.stringify(ev) + '\n');
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const lines: string[] = [];
    await pullModel(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'tiny', (l) => lines.push(l));
    server.close();
    expect(lines[0]).toBe('tiny  pulling manifest');
    expect(lines.some((l) => l.includes('50%'))).toBe(true);
    expect(lines.at(-1)).toBe('tiny  success');
  });
});
