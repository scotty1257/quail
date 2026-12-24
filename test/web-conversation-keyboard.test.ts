import { act, createElement } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MockupSource } from '../web/src/mockup/link';
import type { ConversationState } from '../web/src/store';
import { unsentStore } from '../web/src/unsent';
import { declared, lengthPx } from './css';
import { fakePage } from './mounted-page';

/*
 * A conversation used from the keyboard: where the focus goes when the card, question or message row that had it goes
 * away. The page is the real one, on a connection that answers and a conversation the test moves on by hand.
 */

const page = fakePage();
vi.mock('@astryxdesign/core/Chat', async (original) => ({
  ...(await original<object>()),
  ChatLayout: (p: { composer: unknown; children: unknown }) =>
    createElement('div', null, p.children as never, p.composer as never),
  useChatLayoutContext: () => null,
}));
vi.mock('../web/src/views/Bird', () => ({ ChatCorner: () => null, Bird: () => null }));
vi.mock('../web/src/views/Brand', () => ({ EmptyConversation: () => null }));

let Conversation: typeof import('../web/src/views/Conversation').Conversation;
let KeepForm: typeof import('../web/src/views/Mockups').KeepForm;
let emptyConversation: typeof import('../web/src/store').emptyConversation;
beforeAll(async () => {
  ({ Conversation } = await import('../web/src/views/Conversation'));
  ({ KeepForm } = await import('../web/src/views/Mockups'));
  ({ emptyConversation } = await import('../web/src/store'));
});
afterEach(async () => {
  page.win.matching.delete('(pointer: coarse)');
  await page.close();
});
afterAll(() => vi.unstubAllGlobals());

const BOX = 'Message box';
/** What has the focus; the message box is named by what it is, since its label follows what Quail is doing. */
const focused = () => (page.win.document.activeElement?.matches('.composer-text') ? BOX : page.focused());

const turn = (n: number) => [
  { id: `u${n}`, kind: 'user', turnId: `t${n}`, text: `Question ${n}`, turn: n },
  { id: `a${n}`, kind: 'assistant', turnId: `t${n}`, text: `Answer ${n}.`, streaming: false, toolCalls: [] },
];
const approval = (over: object = {}) => ({
  id: 'ap1',
  kind: 'approval',
  turnId: 't3',
  decisionId: 'd1',
  tool: 'bash',
  label: 'touch a.txt',
  risk: 'exec',
  preview: 'touch a.txt',
  command: 'touch a.txt',
  choices: ['yes', 'always', 'project', 'edit', 'feedback', 'no'],
  ...over,
});
const question = () =>
  approval({
    tool: 'ask_user',
    choices: ['pick', 'feedback', 'no'],
    command: undefined,
    question: { text: 'Which storage?', options: ['SQLite', 'A flat file'] },
  });

/** The conversation page with these blocks. `answer` is how the engine answers a request. */
async function open(blocks: object[], answer: (method: string) => unknown = () => ({})) {
  let state: ConversationState = { ...emptyConversation(), caughtUp: true };
  const listeners = new Set<() => void>();
  const connection = {
    onEvent: () => () => {},
    onState: () => () => {},
    offers: () => false,
    capabilities: [],
    request: async (method: string) => answer(method),
  };
  const conversations = {
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    get: () => state,
    resets: () => 0,
  };
  /** The conversation as the engine's frames leave it. */
  const become = (blocks: object[], more: Partial<ConversationState> = {}) =>
    act(async () => {
      state = { ...state, ...more, transcript: { ...state.transcript, blocks: blocks as never } };
      for (const fn of listeners) fn();
    });
  await become(blocks);
  await page.show(createElement(Conversation, { connection, conversations, sessionId: 's' } as never));
  return { become };
}

