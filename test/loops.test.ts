import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RepeatedCalls } from '../src/agent/repeats';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { FakeOllama, type Reply } from './fake-ollama';
import { NO_LOCAL_SERVER } from './helpers';

/*
 * What stops a model that goes round in circles, and when. Every rule that lets normal work repeat a call (the tests
 * after an edit, a list after an add, one more step of a zoom) opens a way for some loop to run on, so each loop here
 * is written down with the step that first refuses it and the step that ends the turn. A change to a guard that moves
 * one of these numbers up has made a loop longer.
 */

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  const data = mkdtempSync(join(tmpdir(), 'quail-loops-data-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
});
afterEach(() => vi.unstubAllEnvs());

const call = (name: string, args: Record<string, unknown>): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const sh = (command: string) => call('run_command', { command });
const read = call('read_file', { path: 'a.txt' });
const list = call('list_dir', { path: '.' });
const write = (content: string) => call('write_file', { path: 'a.txt', content });
const edit = (from: string, to: string) => call('edit_file', { path: 'a.txt', old_string: from, new_string: to });
const todo = (args: Record<string, unknown>) => call('todos', args);
const save = (text: string) => call('memory', { action: 'save', text });
const view = (args: Record<string, unknown>) => call('view3d', args);
const zoom = (factor: number) => view({ action: 'zoom', factor });
const pan = (direction: string) => view({ action: 'pan', direction });
const open = (path: string) => view({ action: 'open', path });

const FILES: Record<string, string> = {
  'a.txt': 'v1',
  'same.sh': 'echo "19 tests failed"',
  // What a run prints that differs each time and says nothing: a process number, a temp folder, an address.
  'pid.sh': 'echo "19 tests failed in worker $$"',
  'temp.sh': 'echo "19 tests failed, see /tmp/run-$$"',
  'hex.sh': 'echo "19 tests failed: <Parser at 0x$$>"',
};

/** The step whose call was the first to be refused, and the step that ended the turn; the step limit is neither. */
interface Loop {
  refused?: number;
  ended?: number;
}

/** Runs a turn of a model that makes the calls of `first` and then those of `round` in turn, for ever. */
async function loop(round: Reply[], o: { first?: Reply[]; mode?: 'code' | 'chat' } = {}): Promise<Loop> {
  // The store keeps the first database it opened: a loop that saves something gets the modules, and so the store, fresh.
  if (o.mode === 'chat') vi.resetModules();
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-loops-'));
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(cwd, name), text);
  for (const name of ['cube.stl', 'other.stl'])
    copyFileSync(join(import.meta.dirname, 'fixtures/model3d/cube.stl'), join(cwd, name));
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    local: NO_LOCAL_SERVER,
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false, stuckNudge: false },
    memory: { ...DEFAULTS.memory, capture: 'off' },
    // One model for everything: with a heavier one the first refusal would hand it the turn.
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', fast: 'small', agent: 'small', heavy: 'small' },
  };
  const s = createSession({ config, mode: o.mode ?? 'code', cwd, model: 'small' });
  s.auto = true;
  // Saving a fact asks the model about it on the side, in a request without tools: not one of the script's.
  fake.responder = (r) => (r.tools?.length ? undefined : { content: '{}' });
  fake.script = [...(o.first ?? []), ...Array.from({ length: 40 }, (_, i) => round[i % round.length])];
  let step = 0;
  const at: Loop = {};
  for await (const e of s.run('go', { signal: new AbortController().signal, approve: async () => 'yes' })) {
    if (e.type === 'assistant') step++;
    if (isRefusal(e)) at.refused ??= step;
    if (e.type === 'notice' && e.ends && !e.text.startsWith('Reached the step limit')) at.ended = step;
  }
  s.close();
  return at;
}

const isRefusal = (e: AgentEvent) =>
  (e.type === 'notice' && e.text.startsWith('Stopped a repeated')) ||
  (e.type === 'tool_end' && e.result.summary === 'bad arguments');

