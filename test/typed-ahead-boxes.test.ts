import { PassThrough } from 'node:stream';
import { Box as InkBox, type Instance, render, Text } from 'ink';
import { createElement, type ReactElement, useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '../src/agent/session';
import { LET_GO_MS } from '../src/interaction/heldkey';
import type { HfModelDetails } from '../src/models/hf';
import { askUserTool } from '../src/tools/ask';
import { exitPlanTool } from '../src/tools/plan';
import { runCommandTool } from '../src/tools/shell';
import { Approval } from '../src/ui/approval';
import { MemoryReview, Select } from '../src/ui/components';
import { type ConflictPrompt, conflictOptions } from '../src/ui/conflict';
import { ConflictDialog } from '../src/ui/conflictdialog';
import { TextInput } from '../src/ui/input';
import { noteShellEnter, setKeyPace, whileAway } from '../src/ui/keyinput';
import { type BrowserDeps, ModelBrowser } from '../src/ui/modelbrowser';
import { ModelPanel } from '../src/ui/modelpanel';
import { listEntries } from '../src/ui/modelpicker';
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

/** The clocks are the real ones plus what a slow write is said to have taken, so nothing has to wait for it. */
let extra = 0;
/** How far the Mac's clock was set back meanwhile, which the time since the start does not follow. */
let setBack = 0;
beforeEach(() => {
  // Never back: the last key of one test must not look like it is still held in the next.
  extra += 10_000;
  setBack = 0;
  const date = Date.now.bind(Date);
  const sinceStart = performance.now.bind(performance);
  vi.spyOn(Date, 'now').mockImplementation(() => date() + extra - setBack);
  vi.spyOn(performance, 'now').mockImplementation(() => sinceStart() + extra);
});
afterEach(() => {
  vi.restoreAllMocks();
  setKeyPace(undefined);
});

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
    all: () => all,
    /** The key was typed, and the app has read it. */
    read: () => !ahead && stdin.readableLength === 0,
  };
}

