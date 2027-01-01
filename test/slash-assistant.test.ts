import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { createDesk } from '../src/autonomy/desk';
import { NotDone } from '../src/autonomy/effect';
import { LOOKS_LATER } from '../src/autonomy/said';
import { readState } from '../src/autonomy/state';
import { type CommandHost, findBuiltin, type PickItem, runCommand } from '../src/interaction/slash';
import * as store from '../src/store/assistant';
import { getDb } from '../src/store/db';
import { liveTones } from '../src/store/nudges';
import {
  ADD_REMINDERS,
  ANA,
  ask,
  assistantAtWork,
  assistantConfig,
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
  todo,
} from './fakes/assistant-rows';
import { mood } from './fakes/effect-tools';
import { mailRow, summaryRow, toldNudge } from './fakes/nudge-rows';
import { type FakePerformer, standIn } from './fakes/performers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('../src/tools/assistant/effecttools', async (real) =>
  (await import('./fakes/effect-tools')).withFakeTools(await real()),
);
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

/*
 * /assistant in the terminal. A yes needs the box with the whole card in it, and the first choice of a box, which Enter
 * and Esc take, never does anything.
 */

type Confirm = Parameters<CommandHost['confirm']>[0];
type Pick = Parameters<CommandHost['pick']>[0];

let sent: FakePerformer;
const stdinWasTerminal = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
const setStdin = (isTTY: boolean | undefined) =>
  Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true });

beforeEach(() => {
  assistantAtWork();
  setStdin(true);
  sent = standIn('mail.send');
  const added = standIn('reminder.add');
  added.undo = async () => 'undone';
});
afterEach(() => {
  assistantGone();
  if (stdinWasTerminal) Object.defineProperty(process.stdin, 'isTTY', stdinWasTerminal);
  else Reflect.deleteProperty(process.stdin, 'isTTY');
});

/**
 * A terminal whose owner picks the row of a list, and the choice of a box, that has these words in it. Without one they
 * press Esc.
 */
function terminal(answers: string[] = [], over: Partial<CommandHost> = {}) {
  const at = { said: [] as string[], notices: [] as string[], tones: [] as (string | undefined)[] };
  const boxes: Confirm[] = [];
  const lists: Pick[] = [];
  const left = [...answers];
  const answer = (choices: PickItem[]) => {
    const words = left.shift();
    if (words === undefined) return undefined;
    const found = choices.find(({ label }) => label.includes(words));
    if (!found) throw new Error(`"${words}" is not among ${choices.map(({ label }) => label).join(' | ')}`);
    return found.value;
  };
  const host = {
    session: () => ({ config: assistantConfig() }) as unknown as Session,
    busy: () => false,
    tty: process.stdout,
    atThisMachine: true,
    say: (md: string) => void at.said.push(md),
    notice: (text: string, tone?: string) => {
      at.notices.push(text);
      at.tones.push(tone);
    },
    pick: async (p: Pick) => {
      lists.push(p);
      return answer(p.items);
    },
    confirm: async (p: Confirm) => {
      boxes.push(p);
      return answer(p.choices);
    },
    ...over,
  } as unknown as CommandHost;
  return { host, boxes, lists, ...at, type: (line: string) => runCommand(host, `/assistant ${line}`.trim()) };
}

