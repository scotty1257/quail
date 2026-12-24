import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { RepeatedCalls } from '../src/agent/repeats';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { defineExternalTool, type ToolDef } from '../src/tools/registry';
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
const add = (content: string) => call('write_file', { path: 'a.txt', content, append: true });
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
  'fail.sh': 'echo "19 tests failed"; exit 1',
  'pass.sh': 'echo "19 tests passed"',
  'odd.sh': 'echo "The parser is still broken"; exit 1',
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
async function loop(
  round: Reply[],
  o: { first?: Reply[]; mode?: 'code' | 'chat'; tool?: ToolDef } = {},
): Promise<Loop> {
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
  if (o.tool) s.tools.push(o.tool);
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

  // Tests that pass may be run again after every edit that made something new (see below). These make nothing new.
  const pass = sh('sh pass.sh');
  it.each<[string, Reply[], Loop, Reply[]?]>([
    ['the tests and a read', [pass, read], { refused: 5, ended: 12 }],
    ['the same write and the tests', [write('v1'), pass], { refused: 13, ended: 18 }],
    ['another write and the tests', [write('v2'), pass], { refused: 14, ended: 19 }],
    [
      'two writes over each other and the tests, once the file was read',
      [write('v2'), pass, write('v3'), pass],
      { refused: 15, ended: 30 },
      [read],
    ],
    [
      'edits that undo each other, with tests',
      [edit('v1', 'v2'), pass, edit('v2', 'v1'), pass],
      { refused: 14, ended: 29 },
    ],
    [
      'tests, with edits that undo each other',
      [pass, edit('v1', 'v2'), pass, edit('v2', 'v1')],
      { refused: 13, ended: 30 },
    ],
    [
      'three edits that come round again, with tests',
      [edit('v1', 'v2'), pass, edit('v2', 'v3'), pass, edit('v3', 'v1'), pass],
      { refused: 14 },
    ],
    ['two lines added in turn, with tests', [add('a'), pass, add('b'), pass], { refused: 14 }],
    [
      'an edit undone by a command, with tests',
      [edit('v1', 'v2'), pass, sh('printf v1 > a.txt'), pass],
      { refused: 14, ended: 28 },
    ],
  ])('of passing tests is stopped as early: %s', async (_, round, at, first) => {
    expect(await loop(round, { first })).toEqual(at);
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

describe('work that repeats a call', { timeout: 30_000 }, () => {
  /** Edits that each give a.txt a content it never had, with `check` after every one, then an answer. */
  const refactor = (edits: number, check: Reply) => ({
    first: Array.from({ length: edits }, (_, i) => [edit(`v${i + 1}`, `v${i + 2}`), check]).flat(),
  });
  const done: Reply[] = [{ content: 'done' }];

  it('may run tests that pass every time after each edit of a long refactor (#514)', async () => {
    expect(await loop(done, refactor(14, sh('sh pass.sh')))).toEqual({});
  });

  it('may do so when only the end of what they print is read', async () => {
    expect(await loop(done, refactor(14, sh('sh pass.sh 2>&1 | tail -5')))).toEqual({});
  });

  it('may do so after a file got its old content back once', async () => {
    const pass = sh('sh pass.sh');
    const { first } = refactor(8, pass);
    const back = [edit('v9', 'v8'), pass, edit('v8', 'v10'), pass, edit('v10', 'v11'), pass];
    expect(await loop(done, { first: [...first, ...back] })).toEqual({});
  });

  it('is stopped as early when edits undo each other in other words each time', async () => {
    const pass = sh('sh pass.sh');
    // The same change, but no two calls are alike.
    const change = (n: number, from: string, to: string) =>
      call('edit_file', { path: `${'./'.repeat(n)}a.txt`, old_string: from, new_string: to });
    const rounds = Array.from({ length: 8 }, (_, n) => [change(n, 'v1', 'v2'), pass, change(n, 'v2', 'v1'), pass]);
    expect(await loop(done, { first: rounds.flat() })).toEqual({ refused: 14 });
  });

  it('is stopped at an edit that only puts a file back as it was found', async () => {
    const pass = sh('sh pass.sh');
    const { first } = refactor(5, pass);
    const change = (from: string, to: string) =>
      call('edit_file', { path: 'same.sh', old_string: from, new_string: to });
    const undone = [change('19', '20'), pass, change('20', '19'), pass];
    expect(await loop(done, { first: [...first, ...undone] })).toEqual({ refused: 14 });
  });

  it.each([
    ['tests fail', sh('sh fail.sh'), 14],
    ['tests fail behind a pipe, which hides the exit code', sh('sh fail.sh | cat'), 14],
    ['a command fails without a word', sh('exit 1'), 14],
    ['a command behind a pipe does not exist', sh('no-such-command 2>&1 | tail -5'), 14],
    ['tests fail in words quail does not know', sh('sh odd.sh | tail -5'), 14],
    ['a read of another file says', call('read_file', { path: 'pass.sh' }), 16],
  ])('is stopped as early when %s the same after every edit', async (_, check, refused) => {
    expect(await loop(done, refactor(14, check))).toEqual({ refused });
  });

  it('is stopped as early when a tool without an exit code says the same after every edit', async () => {
    const tool = defineExternalTool({
      name: 'mcp__site__check_page',
      description: 'Checks the page.',
      schema: z.object({ url: z.string() }),
      risk: 'exec',
      run: async () => 'The login button is still not visible.',
    });
    const check = call('mcp__site__check_page', { url: '/login' });
    expect(await loop(done, { ...refactor(14, check), tool })).toEqual({ refused: 14 });
  });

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
