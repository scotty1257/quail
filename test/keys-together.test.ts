import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { type Key, render, Text } from 'ink';
import { createElement, type ReactElement } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalAnswer, ApprovalRequest } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import type { TrustNeeds } from '../src/settings';
import { askUserTool } from '../src/tools/ask';
import { runCommandTool } from '../src/tools/shell';
import { App } from '../src/ui/app';
import { Approval } from '../src/ui/approval';
import { MemoryReview, Select } from '../src/ui/components';
import { ConflictDialog } from '../src/ui/conflictdialog';
import { loadHistory } from '../src/ui/history';
import { TextInput } from '../src/ui/input';
import { splitKeys, useKeyInput } from '../src/ui/keyinput';
import { type BrowserDeps, ModelBrowser } from '../src/ui/modelbrowser';
import { ModelPanel } from '../src/ui/modelpanel';
import { listEntries } from '../src/ui/modelpicker';
import { Question } from '../src/ui/question';
import { TrustPicker } from '../src/ui/trustdialog';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import { FakeOllama, held } from './fake-ollama';
import { watchWrites } from './helpers';

/*
 * Keys that reach quail in one read of the terminal, as they do when the Mac is busy or the typist is fast: they must
 * do what the same keys do one at a time.
 */
const UP = '\x1b[A';
const DOWN = '\x1b[B';
const ESC = '\x1b';
const CTRL = Object.fromEntries([...'abcdefghijklmnopqrstuvwxyz'].map((c, i) => [c, String.fromCharCode(i + 1)]));

const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(20);
  }
}

/** `element` drawn on a fake terminal. `read` hands it bytes in one read and lets Ink settle. */
async function show(element: ReactElement) {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30 }) as unknown as NodeJS.WriteStream;
  let frame = '';
  watchWrites(stdout, (chunk) => {
    frame = chunk;
  });
  const ink = render(element, { stdin, stdout, debug: true, patchConsole: false, exitOnCtrlC: false });
  await wait();
  const read = async (bytes: string) => {
    stdin.write(bytes);
    await wait();
  };
  const plain = () => frame.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  return { read, plain, stop: () => ink.unmount() };
}

/** What the prompt sends when each of `reads` arrives as one read, with `history` behind ↑. */
async function sent(reads: string[], history: string[] = []): Promise<string[]> {
  const messages: string[] = [];
  const box = await show(
    createElement(TextInput, { active: true, history, onSubmit: (text: string) => messages.push(text) }),
  );
  for (const bytes of reads) await box.read(bytes);
  box.stop();
  return messages;
}

const PLAIN: Key = {
  upArrow: false,
  downArrow: false,
  leftArrow: false,
  rightArrow: false,
  pageDown: false,
  pageUp: false,
  home: false,
  end: false,
  return: false,
  escape: false,
  ctrl: false,
  shift: false,
  tab: false,
  backspace: false,
  delete: false,
  meta: false,
  super: false,
  hyper: false,
  capsLock: false,
  numLock: false,
  eventType: undefined,
};

/** Notes down each key as Ink reports it. */
function Listener({ got }: { got: { input: string; key: Key }[] }) {
  useKeyInput((input, key) => got.push({ input, key }));
  return createElement(Text, null, 'keys');
}

describe('splitKeys', () => {
  it('leaves one key, and text without control characters, as they came', () => {
    const enter = { ...PLAIN, return: true };
    expect(splitKeys('\r', enter)).toEqual([{ input: '\r', key: enter }]);
    expect(splitKeys('hello 👩‍👩‍👧‍👦', PLAIN)).toEqual([{ input: 'hello 👩‍👩‍👧‍👦', key: PLAIN }]);
    expect(splitKeys('', { ...PLAIN, upArrow: true })).toEqual([{ input: '', key: { ...PLAIN, upArrow: true } }]);
  });

  it('parts text from the keys around it, in order', () => {
    expect(splitKeys('one\r\x15two\n\tthree', PLAIN)).toEqual([
      { input: 'one', key: PLAIN },
      { input: '\r', key: { ...PLAIN, return: true } },
      { input: 'u', key: { ...PLAIN, ctrl: true } },
      { input: 'two', key: PLAIN },
      { input: '\n', key: PLAIN },
      { input: '', key: { ...PLAIN, tab: true } },
      { input: 'three', key: PLAIN },
    ]);
  });

  it('gives each control character the key Ink gives it when it comes alone', async () => {
    const got: { input: string; key: Key }[] = [];
    const box = await show(createElement(Listener, { got }));
    const alone = Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).filter((c) => c !== ESC);
    for (const c of alone) {
      got.length = 0;
      await box.read(c);
      expect(splitKeys(`x${c}`, PLAIN)[1], JSON.stringify(c)).toEqual(got[0]);
    }
    box.stop();
  });
});