describe('where it works', () => {
  it('opens the front end’s own page where there is one, whatever comes after it', async () => {
    const card = propose(mail());
    for (const line of ['', `yes ${card.id}`, `no ${card.id}`, 'pause', 'nonsense']) {
      const showAssistant = vi.fn();
      const t = terminal(['Do it'], { showAssistant });
      await t.type(line);
      expect(showAssistant, line).toHaveBeenCalledOnce();
      expect(t.boxes).toEqual([]);
    }
    expect(stateOf(card.id)).toBe('waiting');
    expect(readState().running).toBe(true);
  });

  it('does nothing without a terminal, or with nobody to press a key in it', async () => {
    const card = propose(mail());
    const refused = async (over: Partial<CommandHost>, isTTY: boolean | undefined) => {
      setStdin(isTTY);
      for (const line of ['', `yes ${card.id}`, `no ${card.id}`, 'pause', 'did']) {
        const t = terminal(['Do it'], over);
        await t.type(line);
        expect(t.notices, line).toEqual([
          'Type /assistant in quail in a terminal on your Mac, or quail assistant in a shell there.',
        ]);
        expect(t.boxes).toEqual([]);
      }
    };
    await refused({ tty: undefined }, true);
    await refused({}, undefined);
    expect(stateOf(card.id)).toBe('waiting');
    expect(readState().running).toBe(true);
  });

  it('works while a turn runs', async () => {
    expect(findBuiltin('/assistant')?.descriptor.waitsForIdle).toBe(false);
    const card = propose(mail());
    const t = terminal(['Do it'], { busy: () => true });
    expect(await t.type(`yes ${card.id}`)).toBe('ran');
    expect(stateOf(card.id)).toBe('done');
  });

  it('says what can be typed when it doesn’t know the word, or the number is missing', async () => {
    const card = propose(mail());
    for (const line of [
      'toString',
      'yes',
      'yes all',
      `yes ${card.id} ${card.id}`,
      'settle 4',
      'settle 4 maybe',
      'resume 1h',
    ]) {
      const t = terminal(['Do it']);
      await t.type(line);
      expect(t.notices[0], line).toMatch(/^Type \/assistant for what waits/);
      expect(t.boxes).toEqual([]);
    }
    const t = terminal();
    await t.type('yes 999');
    expect(t.notices).toEqual(['There is no 999. /assistant did lists what quail did.']);
    expect(stateOf(card.id)).toBe('waiting');
  });
});

