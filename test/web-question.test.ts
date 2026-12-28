import type { MenuItemConstructorOptions } from 'electron';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { type MenuCommand, menuTemplate } from '../electron/menu';
import { asWindowState } from '../electron/windows';
import type { Block } from '../src/interaction/blocks';
import {
  answeredMark,
  answeredText,
  approvalButtons,
  approvalKey,
  NOTHING_TICKED,
  questionBoxes,
  questionButtons,
  questionWaits,
  type Ticks,
  ticksAnswer,
  waitingReason,
  withOption,
} from '../web/src/approval';
import { composerHints, composerPlaceholder } from '../web/src/composer';
import { commandAction, type WindowState, windowView } from '../web/src/desktop';
import type { StatusLine } from '../web/src/store';
import { declinedTurns } from '../web/src/turnfoot';
import { AnsweredCard } from '../web/src/views/AnsweredCard';
import { ApprovalCard } from '../web/src/views/ApprovalCard';
import { StatusBar } from '../web/src/views/StatusBar';
import { PHASE_ANNOUNCEMENT } from '../web/src/voice/talk';
import { CSS, cascaded, compareSpecificity, decls, type PathElement, rulesOf, specificity } from './css';

/*
 * A question from ask_user in the web page and the desktop app: it rides the approval route, so the page draws it
 * where it draws an approval, with one button per option in place of yes and no. What is held here is the spec's
 * anti-goal: nothing meant for an approval (Cmd/Ctrl+Enter, Escape from the window, the app's Allow Once) may answer
 * a question. A question that takes several options has a box to tick for each instead. The card in a running page is
 * in web-question-card.test.ts.
 */

type Approval = Extract<Block, { kind: 'approval' }>;

const OPTIONS = [
  'SQLite: one file, no server to run',
  'Postgres: needs a server, better for many users',
  'Flat JSON files: simplest, slow past a few thousand rows',
];

/** A question as the reducer builds its block from the engine's frame: no preview, reason, rule or command. */
const question = (over: Partial<Approval> = {}): Approval => ({
  id: 't:2',
  kind: 'approval',
  turnId: 't',
  decisionId: 'q1',
  tool: 'ask_user',
  label: 'Which backend should the app use?',
  risk: 'safe',
  question: { text: 'Which backend should the app use?', options: OPTIONS },
  choices: ['pick', 'feedback', 'no'],
  ...over,
});

const FEATURES = ['Search', 'Dark mode', 'Export to CSV'];

/** A question that takes several options, with the answers the engine offers for one. */
const several = (over: Partial<Approval> = {}): Approval =>
  question({
    label: 'Which features should the app have?',
    question: { text: 'Which features should the app have?', options: FEATURES, multiple: true },
    choices: ['picks', 'feedback', 'no'],
    ...over,
  });

const approval = (over: Partial<Approval> = {}): Approval => ({
  id: 't:3',
  kind: 'approval',
  turnId: 't',
  decisionId: 'd1',
  tool: 'run_command',
  label: 'npm test',
  risk: 'exec',
  choices: ['yes', 'always', 'edit', 'feedback', 'no'],
  command: 'npm test',
  ...over,
});

const card = (block: Approval, autoFocus = true) =>
  renderToStaticMarkup(createElement(ApprovalCard, { block, onAnswer: async () => true, autoFocus }));

/** Each button in `html` as its variant and its words, in order. */
const buttons = (html: string) =>
  [...html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/g)].map(
    ([, attrs, inner]) => `${/data-variant="([^"]*)"/.exec(attrs)?.[1]}: ${inner.replace(/<[^>]+>/g, '')}`,
  );