describe('an approval', () => {
  it('takes no focus as it arrives', async () => {
    const { become } = await open(turn(1));
    page.controls('Copy message')[0].focus();
    await become([...turn(1), approval()]);
    expect(focused()).toBe('Copy message #1');
  });

  it.each(['Allow once', 'Always allow', 'No'])('gives the focus to the message box after %s', async (name) => {
    await open([approval()]);
    await page.press(name);
    expect(focused()).toBe(BOX);
  });

  it('does not send the draft in the message box while the Enter that allowed it is held down', async () => {
    unsentStore.keep('s', { text: 'half a thought', attached: [] });
    const sent: string[] = [];
    await open([approval()], (method) => void sent.push(method));
    await page.press('Allow once');
    await page.key('Enter', true);
    expect(sent).toContain('decision.answer');
    expect(sent).not.toContain('turn.submit');
    await page.key('Enter');
    expect(sent).toContain('turn.submit');
  });

  it('leaves the focus alone when it is answered from somewhere else on the page, or in another window', async () => {
    const { become } = await open([...turn(1), approval()]);
    page.controls('Copy message')[0].focus();
    await become([...turn(1), approval({ answer: 'yes' })]);
    expect(focused()).toBe('Copy message #1');
  });

  it('never moves it to the message box when another window answers: what is typed next would be sent', async () => {
    unsentStore.keep('s', { text: 'half a thought', attached: [] });
    const sent: string[] = [];
    const { become } = await open([approval()], (method) => void sent.push(method));
    page.controls('Allow once')[0].focus();
    await become([approval({ answer: 'yes' })]);
    expect(focused()).not.toBe(BOX);
    await page.key('Enter');
    expect(sent).not.toContain('turn.submit');
  });

  it('nor while a note is being written', async () => {
    const { become } = await open([question()]);
    await page.press('Something else');
    await become([{ ...question(), answer: 'no' }]);
    expect(focused()).not.toBe(BOX);
  });

  it('raises no keyboard on a touch screen', async () => {
    page.win.matching.add('(pointer: coarse)');
    await open([approval()]);
    await page.press('Allow once');
    expect(focused()).not.toBe(BOX);
  });

  it('gives the focus back to Edit first after Back, and to the message box after the form is sent', async () => {
    await open([approval()]);
    await page.press('Edit first');
    expect(focused()).toBe('The command to run');
    await page.press('Back');
    expect(focused()).toBe('Edit first');
    await page.press('Edit first');
    await page.submit();
    expect(focused()).toBe(BOX);
  });

  it('gives it back to the note’s button when the note has one of its own', async () => {
    await open([approval({ choices: ['yes', 'edit', 'feedback', 'no'] })]);
    await page.press('No, with a note');
    await page.press('Back');
    expect(focused()).toBe('No, with a note');
  });
});

describe('a question', () => {
  it.each(['SQLite', 'Skip'])('gives the focus to the message box after %s', async (name) => {
    await open([question()]);
    await page.press(name);
    expect(focused()).toBe(BOX);
  });

  it('gives it back to Something else after Back', async () => {
    await open([question()]);
    await page.press('Something else');
    await page.press('Back');
    expect(focused()).toBe('Something else');
  });
});

describe('a message', () => {
  /** The page with these turns, on an engine that empties the transcript before it says a revision was made. */
  async function openRevising(blocks: object[]) {
    const { become } = await open(blocks, async (method) => {
      if (method === 'session.revise') await become([], { caughtUp: false });
      return {};
    });
    return { become };
  }

  /** Deletes the message in `row`, as Enter on its Delete and on the question's Delete does. */
  async function remove(row: number) {
    await page.press('Delete message', row);
    expect(focused()).toBe('Cancel');
    await page.press('Delete');
  }

  it('that is deleted gives the focus to the one before it, once the engine has rebuilt the conversation', async () => {
    const { become } = await openRevising([...turn(1), ...turn(2)]);
    await remove(1);
    expect(focused()).toBe('nothing');
    await become(turn(1), { caughtUp: true });
    const at = page.win.document.activeElement;
    expect(at?.closest('[data-message]')?.dataset.message).toBe('a1');
    expect(focused()).toBe('Copy message #2');
  });

  it('gives it to the message box when it was the first', async () => {
    const { become } = await openRevising(turn(1));
    await remove(0);
    await become([], { caughtUp: true });
    expect(focused()).toBe(BOX);
  });

  it('keeps it when the engine refuses', async () => {
    await open([...turn(1), ...turn(2)], (method) => {
      if (method === 'session.revise') throw new Error('Quail is still working.');
      return {};
    });
    await remove(1);
    expect(page.win.document.activeElement?.closest('[data-message]')?.dataset.message).toBe('u2');
  });

  it('leaves the focus where the owner put it while the engine worked', async () => {
    const { become } = await openRevising([...turn(1), ...turn(2)]);
    await remove(1);
    page.win.document.querySelector('.composer-text')?.focus();
    await become(turn(1), { caughtUp: true });
    expect(focused()).toBe(BOX);
  });

  it('that is answered again gives it to the message box', async () => {
    const { become } = await openRevising(turn(1));
    await page.press('Retry');
    await become([turn(1)[0]], { caughtUp: true });
    expect(focused()).toBe(BOX);
  });
});