describe('/assistant yes', () => {
  it('shows the whole card before it does anything, with Not now first', async () => {
    const text = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n');
    const card = propose(mail(text), { why: 'it is the first mail to her' });
    const t = terminal(['Do it']);
    await t.type(`yes ${card.id}`);
    expect(t.boxes).toHaveLength(1);
    const [box] = t.boxes;
    expect(box.title).toBe(`${card.id} · Send a mail to ${ANA}`);
    expect(box.body).toContain('line 0\n');
    expect(box.body).toContain('line 299');
    expect(box.body).toContain('Quail asks because: it is the first mail to her');
    expect(box.choices.map(({ label }) => label)).toEqual(['Not now', 'Do it', 'Do it, and from now on']);
    expect(sent.did).toHaveLength(1);
    expect(store.readEffect(card.id)).toMatchObject({ state: 'done', decidedBy: 'owner', decidedOn: 'terminal' });
    expect(t.notices).toEqual([`Done: Send a mail to ${ANA}.`]);
  });

  it('does nothing for Esc, for Not now, and for an answer the box didn’t have', async () => {
    const card = propose(mail());
    for (const confirm of [async () => undefined, async () => 'cancel', async () => 'Do it', async () => '']) {
      const t = terminal([], { confirm });
      await t.type(`yes ${card.id}`);
      expect(t.notices).toEqual([]);
    }
    const t = terminal(['Not now']);
    await t.type(`yes ${card.id}`);
    expect(t.boxes[0].choices[0]).toEqual({ label: 'Not now', value: 'cancel' });
    expect(stateOf(card.id)).toBe('waiting');
    expect(sent.asked).toEqual([]);
  });

  it('gives a standing yes only for the choice that says so, and with the sentence in the box', async () => {
    const card = propose(mail());
    await terminal(['Do it']).type(`yes ${card.id}`);
    expect(liveGrants()).toEqual([]);
    const next = propose(mail('And Friday.'));
    const t = terminal(['from now on']);
    await t.type(`yes ${next.id}`);
    expect(t.boxes[0].body).toContain(`From now on: Send mail to ${ANA} by itself`);
    expect(liveGrants()).toMatchObject([{ kind: 'mail.send', scope: `to:${ANA}` }]);
    expect(stateOf(next.id)).toBe('done');
  });

  it('asks again with the new reason when that changed while the box was open', async () => {
    const card = propose(mail());
    const t = terminal();
    let asked = 0;
    t.host.confirm = async (box) => {
      t.boxes.push(box);
      if (asked++ === 0) mood.alwaysAsk = 'your rule says so';
      return 'yes';
    };
    await t.type(`yes ${card.id}`);
    expect(t.boxes).toHaveLength(2);
    expect(t.boxes[0].body).not.toContain('your rule says so');
    expect(t.boxes[1].body).toContain('Quail asks because: your rule says so');
    expect(stateOf(card.id)).toBe('done');
    expect(sent.did).toHaveLength(1);
  });

  it('takes the yes for the reason that was in the box, and not for one that another window has shown since', async () => {
    const { id } = propose(mail(), { why: 'it is the first mail to her' });
    const t = terminal();
    t.host.confirm = async (box) => {
      t.boxes.push(box);
      if (t.boxes.length > 1) return undefined;
      getDb().prepare("UPDATE effects SET why = 'your rule says so' WHERE id = ?").run(id);
      mood.alwaysAsk = 'your rule says so';
      return 'yes';
    };
    await t.type(`yes ${id}`);
    expect(t.boxes).toHaveLength(2);
    expect(t.boxes[0].body).toContain('Quail asks because: it is the first mail to her');
    expect(t.boxes[1].body).toContain('Quail asks because: your rule says so');
    expect(stateOf(id)).toBe('waiting');
    expect(sent.asked).toEqual([]);
  });

  it('gives no standing yes for a sentence that is another one by the time it is pressed', async () => {
    const { id } = propose(mail());
    const t = terminal();
    t.host.confirm = async (box) => {
      t.boxes.push(box);
      if (t.boxes.length > 1) return undefined;
      mayDo({ ...TO_ANA, from: ['mail:bob@example.com'], perDay: 5 });
      return 'always';
    };
    await t.type(`yes ${id}`);
    expect(t.boxes).toHaveLength(2);
    expect(t.boxes[0].body).toContain('From now on: ');
    expect(t.boxes[0].body).not.toContain('bob@example.com');
    expect(t.boxes[1].body).toMatch(/From now on: .*bob@example\.com/);
    expect(liveGrants()).toMatchObject([{ from: ['mail:bob@example.com'], perDay: 5 }]); // the one that was there
    expect(stateOf(id)).toBe('waiting');
    expect(sent.asked).toEqual([]);
  });

  it('doesn’t ask for ever when a yes is refused for the same card', async () => {
    const card = propose(mail());
    mood.refusal = { output: 'The mailbox is full.', isError: true };
    const t = terminal(['Do it']);
    await t.type(`yes ${card.id}`);
    expect(t.boxes).toHaveLength(1);
    expect(t.notices.join()).toContain('The mailbox is full.');
    expect(t.tones).toEqual(['warn']);
    expect(sent.did).toEqual([]);
  });

  it('asks once about a card that still waits as it was after the refusal', async () => {
    const card = propose(mail(), { tool: 'a-newer-tool' });
    const t = terminal(['Do it']);
    await t.type(`yes ${card.id}`);
    expect(t.boxes).toHaveLength(1);
    expect(t.notices).toEqual(["This quail can't do that. A newer one wrote it."]);
    expect(stateOf(card.id)).toBe('waiting');
  });

  it('says what became of one that was answered already', async () => {
    const card = propose(mail());
    became(card, 'declined');
    const t = terminal(['Do it']);
    await t.type(`yes ${card.id}`);
    expect(t.boxes).toEqual([]);
    expect(t.notices).toEqual([`You said no: Send a mail to ${ANA}.`]);
  });
});