describe('the prompt, given several keys in one read', () => {
  it('sends on Enter', async () => {
    expect(await sent(['quick one\r'])).toEqual(['quick one']);
    expect(await sent(['one\rtwo\r'])).toEqual(['one', 'two']);
  });

  it('sends nothing more of a read that ran a command, and keeps the text', async () => {
    // What follows a command may be meant for the box it opens: a key for /connect, say.
    expect(await sent(['/connect openrouter\rsk-1\rmore\r'])).toEqual(['/connect openrouter']);
    expect(await sent(['/connect openrouter\rsk-1\r', '\r'])).toEqual(['/connect openrouter', 'sk-1']);
    expect(await sent(['/connect openrouter\x1b[13u\x1b[200~sk-1\r\x1b[201~\x1b[13u'])).toEqual([
      '/connect openrouter',
    ]);
    expect(await sent(['see /connect\rtwo\r'])).toEqual(['see /connect', 'two']);
  });

  it('does what ctrl keys do, and never types them', async () => {
    expect(await sent([`one two three${CTRL.w}${CTRL.w}`, '\r'])).toEqual(['one ']);
    expect(await sent(['old text', `${CTRL.u}new text\r`])).toEqual(['new text']);
    expect(await sent(['end', `${CTRL.a}start \r`])).toEqual(['start end']);
    expect(await sent([`one${CTRL.j}two\r`])).toEqual(['one\ntwo']);
  });

  it('keeps what no key of its own does out of the message', async () => {
    expect(await sent([`a${CTRL.l}b\x00c\x1cd\x9be\r`])).toEqual(['abcde']);
  });

  it('takes the suggestion the arrows moved to', async () => {
    const messages: string[] = [];
    const box = await show(
      createElement(TextInput, {
        active: true,
        onSubmit: (text: string) => messages.push(text),
        complete: (value: string) =>
          value === '@'
            ? { start: 0, end: 1, items: ['@one', '@two', '@three'].map((v) => ({ label: v, value: `${v} ` })) }
            : undefined,
      }),
    );
    await box.read(`@${DOWN}${DOWN}\r`);
    await box.read('\r');
    box.stop();
    expect(messages).toEqual(['@three ']);
  });

  it('searches the history for what follows ctrl+r', async () => {
    expect(await sent([`${CTRL.r}app\r`, '\r'], ['an apple', 'a pear'])).toEqual(['an apple']);
  });

  it('still keeps the line breaks of a bracketed paste, and reads the keys around it', async () => {
    expect(await sent(['see \x1b[200~one\rtwo\r\nthree\x1b[201~ ok\r'])).toEqual(['see one\ntwo\nthree ok']);
  });

  it('drops the control characters and colour codes in a paste, and keeps its tabs', async () => {
    expect(await sent(['\x1b[200~red \x1b[31mtext\x1b[0m\x07 a\tb\x1b]0;title\x07 end\x1b[201~\r'])).toEqual([
      'red text a\tb end',
    ]);
  });

  it('puts a paste into an open history search as one line', async () => {
    expect(await sent([CTRL.r, '\x1b[200~a\rq\x1b[201~', '\r', '\r'], ['x a q x', 'a pear'])).toEqual(['x a q x']);
  });

  it('still reads keys in the kitty protocol', async () => {
    expect(await sent(['one two three\x1b[119;5u\x1b[119;5u\r'])).toEqual(['one ']);
    expect(await sent(['one\x1b[13;2utwo\x1b[13u'])).toEqual(['one\ntwo']);
  });
});

describe('the lists, given several keys in one read', () => {
  const items = ['alpha', 'beta', 'gamma'].map((v) => ({ label: v, value: v }));

  it('picks the row the arrows moved to, and only once', async () => {
    const picked: string[] = [];
    const box = await show(
      createElement(Select<string>, { title: 'Pick', items, onSelect: (v) => picked.push(v), onCancel() {} }),
    );
    await wait(APPROVAL_GRACE_MS + 20);
    await box.read(`${DOWN}${DOWN}\r${DOWN}\r`);
    box.stop();
    expect(picked).toEqual(['gamma']);
  });

  it('filters by the text, then picks', async () => {
    const picked: string[] = [];
    const box = await show(
      createElement(Select<string>, { title: 'Pick', items, onSelect: (v) => picked.push(v), onCancel() {} }),
    );
    await wait(APPROVAL_GRACE_MS + 20);
    await box.read('gam\r');
    box.stop();
    expect(picked).toEqual(['gamma']);
  });

  it('remembers only the facts left ticked', async () => {
    const kept: string[][] = [];
    const box = await show(createElement(MemoryReview, { facts: ['a', 'b', 'c'], onDone: (keep) => kept.push(keep) }));
    await wait(APPROVAL_GRACE_MS + 20);
    // Ink parts the arrows from what follows them; the Space and the Enter come apart as they do from two keys.
    await box.read(`${DOWN} ${DOWN}\r${UP}\r`);
    box.stop();
    expect(kept).toEqual([['a', 'c']]);
  });
});