/** A box under test: what to look for on screen, and the box itself on its `n`th request. */
interface Box {
  on: (n: number) => string;
  draw: (n: number, answer: (a: unknown) => void) => ReactElement;
  /** The key that answers it once it has been seen: 1 where there is none here. */
  answer?: string;
  /** A letter filters it, where a number is then no answer: letters have their own test below. */
  filters?: boolean;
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
/** What /delete asks, and /rewind with its newest turn first: Enter restores files there, and 2 deletes here. */
const lists = [1, 2].map((n) => [
  { label: `No, keep message ${n}`, value: 'no' },
  { label: 'Yes, delete', value: 'yes' },
]);
const facts = [1, 2].map((n) => [`Has ${n} cats`, 'Lives in Leeds']);

/** The /model picker on `local` models and two others, which are chosen at once; `load` loads a local one. */
const modelPicker = (select: (value: string) => void, local: string[] = [], load?: BrowserDeps['load']) => {
  const others = ['gemma4:e4b', 'gpt-oss:20b'].map((id) => ({ label: id, value: id }));
  const entries = listEntries(
    local.map((id) => ({ id, status: 'unloaded' as const })),
    others,
    'gemma4:e4b',
  );
  const browser = new ModelBrowser(entries, {
    select,
    load,
    notice: () => {},
    folder: '/models',
  } as unknown as BrowserDeps);
  return createElement(ModelPanel, { browser, width: 80, visible: 10, rows: 40 });
};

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
  'a list that deletes or restores something': {
    filters: true,
    on: (n) => `No, keep message ${n}`,
    draw: (n, answer) =>
      createElement(Select<string>, { title: 'Delete it?', items: lists[n - 1], onSelect: answer, onCancel: () => {} }),
  },
  'the /model picker': { filters: true, on: () => 'gemma4:e4b', draw: (_n, answer) => modelPicker(answer) },
  'the memories to save': {
    on: (n) => `Has ${n} cats`,
    draw: (n, answer) => createElement(MemoryReview, { facts: facts[n - 1], onDone: answer }),
    answer: '\r',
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

/** An approval over the message box, which gets the keys once it is answered, with what was typed before still in it. */
function OverMessage({ answer, send }: { answer: (a: unknown) => void; send: (text: string) => void }) {
  const [answered, setAnswered] = useState(false);
  const answerIt = (a: unknown) => {
    answer(a);
    setAnswered(true);
  };
  return createElement(
    InkBox,
    { flexDirection: 'column' },
    answered ? null : approval(commands[0], answerIt),
    createElement(TextInput, { active: answered, initialValue: 'half a mess', onSubmit: send }),
  );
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
  async function answersLater(t: ReturnType<typeof terminal>, answers: unknown[], key = '1') {
    for (let k = 0; !answers.length && k < 100; k++) {
      await wait(20);
      extra += LET_GO_MS;
      t.stdin.push(key);
      await until(t.read, 'the key to be read');
      await wait(5);
    }
    expect(answers).toHaveLength(1);
  }

  for (const [name, box] of Object.entries(BOXES)) {
    const keys = Object.entries(KEYS).filter(([key]) => key !== 'y' || !box.filters);
    it.each(keys)(`does not answer ${name}: %s`, async (_key, bytes) => {
      const t = terminal();
      const answers: unknown[] = [];
      t.typeAhead(box.on(1), bytes);
      mount(t, createElement(Opening, { box: box.draw(1, (a) => answers.push(a)) }));
      await until(t.read, 'the key to be read');
      await wait(20);
      expect(answers).toEqual([]);
      await answersLater(t, answers, box.answer);
    });
  }

  it('does not use a model whose loading failed for an Enter typed before that was on screen', async () => {
    const t = terminal();
    const answers: unknown[] = [];
    let fail = (_: Error) => {};
    const load = () => new Promise<never>((_resolve, reject) => (fail = reject));
    mount(
      t,
      modelPicker((value) => answers.push(value), ['big'], load),
    );
    await until(() => t.shows('local/big'), 'the list');
    for (let k = 0; !t.shows('Loading') && k < 100; k++) {
      await wait(20);
      extra += LET_GO_MS;
      t.stdin.push('1'); // while the model loads, a number does nothing
    }
    await wait(20);
    extra += 10 * APPROVAL_GRACE_MS;
    t.typeAhead('not enough memory', '\r');
    fail(new Error('not enough memory'));
    await until(t.read, 'the key to be read');
    await wait(20);
    expect(answers).toEqual([]);
    await answersLater(t, answers, '\r');
    expect(answers).toEqual(['local/big']);
  });

  it('downloads nothing from a Hugging Face page for an Enter typed before that was on screen (#500)', async () => {
    const t = terminal();
    const pulled: unknown[] = [];
    let found = (_: HfModelDetails) => {};
    const entry = { id: 'acme/Tiny-GGUF', author: 'acme', downloads: 1, likes: 0 };
    const quants = [{ name: 'Q4_K_M', files: [], size: 5e9, complete: true }];
    const browser = new ModelBrowser(listEntries([], [], ''), {
      search: async () => [entry],
      details: () => new Promise<HfModelDetails>((resolve) => (found = resolve)),
      pull: (_repo: string, quant: string) => {
        pulled.push(quant);
        return new Promise<never>(() => {});
      },
      notice: () => {},
      folder: '/models',
    } as unknown as BrowserDeps);
    mount(t, createElement(ModelPanel, { browser, width: 80, visible: 10, rows: 40 }));
    // Find, a search for `tiny`, and the one repository it finds.
    for (const key of [{ enter: true }, { input: 'tiny' }, { enter: true }]) browser.key({ input: '', ...key });
    await until(() => t.shows('acme/Tiny-GGUF'), 'the results');
    browser.key({ input: '', enter: true });
    await wait(20);
    extra += 10 * APPROVAL_GRACE_MS;
    t.typeAhead('Q4_K_M', '\r');
    found({ ...entry, gated: false, quants, projectors: [] } as unknown as HfModelDetails);
    await until(t.read, 'the key to be read');
    await wait(20);
    expect(pulled).toEqual([]);
    await answersLater(t, pulled, '\r');
    expect(pulled).toEqual(['Q4_K_M']);
    browser.dispose();
  });

  it.each(['the /model picker', 'the memories to save'])('moves in %s for an arrow typed ahead', async (name) => {
    const box = BOXES[name];
    const t = terminal();
    t.typeAhead(box.on(1), '\x1b[B');
    mount(t, createElement(Opening, { box: box.draw(1, () => {}) }));
    const second = name === 'the /model picker' ? 'gpt-oss:20b' : '◉ Lives in Leeds';
    await until(() => new RegExp(`❯ [^\\n]*${second}`).test(t.all()), 'the cursor on the second row');
  });

  it('lets letters typed ahead of a list filter it, which chooses nothing', async () => {
    const t = terminal();
    const answers: unknown[] = [];
    const box = BOXES['a list that deletes or restores something'];
    t.typeAhead(box.on(1), 'yes');
    mount(t, createElement(Opening, { box: box.draw(1, (a) => answers.push(a)) }));
    await until(() => t.shows('filter: yes'), 'the filter');
    expect(answers).toEqual([]);
    // The box can be on screen here before it has heard so, and an Enter it takes for one typed ahead answers nothing.
    await answersLater(t, answers, '\r');
    expect(answers).toEqual(['yes']);
  });

  it.each([
    'a command',
    'a question',
    'an undo conflict',
    'a list that deletes or restores something',
    'the memories to save',
  ])('does not answer %s that takes the place of another in the same box', async (name) => {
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
    await answersLater(t, answers, box.answer);
  });

  /** The key goes down and stays down for two seconds: once, again after the delay before repeats, then quickly. */
  async function hold(t: ReturnType<typeof terminal>, bytes: string, opened = async () => {}, first = 1500) {
    const press = async (after: number) => {
      extra += after;
      t.stdin.push(bytes);
      await until(t.read, 'the key to be read');
      // Ink waits a moment after an Escape, which could be the start of another key.
      await wait(bytes === '\x1b' ? 60 : 5);
    };
    await press(first);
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
    ['a list that deletes or restores something', '\r'],
    ['the memories to save', '\r'],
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

  it.each(Object.keys(BOXES))('does not answer %s with a key pressed as it appeared and then held', async (name) => {
    const box = BOXES[name];
    const t = terminal();
    const answers: unknown[] = [];
    mount(
      t,
      box.draw(1, (a) => answers.push(a)),
    );
    await until(() => t.shows(box.on(1)), 'the box');
    await wait(20);
    await hold(t, box.answer ?? '1', undefined, 10);
    expect(answers).toEqual([]);
    await answersLater(t, answers, box.answer);
  });

  /** ctrl+z, and an Enter that runs `fg` in the shell and stays down: quail only ever hears its repeats. */
  async function fgHeld(t: ReturnType<typeof terminal>) {
    await whileAway(async () => {
      extra += 60_000;
      noteShellEnter();
      extra += 100;
    });
    await hold(t, '\r', undefined, 400);
  }

  it('that ran fg and is still down does not answer the command that was waiting', async () => {
    const box = BOXES['a command'];
    const t = terminal();
    const answers: unknown[] = [];
    mount(
      t,
      box.draw(1, (a) => answers.push(a)),
    );
    await until(() => t.shows(box.on(1)), 'the box');
    await wait(20);
    await fgHeld(t);
    expect(answers).toEqual([]);
    extra += LET_GO_MS;
    t.stdin.push('\r');
    await until(() => answers.length > 0, 'the answer');
    expect(answers).toHaveLength(1);
  });

  it('that ran fg and is still down does not send a half-written message', async () => {
    const t = terminal();
    const sent: string[] = [];
    mount(t, createElement(TextInput, { active: true, initialValue: 'half a mess', onSubmit: (m) => sent.push(m) }));
    await until(() => t.shows('half a mess'), 'the message box');
    await wait(20);
    await fgHeld(t);
    expect(sent).toEqual([]);
    extra += LET_GO_MS;
    t.stdin.push('\r');
    await until(() => sent.length > 0, 'the message');
    expect(sent).toEqual(['half a mess']);
  });

  it.each(['\r', 'y', '1', '\x1b'])(
    'held down while quail stands still, with the repeats read at once after it, answers one: %j',
    async (bytes) => {
      const box = BOXES['a command'];
      const t = terminal();
      const answers: unknown[] = [];
      const answer = (a: unknown) => answers.push(a);
      const { rerender } = mount(t, box.draw(1, answer));
      await until(() => t.shows(box.on(1)), 'the first box');
      await wait(20);
      await hold(t, bytes, async () => {
        rerender(box.draw(2, answer));
        await until(() => t.shows(box.on(2)), 'the second box');
        await wait(20);
      });
      expect(answers).toHaveLength(1);
      await hold(
        t,
        bytes,
        async () => {
          extra += 1000;
          t.stdin.push(bytes.repeat(11));
          await until(t.read, 'the repeats to be read');
          await wait(60);
        },
        90,
      );
      expect(answers).toHaveLength(1);
    },
  );

  /** Two commands in a row, the first answered with `y` and the second on screen. */
  async function answeredOne(t: ReturnType<typeof terminal>, answers: unknown[]) {
    const box = BOXES['a command'];
    const answer = (a: unknown) => answers.push(a);
    const { rerender } = mount(t, box.draw(1, answer));
    await until(() => t.shows(box.on(1)), 'the first box');
    await wait(20);
    extra += 1500;
    t.stdin.push('y');
    await until(() => answers.length === 1, 'the first answer');
    rerender(box.draw(2, answer));
    await until(() => t.shows(box.on(2)), 'the second box');
    await wait(20);
  }

  /** Stands quail still for real: a stop is told by its own clock, which `extra` doesn't move. */
  const standStill = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

  it.each([
    ['its first repeat', 440, false],
    ['its second repeat', 500, true],
  ])('held down and let go while quail stands still, with only %s read after it, answers one', async (_w, ms, read) => {
    setKeyPace({ first: 500, every: 84 });
    const t = terminal();
    const answers: unknown[] = [];
    await answeredOne(t, answers);
    extra += ms;
    if (read) {
      t.stdin.push('y');
      await until(t.read, 'the first repeat to be read');
      await wait(20);
    }
    standStill(400);
    t.stdin.push('y');
    await until(t.read, 'the late repeat to be read');
    await wait(60);
    expect(answers).toHaveLength(1);
    extra += 650;
    t.stdin.push('y');
    await until(() => answers.length === 2, 'the answer of a new press');
  });

  it('takes y half a second after another y where the Mac repeats a held key sooner than that', async () => {
    setKeyPace({ first: 225, every: 30 });
    const t = terminal();
    const answers: unknown[] = [];
    await answeredOne(t, answers);
    extra += 450;
    t.stdin.push('y');
    await until(() => answers.length === 2, 'the second answer');
  });

  it('takes the second y of two that each come as soon as a repeat could, and never loses them all', async () => {
    setKeyPace({ first: 500, every: 84 });
    const t = terminal();
    const answers: unknown[] = [];
    await answeredOne(t, answers);
    extra += 400;
    t.stdin.push('y');
    await until(t.read, 'the key to be read');
    await wait(20);
    expect(answers).toHaveLength(1);
    extra += 450;
    t.stdin.push('y');
    await until(() => answers.length === 2, 'the second answer');
  });

  it('still knows a held key when the clock is set back', async () => {
    const box = BOXES['a command'];
    const t = terminal();
    const answers: unknown[] = [];
    const answer = (a: unknown) => answers.push(a);
    const { rerender } = mount(t, box.draw(1, answer));
    await until(() => t.shows(box.on(1)), 'the first box');
    await wait(20);
    await hold(t, '\r', async () => {
      setBack = 3_600_000;
      rerender(box.draw(2, answer));
      await until(() => t.shows(box.on(2)), 'the second box');
      await wait(20);
    });
    expect(answers).toHaveLength(1);
  });

  it('held down on "Edit the command first" opens the editor, and runs nothing until it is let go', async () => {
    const t = terminal();
    const answers: unknown[] = [];
    mount(
      t,
      approval(commands[0], (a) => answers.push(a)),
    );
    await until(() => t.shows('rm -rf build1'), 'the box');
    await wait(20);
    t.stdin.push('\x1b[B');
    await until(() => t.shows('❯ 2. Edit the command first'), 'the cursor on Edit');
    await hold(t, '\r', () => until(() => t.shows('enter to run it'), 'the editor'));
    expect(answers).toEqual([]);
    // The command is still there to edit, and a new press runs it.
    t.stdin.push('0');
    await until(t.read, 'the key to be read');
    t.stdin.push('\r');
    await until(() => answers.length === 1, 'the answer');
    expect(answers).toEqual([{ edit: { command: 'rm -rf build10' } }]);
  });

  it.each([
    ['a command', 'e', 'enter to run it', '0', { edit: { command: 'rm -rf build10' } }],
    ['a command', '2', 'enter to run it', '0', { edit: { command: 'rm -rf build10' } }],
    ['a question', '3', 'press enter', 'DuckDB', { feedback: 'DuckDB' }],
  ])('held down to open the text box of %s types nothing in it: %s', async (name, bytes, opened, typed, sent) => {
    const box = BOXES[name];
    const t = terminal();
    const answers: unknown[] = [];
    mount(
      t,
      box.draw(1, (a) => answers.push(a)),
    );
    await until(() => t.shows(box.on(1)), 'the box');
    await wait(20);
    await hold(t, bytes, () => until(() => t.shows(opened), 'the text box'));
    t.stdin.push(typed);
    await until(() => t.shows(typed), 'the typed text');
    t.stdin.push('\r');
    await until(() => answers.length === 1, 'the answer');
    expect(answers).toEqual([sent]);
  });

  /** An approval answered with `bytes` over a message box that holds a draft, and what that box then sends. */
  async function overMessage(bytes: string) {
    const t = terminal();
    const answers: unknown[] = [];
    const sent: string[] = [];
    mount(t, createElement(OverMessage, { answer: (a) => answers.push(a), send: (text) => sent.push(text) }));
    await until(() => t.shows('rm -rf build1'), 'the box');
    await wait(20);
    extra += 1500;
    t.stdin.push(bytes);
    await until(() => answers.length === 1, 'the answer');
    await wait(20);
    return { t, sent };
  }

  it('keeps what is typed as the box opens when the clock is a few microseconds behind, as while quail is busy', async () => {
    const t = terminal();
    const opened = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(opened);
    mount(t, createElement(TextInput, { active: true, onSubmit: () => {} }));
    await wait(20);
    clock.mockReturnValue(opened - 0.01);
    t.stdin.push('hello');
    await until(() => t.shows('hello'), 'the typed text');
  });

  it('held down to answer one types nothing in the message box, where the same letter can be typed again', async () => {
    const { t, sent } = await overMessage('y');
    await hold(t, 'y', undefined, 500);
    extra += LET_GO_MS;
    t.stdin.push('y');
    await until(t.read, 'the key to be read');
    t.stdin.push('\r');
    await until(() => sent.length > 0, 'the message');
    expect(sent).toEqual(['half a messy']);
  });

  it.each([
    ['typed in the same read', ['age\r']],
    ['typed before it', ['age', '\r']],
    ['pasted', ['\x1b[200~age\x1b[201~', '\r']],
  ])('takes an Enter soon after the one that answered for a new one, with text %s between', async (_how, reads) => {
    const { t, sent } = await overMessage('\r');
    for (const bytes of reads) {
      t.stdin.push(bytes);
      await until(t.read, 'the keys to be read');
    }
    await until(() => sent.length > 0, 'the message');
    expect(sent).toEqual(['half a message']);
  });

  it('held down to answer one does not send what was already in the message box', async () => {
    const t = terminal();
    const answers: unknown[] = [];
    const sent: string[] = [];
    mount(t, createElement(OverMessage, { answer: (a) => answers.push(a), send: (text) => sent.push(text) }));
    await until(() => t.shows('rm -rf build1'), 'the box');
    await wait(20);
    await hold(t, '\r');
    expect(answers).toEqual(['yes']);
    expect(sent).toEqual([]);
    extra += LET_GO_MS;
    t.stdin.push('\r');
    await until(() => sent.length > 0, 'the message');
    expect(sent).toEqual(['half a mess']);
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
