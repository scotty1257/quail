import { PassThrough } from 'node:stream';
import { type Instance, render, Text } from 'ink';
import { createElement, type ReactElement, useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '../src/agent/session';
import { askUserTool } from '../src/tools/ask';
import { exitPlanTool } from '../src/tools/plan';
import { runCommandTool } from '../src/tools/shell';
import { Approval } from '../src/ui/approval';
import { type ConflictPrompt, conflictOptions } from '../src/ui/conflict';
import { ConflictDialog } from '../src/ui/conflictdialog';
import { LET_GO_MS } from '../src/ui/keyinput';
import { Question } from '../src/ui/question';
import { TrustPicker } from '../src/ui/trustdialog';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import { watchWrites } from './helpers';

/*
 * Someone typing when a box pops up must not answer it. Its grace period used to run from when React drew the box, so
 * a frame that took longer than that to reach the terminal used it all up: `rm -rf build` was approved by an Enter
 * typed before the box could be seen (#345). Here every key arrives while the frame that first shows the box is
 * being written, and that write takes 200 ms.
 */

const SLOW_WRITE_MS = 200;

/** The clock is the real one plus what a slow write is said to have taken, so nothing has to wait for it. */
let extra = 0;
beforeEach(() => {
  extra = 0;
  const real = Date.now.bind(Date);
  vi.spyOn(Date, 'now').mockImplementation(() => real() + extra);
});
afterEach(() => vi.restoreAllMocks());

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, what: string) {
  for (let k = 0; !check(); k++) {
    if (k >= 400) throw new Error(`timed out waiting for ${what}`);
    await wait(10);
  }
}

/** A terminal that types `key` and takes SLOW_WRITE_MS over the write that first shows `on`. */
function terminal() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  Object.assign(stdout, { columns: 100, rows: 40 });
  let ahead: { on: string; key: string } | undefined;
  let all = '';
  watchWrites(stdout, (chunk) => {
    const text = chunk.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    all += text;
    if (ahead && text.includes(ahead.on)) {
      stdin.push(ahead.key);
      ahead = undefined;
      extra += SLOW_WRITE_MS;
    }
  });
  return {
    stdin,
    stdout,
    typeAhead: (on: string, key: string) => {
      ahead = { on, key };
    },
    shows: (text: string) => all.includes(text),
    /** The key was typed, and the app has read it. */
    read: () => !ahead && stdin.readableLength === 0,
  };
}

/** A box under test: what to look for on screen, and the box itself on its `n`th request. */
interface Box {
  on: (n: number) => string;
  draw: (n: number, answer: (a: unknown) => void) => ReactElement;
}

const command = (n: number): ApprovalRequest => ({
  tool: runCommandTool,
  label: `rm -rf build${n}`,
  args: { command: `rm -rf build${n}` },
  risk: 'exec',
});
const plan: ApprovalRequest = {
  tool: exitPlanTool,
  label: 'plan',
  args: { plan: '1. Delete the parser\n2. Write another' },
  risk: 'safe',
};
const questions: ApprovalRequest[] = [1, 2].map((n) => ({
  tool: askUserTool,
  label: `Which backend for app ${n}?`,
  args: {},
  risk: 'safe',
  question: { text: `Which backend for app ${n}?`, options: ['SQLite', 'Postgres'] },
}));
const conflicts: ConflictPrompt[] = [1, 2].map((n) => ({
  title: `a${n}.txt changed outside quail`,
  preview: '-mine\n+theirs',
  options: conflictOptions({ overwrite: 'Overwrite it' }),
  onChoose: () => {},
}));
const commands = [command(1), command(2)];
const needs = { needs: ['project instructions AGENTS.md'], again: false, caveat: 'Scripts can run.' };

const approval = (req: ApprovalRequest, answer: (a: unknown) => void) =>
  createElement(Approval, { req, onAnswer: answer, autoAvailable: true, auto: false });

const BOXES: Record<string, Box> = {
  'a command': { on: (n) => `rm -rf build${n}`, draw: (n, answer) => approval(commands[n - 1], answer) },
  'a plan': { on: () => 'Ready to implement?', draw: (_n, answer) => approval(plan, answer) },
  'a question': {
    on: (n) => `Which backend for app ${n}?`,
    draw: (n, answer) => createElement(Question, { req: questions[n - 1], onAnswer: answer, width: 100, maxRows: 40 }),
  },
  'an undo conflict': {
    on: (n) => `a${n}.txt changed outside quail`,
    draw: (n, answer) => createElement(ConflictDialog, { prompt: conflicts[n - 1], onChoose: answer }),
  },
  'trust in a project': {
    on: () => 'project instructions AGENTS.md',
    draw: (_n, answer) => createElement(TrustPicker, { needs, onChoose: answer }),
  },
};

/** The screen before a box opens; the box takes its place a moment later, as when the model asks for something. */
function Opening({ box }: { box: ReactElement }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setOpen(true), 1);
    return () => clearTimeout(timer);
  }, []);
  return open ? box : createElement(Text, null, 'thinking');
}