describe('questionButtons', () => {
  it('gives one button per option in order, then Something else, then Skip', () => {
    expect(questionButtons(question())).toEqual([
      { label: OPTIONS[0], answer: { pick: 1 } },
      { label: OPTIONS[1], answer: { pick: 2 } },
      { label: OPTIONS[2], answer: { pick: 3 } },
      { label: 'Something else', answer: 'feedback' },
      { label: 'Skip', answer: 'no' },
    ]);
  });

  it('holds six options, the most a question carries', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'];
    const all = questionButtons(question({ question: { text: 'Which?', options: six } }));
    expect(all.map((b) => b.label)).toEqual([...six, 'Something else', 'Skip']);
    expect(all[5]?.answer).toEqual({ pick: 6 });
  });

  it('offers only the answers the frame offers, as the approval card does', () => {
    expect(questionButtons(question({ choices: ['feedback', 'no'] })).map((b) => b.answer)).toEqual(['feedback', 'no']);
    expect(questionButtons(question({ choices: ['pick'] })).map((b) => b.answer)).toEqual([
      { pick: 1 },
      { pick: 2 },
      { pick: 3 },
    ]);
  });

  it('has nothing for an approval that is not a question, whose buttons stay approvalButtons’', () => {
    expect(questionButtons(approval())).toEqual([]);
    expect(approvalButtons(approval()).map((b) => b.answer)).toEqual(['yes', 'always', 'edit', 'feedback', 'no']);
  });
});

describe('questionBoxes', () => {
  it('gives a box for each option in the model’s order, Something else and Skip', () => {
    expect(questionBoxes(several())).toEqual({ options: FEATURES, somethingElse: true, skip: true });
  });

  it('offers only the answers the frame offers: the engine would refuse any other', () => {
    expect(questionBoxes(several({ choices: ['feedback', 'no'] }))).toEqual({
      options: [],
      somethingElse: true,
      skip: true,
    });
    expect(questionBoxes(several({ choices: ['picks'] }))).toEqual({
      options: FEATURES,
      somethingElse: false,
      skip: false,
    });
    // One pick is another answer: it offers no box.
    expect(questionBoxes(several({ choices: ['pick', 'yes'] }))).toEqual({
      options: [],
      somethingElse: false,
      skip: false,
    });
  });

  it('has nothing for a question that takes one option, or for an approval', () => {
    expect(questionBoxes(question())).toBeUndefined();
    expect(questionBoxes(approval())).toBeUndefined();
  });
});

describe('ticksAnswer', () => {
  const ticks = (over: Partial<Ticks>): Ticks => ({ ...NOTHING_TICKED, ...over });

  it('sends the ticked options by number, lowest first, whatever order they were ticked in', () => {
    const ticked = withOption(withOption(NOTHING_TICKED, 3, true), 1, true);
    expect(ticksAnswer(ticked)).toEqual({ picks: { options: [1, 3] } });
    expect(ticksAnswer(withOption(ticked, 3, false))).toEqual({ picks: { options: [1] } });
    // A box told twice that it is ticked still counts once: the engine refuses a repeat.
    expect(ticksAnswer(withOption(ticked, 1, true))).toEqual({ picks: { options: [1, 3] } });
  });

  it('sends the owner’s words beside the ticks, trimmed, and leaves blank ones out', () => {
    const words = ticks({ options: [2], somethingElse: true, words: '  bigger fonts\n' });
    expect(ticksAnswer(words)).toEqual({ picks: { options: [2], words: 'bigger fonts' } });
    expect(ticksAnswer({ ...words, words: ' \n ' })).toEqual({ picks: { options: [2] } });
  });

  it('sends words with no option ticked as the owner’s own answer', () => {
    expect(ticksAnswer(ticks({ somethingElse: true, words: ' bigger fonts ' }))).toEqual({ feedback: 'bigger fonts' });
  });

  it('counts the words only while Something else is ticked, and is no answer until there is something to send', () => {
    expect(ticksAnswer(ticks({ options: [2], words: 'bigger fonts' }))).toEqual({ picks: { options: [2] } });
    expect(ticksAnswer(ticks({ words: 'bigger fonts' }))).toBeUndefined();
    expect(ticksAnswer(ticks({ somethingElse: true, words: '  ' }))).toBeUndefined();
    expect(ticksAnswer(NOTHING_TICKED)).toBeUndefined();
  });
});

