import { type Instance, render, Text, useApp } from 'ink';
import { createElement as h, type ReactElement, useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '../src/agent/session';
import { LET_GO_MS } from '../src/interaction/heldkey';
import type { TrustNeeds } from '../src/settings';
import { askUserTool } from '../src/tools/ask';
import { runCommandTool } from '../src/tools/shell';
import { Approval } from '../src/ui/approval';
import { MemoryReview, Select } from '../src/ui/components';
import { ConflictDialog } from '../src/ui/conflictdialog';
import { inkOptions } from '../src/ui/inkoptions';
import { TextInput } from '../src/ui/input';
import { whileAway } from '../src/ui/keyinput';
import { OWED_MS, startKeyReports } from '../src/ui/keyreports';
import { type BrowserDeps, ModelBrowser } from '../src/ui/modelbrowser';
import { ModelPanel } from '../src/ui/modelpanel';
import { listEntries } from '../src/ui/modelpicker';
import { Question } from '../src/ui/question';
import { TrustPicker } from '../src/ui/trustdialog';
import { BACKSPACE, ENTER, ESCAPE, KittyTerminal, letter, OPTION_L, type TypedKey } from './kitty-terminal';

/*
 * A terminal that stands still sends the repeats of a held key late and one by one, which no clock tells from new
 * presses (#529). One that knows the kitty keyboard protocol marks them, when it reports every key as an escape code. A
 * quail killed hard leaves that on in the shell, so it is on only while a box is open that a key can answer.
 */

/** The flags as the terminal has them: while quail runs, with a box that keys answer, and while text is typed in it. */
const USUAL = 1;
const ANSWERS = 15;
const TEXT = 27;

/** The clocks are the real ones plus the time a key was late by. */
let extra = 0;
beforeEach(() => {
  extra += 10_000;
  const sinceStart = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => sinceStart() + extra);
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let app: Instance | undefined;
afterEach(() => {
  app?.unmount();
  vi.restoreAllMocks();
});

/** Starts as quail does: it asks the terminal, then Ink draws. */
async function mount(t: KittyTerminal, node: ReactElement): Promise<Instance> {
  const options = inkOptions(false, await startKeyReports(t.stdin, t.stdout));
  app = render(node, { ...options, interactive: true, stdin: t.stdin, stdout: t.stdout, patchConsole: false });
  await wait(30);
  return app;
}

/** Lets a key be `after` ms later than the one before, by the clocks. */
async function later(after: number, send: () => void) {
  extra += after;
  send();
  await wait(20);
}

const command = (n: number): ApprovalRequest => ({
  tool: runCommandTool,
  label: `rm -rf build${n}`,
  args: { command: `rm -rf build${n}` },
  risk: 'exec',
});
const question: ApprovalRequest = {
  tool: askUserTool,
  label: 'Which backend?',
  args: {},
  risk: 'safe',
  question: { text: 'Which backend?', options: ['SQLite', 'Postgres'] },
};
const conflict = {
  title: 'a.txt changed outside quail',
  preview: '-mine\n+theirs',
  options: [
    { label: 'Cancel', value: 'cancel' as const },
    { label: 'Overwrite', value: 'overwrite' as const },
  ],
  onChoose() {},
};
const items = ['alpha', 'beta', 'gamma'].map((v) => ({ label: v, value: v }));

type Draw = (answer: (a: unknown) => void) => ReactElement;
const approval =
  (n: number): Draw =>
  (onAnswer) =>
    h(Approval, { req: command(n), onAnswer, autoAvailable: true, auto: false });

/** Every box that a key can answer, and the flags it needs: the lists take a filter too. */
const BOXES: Record<string, { draw: Draw; flags: number }> = {
  'a command': { draw: approval(1), flags: ANSWERS },
  'a question': {
    draw: (onAnswer) => h(Question, { req: question, onAnswer, width: 80, maxRows: 30 }),
    flags: ANSWERS,
  },
  'an undo conflict': { draw: (onChoose) => h(ConflictDialog, { prompt: conflict, onChoose }), flags: ANSWERS },
  'trust in a project': {
    draw: (onChoose) => h(TrustPicker, { needs: { needs: ['2 hooks'] } as TrustNeeds, onChoose }),
    flags: ANSWERS,
  },
  'the facts to remember': {
    draw: (onDone) => h(MemoryReview, { facts: ['a', 'b'], onDone }),
    flags: ANSWERS,
  },
  'a list': {
    draw: (answer) =>
      h(Select<string>, { title: 'Pick', items, onSelect: answer, onCancel: () => answer('cancelled') }),
    flags: TEXT,
  },
  'the /model list': {
    draw: (select) => {
      const others = items.map((it) => ({ ...it, hint: 'remote' }));
      const browser = new ModelBrowser(listEntries([], others, ''), { select } as unknown as BrowserDeps);
      return h(ModelPanel, { browser, width: 80, visible: 8, rows: 20 });
    },
    flags: TEXT,
  },
};
const boxes = Object.entries(BOXES).map(([name, box]) => [name, box] as const);

/** The prompt, or `box` over it. It hands the terminal to another program for as long as `away` takes. */
function Screen({ box, away }: { box?: ReactElement; away?: () => Promise<void> }) {
  const { suspendTerminal } = useApp();
  useEffect(() => {
    if (away) void whileAway(() => suspendTerminal(away));
  }, [away, suspendTerminal]);
  return box ?? h(Text, null, 'prompt');
}

const CTRL_P = '\x10';

/** The prompt, and the list that ctrl+p opens in its place. */
function Finder({ onPick }: { onPick: (value: string) => void }) {
  const [isOpen, setOpen] = useState(false);
  if (isOpen) return h(Select<string>, { title: 'Pick', items, onSelect: onPick, onCancel() {} });
  return h(TextInput, { active: true, onSubmit() {}, onFindAction: () => setOpen(true) });
}

const prompt = (onSubmit: (text: string) => void = () => {}) => h(TextInput, { active: true, onSubmit });

describe('a terminal that can mark repeats', () => {
  it.each(boxes)('does so only while a box is open: %s', async (_name, box) => {
    const t = new KittyTerminal();
    const { rerender, unmount } = await mount(t, prompt());
    expect(t.flags).toBe(USUAL);
    rerender(box.draw(() => {}));
    await wait(30);
    expect(t.flags).toBe(box.flags);
    // It closes by itself, as when the turn is stopped.
    rerender(prompt());
    await wait(30);
    expect(t.flags).toBe(USUAL);
    rerender(box.draw(() => {}));
    await wait(30);
    expect(t.flags).toBe(box.flags);
    unmount();
    expect(t.flags).toBe(0);
    await wait(30);
    expect(t.flags).toBe(0);
    // An answer to a question asked on the way out would be typed into the shell.
    expect(t.stdin.read()).toBeNull();
  });

  it('goes back to its old ways in the shell and the editor, whatever opens or closes meanwhile', async () => {
    const t = new KittyTerminal();
    const box = BOXES['a command'].draw(() => {});
    const { rerender } = await mount(t, h(Screen, { box }));
    const seen: number[] = [];
    let back = () => {};
    const away = async () => {
      seen.push(t.flags);
      await new Promise<void>((resolve) => {
        back = resolve;
      });
      seen.push(t.flags);
    };
    rerender(h(Screen, { box, away }));
    await wait(30);
    back();
    await wait(30);
    expect([...seen, t.flags]).toEqual([0, 0, ANSWERS]);

    // Closes while away, then opens while away.
    for (const [before, after, flags] of [
      [box, undefined, USUAL],
      [undefined, box, ANSWERS],
    ] as const) {
      seen.length = 0;
      rerender(h(Screen, { box: before }));
      await wait(30);
      rerender(h(Screen, { box: before, away }));
      await wait(30);
      rerender(h(Screen, { box: after, away }));
      await wait(30);
      back();
      await wait(30);
      expect([...seen, t.flags]).toEqual([0, 0, flags]);
    }
  });

  it('gives the terminal away once it has stopped reporting keys, so the shell reads no key let go', async () => {
    const t = new KittyTerminal();
    const box = BOXES['a command'].draw(() => {});
    const { rerender } = await mount(t, h(Screen, { box }));
    let given = false;
    const away = async () => {
      given = true;
    };
    // A slow line: the terminal hears later that quail goes, and still reports the ctrl+z that is let go.
    t.standStill();
    rerender(h(Screen, { box, away }));
    await wait(30);
    t.send({ code: 122 }, 'release');
    await wait(30);
    expect(given).toBe(false);
    expect(t.stdin.read()).toBeNull();
    t.goOn();
    await wait(30);
    expect(given).toBe(true);
    expect(t.flags).toBe(ANSWERS);
  });

  it('marks them again after ctrl+g in the text of a box', async () => {
    vi.stubEnv('VISUAL', 'true');
    vi.stubEnv('EDITOR', 'true');
    const t = new KittyTerminal();
    await mount(
      t,
      BOXES['a command'].draw(() => {}),
    );
    await later(LET_GO_MS, () => t.tap(letter('e')));
    expect(t.flags).toBe(TEXT);
    t.stdin.push('\x1b[103;5u\x1b[103;5:3u');
    await vi.waitFor(() => expect(t.text.length).toBeGreaterThan(0));
    await wait(300);
    expect(t.flags).toBe(TEXT);
    vi.unstubAllEnvs();
  });
});

describe('a key held down', () => {
  const KEYS: [string, TypedKey][] = [
    ['y', letter('y')],
    ['1', letter('1')],
    ['Enter', ENTER],
    ['Escape', ESCAPE],
  ];

  it.each(KEYS)('answers one command, however late its repeats come: %s', async (_name, key) => {
    const t = new KittyTerminal();
    const answers: unknown[] = [];
    const answer = (a: unknown) => answers.push(a);
    const { rerender } = await mount(t, approval(1)(answer));
    await later(LET_GO_MS, () => t.send(key, 'press'));
    expect(answers).toHaveLength(1);
    // The next command comes after a while in which the prompt had the keys.
    rerender(h(Text, null, 'thinking'));
    await wait(30);
    for (let n = 0; n < 2; n++) await later(90, () => t.send(key, 'repeat'));
    rerender(approval(2)(answer));
    await wait(30);
    for (let n = 0; n < 4; n++) await later(5000, () => t.send(key, 'repeat'));
    expect(answers).toHaveLength(1);
    t.send(key, 'release');
    await later(5000, () => t.send(key, 'press'));
    expect(answers).toHaveLength(2);
  });

  it.each([
    ['Space', letter(' ')],
    ['1', letter('1')],
  ])('ticks an option once, however late its repeats come: %s', async (_name, key) => {
    const t = new KittyTerminal();
    const answers: unknown[] = [];
    const asked = { text: 'Which ones?', options: ['SQLite', 'Postgres'], multiple: true as const };
    const req: ApprovalRequest = { ...question, question: asked };
    await mount(t, h(Question, { req, onAnswer: (a) => answers.push(a), width: 80, maxRows: 30 }));
    await later(LET_GO_MS, () => t.send(key, 'press'));
    for (let n = 0; n < 3; n++) await later(5000, () => t.send(key, 'repeat'));
    t.send(key, 'release');
    await later(5000, () => t.tap(ENTER));
    expect(answers).toEqual([{ picks: { options: [1] } }]);
  });

  it.each(boxes)('since before a box opened never answers it, though the terminal stood still: %s', async (_n, box) => {
    const t = new KittyTerminal();
    const answers: unknown[] = [];
    const { rerender } = await mount(t, prompt());
    await later(0, () => t.send(ENTER, 'press'));
    t.standStill();
    rerender(box.draw((a) => answers.push(a)));
    await wait(30);
    // Late, and sent before the terminal has read that a box is open: nothing marks them.
    for (let n = 0; n < 3; n++) await later(1200, () => t.send(ENTER, 'repeat'));
    expect(answers).toEqual([]);
    t.goOn();
    for (let n = 0; n < 3; n++) await later(1200, () => t.send(ENTER, 'repeat'));
    expect(answers).toEqual([]);
    t.send(ENTER, 'release');
    await later(1200, () => t.send(ENTER, 'press'));
    expect(answers).toHaveLength(1);
  });

  it('since before a box opened never answers it, when its repeats come in one read with the news', async () => {
    const t = new KittyTerminal();
    const answers: unknown[] = [];
    const { rerender } = await mount(t, prompt());
    await later(0, () => t.send(ENTER, 'press'));
    t.standStill();
    rerender(approval(1)((a) => answers.push(a)));
    await wait(30);
    await later(3000, () => {
      t.stdin.push('\r\x1b[?15u\x1b[13;1:2u');
    });
    expect(answers).toEqual([]);
  });

  it('does not move in the list it opened, though the clock stood still while the list opened', async () => {
    const t = new KittyTerminal();
    const picked: unknown[] = [];
    await mount(t, h(Finder, { onPick: (value) => picked.push(value) }));
    const opened = performance.now();
    const pressAt = async (time: number, key: string) => {
      vi.mocked(performance.now).mockReturnValue(time);
      t.stdin.push(key);
      await wait(30);
    };
    for (const after of [0, 500, 590]) await pressAt(opened + after, CTRL_P);
    await pressAt(opened + 3000, '\r');
    expect(picked).toEqual(['alpha']);
  });

  it('picks only one thing in a list that goes on to another', async () => {
    const t = new KittyTerminal();
    const select = vi.fn();
    const model = { id: 'qwen', status: 'unloaded' as const };
    const browser = new ModelBrowser(listEntries([model], [], ''), { select } as unknown as BrowserDeps);
    await mount(t, h(ModelPanel, { browser, width: 80, visible: 8, rows: 20 }));
    const screens = () => browser.state.stack.map((view) => view.name);
    await later(LET_GO_MS, () => t.send(ENTER, 'press'));
    const [, second] = screens();
    expect(second).toBeDefined();
    for (let n = 0; n < 3; n++) await later(3000, () => t.send(ENTER, 'repeat'));
    expect(screens()).toEqual(['list', second]);
    expect(select).not.toHaveBeenCalled();
  });
});

describe('typing', () => {
  it('reads right in the text of a box: a command that is edited first', async () => {
    const t = new KittyTerminal();
    const answers: unknown[] = [];
    await mount(
      t,
      approval(1)((a) => answers.push(a)),
    );
    await later(LET_GO_MS, () => t.tap(letter('e')));
    // At once, before the terminal can have said that it reports the text now.
    for (const key of [letter('x'), letter('Y'), OPTION_L]) t.tap(key);
    await wait(20);
    t.send(letter('z'), 'press');
    for (let n = 0; n < 2; n++) t.send(letter('z'), 'repeat');
    t.send(letter('z'), 'release');
    await wait(20);
    t.send(BACKSPACE, 'press');
    t.send(BACKSPACE, 'repeat');
    t.send(BACKSPACE, 'release');
    await later(LET_GO_MS, () => t.tap(ENTER));
    expect(answers).toEqual([{ edit: { command: 'rm -rf build1xY@z' } }]);
  });

  it('reads right in the filter of a list, from the first letter', async () => {
    const t = new KittyTerminal();
    const answers: unknown[] = [];
    const { rerender } = await mount(t, prompt());
    await later(0, () => t.tap(ENTER));
    rerender(BOXES['a list'].draw((a) => answers.push(a)));
    await wait(0);
    for (const c of 'gam') t.tap(letter(c));
    await wait(30);
    expect(t.text).toContain('gam');
    await later(LET_GO_MS, () => t.tap(ENTER));
    expect(answers).toEqual(['gamma']);
  });

  it('is what it always was in the message box', async () => {
    const t = new KittyTerminal();
    const sent: string[] = [];
    const read: string[] = [];
    await mount(
      t,
      prompt((text) => sent.push(text)),
    );
    const { push } = t.stdin;
    t.stdin.push = (bytes: string) => {
      read.push(bytes);
      return push.call(t.stdin, bytes);
    };
    for (const key of [letter('h'), letter('Y'), OPTION_L]) t.tap(key);
    await wait(20);
    await later(LET_GO_MS, () => t.tap(ENTER));
    expect(sent).toEqual(['hY@']);
    expect(read.join('')).toBe('hY@\r');
  });
});

describe('a terminal that cannot mark repeats', () => {
  it('is asked once, and boxes open and answer as before', async () => {
    const t = new KittyTerminal(false);
    const answers: unknown[] = [];
    const wrote = vi.spyOn(t.stdout, 'write');
    await mount(
      t,
      approval(1)((a) => answers.push(a)),
    );
    await later(LET_GO_MS, () => t.send(letter('y'), 'press'));
    app?.unmount();
    expect(answers).toEqual(['yes']);
    const protocol = wrote.mock.calls.flatMap(([text]) => String(text).match(/\x1b\[[?<>=]\d*u/g) ?? []);
    expect(protocol).toEqual(['\x1b[?u']);
  });

  it.each(boxes)('tells a held key by its pace: %s', async (_name, box) => {
    const t = new KittyTerminal(false);
    const answers: unknown[] = [];
    const { rerender } = await mount(t, prompt());
    await later(0, () => t.send(ENTER, 'press'));
    rerender(box.draw((a) => answers.push(a)));
    for (let n = 0; n < 12; n++) await later(70, () => t.send(ENTER, 'repeat'));
    expect(answers).toEqual([]);
    await later(LET_GO_MS, () => t.send(ENTER, 'press'));
    expect(answers).toHaveLength(1);
  });

  it('though the one at the start could, gets no answer for a moment only', async () => {
    const t = new KittyTerminal();
    const answers: unknown[] = [];
    await mount(t, prompt());
    // From here on another terminal has the session, which says nothing of the protocol.
    t.standStill();
    app?.rerender(approval(1)((a) => answers.push(a)));
    await wait(30);
    await later(LET_GO_MS, () => t.send(letter('y'), 'press'));
    expect(answers).toEqual([]);
    await later(OWED_MS, () => t.send(letter('y'), 'press'));
    expect(answers).toEqual(['yes']);
    // The next box doesn't wait for it again.
    app?.rerender(h(Text, null, 'thinking'));
    await wait(30);
    app?.rerender(approval(2)((a) => answers.push(a)));
    await wait(30);
    await later(2 * LET_GO_MS, () => t.send(letter('y'), 'press'));
    expect(answers).toHaveLength(2);
  });
});