describe('a conversation that another device changes', () => {
  /** What the engine sends then: an empty transcript, and what is left of it a moment later. */
  async function rebuilt(become: Awaited<ReturnType<typeof open>>['become'], left: object[]) {
    await become([], { caughtUp: false });
    await become(left, { caughtUp: true });
  }
  const at = () => page.win.document.activeElement?.closest('[data-message]')?.dataset.message;

  it('gives the focus to the last message left when the one that had it was deleted', async () => {
    const { become } = await open([...turn(1), ...turn(2)]);
    page.controls('Delete message')[1].focus();
    await rebuilt(become, turn(1));
    expect(at()).toBe('a1');
    // Copy, whose next Enter does no harm.
    expect(focused()).toBe('Copy message #2');
  });

  it('gives it back to the message that had it when a later one was deleted', async () => {
    const { become } = await open([...turn(1), ...turn(2), ...turn(3)]);
    page.controls('Copy message')[2].focus();
    await rebuilt(become, [...turn(1), ...turn(2)]);
    expect(at()).toBe('u2');
  });

  it('gives it to that message from the question a Delete asks there', async () => {
    const { become } = await open([...turn(1), ...turn(2)]);
    await page.press('Delete message', 1);
    expect(focused()).toBe('Cancel');
    await rebuilt(become, turn(1));
    expect(at()).toBe('a1');
  });

  it('never moves it to the message box, where what is typed next would be sent', async () => {
    const { become } = await open(turn(1));
    page.controls('Copy message')[0].focus();
    await rebuilt(become, []);
    expect(focused()).toBe('nothing');
  });

  it('leaves it alone when it was elsewhere, or went elsewhere meanwhile', async () => {
    const { become } = await open([...turn(1), ...turn(2)]);
    page.win.document.querySelector('.composer-text')?.focus();
    await rebuilt(become, turn(1));
    expect(focused()).toBe(BOX);
    page.controls('Copy message')[1].focus();
    await become([], { caughtUp: false });
    page.win.document.querySelector('.composer-text')?.focus();
    await become(turn(1), { caughtUp: true });
    expect(focused()).toBe(BOX);
  });
});

describe('Keep… in the mockups pane', () => {
  const show = (keep: MockupSource['keep']) =>
    page.show(createElement(KeepForm, { source: { keep } as MockupSource, set: 'login', letter: 'A' }));

  it('takes the focus back when its form closes', async () => {
    await show(async () => ({ saved: 'mockups/login-a.html' }) as never);
    for (const close of [() => page.key('Escape'), () => page.press('Cancel')]) {
      await page.press('Keep…');
      expect(page.focused()).toBe('Save login A as');
      await close();
      expect(page.focused()).toBe('Keep…');
    }
  });

  it('gives it to the field when Replace? is cancelled', async () => {
    await show(async () => ({ exists: true }) as never);
    await page.press('Keep…');
    await page.press('Save');
    expect(page.focused()).toBe('Cancel');
    await page.key('Escape');
    expect(page.focused()).toBe('Save login A as');
  });
});

it('the controls of a Conversations row take the focus clear of the selection row stuck over the list', () => {
  const room = declared('.session-row :is(a, button, input)', 'scroll-margin-block-start') ?? '0px';
  // Measured in Chromium: the stuck row ends 75 px down at 320 px wide, where its count takes two lines (61 px on one).
  // The ring stands 5 px outside a control.
  expect(lengthPx(room)).toBeGreaterThanOrEqual(75 + 5);
});