describe('the window’s keys', () => {
  const key = (k: string, mods: { ctrlKey?: boolean; metaKey?: boolean } = {}) => ({
    key: k,
    ctrlKey: false,
    metaKey: false,
    ...mods,
  });

  it('never answer a question: Cmd/Ctrl+Enter picks nothing and Escape does not skip it', () => {
    expect(approvalKey(key('Enter', { metaKey: true }), question())).toBeUndefined();
    expect(approvalKey(key('Enter', { ctrlKey: true }), question())).toBeUndefined();
    expect(approvalKey(key('Escape'), question())).toBeUndefined();
    expect(approvalKey(key('Enter'), question())).toBeUndefined();
    expect(approvalKey(key('Enter', { metaKey: true }), several())).toBeUndefined();
    expect(approvalKey(key('Escape'), several())).toBeUndefined();
  });

  it('never answer a question whose frame offers yes: a question is told by what it carries, not by its choices', () => {
    const odd = question({ choices: ['yes', 'pick', 'feedback', 'no'] });
    expect(approvalKey(key('Enter', { metaKey: true }), odd)).toBeUndefined();
    expect(approvalKey(key('Escape'), odd)).toBeUndefined();
  });

  it('still answer an approval', () => {
    expect(approvalKey(key('Enter', { metaKey: true }), approval())).toBe('yes');
    expect(approvalKey(key('Escape'), approval())).toBe('no');
  });
});

describe('an answered question', () => {
  const line = (over: Partial<Approval>) => {
    const block = question(over);
    return [answeredMark(block), answeredText(block)];
  };

  it('names the option that won', () => {
    expect(line({ answer: 'pick', picked: 2 })).toEqual(['✓', `Chose: ${OPTIONS[1]}`]);
    expect(line({ answer: 'pick', picked: 1 })).toEqual(['✓', `Chose: ${OPTIONS[0]}`]);
  });

  it('says the owner answered in their own words, without the words, which the block does not carry', () => {
    expect(line({ answer: 'feedback' })).toEqual(['✓', 'Answered in your own words']);
  });

  it('reads Skipped with no mark for a skip and for Stop while it waited: nothing was declined', () => {
    expect(line({ answer: 'no' })).toEqual([undefined, 'Skipped']);
  });

  it('reads as an approval does when it timed out or the answer cannot be read', () => {
    expect(line({ answer: 'expired' })).toEqual(['✗', 'Timed out without an answer']);
    expect(line({ answer: 'unknown' })).toEqual([undefined, 'Answered']);
  });

  it('claims no option for a pick that names none', () => {
    for (const picked of [0, 4, 1.5, undefined]) {
      expect(line({ answer: 'pick', picked })).toEqual([undefined, 'Answered']);
    }
  });

  const ticked = (over: Partial<Approval>) => {
    const block = several({ answer: 'picks', ...over });
    return [answeredMark(block), answeredText(block)];
  };

  it('names every option that was ticked, in the question’s order', () => {
    expect(ticked({ picks: [1, 3] })).toEqual(['✓', 'Chose: Search; Export to CSV']);
    expect(ticked({ picks: [3, 1] })).toEqual(['✓', 'Chose: Search; Export to CSV']);
    expect(ticked({ picks: [2] })).toEqual(['✓', 'Chose: Dark mode']);
  });

  it('claims no option for ticks of which any names none', () => {
    for (const picks of [[], [0], [4], [1, 4], [1, 1], [1.5], undefined]) {
      expect(ticked({ picks }), String(picks)).toEqual([undefined, 'Answered']);
    }
  });

  it('is never read as a refusal: the turn it was asked in keeps its stats', () => {
    expect(declinedTurns([several({ answer: 'picks', picks: [1, 3] })]).size).toBe(0);
  });

  it('shows the ticks in the transcript with the owner’s words under them, wherever it was answered', () => {
    const html = renderToStaticMarkup(
      createElement(AnsweredCard, { block: several({ answer: 'picks', picks: [1, 3], note: 'bigger fonts' }) }),
    );
    expect(html).toContain('<span aria-hidden="true">✓</span>');
    expect(html).toContain('<span class="answered-answer"> · Chose: Search; Export to CSV</span>');
    expect(html).toContain('<p class="answered-note">bigger fonts</p>');
    const alone = createElement(AnsweredCard, { block: several({ answer: 'picks', picks: [2] }) });
    expect(renderToStaticMarkup(alone)).not.toContain('answered-note');
  });

  it('leaves an approval’s answers reading as they did', () => {
    const said = (answer: string) => [answeredMark(approval({ answer })), answeredText(approval({ answer }))];
    expect(said('yes')).toEqual(['✓', 'Allowed']);
    expect(said('always')).toEqual(['✓', 'Allowed for this session']);
    expect(said('edit')).toEqual(['✓', 'Allowed after an edit']);
    expect(said('no')).toEqual(['✗', 'Declined']);
    expect(said('feedback')).toEqual(['✗', 'Declined with a note']);
    expect(said('expired')).toEqual(['✗', 'Timed out without an answer']);
    expect(said('pick')).toEqual([undefined, 'Answered']);
  });
});

