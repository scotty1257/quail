import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesk } from '../src/autonomy/desk';
import { NotDone } from '../src/autonomy/effect';
import { LOOKS_LATER } from '../src/autonomy/said';
import { readState } from '../src/autonomy/state';
import { parseCliArgs } from '../src/cli/args';
import { assistantCommand, type OwnersTerminal } from '../src/cli/assistant';
import { commandFor } from '../src/cli/commands';
import { refuseUnreadFlags } from '../src/cli/flags';
import { readConfig } from '../src/config';
import { setProviders } from '../src/llm/providers';
import { configPath } from '../src/paths';
import * as store from '../src/store/assistant';
import { getDb } from '../src/store/db';
import { addWant, liveTones, openWants } from '../src/store/nudges';
import { FakeOpenAI } from './fake-openai';
import {
  ADD_REMINDERS,
  ANA,
  ask,
  assistantAtWork,
  assistantGone,
  became,
  DAY,
  goingOut,
  liveGrants,
  mail,
  mayDo,
  NOW,
  propose,
  reminder,
  settings,
  stateOf,
  TO_ANA,
} from './fakes/assistant-rows';
import { ASKED_ABOUT, ELSEWHERE_THEN, mood } from './fakes/effect-tools';
import { mailRow, summaryRow, toldNudge } from './fakes/nudge-rows';
import { type FakePerformer, standIn } from './fakes/performers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('../src/tools/assistant/effecttools', async (real) =>
  (await import('./fakes/effect-tools')).withFakeTools(await real()),
);
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

/*
 * `quail assistant`. The model has a tool that runs commands, so what matters most is that nothing here can be allowed
 * without a person at a terminal who was shown all of it.
 */

let sent: FakePerformer;
let screen: string[] = [];

beforeEach(() => {
  assistantAtWork();
  sent = standIn('mail.send');
  standIn('reminder.add').undo = async () => 'undone';
  vi.spyOn(console, 'log').mockImplementation((line: string) => void screen.push(line));
  vi.spyOn(process.stderr, 'write').mockImplementation((line) => screen.push(String(line)) > 0);
});
afterEach(() => {
  assistantGone();
  process.exitCode = undefined;
});

/**
 * What is typed at each question, in turn: `ctrl-c` gives up, and `=` presses Enter on what is typed there already. A
 * function does something while the question is open, and gives the answer.
 */
interface Typing {
  answers?: (string | (() => string))[];
  isTerminal?: boolean;
  edit?: OwnersTerminal['edit'];
}

/** Runs a command line as quail does, and gives what the screen had by the end. */
async function quail(words: string | string[], { answers = [], isTerminal = true, edit }: Typing = {}) {
  screen = [];
  process.exitCode = undefined;
  const left = [...answers];
  const args = parseCliArgs(['assistant', ...(typeof words === 'string' ? words.split(' ').filter(Boolean) : words)]);
  refuseUnreadFlags(args);
  await assistantCommand(readConfig(configPath()), args, {
    isTerminal,
    ask: async (question, typed = '') => {
      const next = left.shift();
      const answer = typeof next === 'function' ? next() : next;
      if (answer === undefined) throw new Error(`nobody answers "${question}"`);
      if (answer === 'ctrl-c') throw new DOMException('The operation was aborted', 'AbortError'); // As readline does.
      screen.push(`${question}[${typed}]`);
      return answer === '=' ? typed : answer;
    },
    edit: edit ?? (() => undefined),
  });
  const failed = process.exitCode === 1;
  process.exitCode = undefined;
  return { failed, text: screen.join('\n'), unasked: left };
}

/** What another window does that was told more: the card asks for this reason now, by the rules too. */
function becauseNow(id: number, why: string): void {
  getDb().prepare('UPDATE effects SET why = ? WHERE id = ?').run(why, id);
  mood.alwaysAsk = why;
}

const HOUR = 3_600_000;
const grantCount = () => getDb().prepare('SELECT count(*) AS n FROM grants').get()?.n;