describe('what isn’t over in a moment', () => {
  const GOES_ON =
    'Quail is working on it. This can take up to 2 minutes. Quitting quail stops it, and then you have to look whether it was done.';
  const card = () => propose(mail()).id;
  const held = () => goingOut(mail(), mayDo()).id;

  /** Everything here that waits for an act, with a performer that hangs until its time is over. */
  const SLOW: [line: string, choice: string, row: () => number][] = [
    ['yes', 'Do it', card],
    ['now', 'Send it now', held],
    ['did', 'Send it now', held],
  ];
  it.each(SLOW)(
    '%s and "%s" says after a second that it goes on, for how long, and what stops it',
    async (word, choice, row) => {
      Object.assign(sent, { acting: 'hangs before', takes: () => ({ ms: 130_000 }) });
      const id = row();
      const t = terminal([choice]);
      const ends = t.type(`${word} ${id}`);
      await vi.waitFor(() => expect(sent.asked).toHaveLength(1), { interval: 1 });
      expect(t.notices).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(t.notices).toEqual([GOES_ON]);
      await vi.advanceTimersByTimeAsync(130_000);
      await ends;
      expect(t.notices).toHaveLength(2);
      expect(stateOf(id)).toBe('failed');
    },
  );

  it.each([
    ['back', undefined],
    ['did', 'Undo it'],
  ])('%s says so too where it undoes', async (word, choice) => {
    let done = () => {};
    const undo = vi.fn(() => new Promise<'undone'>((resolve) => (done = () => resolve('undone'))));
    standIn('reminder.add').undo = undo;
    const id = became(propose(reminder()), 'done');
    const t = terminal(choice ? [choice] : []);
    const ends = t.type(`${word} ${id}`);
    await vi.waitFor(() => expect(undo).toHaveBeenCalled(), { interval: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.notices).toEqual([GOES_ON.replace('2 minutes', '1 minute')]);
    done();
    await ends;
    expect(t.notices[1]).toBe('Put back: Add a reminder: Milk.');
  });

  it('says nothing of it for what is over by then', async () => {
    const t = terminal(['Do it']);
    await t.type(`yes ${card()}`);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.notices).toEqual([`Done: Send a mail to ${ANA}.`]);
  });

  it('is in the list of /assistant', async () => {
    const id = became(propose(mail()), 'sending');
    const t = terminal([`${id}`]);
    await t.type('');
    expect(t.lists[0].items).toEqual([
      {
        ...{ label: `${id}  Send a mail to ${ANA}`, value: `begun:${id}`, heading: 'Begun, with no end yet' },
        hint: `begun at 14:22. ${LOOKS_LATER}`,
      },
    ]);
    expect(t.boxes[0].choices.map(({ label }) => label)).toEqual(['Leave it as it is']);
    expect(t.boxes[0].body).toContain(`Begun, with no end yet: Send a mail to ${ANA}. ${LOOKS_LATER}`);
    const settling = terminal();
    await settling.type(`settle ${id} no`);
    expect(settling.notices).toEqual([`Quail can't note that yet. ${LOOKS_LATER}`]);
    expect(stateOf(id)).toBe('sending');
  });
});