describe('the question card', () => {
  it('is a section named for a question, with the question as its heading and nothing to preview', () => {
    const html = card(question());
    expect(html).toMatch(/^<section class="approval question risk-safe" aria-label="Question from Quail">/);
    expect(html).toContain('<p class="approval-question">Which backend should the app use?</p>');
    expect(html).not.toContain('approval-preview');
    expect(html).not.toContain('approval-reason');
    expect(html).not.toContain('Allow ask_user');
  });

  it('draws one button per option, the first filled, then Something else and Skip', () => {
    expect(buttons(card(question()))).toEqual([
      `primary: ${OPTIONS[0]}`,
      `secondary: ${OPTIONS[1]}`,
      `secondary: ${OPTIONS[2]}`,
      'secondary: Something else',
      'ghost: Skip',
    ]);
  });

  it('lists the options as a list of their own, apart from Something else and Skip', () => {
    const html = card(question());
    const options = /<div class="question-options">(.*?)<\/div><div class="approval-actions">(.*?)<\/div>/.exec(html);
    expect(buttons(options?.[1] ?? '')).toHaveLength(3);
    expect(buttons(options?.[2] ?? '')).toEqual(['secondary: Something else', 'ghost: Skip']);
  });

  it('names no key on any button, on the card that owns the window’s keys too', () => {
    const html = card(question(), true);
    expect(html).not.toContain('approval-key');
    expect(html).not.toContain('aria-keyshortcuts');
    // The approval card still names its own.
    expect(card(approval(), true)).toContain('aria-keyshortcuts="Escape"');
  });

  it('holds six long options without cutting one: every word is in the page, on a button that may wrap', () => {
    const long = Array.from({ length: 6 }, (_, i) =>
      `Option ${i + 1}: ${'a long reason to choose it '.repeat(7)}`.trim(),
    );
    const html = card(question({ question: { text: 'Which?', options: long } }));
    const drawn = buttons(html);
    expect(drawn).toHaveLength(8);
    for (const [i, option] of long.entries()) expect(drawn[i]).toContain(option);
    expect(html.match(/class="[^"]*\bquestion-option\b/g)).toHaveLength(6);
  });

  it('shows the answer once the engine’s frame brings it, and no buttons', () => {
    const html = card(question({ answer: 'pick', picked: 3 }));
    expect(html).toContain(`<p class="approval-answer"><span aria-hidden="true">✓ </span>Chose: ${OPTIONS[2]}</p>`);
    expect(html).toContain('data-answered');
    expect(buttons(html)).toEqual([]);
    expect(card(question({ answer: 'no' }))).toContain('<p class="approval-answer">Skipped</p>');
  });

  it('draws a block with no question as the approval card always has', () => {
    const html = card(approval());
    expect(html).toMatch(/^<section class="approval risk-exec" aria-label="Approve run_command">/);
    expect(html).not.toContain('question-options');
  });
});