/** Ink writes every frame at once in debug mode; as quail runs it, a frame waits its turn behind the last one. */
const DRAWN = [
  ['at once', { debug: true }],
  ['a moment later, as Ink spaces its frames', { debug: false, interactive: true }],
] as const;

const KEYS = { Enter: '\r', y: 'y', 2: '2', 1: '1' };

describe.each(DRAWN)('a key typed ahead of a box that is drawn %s', (_how, options) => {
  let app: Instance | undefined;
  afterEach(() => app?.unmount());

  const mount = (t: ReturnType<typeof terminal>, node: ReactElement) => {
    app = render(node, { ...options, stdin: t.stdin, stdout: t.stdout, patchConsole: false, exitOnCtrlC: false });
    return app;
  };

  /** Once the grace period after its frame is over, the box takes an answer: a new press, also of the same key. */
  async function answersLater(t: ReturnType<typeof terminal>, answers: unknown[]) {
    for (let k = 0; !answers.length && k < 100; k++) {
      await wait(20);
      extra += LET_GO_MS;
      t.stdin.push('1');
      await until(t.read, 'the key to be read');
      await wait(5);
    }
    expect(answers).toHaveLength(1);
  }

  for (const [name, box] of Object.entries(BOXES)) {
    it.each(Object.entries(KEYS))(`does not answer ${name}: %s`, async (_key, bytes) => {
      const t = terminal();
      const answers: unknown[] = [];
      t.typeAhead(box.on(1), bytes);
      mount(t, createElement(Opening, { box: box.draw(1, (a) => answers.push(a)) }));
      await until(t.read, 'the key to be read');
      await wait(20);
      expect(answers).toEqual([]);
      await answersLater(t, answers);
    });
  }

  it.each(['a command', 'a question', 'an undo conflict'])(
    'does not answer %s that takes the place of another in the same box',
    async (name) => {
      const box = BOXES[name];
      const t = terminal();
      const answers: unknown[] = [];
      const answer = (a: unknown) => answers.push(a);
      const { rerender } = mount(t, box.draw(1, answer));
      await until(() => t.shows(box.on(1)), 'the first box');
      await wait(20);
      extra += 10 * APPROVAL_GRACE_MS;
      t.typeAhead(box.on(2), '2');
      rerender(box.draw(2, answer));
      await until(t.read, 'the key to be read');
      await wait(20);
      expect(answers).toEqual([]);
      await answersLater(t, answers);
    },
  );

  /** The key goes down and stays down for two seconds: once, again after the delay before repeats, then quickly. */
  async function hold(t: ReturnType<typeof terminal>, bytes: string, opened: () => Promise<void>) {
    const press = async (after: number) => {
      extra += after;
      t.stdin.push(bytes);
      await until(t.read, 'the key to be read');
      // Ink waits a moment after an Escape, which could be the start of another key.
      await wait(bytes === '\x1b' ? 60 : 5);
    };
    await press(10 * APPROVAL_GRACE_MS);
    await opened();
    await press(500);
    for (let k = 0; k < 15; k++) await press(90);
  }

  it.each([
    ['a command', '\r'],
    ['a command', 'y'],
    ['a command', '1'],
    ['a command', '\x1b'],
    ['a question', '\r'],
    ['a question', '1'],
    ['an undo conflict', '\r'],
  ])('held down over %s answers it, and not the next one: %j', async (name, bytes) => {
    const box = BOXES[name];
    const t = terminal();
    const answers: unknown[] = [];
    const answer = (a: unknown) => answers.push(a);
    const { rerender } = mount(t, box.draw(1, answer));
    await until(() => t.shows(box.on(1)), 'the first box');
    await wait(20);
    await hold(t, bytes, async () => {
      expect(answers).toHaveLength(1);
      rerender(box.draw(2, answer));
      await until(() => t.shows(box.on(2)), 'the second box');
      await wait(20);
    });
    expect(answers).toHaveLength(1);
    // Let go, and pressed again.
    extra += LET_GO_MS;
    t.stdin.push(bytes);
    await until(() => answers.length > 1, 'the second answer');
    expect(answers).toHaveLength(2);
  });

  it('takes another key at once, such as y after an Enter', async () => {
    const box = BOXES['a command'];
    const t = terminal();
    const answers: unknown[] = [];
    const answer = (a: unknown) => answers.push(a);
    const { rerender } = mount(t, box.draw(1, answer));
    await until(() => t.shows(box.on(1)), 'the first box');
    await wait(20);
    extra += APPROVAL_GRACE_MS;
    t.stdin.push('\r');
    await until(() => answers.length === 1, 'the first answer');
    rerender(box.draw(2, answer));
    await until(() => t.shows(box.on(2)), 'the second box');
    await wait(20);
    extra += APPROVAL_GRACE_MS;
    t.stdin.push('y');
    await until(() => answers.length === 2, 'the second answer');
  });
});