describe('the other words', () => {
  it('no turns a card down', async () => {
    const card = propose(mail());
    const t = terminal();
    await t.type(`no #${card.id}`);
    expect(stateOf(card.id)).toBe('declined');
    expect(t.notices).toEqual(["Quail won't do that."]);
  });

  it('back stops what is to go out, and undoes what was done', async () => {
    const held = goingOut(mail(), mayDo());
    await terminal().type(`back ${held.id}`);
    expect(stateOf(held.id)).toBe('stopped');
    const card = propose(reminder());
    await terminal(['Do it']).type(`yes ${card.id}`);
    const t = terminal();
    await t.type(`back ${card.id}`);
    expect(stateOf(card.id)).toBe('undone');
    expect(t.notices).toEqual(['Put back: Add a reminder: Milk.']);
  });

  it('back names the word for what a button does elsewhere', async () => {
    const card = propose(mail());
    const t = terminal();
    await t.type(`back ${card.id}`);
    expect(t.notices).toEqual([`Quail has not done this. Type /assistant no ${card.id} to turn it down.`]);
  });

  it('names the word for the button that a reason names, where it is told and where it is shown', async () => {
    const reason =
      "Quail isn't allowed to use Notes. Turn it on in System Settings, Privacy & Security, Automation, then press Ask again.";
    standIn('reminder.add').act = async () => {
      throw new NotDone(reason);
    };
    const { id } = propose(reminder());
    const said = reason.replace('press Ask again', `type /assistant again ${id}`);
    const t = terminal(['Do it']);
    await t.type(`yes ${id}`);
    expect(t.notices).toEqual([said]);
    const later = terminal();
    await later.type(`did ${id}`);
    expect(later.boxes[0].body).toContain(said);
    await later.type(`now ${id}`);
    expect(later.notices[0]).toContain(said);
    await later.type('did');
    expect(later.said[0]).toContain(`type /assistant again ${id}`);
  });

  it('now shows what goes out, and sends it for the choice that says so alone', async () => {
    const held = goingOut(mail(), mayDo());
    const esc = terminal();
    await esc.type(`now ${held.id}`);
    expect(esc.boxes[0].choices.map(({ label }) => label)).toEqual(['Leave it as it is', 'Stop it', 'Send it now']);
    expect(esc.boxes[0].body).toContain('It goes out at 14:32, in 10:00.');
    expect(stateOf(held.id)).toBe('held');
    await terminal(['Send it now']).type(`now ${held.id}`);
    expect(stateOf(held.id)).toBe('done');
    const card = propose(mail('Mine.'));
    const t = terminal(['Send it now']);
    await t.type(`now ${card.id}`);
    expect(t.boxes).toEqual([]);
    expect(stateOf(card.id)).toBe('waiting');
  });

  it('wrong ends the standing yes that did it', async () => {
    const done = became(goingOut(mail(), mayDo()), 'done');
    const t = terminal();
    await t.type(`wrong ${done}`);
    expect(liveGrants()).toEqual([]);
    expect(t.notices[0]).toMatch(/^Noted\. Quail asks again before it sends mail to ana@example\.com\./);
  });

  it('again writes a new card and shows it at once, and does nothing without a yes to that', async () => {
    const failed = became(propose(mail()), 'failed', { why: 'The line went dead.' });
    propose(mail('Another one that waits.'));
    const t = terminal();
    await t.type(`again ${failed}`);
    expect(t.boxes[0].body).toContain('Yes, Thursday.');
    expect(t.boxes[0].choices[0].label).toBe('Not now');
    expect(getDb().prepare("SELECT id FROM effects WHERE state = 'waiting'").all()).toHaveLength(2);
    expect(sent.did).toEqual([]);
    const twice = terminal(['Do it']);
    await twice.type(`again ${failed}`);
    expect(twice.boxes).toEqual([]);
    expect(twice.notices).toEqual(['You have asked for this again already.']);
  });

  it('settle says whether it happened', async () => {
    const [one, other] = [became(propose(mail()), 'unknown'), became(propose(mail('Two.')), 'unknown')];
    await terminal().type(`settle ${one} yes`);
    await terminal().type(`settle ${other} no`);
    expect([stateOf(one), stateOf(other)]).toEqual(['done', 'failed']);
  });

  it.each([
    ['It was done', 'done'],
    ['It was not done', 'failed'],
  ])('notes "%s" where the owner picks that for what quail couldn’t tell', async (words, state) => {
    const id = became(propose(mail()), 'unknown', { why: 'The line went dead.' });
    const t = terminal([`${id}`, words]);
    await t.type('');
    expect(t.boxes[0].choices.map(({ label }) => label)).toEqual([
      ...['Leave it as it is', 'It was done', 'It was not done'],
    ]);
    expect(stateOf(id)).toBe(state);
  });

  it('pause stops everything, for a while or until resume', async () => {
    const t = terminal();
    await t.type('pause 1h');
    expect(readState()).toMatchObject({ running: false, paused: { until: NOW + 3_600_000 } });
    expect(t.notices).toEqual(['Paused until 15:22.']);
    await terminal().type('resume');
    expect(readState().running).toBe(true);
    await terminal().type('pause');
    expect(readState().paused?.until).toBeUndefined();
    await terminal().type('resume');
    const wrong = terminal();
    await wrong.type('pause soon');
    expect(wrong.notices[0]).toMatch(/pause 1h.*pause 8:00/);
    expect(readState().running).toBe(true);
  });

  it('resume is refused while the assistant is off', async () => {
    store.stopRunning(NOW, undefined);
    settings('[assistant]\non = false\n');
    const t = terminal();
    await t.type('resume');
    expect(t.notices).toEqual(['The assistant is switched off. Turn it on first with quail assistant on.']);
    expect(t.tones).toEqual(['warn']);
    const alone = terminal();
    await alone.type('');
    expect(alone.notices).toEqual([
      'Assistant: off. Nothing waits for you. To begin, type quail assistant setup in a shell.',
    ]);
  });
});

