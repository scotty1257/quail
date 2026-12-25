import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { startOllama } from '../src/models/ollamastart';
import { isLocalHost } from '../src/util/http';

describe('startOllama', () => {
  it('stops waiting for the server as soon as its signal does', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-ollama-bin-'));
    const marker = join(dir, 'ran');
    const bin = join(dir, 'ollama');
    writeFileSync(bin, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(bin, 0o755);
    vi.stubEnv('QUAIL_OLLAMA_BIN', bin);
    try {
      const stop = new AbortController();
      const start = startOllama('http://127.0.0.1:1', { signal: stop.signal });
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true));
      stop.abort();
      expect(await start).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('waits for the one it started when the next message comes while that one still starts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-ollama-bin-'));
    const starts = join(dir, 'starts');
    const bin = join(dir, 'ollama');
    writeFileSync(bin, `#!/bin/sh\necho started >> '${starts}'\nexec sleep 2\n`);
    chmodSync(bin, 0o755);
    vi.stubEnv('QUAIL_OLLAMA_BIN', bin);
    try {
      const stop = new AbortController();
      const first = startOllama('http://127.0.0.1:2', { signal: stop.signal });
      await vi.waitFor(() => expect(existsSync(starts)).toBe(true));
      stop.abort();
      await first;
      expect(await startOllama('http://127.0.0.1:2', { timeoutMs: 500 })).toBe(false);
      expect(readFileSync(starts, 'utf8')).toBe('started\n');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('only starts servers on this machine', async () => {
    expect(isLocalHost('http://127.0.0.1:11434')).toBe(true);
    expect(isLocalHost('localhost:11434')).toBe(true);
    expect(isLocalHost('http://gpu-box.lan:11434')).toBe(false);
    expect(await startOllama('http://gpu-box.lan:11434')).toBe(false);
  });

  it('never starts the real Ollama during a test run', async () => {
    // Before test/setup.ts set QUAIL_OLLAMA_BIN, every test whose fake server went away mid-turn left a real
    // `ollama serve` running on that port after the run.
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, '127.0.0.1', r));
    const port = (free.address() as AddressInfo).port;
    await new Promise((r) => free.close(r));
    expect(await startOllama(`http://127.0.0.1:${port}`, { timeoutMs: 3000 })).toBe(false);
  });

  it('runs the binary QUAIL_OLLAMA_BIN names, bound to the host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-ollama-bin-'));
    const marker = join(dir, 'ran');
    const bin = join(dir, 'ollama');
    writeFileSync(bin, `#!/bin/sh\necho "$1 $OLLAMA_HOST" > '${marker}'\n`);
    chmodSync(bin, 0o755);
    vi.stubEnv('QUAIL_OLLAMA_BIN', bin);
    try {
      expect(await startOllama('http://127.0.0.1:1', { timeoutMs: 600 })).toBe(false);
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true));
      expect(readFileSync(marker, 'utf8').trim()).toBe('serve 127.0.0.1:1');
    } finally {
      vi.unstubAllEnvs();
    }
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
