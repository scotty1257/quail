import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { FakeOllama } from './fake-ollama';

const fake = new FakeOllama();
let server: Server;
let base = '';
const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };

beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-srv-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
  const { startServer, serverAddress } = await import('../src/server');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', fast: 'small' },
  };
  server = await startServer(config, { port: 0, token: 'test-token', root: tmpdir() });
  base = serverAddress(server);
});
afterAll(() => {
  server.close();
  fake.close();
});

describe('quail serve', () => {
  it('creates a session and streams a turn as server-sent events', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-srv-proj-'));
    const created = await fetch(`${base}/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'chat', cwd }),
    }).then((r) => r.json());
    expect(created.id).toBeTruthy();
    fake.script = [{ content: 'hello from the agent' }];
    const res = await fetch(`${base}/sessions/${created.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ input: 'hi' }),
    });
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const events = (await res.text())
      .split('\n\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)));
    expect(events.find((e) => e.type === 'assistant')?.message.content).toBe('hello from the agent');
    expect(events.at(-1)).toEqual({ type: 'end' });
    const state = await fetch(`${base}/sessions/${created.id}`, { headers }).then((r) => r.json());
    expect(state.messages.at(-1).content).toBe('hello from the agent');
  });

  it('gives its sessions no screen tool, in chat or code mode', async () => {
    for (const mode of ['chat', 'code']) {
      const cwd = mkdtempSync(join(tmpdir(), 'quail-srv-proj-'));
      const created = await fetch(`${base}/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ mode, cwd }),
      }).then((r) => r.json());
      fake.script = [{ content: 'ok' }];
      await fetch(`${base}/sessions/${created.id}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input: 'hi' }),
      }).then((r) => r.text());
      const sent = fake.requests.at(-1)!;
      expect(sent.tools?.map((t) => t.function.name) ?? []).not.toContain('screen');
      expect(sent.messages[0].content).not.toMatch(/screen/);
    }
  });

  it('creates a work session, and names work among the modes when it refuses one', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-srv-proj-'));
    const post = (mode: string) =>
      fetch(`${base}/sessions`, { method: 'POST', headers, body: JSON.stringify({ mode, cwd }) });
    const created = await post('work');
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ mode: 'work', auto: false });
    const refused = await post('play');
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatch(/ask, chat, code, work/);
  });

  it('rejects bad requests', async () => {
    expect(
      (await fetch(`${base}/sessions/nope/messages`, { method: 'POST', headers, body: '{"input":"x"}' })).status,
    ).toBe(404);
    const { id } = await fetch(`${base}/sessions`, { method: 'POST', headers, body: '{"mode":"chat"}' }).then((r) =>
      r.json(),
    );
    expect((await fetch(`${base}/sessions/${id}/messages`, { method: 'POST', headers, body: '{}' })).status).toBe(400);
    expect((await fetch(`${base}/sessions`, { method: 'POST', headers, body: '{nope' })).status).toBe(400);
  });
});