describe('/assistant alone', () => {
  it('lists what waits and what goes out, under how the assistant is', async () => {
    const card = propose(mail(), { why: 'you have not said quail may do this by itself' });
    const held = goingOut(mail('Two.', 'bob@example.com'), mayDo({ ...TO_ANA, scope: 'to:bob@example.com' }));
    const question = ask('Which day?');
    const t = terminal();
    await t.type('');
    expect(t.lists[0].title).toMatch(/^Assistant: starting\./);
    expect(t.lists[0].items).toEqual([
      {
        ...{ label: `${card.id}  Send a mail to ${ANA}`, value: `waiting:${card.id}`, heading: 'Waiting for you' },
        hint: 'asks: you have not said quail may do this by itself',
      },
      {
        label: `${question}  Which day?`,
        value: `question:${question}`,
        heading: 'Questions',
        hint: 'until 14:22 on 29 December',
      },
      {
        ...{ label: `${held.id}  Send a mail to bob@example.com`, value: `held:${held.id}`, heading: 'Going out' },
        hint: 'at 14:32, in 10:00',
      },
    ]);
  });

  it('says so when nothing does', async () => {
    const t = terminal();
    await t.type('');
    expect(t.lists).toEqual([]);
    expect(t.notices[0]).toMatch(/^Assistant: .*Nothing waits for you\.$/);
  });

  it('opens the whole card of the one that is picked, with a No beside the yes', async () => {
    const card = propose(mail());
    const t = terminal([`${card.id}`, 'No, don’t']);
    await t.type('');
    expect(t.boxes[0].choices.map(({ label }) => label)).toEqual([
      ...['Not now', 'Do it', 'Do it, and from now on', 'No, don’t do it'],
    ]);
    expect(stateOf(card.id)).toBe('declined');
  });

  it('answers a question with one of its choices, as they were written', async () => {
    const id = ask('Which day?', ['Tuesday', 'Friday']);
    await terminal(['Which day?', 'Friday']).type('');
    expect(getDb().prepare('SELECT state, answer, answered_on FROM questions WHERE id = ?').get(id)).toEqual({
      ...{ state: 'answered', answer: 'Friday', answered_on: 'terminal' },
    });
  });

  it('says where an answer in the owner’s own words is typed', async () => {
    const id = ask('Which day?', ['Tuesday']);
    const other = ask('What shall I say?');
    const t = terminal(['Which day?', 'Something else']);
    await t.type('');
    expect(t.notices[0]).toContain(`quail assistant reply ${id}`);
    expect(t.lists[1].title).toBe('Quail asks: Which day?');
    const free = terminal(['What shall I say?']);
    await free.type('');
    expect(free.notices[0]).toMatch(/^Quail asks: What shall I say\? /);
    expect(free.notices[0]).toContain(`quail assistant reply ${other}`);
  });
});

describe('/assistant did', () => {
  it('lists what quail did, who said yes, and how to take it back', async () => {
    const card = propose(reminder('Milk_and_*eggs*'));
    await terminal(['Do it']).type(`yes ${card.id}`);
    const t = terminal();
    await t.type('did');
    expect(t.said[0]).toContain(`- \`${card.id}\` Done: Add a reminder: Milk\\_and\\_\\*eggs\\*.`);
    expect(t.said[0]).toContain(`_You, in a terminal · 14:22_ · undo: \`/assistant back ${card.id}\``);
  });

  it('has the last 20, and says so when there is none', async () => {
    const none = terminal();
    await none.type('did');
    expect(none.notices).toEqual(['Quail has not done anything yet.']);
    for (let i = 0; i < 22; i++) became(propose(todo(`Thing ${i}`)), 'done');
    const t = terminal();
    await t.type('did');
    expect(t.said[0].match(/^- /gm)).toHaveLength(20);
    expect(t.said[0]).toContain('Thing 21');
    expect(t.said[0]).not.toContain('Thing 1.');
  });

  it('shows one of them whole', async () => {
    const id = became(propose(mail()), 'done');
    const t = terminal();
    await t.type(`did ${id}`);
    expect(t.boxes[0].body).toContain('Yes, Thursday.');
    expect(t.boxes[0].choices[0].label).toBe('Leave it as it is');
  });
});