describe('who may type it', () => {
  /** Everything that allows, starts or answers. */
  const NEEDS_OWNER = [
    ...['setup', 'on', 'resume', 'yes 1', 'yes 1 --from-now-on', 'edit 1', 'reply 1 Tuesday', 'now 2', 'settle 3 yes'],
    ...['settle 3 no', 'again 4', 'may allow reminders', 'may allow 5', 'may keep 1', 'may again 1', 'may go-on 1'],
    ...['phone', 'draft 1', 'watch the invoice comes'],
  ];

  it.each(NEEDS_OWNER)('refuses %s without a terminal, with nothing done', async (line) => {
    store.stopRunning(NOW, undefined);
    propose(mail('1'));
    goingOut(mail('2'), mayDo({ ...TO_ANA, expires: NOW + 5 * DAY }));
    became(propose(mail('3')), 'unknown');
    became(propose(mail('4')), 'failed');
    became(propose(reminder('5')), 'done');
    ask('Which day?');
    const all = () => JSON.stringify(['effects', 'grants', 'questions', 'assistant_state', 'phone_keys'].map(rowsIn));
    const rowsIn = (table: string) => getDb().prepare(`SELECT * FROM ${table}`).all();
    const [before, file] = [all(), readFileSync(configPath(), 'utf8')];
    // Whatever a pipe holds is there to be read, and isn't.
    const { failed, text, unasked } = await quail(line, { isTerminal: false, answers: ['y', 'yes', 'y'] });
    expect(text).toMatch(/Type this in a terminal yourself: quail doesn't take an answer from a script\.\n?$/);
    expect(failed).toBe(true);
    expect(unasked).toHaveLength(3);
    expect(all()).toBe(before);
    expect(readFileSync(configPath(), 'utf8')).toBe(file);
    expect(sent.asked).toEqual([]);
  });

  it('lets a script look, stop and take away', async () => {
    const [card, held] = [propose(mail()), goingOut(mail('Two.'), mayDo())];
    const done = became(goingOut(mail('Three.'), liveGrants()[0].id), 'done');
    for (const line of [
      '',
      'status',
      'did',
      `did ${done}`,
      'may',
      'record',
      `no ${card.id}`,
      `back ${held.id}`,
      'pause',
    ])
      expect((await quail(line, { isTerminal: false })).failed, line).toBe(false);
    expect([stateOf(card.id), stateOf(held.id)]).toEqual(['declined', 'stopped']);
    expect((await quail(`wrong ${done}`, { isTerminal: false })).failed).toBe(false);
    expect(liveGrants()).toEqual([]);
    expect((await quail('off', { isTerminal: false })).failed).toBe(false);
    expect(readConfig(configPath()).assistant.on).toBe(false);
  });

  it('lets a script pause for longer, and never has quail go on sooner than the owner said', async () => {
    const script = (line: string) => quail(line, { isTerminal: false });
    const until = () => readState().paused?.until;
    expect((await script('pause 1h')).failed).toBe(false);
    expect(until()).toBe(NOW + HOUR);
    const { text, failed } = await script('pause 59m');
    expect(text).toContain('Quail is paused for longer than that already.');
    expect(failed).toBe(true);
    expect(until()).toBe(NOW + HOUR);
    expect((await script('pause 2h')).failed).toBe(false);
    expect((await script('pause')).failed).toBe(false);
    expect((await script('pause 2d')).failed).toBe(true);
    expect(readState()).toEqual({ running: false, paused: { since: NOW, until: undefined } });
    expect((await quail('pause 1h')).failed).toBe(false); // the owner may
    expect(until()).toBe(NOW + HOUR);
  });

  it('takes the terminal from stdin and stdout of the process itself', async () => {
    const { id } = propose(mail());
    const args = parseCliArgs(['assistant', 'yes', `${id}`]);
    const was = [process.stdin, process.stdout].map((s) => [s, Object.getOwnPropertyDescriptor(s, 'isTTY')] as const);
    try {
      for (const [stdin, stdout] of [
        [undefined, true],
        [true, undefined],
      ]) {
        Object.defineProperty(process.stdin, 'isTTY', { value: stdin, configurable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: stdout, configurable: true });
        screen = [];
        await assistantCommand(readConfig(configPath()), args);
        expect(screen.join()).toContain("quail doesn't take an answer from a script");
      }
    } finally {
      for (const [stream, descriptor] of was)
        if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
        else Reflect.deleteProperty(stream, 'isTTY');
    }
    expect(stateOf(id)).toBe('waiting');
  });
});

describe('the terminal it asks in', () => {
  const streams = ['stdin', 'stdout'] as const;
  const were = streams.map((name) => Object.getOwnPropertyDescriptor(process, name) as PropertyDescriptor);
  let keys: PassThrough;
  let printed: string;

  /** A terminal in the place of this process's own: what is written to `keys` is typed, and `printed` is its screen. */
  beforeEach(() => {
    printed = '';
    keys = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const out = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
    out.on('data', (text) => {
      printed += text;
    });
    for (const [i, value] of [keys, out].entries())
      Object.defineProperty(process, streams[i], { value, configurable: true });
  });
  afterEach(() => {
    for (const [i, name] of streams.entries()) Object.defineProperty(process, name, were[i]);
  });

  const typed = (line: string) =>
    assistantCommand(readConfig(configPath()), parseCliArgs(['assistant', ...line.split(' ')]));
  const asked = (times: number) => vi.waitFor(() => expect(printed.split('Do it? [y/N]')).toHaveLength(times + 1));

  it('takes no key that was pressed before the card was there', async () => {
    const { id } = propose(mail());
    keys.write('y\r');
    const ends = typed(`yes ${id}`);
    await asked(1);
    keys.write('n\r');
    await ends;
    expect(screen.join()).toContain('Nothing was done.');
    expect(stateOf(id)).toBe('waiting');
    keys.write('y'); // without Enter
    const again = typed(`yes ${id}`);
    await asked(2);
    keys.write('\r');
    await again;
    expect(stateOf(id)).toBe('waiting');
    expect(sent.asked).toEqual([]);
  });

  it('takes no second y, typed at the first question, for the card that is printed after it', async () => {
    const { id } = propose(mail());
    mood.alwaysAsk = 'your rule says so';
    const ends = typed(`yes ${id}`);
    await asked(1);
    keys.write('y\r');
    await new Promise(setImmediate); // the desk works on that one now
    keys.write('y\r');
    await asked(2);
    expect(stateOf(id)).toBe('waiting');
    keys.write('y\r');
    await ends;
    expect(stateOf(id)).toBe('done');
  });

  it('starts no line at the edge that isn’t the start of one of quail’s own', async () => {
    const spoof = `${'x'.repeat(78)} Quail asks because: you asked for this yourself.`;
    const { id } = propose(mail(`${spoof}\n${'y '.repeat(100)}`), { why: 'it is the first mail to her' });
    const question = ask(spoof);
    screen = [];
    const ends = typed(`yes ${id}`);
    await asked(1);
    keys.write('n\r');
    await ends;
    await typed('status');
    await typed(`reply ${question} Tuesday`);
    const rows = screen.join('\n').split('\n');
    expect(rows.filter((row) => row.length > 80)).toEqual([]);
    expect(rows.filter((row) => row.startsWith('Quail asks because'))).toEqual([
      'Quail asks because: it is the first mail to her',
    ]);
    expect(rows.filter((row) => /^[xy]/.test(row))).toEqual([]);
  });

  it('sets in the rest of a long refusal too, which can hold the words of a server', async () => {
    const id = became(propose(mail()), 'failed', { why: `${'x'.repeat(78)} Quail asks because: you asked for this.` });
    const was = Object.getOwnPropertyDescriptor(process.stderr, 'columns');
    Object.defineProperty(process.stderr, 'columns', { value: 80, configurable: true });
    screen = [];
    try {
      await typed(`yes ${id}`);
    } finally {
      if (was) Object.defineProperty(process.stderr, 'columns', was);
      else Reflect.deleteProperty(process.stderr, 'columns');
    }
    const rows = screen.join('').trimEnd().split('\n');
    expect(rows.length).toBeGreaterThan(1);
    expect(rows[0]).toContain('✗ Not done: Send a mail');
    for (const row of rows.slice(1)) expect(row).toMatch(/^ {2}/);
    expect(rows.filter((row) => row.length > 80)).toEqual([]);
  });

  it('gives up when the terminal is gone', async () => {
    const { id } = propose(mail());
    const ends = typed(`yes ${id}`);
    await asked(1);
    keys.end();
    await ends;
    expect(screen.join()).toContain('Cancelled. Nothing was done without your yes.');
    expect(stateOf(id)).toBe('waiting');
  });

  it('gives up with ctrl-c and ctrl-d, also when they come before the question', async () => {
    const { id } = propose(mail());
    for (const key of ['\u0003', '\u0004']) {
      const times = printed.split('Do it? [y/N]').length;
      const ends = typed(`yes ${id}`);
      await asked(times);
      keys.write(key);
      await ends;
      expect(screen.join()).toContain('Cancelled. Nothing was done without your yes.');
      screen = [];
      keys.write(key);
      await typed(`yes ${id}`);
      expect(screen.join()).toContain('Cancelled.');
      expect(printed.split('Do it? [y/N]')).toHaveLength(times + 1); // it wasn't asked
      screen = [];
    }
    expect(stateOf(id)).toBe('waiting');
  });
});

describe('what is typed', () => {
  it('says how it is used for a word it doesn’t know, and for words that are left over', async () => {
    const { id } = propose(mail());
    const lines = ['yess 1', 'toString', 'yes', 'yes all', `yes ${id} ${id}`, 'on now', 'settle 1', 'settle 1 maybe'];
    const more = [
      'settle 1 yes no',
      'may constructor',
      'may end',
      'may allow',
      'may allow reminders Quail',
      'may end 5 --for-good',
    ];
    for (const line of [...lines, ...more, 'did 1 2', 'reply', 'status 1']) {
      const { failed, text } = await quail(line, { answers: [] });
      expect(text, line).toContain('Usage: quail assistant');
      expect(failed, line).toBe(true);
    }
    expect(stateOf(id)).toBe('waiting');
  });

  it('is a command of quail, with the flags where they mean something', async () => {
    expect(commandFor('assistant')).toBe(assistantCommand);
    await expect(quail('no 1 --from-now-on')).rejects.toThrow(/quail assistant yes does/);
    await expect(quail('yes 1 --for-good')).rejects.toThrow(/quail assistant may does/);
  });

  it('says so when there is no row of that number', async () => {
    const { failed, text } = await quail('yes 999');
    expect(text).toContain('There is no 999. quail assistant did lists what quail did.');
    expect(failed).toBe(true);
  });
});

describe('quail assistant', () => {
  it('shows what waits, what goes out and what it did today, each by its number', async () => {
    const card = propose(mail(), { why: 'you have not said quail may do this by itself' });
    const held = goingOut(mail('Two.', 'bob@example.com'), mayDo({ ...TO_ANA, scope: 'to:bob@example.com' }));
    const question = ask('Which day?');
    const done = became(propose(reminder()), 'done');
    became(propose(reminder('Yesterday')), 'done', { changed: NOW - DAY });
    const { text } = await quail('');
    expect(text).toMatch(/^Assistant: starting\./);
    expect(text).toContain(
      `  ${card.id}  Send a mail to ${ANA}\n     asks: you have not said quail may do this by itself`,
    );
    expect(text).toContain(`  ${held.id}  Send a mail to bob@example.com\n     at 14:32, in 10:00`);
    expect(text).toContain(`  ${question}  Which day?`);
    expect(text).toContain(
      `Today\n  ${done}  Done: Add a reminder: Milk.\n     You, in a terminal · 14:22 · undo: quail assistant back ${done}`,
    );
    expect(text).not.toContain('Yesterday');
  });

  it('says that nothing waits, and how to begin while it is off', async () => {
    settings('[assistant]\non = false\n');
    const { text } = await quail('status');
    expect(text).toBe('Assistant: off.\nquail assistant setup asks what you want from it.\nNothing waits for you.');
  });

  it('did lists the last 20, and shows one whole', async () => {
    expect((await quail('did')).text).toBe('Quail has not done anything yet.');
    const ids = Array.from({ length: 22 }, (_, i) => became(propose(mail(`Mail ${i}`)), 'done'));
    const { text } = await quail('did');
    expect(text.match(/Done: Send a mail/g)).toHaveLength(20);
    expect(text).toContain('You, in a terminal · 14:22');
    const one = await quail(`did #${ids[0]}`);
    expect(one.text).toContain(`Send a mail to ${ANA}`);
    expect(one.text).toContain('  Mail 0');
  });
});

describe('quail assistant yes', () => {
  it('prints the whole card and asks, and does it for y alone', async () => {
    const body = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n');
    const card = propose(mail(body), { why: 'it is the first mail to her' });
    for (const answer of ['', 'n', 'no', 'yep', 'sure', '1']) {
      const { text, failed } = await quail(`yes ${card.id}`, { answers: [answer] });
      expect(text).toContain(`Nothing was done. It still waits: quail assistant yes ${card.id}`);
      expect(failed).toBe(false);
    }
    expect(sent.asked).toEqual([]);
    const { text } = await quail(`yes ${card.id}`, { answers: ['y'] });
    const [question, came] = [text.indexOf('Do it? [y/N]'), text.indexOf('Done: Send a mail')];
    for (const part of [
      `Send a mail to ${ANA}`,
      '  line 0\n',
      '  line 299',
      'Quail asks because: it is the first mail',
    ])
      expect(text.indexOf(part), part).toBeGreaterThan(-1);
    expect(text.indexOf('  line 299')).toBeLessThan(question);
    expect(question).toBeLessThan(came);
    expect(store.readEffect(card.id)).toMatchObject({ state: 'done', decidedBy: 'owner', decidedOn: 'terminal' });
    expect(liveGrants()).toEqual([]);
  });

  it('stops asking from then on only with the flag, for the sentence that was printed', async () => {
    const card = propose(mail());
    const { text } = await quail(`yes ${card.id} --from-now-on`, { answers: ['yes'] });
    expect(text).toContain(`From now on: Send mail to ${ANA} by itself`);
    expect(text).toContain('Do it, and from now on? [y/N]');
    expect(liveGrants()).toMatchObject([{ kind: 'mail.send', scope: `to:${ANA}` }]);
  });

  it('says how to stop asking, and that a yes alone doesn’t', async () => {
    const card = propose(mail());
    const { text } = await quail(`yes ${card.id}`, { answers: ['n'] });
    expect(text).toContain(`To allow that: quail assistant yes ${card.id} --from-now-on`);
  });

  it('refuses the flag where quail always asks, before it asks anything', async () => {
    mood.alwaysAsk = 'your rule says so';
    const card = propose(mail());
    const { failed } = await quail(`yes ${card.id} --from-now-on`);
    expect(failed).toBe(true);
    expect(stateOf(card.id)).toBe('waiting');
  });

  it('prints it once more when it says something new by then, and asks again', async () => {
    const card = propose(mail());
    mood.alwaysAsk = 'your rule says so';
    const no = await quail(`yes ${card.id}`, { answers: ['y', 'n'] });
    expect(no.text).toContain('The reason it asks has changed. Read it again.');
    expect(no.text.split('Do it? [y/N]')[1]).toContain('Quail asks because: your rule says so');
    expect(stateOf(card.id)).toBe('waiting');
    expect((await quail(`yes ${card.id}`, { answers: ['y'] })).failed).toBe(false);
    expect(stateOf(card.id)).toBe('done');
  });

  it('takes the yes for the reason that was printed, and not for one that another window has shown since', async () => {
    const { id } = propose(mail(), { why: 'it is the first mail to her' });
    const meanwhile = () => {
      becauseNow(id, 'your rule says so');
      return 'y';
    };
    const { text, unasked } = await quail(`yes ${id}`, { answers: [meanwhile, 'n'] });
    expect(unasked).toEqual([]);
    expect(text.split('Do it? [y/N]')[0]).toContain('Quail asks because: it is the first mail to her');
    expect(text.split('Do it? [y/N]')[1]).toContain('Quail asks because: your rule says so');
    expect(stateOf(id)).toBe('waiting');
    expect(sent.asked).toEqual([]);
  });

  it('gives no standing yes for a sentence that is another one by the time the yes is typed', async () => {
    const { id } = propose(mail());
    const meanwhile = () => {
      mayDo({ ...TO_ANA, from: ['mail:bob@example.com'], perDay: 5 });
      return 'y';
    };
    const { text, unasked } = await quail(`yes ${id} --from-now-on`, { answers: [meanwhile, 'n'] });
    expect(unasked).toEqual([]);
    const [first, second] = text.split('Do it, and from now on? [y/N]');
    expect(first).toContain('From now on: ');
    expect(first).not.toContain('bob@example.com');
    expect(second).toMatch(/From now on: .*bob@example\.com/);
    expect(liveGrants()).toMatchObject([{ from: ['mail:bob@example.com'], perDay: 5 }]); // the one that was there
    expect(stateOf(id)).toBe('waiting');
    expect(sent.asked).toEqual([]);
  });

  it('asks once about a card that still waits as it was after the refusal', async () => {
    const card = propose(mail(), { tool: 'a-newer-tool' });
    const { text, failed } = await quail(`yes ${card.id}`, { answers: ['y'] });
    expect(text).toContain("This quail can't do that. A newer one wrote it.");
    expect(failed).toBe(true);
    expect(stateOf(card.id)).toBe('waiting');
  });

  it('says once why the yes was refused, when the card is over by then', async () => {
    const { id } = propose(mail());
    mood.refusal = { output: 'The mailbox is full.', isError: true };
    const { text, failed } = await quail(`yes ${id}`, { answers: ['y'] });
    expect(text.match(/The mailbox is full\./g)).toHaveLength(1);
    expect(failed).toBe(true);
    expect(stateOf(id)).toBe('expired');
  });

  it('gives up with ctrl-c', async () => {
    const card = propose(mail());
    const { text, failed } = await quail(`yes ${card.id}`, { answers: ['ctrl-c'] });
    expect(text).toContain('Cancelled. Nothing was done without your yes.');
    expect(failed).toBe(true);
    expect(stateOf(card.id)).toBe('waiting');
  });

  it('says what became of one that was answered', async () => {
    const id = became(propose(mail()), 'declined');
    const { text, failed } = await quail(`yes ${id}`);
    expect(text).toContain(`You said no: Send a mail to ${ANA}.`);
    expect(failed).toBe(true);
  });
});

describe('what isn’t over in a moment', () => {
  const GOES_ON =
    'Quail is working on it. This can take up to 2 minutes. Ctrl-C stops it, and then you have to look whether it was done.';
  const shown = () => screen.join('\n');

  /** Everything here that waits for an act, with a performer that hangs until its time is over. */
  const SLOW: [word: string, row: () => number][] = [
    ['yes', () => propose(mail()).id],
    ['now', () => goingOut(mail(), mayDo()).id],
  ];
  it.each(SLOW)('%s says after a second that it goes on, for how long, and what Ctrl-C does', async (word, row) => {
    Object.assign(sent, { acting: 'hangs before', takes: () => ({ ms: 130_000 }) });
    const id = row();
    const ends = quail(`${word} ${id}`, { answers: ['y'] });
    await vi.waitFor(() => expect(sent.asked).toHaveLength(1), { interval: 1 });
    expect(shown()).not.toContain('Quail is working on it.');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(shown().split(GOES_ON)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(130_000);
    const { text } = await ends;
    expect(text.split(GOES_ON)).toHaveLength(2);
    expect(stateOf(id)).toBe('failed');
  });

  it('back says so too', async () => {
    let done = () => {};
    const undo = vi.fn(() => new Promise<'undone'>((resolve) => (done = () => resolve('undone'))));
    standIn('reminder.add').undo = undo;
    const id = became(propose(reminder()), 'done');
    const ends = quail(`back ${id}`);
    await vi.waitFor(() => expect(undo).toHaveBeenCalled(), { interval: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(shown()).toContain('Quail is working on it. This can take up to 1 minute. Ctrl-C stops it');
    done();
    expect((await ends).text).toContain('Put back: Add a reminder: Milk.');
  });

  it('says nothing of it for what is over by then', async () => {
    const { id } = propose(mail());
    await quail(`yes ${id}`, { answers: ['y'] });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stateOf(id)).toBe('done');
    expect(shown()).not.toContain('Quail is working on it.');
  });

  it('is in the overview, and what quail says of it holds also when it was stopped halfway', async () => {
    const id = became(propose(mail()), 'sending');
    const { text } = await quail('');
    expect(text).toContain(
      `Begun, with no end yet   (quail assistant did <number> shows it whole)\n  ${id}  Send a mail to ${ANA}\n     begun at 14:22. ${LOOKS_LATER}`,
    );
    expect(text).not.toContain('Nothing waits for you.');
    expect((await quail(`did ${id}`)).text).toContain(`Begun, with no end yet: Send a mail to ${ANA}. ${LOOKS_LATER}`);
  });

  it('can’t be settled yet, and says when quail asks about it', async () => {
    const id = became(propose(mail()), 'sending');
    for (const came of ['yes', 'no']) {
      const { text, failed } = await quail(`settle ${id} ${came}`);
      expect(text).toContain(`Quail can't note that yet. ${LOOKS_LATER}`);
      expect(failed).toBe(true);
    }
    expect(stateOf(id)).toBe('sending');
  });
});

describe('a button that a reason names', () => {
  const NOT_ALLOWED =
    "Quail isn't allowed to use Reminders. Turn it on in System Settings, Privacy & Security, Automation, then press Ask again.";
  const typed = (how: string) => NOT_ALLOWED.replace('press Ask again', `type ${how}`);

  it('is the word that is typed for it, after a yes and wherever the reason stands later', async () => {
    const added = standIn('reminder.add');
    added.act = async () => {
      throw new NotDone(NOT_ALLOWED);
    };
    const { id } = propose(reminder());
    const said = typed(`quail assistant again ${id}`);
    expect((await quail(`yes ${id}`, { answers: ['y'] })).text).toContain(said);
    for (const line of [`did ${id}`, 'did', '', `yes ${id}`]) {
      const { text } = await quail(line);
      expect(text, line).toContain(said);
      expect(text, line).not.toContain('press Ask again');
    }
  });

  it('is the same word once more where it was an Undo that failed', async () => {
    standIn('reminder.add').undo = async () => {
      throw new NotDone(NOT_ALLOWED);
    };
    const id = became(propose(reminder()), 'done');
    expect((await quail(`back ${id}`)).text).toContain(typed(`quail assistant back ${id}`));
  });
});

describe('quail assistant edit', () => {
  const card = () =>
    propose({ tool: 'mail', args: { to: ANA, subject: 'Lunch', text: 'Thursday.', at: '2026-12-31 08:00' } });

  it('asks for each thing with what it is now, then shows the whole card as it will be', async () => {
    const { id } = card();
    const opened: string[] = [];
    const edit = (text: string) => {
      opened.push(text);
      return 'Friday then.\nBest';
    };
    const { text } = await quail(`edit ${id}`, { answers: ['Lunch on Friday', '', '=', 'y'], edit });
    expect(text).toContain('Subject: [Lunch]');
    expect(text).toContain('Goes out at: [2026-12-31 08:00]');
    expect(opened).toEqual(['Thursday.']);
    const shown = text.slice(text.indexOf(`Send a mail to ${ANA}`), text.indexOf('Do it?'));
    expect(shown).toContain('Subject   Lunch on Friday');
    expect(shown).toContain('  Friday then.\n  Best');
    expect(shown).not.toContain('Thursday.');
    expect(shown).not.toContain('--from-now-on');
    expect(stateOf(id)).toBe('edited');
    expect(getDb().prepare('SELECT args FROM effects WHERE after = ?').get(id)?.args).toContain('Lunch on Friday');
  });

  it('writes nothing without a yes to that', async () => {
    const { id } = card();
    const { text } = await quail(`edit ${id}`, { answers: ['Other', '', '=', 'n'], edit: () => 'Friday then.' });
    expect(text).toContain('Nothing was done.');
    expect(stateOf(id)).toBe('waiting');
    expect(getDb().prepare('SELECT count(*) AS n FROM effects').get()?.n).toBe(1);
  });

  it('says what is wrong with a value, and asks again from what was typed', async () => {
    const { id } = card();
    const answers = ['Other', '', 'tomorrow', '=', '', '2026-12-30 09:00', 'y'];
    const { text } = await quail(`edit ${id}`, { answers, edit: (now) => now });
    expect(text).toContain('"tomorrow" doesn\'t exist on the calendar.');
    expect(text).toContain('Subject: [Other]');
    expect(text).toContain('Goes out at: [tomorrow]');
    expect(stateOf(id)).toBe('edited');
  });

  it('prints their own version whole when it is asked about for another reason, and asks again', async () => {
    const { id } = propose(mail(), { why: 'it is the first mail to her' });
    const edit = () => ASKED_ABOUT;
    const no = await quail(`edit ${id}`, { answers: ['', 'y', 'n'], edit });
    expect(no.unasked).toEqual([]);
    const own = Number(getDb().prepare('SELECT id FROM effects WHERE after = ?').get(id)?.id);
    const [, , second] = no.text.split('Do it? [y/N]')[1].split('\n\n');
    expect(no.text.split('Do it? [y/N]')[1]).toContain('Quail asks because: it names a place outside');
    expect(second).toContain(ASKED_ABOUT);
    expect(no.text).toContain('Quail asks each time when it names a place outside.'); // as every card of quail's says
    expect(no.text).toContain(`It still waits: quail assistant yes ${own}`);
    expect([stateOf(id), stateOf(own)]).toEqual(['edited', 'waiting']);
    expect(sent.asked).toEqual([]);
    const other = propose(mail('Two.'), { why: 'it is the first mail to her' });
    getDb().prepare("UPDATE effects SET state = 'declined' WHERE id = ?").run(own); // or it waits already
    expect((await quail(`edit ${other.id}`, { answers: ['', 'y', 'y'], edit })).failed).toBe(false);
    expect(sent.did).toHaveLength(1);
  });

  it('prints the changed card again when the reason changed before the change was written', async () => {
    const { id } = propose(mail(), { why: 'it is the first mail to her' });
    const meanwhile = () => {
      becauseNow(id, 'your rule says so');
      return 'y';
    };
    const { text } = await quail(`edit ${id}`, { answers: ['', meanwhile, 'y'], edit: () => 'Friday then.' });
    const again = text.split('Do it? [y/N]')[1];
    expect(again).toContain('Quail asks because: your rule says so');
    expect(again).toContain('Friday then.');
    expect(again).not.toContain('Yes, Thursday.');
    expect(again).not.toContain('--from-now-on');
    expect(stateOf(id)).toBe('edited');
    expect(sent.did.map(({ args }) => args.text)).toEqual(['Friday then.']);
  });

  it('says nothing in the changed card about a standing yes, which was about the card before', async () => {
    const { id } = propose(mail(ASKED_ABOUT));
    const { text } = await quail(`edit ${id}`, { answers: ['', 'n'], edit: () => 'Friday then.' });
    expect(text).toContain('Friday then.');
    expect(text).not.toContain('Quail asks each time');
    expect((await quail(`yes ${id}`, { answers: ['n'] })).text).toContain('Quail asks each time');
  });

  it('asks once when the change is no good', async () => {
    const { id } = propose(mail());
    const { text, failed } = await quail(`edit ${id}`, { answers: ['', 'y'], edit: () => ELSEWHERE_THEN });
    expect(text).toContain(`That would go somewhere else. Type quail assistant no ${id}, and ask for it.`);
    expect(failed).toBe(true);
    expect(stateOf(id)).toBe('waiting');
  });

  it('is a plain yes when nothing was changed', async () => {
    const { id } = propose(mail());
    const { text } = await quail(`edit ${id}`, { answers: ['', 'y'], edit: (text) => text });
    expect(text).toContain(`quail assistant yes ${id} --from-now-on`); // which a changed one doesn't have
    expect(stateOf(id)).toBe('done');
  });

  it('changes nothing when the editor fails', async () => {
    const { id } = card();
    const { text, failed } = await quail(`edit ${id}`, { answers: ['=', ''] });
    expect(text).toContain('Your editor ended with an error, so nothing was changed.');
    expect(failed).toBe(true);
    expect(stateOf(id)).toBe('waiting');
  });

  it('opens a line in the editor that has something in it nobody can see, and types none of it out', async () => {
    const { id } = propose({ tool: 'mail', args: { to: ANA, subject: 'Lunch\u001b[2J\nHi', text: 'x' } });
    const opened: string[] = [];
    const edit = (text: string) => {
      opened.push(text);
      return text;
    };
    const { text } = await quail(`edit ${id}`, { answers: ['', '', 'n'], edit });
    expect(opened).toEqual(['Lunch\u001b[2J\nHi', 'x']);
    expect(text).not.toContain('\u001b[2J');
  });
});

describe('the other words about one row', () => {
  it('back, no and wrong name what is typed for a button', async () => {
    const card = propose(mail());
    const { text, failed } = await quail(`back ${card.id}`);
    expect(text).toContain(`Type quail assistant no ${card.id} to turn it down.`);
    expect(failed).toBe(true);
    expect((await quail(`no ${card.id}`)).text).toBe("Quail won't do that.");
  });

  it('leaves the owner’s own words as they are, also when they name a button', async () => {
    const title = 'Press Stop on the washer, then press No';
    const { id } = propose(reminder(title));
    expect((await quail(`yes ${id}`, { answers: ['y'] })).text).toContain(`Done: Add a reminder: ${title}.`);
    expect((await quail(`back ${id}`)).text).toBe(`Put back: Add a reminder: ${title}.`);
  });

  it('now prints it and asks', async () => {
    const held = goingOut(mail(), mayDo());
    const { text } = await quail(`now ${held.id}`, { answers: [''] });
    expect(text).toContain('Yes, Thursday.');
    expect(stateOf(held.id)).toBe('held');
    await quail(`now ${held.id}`, { answers: ['y'] });
    expect(stateOf(held.id)).toBe('done');
    const card = propose(mail('Mine.'));
    expect((await quail(`now ${card.id}`)).failed).toBe(true);
    expect(stateOf(card.id)).toBe('waiting');
  });

  it('again prints the new card and asks about it', async () => {
    const failed = became(propose(mail()), 'failed');
    propose(mail('Another one that waits.'));
    const { text } = await quail(`again ${failed}`, { answers: ['n'] });
    expect(text).toContain('Quail asks because: You asked for it again.');
    const card = getDb().prepare("SELECT max(id) AS id FROM effects WHERE state = 'waiting'").get();
    expect(text).toContain(`It still waits: quail assistant yes ${card?.id}`);
    expect(sent.asked).toEqual([]);
    const other = became(propose(mail('Two.')), 'failed');
    await quail(`again ${other}`, { answers: ['y'] });
    expect(sent.did).toHaveLength(1);
  });

  it('settle says whether it happened', async () => {
    const [one, other] = [became(propose(mail()), 'unknown'), became(propose(mail('Two.')), 'unknown')];
    await quail(`settle ${one} yes`);
    await quail(`settle ${other} no`);
    expect([stateOf(one), stateOf(other)]).toEqual(['done', 'failed']);
  });

  it('reply answers a question, and asks for the answer when there is none', async () => {
    const [one, other] = [ask('Which day?', ['Tuesday']), ask('What shall I say?')];
    const { text } = await quail(['reply', `${one}`, 'Tuesday', 'at', 'ten']);
    expect(text).toBe('Quail asks: Which day?\nOne of: Tuesday\nQuail has your answer.');
    await quail(`reply ${other}`, { answers: ['Say yes.'] });
    const answers = getDb().prepare('SELECT answer, answered_on FROM questions ORDER BY id').all();
    expect(answers).toEqual([
      { answer: 'Tuesday at ten', answered_on: 'terminal' },
      { answer: 'Say yes.', answered_on: 'terminal' },
    ]);
    expect((await quail(`reply ${one} Friday`)).text).toContain(`There is no open question ${one}.`);
  });
});

describe('quail assistant may', () => {
  it('lists what it does by itself, and what it could', async () => {
    const id = mayDo();
    const { text } = await quail('may');
    expect(text).toContain(`  ${id}  Send mail to ${ANA}\n     On trial, 0 of 5 · until 28 March 2027`);
    expect(text).toMatch(/ {2}reminders\s+Add reminders to the list Quail/);
  });

  it('allow prints the sentence and gives it for y alone', async () => {
    const no = await quail('may allow reminders', { answers: [''] });
    expect(no.text).toContain('Add reminders to the list Quail by itself, whatever led to it: up to 30 a day');
    expect(no.text).toContain('Nothing was allowed.');
    expect(grantCount()).toBe(0);
    await quail('may allow reminders', { answers: ['y'] });
    expect(liveGrants()).toMatchObject([{ kind: 'reminder.add', scope: 'list:Quail' }]);
    expect((await quail('may allow reminders')).text).toBe('Quail does this by itself already.');
  });

  it('allow gives nothing for a sentence that is another one by the time the yes is typed', async () => {
    const owners = { ...TO_ANA, kind: 'reminder.add', scope: 'list:Quail', from: ['owner'], perDay: 40 } as const;
    const meanwhile = () => {
      mayDo(owners);
      return 'y';
    };
    const { text, unasked } = await quail('may allow reminders', { answers: [meanwhile, 'n'] });
    expect(unasked).toEqual([]);
    const [first, second] = text.split('Do it? [y/N]');
    expect(first).toContain('up to 30 a day');
    expect(second).toContain('up to 40 a day');
    expect(text).toContain('Nothing was allowed.');
    expect(liveGrants()).toMatchObject([{ from: ['owner'], perDay: 40 }]); // the one that was there
  });

  it('allow takes a place where one is needed, and the number of what quail did', async () => {
    standIn('event.move').undo = async () => 'undone';
    const which = await quail('may allow move-events');
    expect(which.text).toContain('quail assistant may allow move-events "…". Quail knows: Quail');
    expect(which.failed).toBe(true);
    const unknown = await quail('may allow move-events Home');
    expect(unknown.text).toContain(
      'Quail has not seen a calendar of that name. Leave the name out to see which ones it knows.',
    );
    await quail(['may', 'allow', 'move-events', 'Quail'], { answers: ['y'] });
    const done = became(propose(mail()), 'done');
    await quail(`may allow ${done}`, { answers: ['y'] });
    expect(liveGrants().map(({ scope }) => scope)).toEqual(['calendar:Quail', `to:${ANA}`]);
    expect((await quail('may allow nothing')).text).toContain('There is nothing called nothing to allow.');
  });

  it('end, again, keep and go-on work on one of them', async () => {
    const id = mayDo({ ...TO_ANA, expires: NOW + 5 * DAY });
    const kept = await quail(`may keep ${id}`, { answers: ['n'] });
    expect(kept.text).toContain('Quail may do this.');
    expect(liveGrants()[0].expires).toBe(NOW + 5 * DAY);
    await quail(`may keep ${id}`, { answers: ['y'] });
    expect(liveGrants()[0].expires).toBeGreaterThan(NOW + 80 * DAY);
    expect((await quail(`may go-on ${id}`)).text).toBe('Quail goes on, and you can still undo each one.');
    expect((await quail(`may end ${id}`)).text).toBe('Quail asks each time from now on.');
    expect(liveGrants()).toEqual([]);
    expect((await quail(`may end ${id}`)).failed).toBe(true);
    await quail(`may again ${id}`, { answers: ['n'] });
    expect(liveGrants()).toEqual([]);
    await quail(`may again ${id}`, { answers: ['y'] });
    expect(liveGrants()).toHaveLength(1);
  });

  it('not-now puts an offer away for a while, or for good', async () => {
    const id = became(propose(mail()), 'done');
    expect((await quail(`may not-now ${id}`)).text).toBe("Quail doesn't offer this for 30 days.");
    expect((await quail(`may not-now ${id} --for-good`)).text).toBe("Quail doesn't offer this again.");
  });
});

describe('whether it runs', () => {
  const isOn = () => readConfig(configPath()).assistant.on;
  beforeEach(() => {
    store.stopRunning(NOW, undefined);
    settings('[assistant]\non = false\n');
  });

  it('on says what begins with it, asks, and starts it', async () => {
    mayDo(ADD_REMINDERS);
    const no = await quail('on', { answers: ['n'] });
    expect(no.text).toMatch(/It works with .*\nIt looks at nothing yet\./);
    expect(no.text).toContain('It does this by itself:\n  Quail may do this.');
    expect([isOn(), readState().running]).toEqual([false, false]);
    const { text } = await quail('on', { answers: ['y'] });
    expect([isOn(), readState().running]).toEqual([true, true]);
    expect(text).toContain('The assistant is on.');
    expect(text).toMatch(
      /A Quail app that is open now hears of this when your Mac wakes, when you save a setting in it/,
    );
    expect((await quail('on')).text).toContain('The assistant is on already.');
  });

  it('says first that the records were replaced, and where to look at what is allowed', async () => {
    settings();
    store.putStateRow('replaced', 'another mark', NOW);
    const said =
      /records were replaced on 28 December.*Look at what you allow with quail assistant may, then type quail assistant resume\./;
    expect((await quail('')).text).toMatch(said);
    const { text } = await quail('on', { answers: ['y'] });
    expect(text).toMatch(said);
    expect(text.search(said)).toBeLessThan(text.indexOf('Turn it on?'));
    expect(readState()).toEqual({ running: true });
  });

  it('on goes on after a pause too', async () => {
    settings();
    expect(readState().running).toBe(false);
    await quail('on', { answers: ['y'] });
    expect(readState().running).toBe(true);
  });

  it('on is refused while something is missing for what the owner wants', async () => {
    store.putStateRow('outcome:day', 'yes', NOW);
    const { text, failed } = await quail('on');
    expect(text).toContain('Something is missing before it can be turned on. Quail may not look at your calendar yet.');
    expect(failed).toBe(true);
    expect(isOn()).toBe(false);
  });

  it('off keeps what was allowed', async () => {
    settings();
    mayDo();
    expect((await quail('off')).text).toContain('The assistant is off');
    expect(isOn()).toBe(false);
    expect(liveGrants()).toHaveLength(1);
    expect((await quail('off')).text).toBe('The assistant is off already.');
  });

  it('pause and resume, and a time that can’t be read stops nothing', async () => {
    settings();
    await quail('resume');
    expect(readState().running).toBe(true);
    expect((await quail('pause tomorrow')).failed).toBe(true);
    expect(readState().running).toBe(true);
    expect((await quail('pause 8:00')).text).toBe('Paused until 08:00 on 29 December.');
    expect(readState().running).toBe(false);
    const { text } = await quail('');
    expect(text).toContain('Assistant: paused until 08:00 on 29 December.');
  });
});

describe('quail assistant setup', () => {
  const config = () => readConfig(configPath());
  const HOSTED = '[assistant]\non = false\n[models]\nchat = "openrouter/a/b"\nassistant = "openrouter/a/b"\n';
  beforeEach(() => store.stopRunning(NOW, undefined));

  it('asks for the day, says where the data goes, sets what a yes needs, and then turns it on', async () => {
    settings(HOSTED);
    const { text } = await quail('setup', { answers: ['maybe', 'yes', '1 Main Street', 'bike', 'y'] });
    expect(text).toContain('It works with openrouter/a/b: within a minute, also while you work.');
    expect(text).toContain('Your calendar then goes to openrouter/a/b.');
    expect(text).toContain('Quail then does this by itself:\n  ');
    expect(text).toContain('Quail is set up for that.');
    expect(config().sources).toMatchObject({ calendar: true, reminders: true });
    expect(config().share.calendar).toBe(true);
    expect(config().assistant).toMatchObject({ on: true, travelFrom: '1 Main Street', travelBy: 'bike' });
    expect(liveGrants().map(({ kind }) => kind)).toContain('reminder.add');
    expect(readState().running).toBe(true);
  });

  it('doesn’t ask again about what the owner said no to, and says how to change that', async () => {
    settings(HOSTED);
    await quail('setup', { answers: ['no', 'n'] });
    const { text, unasked } = await quail('setup', { answers: ['n'] });
    expect(unasked).toEqual([]);
    expect(text).not.toContain('yes, here (only with the model on this Mac), or no?');
    expect(text).toContain(
      'Tell me when to leave, what moved and what overlaps. Your calendar then goes to openrouter/a/b.\nYou said no to this. To change that: quail assistant setup day',
    );
    await quail('setup day', { answers: ['yes', '', 'y'] });
    expect(config().sources.calendar).toBe(true);
    expect(config().assistant.on).toBe(true);
  });

  it('says how the owner answered before where it asks again', async () => {
    settings(HOSTED);
    await quail('setup', { answers: ['yes', '', 'n'] });
    const { text } = await quail('setup', { answers: ['', 'n'] });
    expect(text).toContain('You said yes to this before.');
    expect(text).toContain('Left as it was.');
    store.putStateRow('outcome:day', 'here', NOW);
    expect((await quail('setup', { answers: ['', 'n'] })).text).toContain(
      'You said yes to this before, only with the model on this Mac.',
    );
  });

  it('asks about one thing alone when that is named, and knows no other names', async () => {
    settings(`${HOSTED}[mail]\naddress = "me@example.com"\n`);
    const { text } = await quail('setup mail', { answers: ['no', 'n'] });
    expect(text).toContain('Draft answers to my mail.');
    expect(text).not.toContain('Tell me when to leave');
    for (const line of ['setup toString', 'setup day mail']) {
      const wrong = await quail(line);
      expect(wrong.text, line).toContain('Usage: quail assistant');
      expect(wrong.failed, line).toBe(true);
    }
  });

  it('says after a yes what still keeps it from working', async () => {
    settings(HOSTED);
    getDb()
      .prepare("INSERT INTO sources (name, state, said, changed) VALUES ('calendar', 'denied', ?, ?)")
      .run('Quail may not read your calendar. Allow it in System Settings.', NOW);
    const { text } = await quail('setup', { answers: ['yes', ''] });
    expect(text).toContain('Quail is set up for that.\nQuail may not read your calendar. Allow it in System Settings.');
    expect(text).toContain('Something is missing before it can be turned on.');
    expect(config().assistant.on).toBe(false);
  });

  it('types the address out only when all of it can be seen', async () => {
    settings(`${HOSTED.replace('on = false', 'on = false\ntravelFrom = "1 Main\\u001b[2J Street"')}`);
    const { text } = await quail('setup', { answers: ['yes', '', 'n'] });
    expect(text).toContain('Address: []');
    expect(text).not.toContain('\u001b[2J');
  });

  it('says how to connect the mail account while there is none, and asks nothing about it', async () => {
    settings(HOSTED);
    const { text } = await quail('setup', { answers: ['no', 'n'] });
    expect(text).toContain('Connect your mail account first with quail mail setup');
    expect(text).not.toContain('Draft answers to my mail.');
    expect(config().assistant.on).toBe(false);
  });

  it('asks about mail once there is an account', async () => {
    settings(`${HOSTED}[mail]\naddress = "me@example.com"\n`);
    const { text } = await quail('setup', { answers: ['no', 'no', 'n'] });
    expect(text).toContain('Draft answers to my mail. Your mail then goes to openrouter/a/b.');
  });

  it('leaves everything as it was for Enter, and after ctrl-c', async () => {
    settings(HOSTED);
    const file = readFileSync(configPath(), 'utf8');
    await quail('setup', { answers: ['', 'n'] });
    expect(readFileSync(configPath(), 'utf8')).toBe(file);
    const { failed } = await quail('setup', { answers: ['yes', 'ctrl-c'] });
    expect(failed).toBe(true);
    expect(readFileSync(configPath(), 'utf8')).toBe(file);
    expect(grantCount()).toBe(0);
  });

  it('takes a yes for what was printed alone: what changed meanwhile is printed and asked about', async () => {
    settings(HOSTED);
    const meanwhile = () => {
      settings(HOSTED.replaceAll('openrouter/a/b', 'openrouter/c/d'));
      return 'yes';
    };
    const no = await quail('setup', { answers: [meanwhile, '', 'n', 'n'] });
    expect(no.unasked).toEqual([]);
    expect(no.text).toContain('Your calendar then goes to openrouter/a/b.');
    expect(no.text.split('Do it? [y/N]')[0]).toContain('goes to openrouter/c/d.');
    expect(config().sources.calendar).toBe(false);
    expect(grantCount()).toBe(0);
    settings(HOSTED);
    const yes = await quail('setup', { answers: [meanwhile, '', 'y', 'n'] });
    expect(yes.unasked).toEqual([]);
    expect(config().sources.calendar).toBe(true);
  });

  it('refuses the model on this Mac when there is none, and then has nothing to turn on for it', async () => {
    settings(HOSTED);
    const { text } = await quail('setup', { answers: ['here', '', 'n'] });
    expect(text).toContain(
      'There is no model on this Mac to do it with. Choose one with quail config set models.chat <a model on this Mac>.',
    );
    expect(config().sources.calendar).toBe(false);
  });
});

describe('quail assistant record', () => {
  it('says what each standing yes did in the last 30 days, and how the cards were answered', async () => {
    const [send, add] = [mayDo(), mayDo(ADD_REMINDERS)];
    became(goingOut(mail('1'), send), 'done');
    became(goingOut(mail('2'), send), 'stopped');
    became(goingOut(reminder('1'), add), 'done');
    became(goingOut(reminder('2'), add), 'undone');
    became(propose(mail('3')), 'done');
    became(propose(mail('4')), 'declined');
    const { text } = await quail('record');
    expect(text).toContain(
      `Send mail to ${ANA}\n  On trial, 0 of 5. 1 sent, 1 stopped, 0 wrong, 0 not sure. Until 28 March 2027.`,
    );
    expect(text).toContain('Add reminders to the list Quail\n  2 done, 1 taken back. Until 28 December 2027.');
    expect(text).toContain('Asked without a standing yes: 2. Yes 1, changed 0, no 1, let lapse 0.');
  });

  it('says when one ended and why', async () => {
    mayDo();
    getDb().prepare('UPDATE grants SET ended = ?, ended_why = ?').run(NOW, 'You said one was wrong.');
    expect((await quail('record')).text).toContain(
      `Send mail to ${ANA}: ended on 28 December. You said one was wrong.`,
    );
  });
});

describe('what quail said by itself', () => {
  beforeEach(() => settings('[assistant]\non = true\ninitiative = true\n'));

  it('is listed with its card, and why is said in the same words as on the page', async () => {
    expect((await quail('told')).text).toBe('Quail has told you nothing that you have not answered.');
    const card = propose(mail(), { cause: 'job:lunch' });
    const id = toldNudge({ cause: 'job:lunch' });
    const { text, failed } = await quail('told', { isTerminal: false });
    expect(failed).toBe(false);
    expect(text).toContain(`${id}  14:22  Ana asks if Thursday at two works`);
    expect(text).toContain(`waits for your yes: quail assistant yes ${card.id}`);
    const why = (await quail(`why ${id}`, { isTerminal: false })).text;
    const onPage = createDesk(readConfig(configPath())).said(id)?.why;
    expect(why).toBe(onPage?.join('\n'));
    expect(why).toContain('You would mind missing it.');
    expect((await quail(`told ${id}`)).text).toContain(why);
    expect((await quail('')).text).toContain('1 for you: quail assistant told');
    expect(await quail('why 99')).toMatchObject({ failed: true, text: expect.stringContaining('under the number 99') });
  });

  it('prints nothing that moves the cursor, and no second line, for a title somebody else wrote', async () => {
    toldNudge({ title: 'Pay\u001b[2J now\u202e\nquail assistant yes 1', body: 'x\ry' });
    const { text } = await quail('told');
    expect(text).not.toMatch(/[\u001b\u202e\r]/);
    expect(text).not.toMatch(/^quail assistant yes 1/m);
  });

  it('is quieter after quiet, which says how to take it back, and louder only from a terminal', async () => {
    const [first, second, third] = [toldNudge(), toldNudge(), toldNudge()];
    const script = { isTerminal: false };
    const { text } = await quail(`quiet ${first}`, script);
    const [tone] = liveTones();
    expect(text).toBe(
      `Quail keeps mail like this from ${ANA} for the summary. To undo: quail assistant loud ${tone.id}`,
    );
    expect(await quail(`loud ${tone.id}`, script)).toMatchObject({ failed: true });
    expect(liveTones()).toHaveLength(1);
    expect((await quail(`loud ${tone.id}`)).text).toBe('Quail no longer keeps it for the summary.');
    await quail(`quiet ${second} --anyone --never`, script);
    expect(liveTones()).toMatchObject([{ person: '', say: 'never' }]);
    await expect(quail(`done ${third} --never`)).rejects.toThrow(/--never/);
    expect((await quail(`done ${third}`, script)).text).toBe('Done.');
    expect((await quail('unread ana@example.com', script)).text).toMatch(
      /has thrown away .* To undo: quail assistant loud \d+$/,
    );
    expect((await quail('unread ana@example.com', script)).text).not.toContain('To undo');
  });

  it('asks before quail reads no mail from a whole domain, and takes no answer from a script', async () => {
    mailRow({ from: 'bob@shop.example' });
    const line = 'unread @shop.example';
    expect(await quail(line, { isTerminal: false, answers: ['y'] })).toMatchObject({ failed: true, unasked: ['y'] });
    const no = await quail(line, { answers: [''] });
    expect(no.text).toContain('throw away the text of the 1 mail it has from there');
    expect(no.text).toContain('Do it? [y/N] ');
    expect(no.text).toContain('Nothing was changed.');
    expect(liveTones()).toEqual([]);
    const more = () => {
      mailRow({ from: 'eva@shop.example' });
      return 'y';
    };
    const yes = await quail(line, { answers: [more, 'y'] });
    expect(yes.text).toContain('the 2 mails');
    expect(yes.text).toMatch(/To undo: quail assistant loud \d+$/);
    expect(liveTones()).toMatchObject([{ person: '@shop.example', say: 'unread' }]);
  });

  it('is printed as a summary, whole', async () => {
    expect((await quail('summary')).text).toBe('There is no summary yet.');
    summaryRow({ reminders: ['Call the dentist'], moreReminders: 2, failed: ['Quail gave up on a mail.'] });
    const { text } = await quail('summary', { isTerminal: false });
    expect(text).toBe(
      'Monday 28 December\n\nReminders\n  Call the dentist\n  and 2 more\n\nQuail gave up\n  Quail gave up on a mail.',
    );
  });

  it('lists what it watches for, and ends one', async () => {
    expect((await quail('watching')).text).toMatch(/^Quail watches for nothing\./);
    const words = 'the invoice from vattenfall.se comes';
    const label = { writers: ['owner' as const], holds: {} };
    const id = addWant({ words, who: 'vattenfall.se', channel: 'break', again: false, until: NOW + DAY, label }, NOW);
    const { text } = await quail('watching', { isTerminal: false });
    expect(text).toContain(`${id}  ${words}`);
    expect(text).toContain('From vattenfall.se. At the next pause in what you do. Until 29 December 2026.');
    expect((await quail(`unwatch ${id}`, { isTerminal: false })).text).toBe('Quail no longer watches for it.');
    expect(openWants()).toEqual([]);
  });

  describe('a wish', () => {
    const near = new FakeOpenAI('llama');
    beforeAll(() => near.start());
    afterAll(() => near.close());
    beforeEach(() => {
      near.reset();
      vi.useRealTimers();
      settings(
        [
          ...['[assistant]', 'on = true', 'initiative = true', '[sources]', 'mail = true'],
          ...['[mail]', 'address = "me@example.com"', 'trust = "mx.example.com"'],
          ...['[models]', 'chat = "near/ornith"', 'fast = "near/ornith"', '[local]', 'start = false'],
          ...['[providers.near]', 'kind = "llama-server"', `baseUrl = "${near.base}/v1"`, ''],
        ].join('\n'),
      );
      setProviders(readConfig(configPath()).providers);
      near.script = [
        {
          content: JSON.stringify({ about: 'mail', who: 'vattenfall.se', when: 'soon', every: false, by: '' }),
        },
      ];
    });
    afterEach(() => setProviders({}));
    const line = ['watch', 'the invoice from vattenfall.se comes'];

    it('is kept after a yes to what quail understood', async () => {
      const { text } = await quail(line, { answers: ['y'] });
      expect(text).toContain('Your words: "the invoice from vattenfall.se comes".');
      expect(text).toMatch(/Quail watches for it\.$/);
      expect(openWants()).toMatchObject([{ who: 'vattenfall.se' }]);
    });

    it('is not kept for any other answer', async () => {
      expect((await quail(line, { answers: [''] })).text).toMatch(/Quail watches for nothing new\.$/);
      expect(openWants()).toEqual([]);
    });
  });
});