describe('a loop', { timeout: 30_000 }, () => {
  it.each<[string, Reply[], Loop]>([
    ['one listing', [list], { refused: 3, ended: 5 }],
    ['two reads in turn', [list, read], { refused: 5, ended: 10 }],
    ['a command and a read in turn', [sh('sh same.sh'), read], { refused: 5, ended: 12 }],
    ['the same write, then the tests', [write('v1'), sh('sh same.sh')], { refused: 13, ended: 18 }],
    ['two writes over each other', [write('v1'), write('v2')], { refused: 14, ended: 16 }],
    ['two edits that undo each other', [edit('v1', 'v2'), edit('v2', 'v1')], { refused: 13, ended: 15 }],
    ['the same bad arguments', [call('read_file', { limit: 'x' })], { refused: 1, ended: 3 }],
  ])('of %s is refused and ends the turn', async (_, round, at) => {
    expect(await loop(round)).toEqual(at);
  });

  describe.each(['pid.sh', 'temp.sh', 'hex.sh'])('whose output differs each time and says nothing (%s)', (script) => {
    const tests = sh(`sh ${script}`);
    it.each<[string, Reply[], Loop]>([
      ['a command and a read', [tests, read], { refused: 5, ended: 12 }],
      ['the same write and the tests', [write('v1'), tests], { refused: 13, ended: 18 }],
      ['two commands', [tests, sh(`sh ${script} again`)], { refused: 14, ended: 16 }],
      [
        'edits that undo each other, with tests',
        [edit('v1', 'v2'), tests, edit('v2', 'v1'), tests],
        { refused: 16, ended: 29 },
      ],
    ])('is stopped as early: %s', async (_, round, at) => {
      expect(await loop(round)).toEqual(at);
    });
  });

  it.each<[string, Reply[], Loop]>([
    [
      'two todos added in turn',
      [todo({ action: 'add', text: 'milk' }), todo({ action: 'add', text: 'bread' })],
      { refused: 5, ended: 7 },
    ],
    [
      'a todo added and the list read',
      [todo({ action: 'add', text: 'milk' }), todo({ action: 'list' })],
      { refused: 5, ended: 9 },
    ],
    ['two facts saved in turn', [save('Has a dog named Pip.'), save('Lives by the sea.')], { refused: 5, ended: 7 }],
  ])('of %s is refused and ends the turn', async (_, round, at) => {
    expect(await loop(round, { mode: 'chat' })).toEqual(at);
  });

  it.each<[string, Reply[], Loop]>([
    ['a small zoom', [zoom(1.1)], { refused: 12, ended: 14 }],
    ['a zoom', [zoom(2)], { refused: 12, ended: 14 }],
    ['a pan off the part', [pan('left')], { refused: 7, ended: 9 }],
    ['zooming in and out', [zoom(2), zoom(0.5)], { refused: 14, ended: 16 }],
    ['zooming in and not quite out', [zoom(3), zoom(0.33)], { refused: 22, ended: 24 }],
    [
      'two views in turn',
      [view({ action: 'view', preset: 'front' }), view({ action: 'view', preset: 'top' })],
      { refused: 14, ended: 16 },
    ],
    ['two parts opened in turn', [open('other.stl'), open('cube.stl')], { refused: 5, ended: 7 }],
  ])('of %s in the 3D viewer is refused and ends the turn', async (_, round, at) => {
    expect(await loop(round, { first: [open('cube.stl')] })).toEqual(at);
  });
});

describe('a screen step that moves the window on and on', () => {
  it('is stopped after ten, though another step or a wait comes before each look', () => {
    const calls = new RepeatedCalls();
    const scroll = { action: 'scroll', dy: 5 };
    const look = { action: 'look' };
    let scrolls = 0;
    for (let n = 0; n < 20; n++) {
      if (!calls.stuck('screen', scroll)) {
        calls.ran('screen', scroll, true);
        scrolls++;
      }
      calls.ran('run_command', { command: 'sleep 1' }, true);
      calls.ran('screen', look, false, true);
      calls.looked('screen', look, `page ${n}`);
    }
    expect(scrolls).toBe(RepeatedCalls.MAX_MOVES);
  });
});

describe('work that repeats a call', () => {
  it('may run the tests again after an edit that failed at first and then worked', () => {
    const calls = new RepeatedCalls();
    const made = (name: string, args: object, changed: boolean, output: string) => {
      calls.ran(name, args, changed);
      calls.said(name, args, output);
    };
    for (let n = 10; n > 0; n--) {
      made('edit_file', { n }, false, 'old_string was not found');
      made('edit_file', { n }, true, 'Edited a.txt');
      expect(calls.stuck('run_command', {})).toBe(false);
      made('run_command', {}, true, `${n} tests failed`);
    }
  });
});