describe('/assistant may', () => {
  it('lets quail begin with something once the owner has read the sentence', async () => {
    const esc = terminal(['Add reminders to the list Quail']);
    await esc.type('may');
    expect(esc.boxes[0].body).toMatch(/^Add reminders to the list Quail by itself, whatever led to it: up to 30 a day/);
    expect(esc.boxes[0].choices[0].label).toBe('Not now');
    expect(liveGrants()).toEqual([]);
    const t = terminal(['Add reminders to the list Quail', 'Allow it']);
    await t.type('may');
    expect(liveGrants()).toMatchObject([{ kind: 'reminder.add', scope: 'list:Quail' }]);
    expect(t.notices).toEqual(['Quail now does this by itself.']);
  });

  it('asks again when the sentence is another one by the time it is pressed', async () => {
    const t = terminal(['Add reminders to the list Quail']);
    let asked = 0;
    t.host.confirm = async (box) => {
      t.boxes.push(box);
      if (asked++ === 0) mayDo({ ...TO_ANA, kind: 'reminder.add', scope: 'list:Quail', from: ['owner'], perDay: 40 });
      return asked < 3 ? 'allow' : undefined;
    };
    await t.type('may');
    expect(t.boxes.length).toBeGreaterThan(1);
    expect(t.boxes[1].body).not.toBe(t.boxes[0].body);
  });

  it('shows a standing yes whole, and ends it', async () => {
    const id = mayDo();
    const esc = terminal([`${id}  Send mail to ${ANA}`]);
    await esc.type('may');
    expect(esc.boxes[0].body).toContain('Quail may do this.');
    expect(esc.boxes[0].choices.map(({ label }) => label)).toEqual(['Leave it as it is', 'Ask me each time']);
    expect(liveGrants()).toHaveLength(1);
    await terminal([`${id}  Send mail`, 'Ask me each time']).type('may');
    expect(liveGrants()).toEqual([]);
  });

  it('keeps one for longer near its end, and allows one again that has ended', async () => {
    const id = mayDo({ ...TO_ANA, expires: NOW + 5 * DAY });
    await terminal([`${id}  Send mail`, 'Keep it for longer']).type('may');
    expect(liveGrants()[0].expires).toBeGreaterThan(NOW + 80 * DAY);
    await terminal([`${id}  Send mail`, 'Ask me each time']).type('may');
    expect(liveGrants()).toEqual([]);
    const t = terminal([`${id}  Send mail`, 'Allow it']);
    await t.type('may');
    expect(t.boxes[0].body).toContain(`Send mail to ${ANA} by itself`);
    expect(liveGrants()).toHaveLength(1);
  });

  it('asks whether one goes on that is often taken back', async () => {
    const id = mayDo(ADD_REMINDERS, NOW - DAY);
    for (let i = 0; i < 10; i++) became(goingOut(reminder(`${i}`), id), i < 4 ? 'undone' : 'done');
    const t = terminal([`${id}  Add reminders`, 'Go on']);
    await t.type('may');
    expect(t.lists[0].items[0].hint).toMatch(/You took back 4 of the last 10\. Go on\?/);
    expect(t.notices).toEqual(['Quail goes on, and you can still undo each one.']);
  });

  it('puts an offer away only for the choice that says so', async () => {
    for (const day of [3, 2, 1])
      became(propose(mail(`${day}`), {}, NOW - day * DAY), 'done', {
        decided: NOW - day * DAY,
        changed: NOW - day * DAY,
      });
    const esc = terminal(['by itself, when only']);
    await esc.type('may');
    expect(esc.boxes[0].title).toBe('Quail could stop asking');
    expect(esc.boxes[0].body).toContain('You have said yes to this 3 times in a row.');
    expect(getDb().prepare('SELECT count(*) AS n FROM offer_answers').get()?.n).toBe(0);
    await terminal(['by itself, when only', 'Allow it']).type('may');
    expect(liveGrants()).toHaveLength(1);
  });

  it('gives nothing for the sentence of an offer that is another one by the time it is pressed', async () => {
    for (const day of [3, 2, 1]) {
      const at = NOW - day * DAY;
      became(propose(mail(`${day}`), {}, at), 'done', { decided: at, changed: at });
    }
    const t = terminal(['by itself, when only']);
    t.host.confirm = async (box) => {
      t.boxes.push(box);
      if (t.boxes.length > 1) return undefined;
      mayDo({ ...TO_ANA, from: ['mail:bob@example.com'], perDay: 5 });
      return 'allow';
    };
    await t.type('may');
    expect(t.boxes).toHaveLength(2);
    expect(t.boxes[1].body).not.toContain(t.boxes[0].body?.split('\n')[0]);
    expect(t.boxes[1].body).toContain('bob@example.com');
    expect(liveGrants()).toMatchObject([{ perDay: 5 }]); // the one that was there
  });

  it('says why something can’t be allowed yet, and asks nothing about it', async () => {
    const t = terminal(['Answer someone by itself']);
    await t.type('may');
    expect(t.notices).toEqual(['Set up mail first: quail mail setup.']);
    expect(t.lists).toHaveLength(1);
    expect(t.boxes).toEqual([]);
  });

  it('asks for the place first where there is one to choose', async () => {
    const t = terminal(['Move events that have no guests', 'Quail', 'Allow it']);
    standIn('event.move').undo = async () => 'undone';
    await t.type('may');
    expect(t.lists[1].title).toBe('Move events that have no guests: calendar');
    expect(liveGrants()).toMatchObject([{ kind: 'event.move', scope: 'calendar:Quail' }]);
  });
});