describe('the card of a question that takes several options', () => {
  /** Each tick box in `html` as its label and whether it is ticked, in order. */
  const boxes = (html: string) =>
    [...html.matchAll(/<input id="([^"]+)"([^>]*type="checkbox"[^>]*)>/g)].map(([, id, attrs]) => {
      const label = new RegExp(`<label[^>]* for="${id}"[^>]*>(.*?)</label>`).exec(html)?.[1] ?? '';
      return `${attrs.includes('checked=""') ? '[x]' : '[ ]'} ${label.replace(/<[^>]+>/g, '')}`;
    });

  it('draws a box for each option and for Something else, none ticked, then Send, off, and Skip', () => {
    const html = card(several());
    expect(boxes(html)).toEqual(['[ ] Search', '[ ] Dark mode', '[ ] Export to CSV', '[ ] Something else']);
    expect(buttons(html)).toEqual(['primary: Send', 'ghost: Skip']);
    expect(html).toMatch(/<button[^>]*aria-disabled="true"[^>]*>(?:(?!<\/button>).)*Send/);
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('question-option');
  });

  it('groups the boxes under the question’s own words, for a screen reader', () => {
    const html = card(several());
    const named = /<div role="group" aria-labelledby="([^"]+)"[^>]*>(.*?)<div class="approval-actions">/.exec(html);
    expect(boxes(named?.[2] ?? '')).toHaveLength(4);
    expect(html).toContain(`<p id="${named?.[1]}" class="approval-question">Which features should the app have?</p>`);
  });

  it('draws only what the frame offers', () => {
    const only = (...choices: string[]) => card(several({ choices }));
    expect(boxes(only('feedback', 'no'))).toEqual(['[ ] Something else']);
    expect(boxes(only('picks', 'no'))).toEqual(['[ ] Search', '[ ] Dark mode', '[ ] Export to CSV']);
    expect(buttons(only('picks', 'feedback'))).toEqual(['primary: Send']);
    // With nothing to tick there is nothing to send.
    expect(boxes(only('no'))).toEqual([]);
    expect(buttons(only('no'))).toEqual(['ghost: Skip']);
    expect(only('no')).not.toContain('role="group"');
  });

  it('names no key on any control, on the card that owns the window’s keys too', () => {
    expect(card(several(), true)).not.toContain('approval-key');
    expect(card(several(), true)).not.toContain('aria-keyshortcuts');
  });

  it('holds six long options without cutting one', () => {
    const long = Array.from({ length: 6 }, (_, i) =>
      `Option ${i + 1}: ${'a long reason to choose it '.repeat(7)}`.trim(),
    );
    const html = card(several({ question: { text: 'Which?', options: long, multiple: true } }));
    expect(boxes(html)).toEqual([...long, 'Something else'].map((label) => `[ ] ${label}`));
  });

  it('shows the answer once the engine’s frame brings it, and nothing to press', () => {
    const html = card(several({ answer: 'picks', picks: [3, 1] }));
    expect(html).toContain('<span aria-hidden="true">✓ </span>Chose: Search; Export to CSV</p>');
    expect(boxes(html)).toEqual([]);
    expect(buttons(html)).toEqual([]);
  });

  it('leaves the card of a question that takes one option as it was', () => {
    const html = card(question());
    expect(boxes(html)).toEqual([]);
    expect(html).not.toContain('role="group"');
    expect(html).toContain('<p class="approval-question">Which backend should the app use?</p>');
  });
});

describe('the desktop app’s menu commands', () => {
  const waiting = { decisionId: 'q1', choices: ['pick', 'feedback', 'no'], question: question().question };
  const view = { sessionId: 's1', cwd: '/work/app', pending: waiting };

  it('never allow a question: Allow Once does nothing', () => {
    expect(commandAction({ kind: 'allowOnce' }, view)).toBeUndefined();
  });

  it('never allow a question whose frame offers yes', () => {
    const odd = { ...waiting, choices: ['yes', 'pick', 'feedback', 'no'] };
    expect(commandAction({ kind: 'allowOnce' }, { ...view, pending: odd })).toBeUndefined();
  });

  it('skip a question on Decline', () => {
    expect(commandAction({ kind: 'decline' }, view)).toEqual({
      request: ['decision.answer', { sessionId: 's1', decisionId: 'q1', answer: 'no' }],
    });
  });

  it('never allow an older approval while a question waits with it: ⌘↩ under the question’s card reaches the menu', () => {
    // The page gives its keys to the newest card. When that is a question it takes no key, so in the app Cmd+Enter
    // falls through to the menu, whose Allow Once answers the oldest decision: an approval nobody was looking at.
    const older = { decisionId: 'd1', choices: ['yes', 'no'] };
    const both = { sessionId: 's1', pending: older, questionWaiting: true };
    expect(commandAction({ kind: 'allowOnce' }, both)).toBeUndefined();
    expect(commandAction({ kind: 'allowOnce' }, { ...both, questionWaiting: false })).toBeDefined();
    // Decline still answers the oldest decision, as it always has.
    expect(commandAction({ kind: 'decline' }, both)).toEqual({
      request: ['decision.answer', { sessionId: 's1', decisionId: 'd1', answer: 'no' }],
    });
  });
});