describe('the boxes that ask, given several keys in one read', () => {
  /** What `reads` answer the box on `rm -rf build`, once it has been on screen long enough. */
  async function answersTo(reads: string[]): Promise<ApprovalAnswer[]> {
    const answers: ApprovalAnswer[] = [];
    const req: ApprovalRequest = {
      tool: runCommandTool,
      label: 'rm -rf build',
      args: { command: 'rm -rf build' },
      risk: 'exec',
    };
    const box = await show(
      createElement(Approval, { req, onAnswer: (a) => answers.push(a), autoAvailable: false, auto: false }),
    );
    await wait(APPROVAL_GRACE_MS + 20);
    for (const bytes of reads) await box.read(bytes);
    box.stop();
    return answers;
  }

  it('approves with the row the arrows moved to, never with the one they left', async () => {
    expect(await answersTo([`${UP}\r`])).not.toContain('yes');
    expect(await answersTo([`${DOWN}${UP}\r`])).toEqual(['yes']);
  });

  it('takes no answer from text and Enter that were on their way to the prompt', async () => {
    expect(await answersTo(['go ahead\r', 'y\r', '1\r', '\r\r'])).toEqual([]);
  });

  it('leaves the keys after an opened text box alone', async () => {
    // e opens the command to edit; the arrow and Enter in the same read are not for the list behind it.
    expect(await answersTo(['e', `${DOWN}\r`])).toEqual(['yes']);
    expect(await answersTo([`${UP}${UP}\r${DOWN}\r`])).toEqual([]);
  });

  it('overwrites nothing when the arrows came back to Cancel', async () => {
    const chosen: string[] = [];
    const prompt = {
      title: 'Changed outside quail',
      preview: '-a\n+b',
      options: [
        { label: 'Cancel', value: 'cancel' as const },
        { label: 'Overwrite', value: 'overwrite' as const },
      ],
      onChoose() {},
    };
    const box = await show(createElement(ConflictDialog, { prompt, onChoose: (c) => chosen.push(c) }));
    await wait(APPROVAL_GRACE_MS + 20);
    await box.read(DOWN);
    await box.read(`${UP}\r`);
    box.stop();
    expect(chosen).toEqual(['cancel']);
  });

  it('trusts the project when the arrow moved there', async () => {
    const chosen: string[] = [];
    const box = await show(
      createElement(TrustPicker, { needs: { needs: ['2 hooks'] } as TrustNeeds, onChoose: (c) => chosen.push(c) }),
    );
    await wait(APPROVAL_GRACE_MS + 20);
    await box.read(`${DOWN}\r`);
    box.stop();
    expect(chosen).toEqual(['trust']);
  });
});

describe('a paste into a box that acts on keys', () => {
  const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
  /** Pastes that would each answer, pick or save something if they were keys. */
  const PASTES = ['1', '2\rsome text\r', 'y', '\rtext\r', ' \r', 'e', '\x1b'].map(paste);
  const command: ApprovalRequest = {
    tool: runCommandTool,
    label: 'rm -rf build',
    args: { command: 'rm -rf build' },
    risk: 'exec',
  };
  const question: ApprovalRequest = {
    tool: askUserTool,
    label: 'Which one?',
    args: {},
    risk: 'safe',
    question: { text: 'Which one?', options: ['One', 'Two'] },
  };
  const severalOptions: ApprovalRequest = {
    ...question,
    question: { text: 'Which ones?', options: ['One', 'Two'], multiple: true },
  };
  const conflict = {
    title: 'Changed outside quail',
    preview: '-a\n+b',
    options: [
      { label: 'Cancel', value: 'cancel' as const },
      { label: 'Overwrite', value: 'overwrite' as const },
    ],
    onChoose() {},
  };
  const items = ['alpha', 'beta', 'gamma'].map((v) => ({ label: v, value: v }));
  const list = (answer: (a: unknown) => void) =>
    createElement(Select<string>, { title: 'Pick', items, onSelect: answer, onCancel: () => answer('cancelled') });
  const boxes: Record<string, (answer: (a: unknown) => void) => ReactElement> = {
    'a command to approve': (onAnswer) =>
      createElement(Approval, { req: command, onAnswer, autoAvailable: false, auto: false }),
    'a question': (onAnswer) => createElement(Question, { req: question, onAnswer, width: 80, maxRows: 30 }),
    'a question that takes several options': (onAnswer) =>
      createElement(Question, { req: severalOptions, onAnswer, width: 80, maxRows: 30 }),
    'an undo conflict': (onChoose) => createElement(ConflictDialog, { prompt: conflict, onChoose }),
    'trust in a project': (onChoose) =>
      createElement(TrustPicker, { needs: { needs: ['2 hooks'] } as TrustNeeds, onChoose }),
    'a list': list,
    'the /model list': (select) => {
      const others = items.map((it) => ({ ...it, hint: 'remote' }));
      const browser = new ModelBrowser(listEntries([], others, ''), { select } as unknown as BrowserDeps);
      browser.onClose = () => select('closed');
      return createElement(ModelPanel, { browser, width: 80, visible: 8, rows: 20 });
    },
    'the facts to remember': (onDone) => createElement(MemoryReview, { facts: ['a', 'b'], onDone }),
  };

  it.each(Object.entries(boxes))('answers nothing: %s', async (_name, draw) => {
    const answers: unknown[] = [];
    const box = await show(draw((a) => answers.push(a)));
    await wait(APPROVAL_GRACE_MS + 20);
    for (const text of PASTES) await box.read(text);
    box.stop();
    expect(answers).toEqual([]);
  });

  it('is the filter of a list, on one line, until a key picks', async () => {
    const answers: unknown[] = [];
    const box = await show(list((a) => answers.push(a)));
    await wait(APPROVAL_GRACE_MS + 20);
    await box.read(paste('gam\r'));
    expect(box.plain()).toContain('filter: gam');
    expect(answers).toEqual([]);
    await box.read('\r');
    box.stop();
    expect(answers).toEqual(['gamma']);
  });
});