describe('what quail said by itself', () => {
  it('is listed, explained and answered by number', async () => {
    const t = terminal();
    await t.type('told');
    expect(t.notices).toEqual(['Quail has told you nothing that you have not answered.']);
    const [id, next] = [toldNudge(), toldNudge({ title: 'Jo *asks*\n# now' })];
    await t.type('told');
    expect(t.said[0]).toContain(`- \`${id}\` 14:22  Ana asks if Thursday at two works`);
    // A stranger's Markdown is only its characters, on one line.
    expect(t.said[0]).toContain('Jo \\*asks\\*');
    expect(t.said[0]).not.toMatch(/^# now/m);
    await t.type(`why ${id}`);
    expect(t.said[1]).toContain(createDesk(assistantConfig()).said(id)?.why.join('\n'));
    await t.type(`quiet ${id}`);
    const [tone] = liveTones();
    expect(t.notices.at(-1)).toBe(
      `Quail keeps mail like this from ${ANA} for the summary. To undo: /assistant loud ${tone.id}`,
    );
    await t.type(`loud ${tone.id}`);
    expect(liveTones()).toEqual([]);
    await t.type(`quiet ${next} --never --anyone`);
    expect(liveTones()).toMatchObject([{ say: 'never', person: '' }]);
    await t.type(`quiet ${next} loudly`);
    expect(t.notices.at(-1)).toMatch(/quiet 31 --anyone/);
  });

  it('asks in a box before quail reads no mail from a whole domain', async () => {
    mailRow({ from: 'bob@shop.example' });
    const no = terminal();
    await no.type('unread @shop.example');
    expect(no.boxes).toHaveLength(1);
    expect(no.boxes[0].body).toContain('the text of the 1 mail it has from there');
    expect(liveTones()).toEqual([]);
    const yes = terminal(['Read no more']);
    await yes.type('unread @shop.example');
    expect(liveTones()).toMatchObject([{ person: '@shop.example', say: 'unread' }]);
    expect(yes.notices.at(-1)).toMatch(/To undo: \/assistant loud \d+$/);
  });

  it('shows the summary and what quail watches for, each as the terminal command does', async () => {
    const t = terminal();
    for (const line of ['summary', 'watching']) await t.type(line);
    expect(t.notices).toEqual(['There is no summary yet.', expect.stringMatching(/^Quail watches for nothing\./)]);
    summaryRow({ reminders: ['Call ``` the dentist'] });
    await t.type('summary');
    expect(t.said).toEqual([
      '````text\nMonday 28 December\n\nReminders\n  Call ``` the dentist\n\nNothing new since 13:22.\n````',
    ]);
  });

  it('takes a wish through the box of /tell-me-when, and refuses one where money is talked of', async () => {
    const session = () => ({ config: assistantConfig(), holdsMoney: true }) as unknown as Session;
    const t = terminal([], { session });
    await t.type('watch the invoice comes');
    expect(t.boxes).toEqual([]);
    expect(t.notices).toHaveLength(1);
    const other = terminal([], { session });
    await runCommand(other.host, '/tell-me-when the invoice comes');
    expect(other.notices).toEqual(t.notices);
  });
});