describe('the window’s state', () => {
  const conv = (pending: { decisionId: string; choices: string[]; question?: unknown }[]) => ({
    status: { cwd: '/work', busy: true },
    pending,
  });
  const asked = { decisionId: 'q1', choices: ['pick', 'feedback', 'no'], question: question().question };

  it('says a question waits, so the menu can turn Allow Once off', () => {
    const view = windowView('s', conv([asked]));
    expect(view.state).toEqual({
      sessionId: 's',
      cwd: '/work',
      canStop: true,
      approvalWaiting: true,
      questionWaiting: true,
    });
    expect(view.pending).toBe(asked);
  });

  it('says nothing of a question while an approval waits, or nothing does', () => {
    expect(windowView('s', conv([{ decisionId: 'd', choices: ['yes', 'no'] }])).state).not.toHaveProperty(
      'questionWaiting',
    );
    expect(windowView('s', conv([])).state).not.toHaveProperty('questionWaiting');
  });

  it('says so when any waiting decision is a question, whichever is the oldest, the one the menu answers', () => {
    const allow = { decisionId: 'd', choices: ['yes', 'no'] };
    const newest = windowView('s', conv([allow, asked]));
    expect(newest.state.questionWaiting).toBe(true);
    expect(newest.pending).toBe(allow);
    const oldest = windowView('s', conv([asked, allow]));
    expect(oldest.state.questionWaiting).toBe(true);
    expect(oldest.pending).toBe(asked);
  });

  it('reaches the main process only as a boolean', () => {
    const state = { canStop: true, approvalWaiting: true, questionWaiting: true };
    expect(asWindowState(state)).toEqual(state);
    expect(asWindowState({ canStop: true, approvalWaiting: true })).toEqual({ canStop: true, approvalWaiting: true });
    expect(asWindowState({ ...state, canQuote: true })).toEqual({ ...state, canQuote: true });
    expect(asWindowState({ ...state, canQuote: 'yes' })).toBeUndefined();
    expect(asWindowState({ ...state, questionWaiting: 'yes' })).toBeUndefined();
    expect(asWindowState({ ...state, questionWaiting: 1 })).toBeUndefined();
  });
});