describe('a draft and the history', () => {
  const history = ['first', 'second'];

  it('comes back with Down after Up, also when it was typed over an old message', async () => {
    expect(await sent([UP, CTRL.u, 'new draft', UP, DOWN, '\r'], history)).toEqual(['new draft']);
    expect(await sent([UP, CTRL.u, 'new draft', UP, DOWN, DOWN, DOWN, '\r'], history)).toEqual(['new draft']);
    expect(await sent([UP, UP, '!', UP, UP, DOWN, DOWN, '\r'], history)).toEqual(['first!']);
    expect(await sent(['draft', UP, UP, DOWN, DOWN, '\r'], history)).toEqual(['draft']);
    expect(await sent(['draft', UP, '!', UP, DOWN, '\r'], history)).toEqual(['second!']);
    expect(await sent(['draft', UP, '!', UP, DOWN, DOWN, '\r'], history)).toEqual(['draft']);
  });

  it('shows an old message whole again once it was emptied', async () => {
    expect(await sent([UP, CTRL.u, UP, DOWN, '\r'], history)).toEqual(['second']);
  });

  it('starts from the newest message again after a send', async () => {
    expect(await sent([UP, UP, 'x\r', UP, '\r'], history)).toEqual(['firstx', 'second']);
  });
});

describe('the history file', () => {
  it('gives back lines without the control characters that used to be saved with them', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'quail-history-')), 'history');
    writeFileSync(path, `${JSON.stringify('one two\x17\x17')}\n${JSON.stringify('a\n\tb')}\n`);
    expect(loadHistory(path)).toEqual(['one two', 'a\n\tb']);
  });
});

describe('two messages in one read, in the running app', { timeout: 30_000 }, () => {
  const fake = new FakeOllama();
  beforeAll(async () => {
    const data = mkdtempSync(join(tmpdir(), 'quail-keys-'));
    vi.stubEnv('QUAIL_DATA_DIR', data);
    vi.stubEnv('QUAIL_DB', join(data, 't.db'));
    await fake.start();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fake.close();
  });
  beforeEach(async () => {
    await fake.idle();
    fake.reset();
  });

  it('answers the first, and queues the second instead of running both at once', async () => {
    const { until: secondQueued, release } = held();
    fake.responder = (req) => {
      const asked = String(req.messages.findLast((m) => m.role === 'user')?.content);
      return asked.includes('one-message')
        ? { content: 'First done.', until: secondQueued }
        : { content: 'Second done.' };
    };
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      memory: { ...DEFAULTS.memory, capture: 'off' },
      models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
    };
    const cwd = mkdtempSync(join(tmpdir(), 'quail-keys-cwd-'));
    const session = createSession({ config, mode: 'chat', cwd, model: 'small' });
    const app = await show(createElement(App, { session, version: 'test', fullscreen: true }));
    try {
      await until(() => app.plain().includes('Message quail'), 'the prompt');
      await app.read('one-message\rtwo-message\r');
      await until(() => app.plain().includes('queued: two-message'), 'the second to wait');
      release();
      await until(() => app.plain().includes('Second done.'), 'both answers');
      expect(session.conversation.view.messages.filter((m) => m.role !== 'system').map((m) => m.role)).toEqual([
        'user',
        'assistant',
        'user',
        'assistant',
      ]);
    } finally {
      release();
      app.stop();
    }
  });
});
