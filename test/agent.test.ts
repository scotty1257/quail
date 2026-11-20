import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULTS, type Config } from '../src/config';
import type { AgentEvent } from '../src/agent/session';

/**
 * A fake Ollama server: each /api/chat request pops the next scripted reply and streams it as NDJSON.
 * Lets us test the real agent loop (tools, approvals, escalation, interrupts) deterministically.
 */
type Reply = { content?: string; tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[]; delayMs?: number };
let script: Reply[] = [];
let requests: { model: string; messages: { role: string; content: string }[] }[] = [];
let server: Server;
let host = '';

beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-test-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const j = body ? JSON.parse(body) : {};
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'small', size: 1, modified_at: new Date().toISOString(), details: {} }, { name: 'big', size: 2, modified_at: new Date().toISOString(), details: {} }] }));
      if (req.url === '/api/generate') return res.end(JSON.stringify({ done: true, response: '' }));
      if (req.url === '/api/embed') return res.writeHead(404).end('{"error":"model not found"}');
      if (req.url !== '/api/chat') return res.writeHead(404).end();
      requests.push({ model: j.model, messages: j.messages });
      const r = script.shift() ?? { content: 'done' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const words = (r.content ?? '').split(/(?<= )/);
      for (const w of words) {
        if (r.delayMs) await new Promise((ok) => setTimeout(ok, r.delayMs));
        if (res.destroyed) return;
        res.write(JSON.stringify({ model: j.model, message: { role: 'assistant', content: w }, done: false }) + '\n');
      }
      res.end(
        JSON.stringify({
          model: j.model,
          message: { role: 'assistant', content: '', tool_calls: r.tool_calls },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 100,
          eval_count: 10,
          eval_duration: 1e8,
        }) + '\n',
      );
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  script = [];
  requests = [];
});