describe('the Conversation menu', () => {
  /** The items of a menu template, submenus included, flattened in order. */
  const items = (template: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
    template.flatMap((item) => [
      item,
      ...(Array.isArray(item.submenu) ? items(item.submenu as MenuItemConstructorOptions[]) : []),
    ]);

  function menu(focused: WindowState) {
    const sent: MenuCommand[] = [];
    const template = menuTemplate({ recent: [], focused }, 'darwin', (c) => sent.push(c));
    const find = (label: string) => {
      const item = items(template).find((i) => i.label === label);
      if (!item) throw new Error(`No menu item ${label}`);
      return item;
    };
    return { find, sent };
  }

  it('greys Allow Once while a question waits, and leaves Decline, which skips it', () => {
    const m = menu({ sessionId: 'a', canStop: true, approvalWaiting: true, questionWaiting: true });
    expect(m.find('Allow Once').enabled).toBe(false);
    expect(m.find('Decline').enabled).toBe(true);
  });

  it('offers Allow Once for an approval as before', () => {
    const m = menu({ sessionId: 'a', canStop: true, approvalWaiting: true });
    expect(m.find('Allow Once').enabled).toBe(true);
  });
});

describe('what the page says while a question waits', () => {
  const status: StatusLine = {
    mode: 'code',
    model: 'ornith-1.5-35b-a3b',
    auto: false,
    planMode: false,
    busy: true,
    think: 'low',
  };
  const bar = (questionWaiting: boolean) =>
    renderToStaticMarkup(
      createElement(StatusBar, {
        status,
        modelButton: { current: null },
        onToggleAuto: () => {},
        onTogglePlan: () => {},
        approvalWaiting: true,
        questionWaiting,
      }),
    );

  it('names the question where it would name an approval: on the auto and plan switches, which are off', () => {
    expect(waitingReason(true)).toBe('Answer the waiting question first');
    expect(waitingReason(false)).toBe('Answer the waiting approval first');
    const asked = bar(true);
    expect(asked.match(/role="switch"[^>]*aria-disabled="true"/g)).toHaveLength(2);
    expect(asked).toContain('Answer the waiting question first');
    expect(asked).not.toContain('Answer the waiting approval first');
    expect(bar(false)).toContain('Answer the waiting approval first');
  });

  it('goes by the newest waiting decision, the card nearest the composer', () => {
    const allow = approval({ id: 't:9', decisionId: 'd9' });
    expect(questionWaits([question()])).toBe(true);
    expect(questionWaits([allow, question()])).toBe(true);
    expect(questionWaits([question(), allow])).toBe(false);
    expect(questionWaits([question({ answer: 'no' })])).toBe(false);
    expect(questionWaits([question({ answer: 'pick', picked: 1 }), allow])).toBe(false);
    expect(questionWaits([])).toBe(false);
  });

  it('has Talk name the card it waits on, as the composer does: Talk pauses for a question as for an approval', () => {
    expect(PHASE_ANNOUNCEMENT.paused).toBe('Talk is paused until you answer the card.');
  });

  it('points the composer at the card, which a question is too, and shows no key caps', () => {
    // The composer's waiting text names the card, never an approval, so it reads right for a question as it stands.
    const waiting = { busy: true, approvalWaiting: true };
    expect(composerPlaceholder(waiting)).toBe('Answer the card above, or type to queue a message');
    expect(composerPlaceholder({ ...waiting, folded: true })).toBe('Answer the card');
    expect(composerPlaceholder(waiting)).not.toMatch(/approv/i);
    expect(composerHints({ ...waiting, files: true, text: '' })).toEqual([]);
  });
});

describe('a docked question in the stylesheet', () => {
  const docked = (...card: string[]): PathElement[] => [{ classes: ['approval-dock'] }, { classes: card }];
  const fold: PathElement = { classes: ['approval-fold'] };
  /** What the top-level rules for `selector`, as written, set, merged in sheet order. */
  const set = (selector: string) =>
    Object.fromEntries(
      rulesOf(CSS)
        .filter((r) => r.at.length === 0 && r.selectors.includes(selector))
        .flatMap((r) => decls(r.body)),
    );

  it('scrolls with its buttons, which an approval holds on the dock’s edge: taller than the dock, they would cover the question', () => {
    expect(cascaded([...docked('approval'), fold], 'position')?.value).toBe('sticky');
    const asked = cascaded([...docked('approval', 'question'), fold], 'position');
    expect(asked?.value).toBe('static');
    expect(asked?.bySpecificity).toBe(true);
  });

  it('is not held to the dock’s height with a phone’s keyboard up: it has no preview to give way, so its buttons would spill out', () => {
    // An approval is capped there and its preview shrinks inside the cap. A question's parts all keep their height,
    // so under the cap four options ran past the card's bottom edge; uncapped, the dock scrolls the card instead.
    const cap = ':root[data-keyboard-up] .approval-dock > .approval';
    const free = ':root[data-keyboard-up] .approval-dock > .approval.question';
    expect(set(cap)['max-block-size']).toBe('calc(var(--viewport-height, 100dvh) / 2)');
    expect(set(free)['max-block-size']).toBe('none');
    // It wins over the cap by its selector, not by where it stands in the sheet.
    expect(compareSpecificity(specificity(free), specificity(cap))).toBeGreaterThan(0);
    // The keyboard's tighter padding and gap still apply: only the cap is lifted.
    expect(Object.keys(set(free))).toEqual(['max-block-size']);
  });
});
