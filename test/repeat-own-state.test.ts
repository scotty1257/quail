import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { FakeOllama } from './fake-ollama';

/**
 * Tools that keep something of their own (todos, memory, notes) are safe calls, so changing it never counted as a
 * change: the third look at the todo list was refused as a repeat although an item was ticked off each time (#463).
 * view3d and mockup, the same case, are tested with their tools.
 */

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  const data = mkdtempSync(join(tmpdir(), 'quail-own-state-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  // The store keeps the first database it opened, so each test gets the modules, and with them the store, fresh.
  vi.resetModules();
});
afterEach(() => vi.unstubAllEnvs());

/** Runs a chat turn that makes these calls of one tool; which of them (by position) were refused as repeats. */
async function repeats(tool: string, calls: Record<string, unknown>[]): Promise<number[]> {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    escalateAfter: 0,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', fast: 'small', agent: 'small' },
  };
  const s = createSession({ config, mode: 'chat', cwd: mkdtempSync(join(tmpdir(), 'quail-own-')), model: 'small' });
  // Saving a fact asks the model about it on the side, in a request without tools: not one of the script's.
  fake.responder = (r) => (r.tools?.length ? undefined : { content: '{}' });
  fake.script = [
    ...calls.map((a) => ({ tool_calls: [{ function: { name: tool, arguments: a } }] })),
    { content: 'ok' },
  ];
  for await (const _ of s.run('go', { signal: new AbortController().signal, approve: async () => 'yes' }));
  s.close();
  const results = s.conversation.view.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  expect(results).toHaveLength(calls.length);
  return results.flatMap((r, i) => (r.startsWith('You already made this exact call') ? [i] : []));
}

describe('a tool that reads back what it changed', { timeout: 20_000 }, () => {
  it('may list the todos after each one it ticks off', async () => {
    const list = { action: 'list' };
    const add = ['milk', 'bread', 'eggs'].map((text) => ({ action: 'add', text }));
    const done = [1, 2, 3].map((id) => ({ action: 'done', id }));
    expect(await repeats('todos', [...add, list, ...done.flatMap((d) => [d, list])])).toEqual([]);
  });

  it('may search memory after each fact it saves', async () => {
    const search = { action: 'search', text: '' };
    const save = ['Has a dog named Pip.', 'Lives by the sea.', 'Plays the cello.'].map((text) => ({
      action: 'save',
      text,
    }));
    expect(await repeats('memory', [search, ...save.flatMap((x) => [x, search])])).toEqual([]);
  });

  it('may search the notes after each one it deletes', async () => {
    const store = await import('../src/store/db');
    const ids = ['one', 'two', 'three'].map((text) => store.addNote(text));
    const search = { action: 'search', text: '' };
    expect(await repeats('notes', [search, ...ids.flatMap((id) => [{ action: 'delete', id }, search])])).toEqual([]);
  });

  it('is still stopped when nothing changed, or the change is always the same', async () => {
    const list = { action: 'list' };
    expect(await repeats('todos', [list, list, list])).toEqual([2]);
    const milk = { action: 'add', text: 'milk' };
    expect(await repeats('todos', [milk, list, milk, list, milk])).toEqual([4]);
  });
});