async function session(mode: 'code' | 'chat', patch: Partial<Config> = {}) {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-proj-'));
  const config: Config = { ...structuredClone(DEFAULTS), host, grounding: 'off', checkpoints: false, ...patch, models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' } };
  return createSession({ config, mode, cwd, model: 'small' });
}

async function collect(gen: AsyncGenerator<AgentEvent>) {
  const evs: AgentEvent[] = [];
  for await (const e of gen) evs.push(e);
  return evs;
}

const call = (name: string, args: Record<string, unknown>) => ({ tool_calls: [{ function: { name, arguments: args } }] });

describe('agent loop', () => {
  it('runs tools and feeds results back', async () => {
    const s = await session('code');
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    script = [call('read_file', { path: 'a.txt' }), { content: 'It says hello.' }];
    const evs = await collect(s.run('what is in a.txt?', { signal: new AbortController().signal, approve: async () => 'yes' }));
    expect(evs.some((e) => e.type === 'tool_end' && e.name === 'read_file' && !e.result.isError)).toBe(true);
    expect(requests[1].messages.at(-1)).toMatchObject({ role: 'tool' });
    expect(requests[1].messages.at(-1)!.content).toContain('hello');
    expect(s.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'It says hello.' });
  });

  it('asks before writing unless auto mode, and honours "no"', async () => {
    const s = await session('code');
    let asked = 0;
    script = [call('write_file', { path: 'x.txt', content: 'x' })];
    await collect(s.run('make x', { signal: new AbortController().signal, approve: async () => (asked++, 'no') }));
    expect(asked).toBe(1);
    expect(() => readFileSync(join(s.cwd, 'x.txt'))).toThrow();

    s.auto = true;
    script = [call('write_file', { path: 'x.txt', content: 'x' }), { content: 'ok' }];
    await collect(s.run('make x', { signal: new AbortController().signal, approve: async () => (asked++, 'yes') }));
    expect(asked).toBe(1); // auto mode didn't ask
    expect(readFileSync(join(s.cwd, 'x.txt'), 'utf8')).toBe('x');
  });

  it('always asks for dangerous commands, even in auto mode', async () => {
    const s = await session('code');
    s.auto = true;
    let reason = '';
    script = [call('run_command', { command: 'rm -rf build' }), { content: 'ok' }];
    await collect(s.run('clean', { signal: new AbortController().signal, approve: async (r) => ((reason = r.reason ?? ''), 'no') }));
    expect(reason).toMatch(/delete/);
  });

  it('recovers tool calls written as text', async () => {
    const s = await session('code');
    writeFileSync(join(s.cwd, 'b.txt'), 'bee');
    script = [{ content: '<tool_call>{"name": "read_file", "arguments": {"path": "b.txt"}}</tool_call>' }, { content: 'bee!' }];
    const evs = await collect(s.run('read b', { signal: new AbortController().signal, approve: async () => 'yes' }));
    expect(evs.some((e) => e.type === 'tool_end' && e.name === 'read_file')).toBe(true);
  });

  it('escalates to the heavy model after repeated failures, then hands back', async () => {
    const s = await session('code', { escalateAfter: 2 });
    script = [call('read_file', { path: 'nope1' }), call('read_file', { path: 'nope2' }), { content: 'fixed by the big one' }];
    const evs = await collect(s.run('do it', { signal: new AbortController().signal, approve: async () => 'yes' }));
    const esc = evs.find((e) => e.type === 'escalated');
    expect(esc).toMatchObject({ from: 'small', to: 'big' });
    expect(requests.map((r) => r.model)).toEqual(['small', 'small', 'big']);
    expect(s.model).toBe('small');
  });

  it('retries an empty reply on the heavy model', async () => {
    const s = await session('chat', { escalateAfter: 3 });
    script = [{ content: '' }, { content: 'here you go' }];
    const evs = await collect(s.run('hi', { signal: new AbortController().signal, approve: async () => 'yes' }));
    expect(evs.some((e) => e.type === 'escalated')).toBe(true);
    expect(s.messages.at(-1)).toMatchObject({ content: 'here you go' });
  });

  it('stops repeated identical calls', async () => {
    const s = await session('code', { escalateAfter: 0 });
    writeFileSync(join(s.cwd, 'c.txt'), 'c');
    script = [call('read_file', { path: 'c.txt' }), call('read_file', { path: 'c.txt' }), call('read_file', { path: 'c.txt' }), { content: 'ok' }];
    const evs = await collect(s.run('read', { signal: new AbortController().signal, approve: async () => 'yes' }));
    expect(evs.some((e) => e.type === 'notice' && /repeated/.test(e.text))).toBe(true);
  });

  it('records an interrupted reply so the next turn is well-formed', async () => {
    const s = await session('chat');
    script = [{ content: 'one two three four five six seven eight nine ten', delayMs: 40 }];
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    await expect(collect(s.run('count', { signal: ac.signal, approve: async () => 'yes' }))).rejects.toThrow();
    const last = s.messages.at(-1)!;
    expect(last.role).toBe('assistant');
    expect(last.content).toMatch(/Interrupted/);
  });

  it('checkpoints and rewinds the project', async () => {
    const s = await session('code', { checkpoints: true });
    writeFileSync(join(s.cwd, 'keep.txt'), 'v1');
    script = [call('write_file', { path: 'keep.txt', content: 'v2' }), call('write_file', { path: 'new.txt', content: 'n' }), { content: 'ok' }];
    s.auto = true;
    await collect(s.run('change things', { signal: new AbortController().signal, approve: async () => 'yes' }));
    expect(readFileSync(join(s.cwd, 'keep.txt'), 'utf8')).toBe('v2');
    const cp = s.checkpoints!.list[0];
    const changed = await s.checkpoints!.restore(cp);
    expect(changed.length).toBe(2);
    expect(readFileSync(join(s.cwd, 'keep.txt'), 'utf8')).toBe('v1');
    expect(() => readFileSync(join(s.cwd, 'new.txt'))).toThrow();
  });
});
