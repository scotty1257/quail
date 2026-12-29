import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { acceptedAnswers } from '../src/interaction/approvals';
import { Attention, attentionTitle, notificationFor } from '../src/interaction/attention';
import type { Block } from '../src/interaction/blocks';
import { diffLineKind } from '../src/interaction/changepreview';
import {
  type ApprovalActions,
  allowKeyName,
  answerError,
  answeredAsk,
  answeredText,
  approvalActions,
  approvalButtons,
  approvalCode,
  approvalKey,
  approvalPreview,
  approvalQuestion,
  dockedApprovals,
  hasMoreBelow,
  keepHeldAllowFromMenu,
  reasonSentence,
} from '../web/src/approval';
import type { EventFrame } from '../web/src/connection';
import { applyFrame, emptyConversation } from '../web/src/store';
import { AnsweredCard } from '../web/src/views/AnsweredCard';
import { ApprovalCard } from '../web/src/views/ApprovalCard';
import { filterPickItems, PromptDialog } from '../web/src/views/PromptDialog';
import { StatusBar } from '../web/src/views/StatusBar';

type Approval = Extract<Block, { kind: 'approval' }>;

const approval = (over: Partial<Approval> = {}): Approval => ({
  id: 't:2',
  kind: 'approval',
  turnId: 't',
  decisionId: 'd1',
  tool: 'run_command',
  label: 'cat ~/.ssh/id_ed25519',
  risk: 'exec',
  preview: 'SECRET-PREVIEW',
  choices: ['yes', 'always', 'edit', 'feedback', 'no'],
  command: 'cat ~/.ssh/id_ed25519',
  ...over,
});

const card = (
  block: Approval,
  { autoFocus = false, folder, auto }: { autoFocus?: boolean; folder?: string; auto?: boolean } = {},
) =>
  renderToStaticMarkup(
    createElement(ApprovalCard, { block, onAnswer: async () => true, autoFocus, folder, auto }),
  ).replaceAll('&#x27;', "'");

/** The words of every element in `html` that has `attr`, in order. */
const named = (html: string, attr: string) => [...html.matchAll(new RegExp(`${attr}="([^"]*)"`, 'g'))].map((m) => m[1]);

/** The card's row of buttons as words: each answer, its short name, and the terminal's wording after a bar. */
const row = (actions: ApprovalActions) =>
  actions.buttons.map((b) => `${b.answer}: ${b.label}${b.wording ? ` | ${b.wording}` : ''}`);

/** The card's More menu as words: each answer and its label, in the terminal's words. */
const menu = (actions: ApprovalActions) => actions.more.map((item) => `${item.answer}: ${item.label}`);

/** The hidden descriptions Astryx gives a button with a tooltip, in order: what a screen reader adds to its name. */
const descriptions = (html: string) =>
  [...html.matchAll(/<span id="[^"]+" hidden="" data-astryx-tooltip-description="">([^<]*)<\/span>/g)].map((m) => m[1]);

describe('the approval card waiting state', () => {
  it('carries its risk class whether it waits or has been answered, with no attribute no rule reads', () => {
    const waiting = card(approval());
    const answered = card(approval({ answer: 'yes' }));
    expect(waiting).toMatch(/class="[^"]*\bapproval risk-exec\b/);
    expect(answered).toMatch(/class="[^"]*\bapproval risk-exec\b/);
    expect(waiting).not.toContain('data-waiting');
  });

  it('is a plain named section (a region), not a Card with a border and fill of its own', () => {
    const html = card(approval());
    expect(html).toMatch(/^<section class="approval risk-exec" aria-label="Approve run_command">/);
    expect(html).not.toContain('astryx-card');
  });
});

describe('the approval card', () => {
  it('offers only the choices in the frame, in the terminal’s order with No last', () => {
    const offered = approvalButtons(approval({ choices: ['yes', 'feedback', 'no'], command: undefined }));
    expect(offered.map((b) => b.answer)).toEqual(['yes', 'feedback', 'no']);
    expect(offered[0]?.label).toBe('Yes');
    expect(offered.at(-1)?.label).toBe('No');
    // The frame carries the terminal's order (acceptedAnswers): the yeses together, then Edit, then the two nos.
    const request = { tool: { name: 'run_command' }, args: { command: 'cat x' }, rule: 'run_command(cat x)' };
    const all = approvalButtons(approval({ rule: request.rule, choices: acceptedAnswers(request) }));
    expect(all.map((b) => b.answer)).toEqual(['yes', 'always', 'project', 'edit', 'feedback', 'no']);
    expect(all.find((b) => b.answer === 'project')?.label).toContain('cat x');
    // Yes and No alone: two plain buttons, and no More menu.
    const html = card(approval({ choices: ['yes', 'no'], command: undefined }));
    expect(named(html, 'aria-label')).not.toContain('More answers');
    expect(html).not.toContain('aria-haspopup');
  });

  it('words the standing answers from the command', () => {
    const block = approval({
      label: 'npm test',
      command: 'npm test',
      rule: 'run_command(npm test*)',
      choices: ['yes', 'always', 'project', 'edit', 'feedback', 'no'],
    });
    const buttons = approvalButtons(block);
    expect(buttons.find((b) => b.answer === 'always')).toEqual({
      answer: 'always',
      label: "Yes, and don't ask again for npm test this session",
    });
    expect(buttons.find((b) => b.answer === 'project')?.label).toBe('Yes, and always allow npm test in this project');
  });

  it('puts a plan approval’s first answer first', () => {
    const plan = approvalButtons(
      approval({ tool: 'exit_plan', command: undefined, choices: ['always', 'yes', 'feedback', 'no'] }),
    );
    expect(plan.map((b) => b.answer)).toEqual(['always', 'yes', 'feedback', 'no']);
    expect(plan[0]?.label).toBe('Yes, and auto-approve edits');
  });

  it('lists the answers in the frame’s order, which is the terminal’s, with No last', () => {
    // The engine sends its choices in the terminal's order (acceptedAnswers); the page follows them, not its own guess.
    const shuffled = approvalButtons(
      approval({ rule: 'run_command(cat ~/.ssh/id_ed25519)', choices: ['always', 'yes', 'no', 'feedback'] }),
    );
    expect(shuffled.map((b) => b.answer)).toEqual(['always', 'yes', 'feedback', 'no']);
    expect(shuffled[0]?.label).toBe("Yes, and don't ask again for cat ~/.ssh/id_ed25519 this session");
    // An answer the page does not know is never offered.
    expect(approvalButtons(approval({ choices: ['yes', 'later', 'no'] })).map((b) => b.answer)).toEqual(['yes', 'no']);
  });

  it('words a sandbox rerun’s answers as the terminal does, in its order, naming the prefix it remembers', () => {
    // The frame names the prefix the terminal's "always" remembers, so the page words it exactly as the terminal does.
    const rerun = approvalButtons(
      approval({
        label: 'npm install -g node-gyp',
        command: undefined,
        reason: 'it would run outside the sandbox',
        rerunPrefix: 'npm install -g',
        choices: ['yes', 'always', 'feedback', 'no'],
      }),
    );
    expect(rerun).toEqual([
      { answer: 'yes', label: 'Yes' },
      { answer: 'always', label: "Yes, and don't ask again for commands starting npm install -g this session" },
      { answer: 'feedback', label: 'No, tell Quail what to do instead' },
      { answer: 'no', label: 'No' },
    ]);
  });

  it('words a sandbox rerun’s "always" without its prefix when an older engine leaves the prefix out', () => {
    const rerun = approvalButtons(
      approval({
        label: 'npm install -g node-gyp',
        command: undefined,
        reason: 'it would run outside the sandbox',
        choices: ['yes', 'always', 'feedback', 'no'],
      }),
    );
    expect(rerun.find((b) => b.answer === 'always')?.label).toBe(
      "Yes, and don't ask again for commands starting the same way this session",
    );
  });

  it('offers a sandbox rerun exactly the answers the terminal does, and never Edit', () => {
    const rerun = approval({
      label: 'npm install -g node-gyp',
      command: undefined,
      reason: 'it would run outside the sandbox',
      rerunPrefix: 'npm install -g',
    });
    const terminal = acceptedAnswers({
      tool: { name: 'run_command' },
      args: { command: 'npm install -g node-gyp' },
      reason: rerun.reason,
      sandboxBlocked: { prefix: 'npm install -g' },
    });
    expect(terminal).not.toContain('edit');
    // The engine sends acceptedAnswers as the frame's choices; the page shows those, in that order, and no others.
    const offered = approvalButtons({ ...rerun, choices: terminal }).map((b) => b.answer);
    expect(offered).toEqual(terminal);
  });

  it('never shows an answer as its bare word', () => {
    const words = ['yes', 'always', 'project', 'edit', 'feedback', 'no'];
    for (const tool of ['run_command', 'read_file', 'exit_plan']) {
      const block = approval({ tool, reason: 'it reads a secret', choices: words });
      const offered = approvalButtons(block);
      expect(
        offered.map((b) => b.answer),
        tool,
      ).toEqual(words);
      for (const b of offered) expect(b.label, `${tool} ${b.answer}`).toMatch(/^(Yes|No|Edit)\b/);
      const { buttons, more } = approvalActions(block);
      for (const item of [...buttons, ...more]) {
        expect(item.label, `${tool} ${item.answer}`).not.toMatch(/^(yes|always|project|edit|feedback|no)$/);
      }
    }
  });

  it('draws a row of buttons, Allow once first, then a More menu, and takes no focus as it arrives', () => {
    const html = card(
      approval({
        rule: 'run_command(cat ~/.ssh/id_ed25519)',
        choices: ['yes', 'always', 'project', 'edit', 'feedback', 'no'],
      }),
    );
    const words = [...html.matchAll(/<span dir="ltr"[^>]*>([^<]+)<\/span>/g)].map((m) => m[1]);
    expect(words).toEqual(['Allow once', 'Always allow', 'Edit first', 'No', 'More']);
    expect(named(html, 'aria-label').filter((l) => l !== 'Approve run_command')).toEqual(['More answers']);
    expect(named(html, 'data-variant')).toEqual(['primary', 'secondary', 'secondary', 'secondary', 'ghost']);
    // The short names are names: each tooltip, and the description a screen reader adds, is the terminal's wording.
    expect(descriptions(html)).toEqual([
      "Yes, and don't ask again for cat ~/.ssh/id_ed25519 this session",
      'Edit the command first',
    ]);
    // No list, no numbering, no bar: the buttons are ordinary buttons.
    expect(html).not.toMatch(/role="(listbox|option)"/);
    expect(html).not.toContain('approval-answers');
    // Nothing in the card takes the focus as it appears: the owner may be typing in the composer.
    expect(html).not.toMatch(/autofocus/i);
  });

  it('says under the row what Always allow grants, for a touch screen, where a tap shows no tooltip', () => {
    const html = card(approval({ label: 'npm test', command: 'npm test', rule: 'run_command(npm test*)' }));
    // The tooltip's words after the button's name; a screen reader has them already, as the button's description.
    expect(html).toContain(
      `<p class="approval-grant" aria-hidden="true">Always allow: Yes, and don't ask again for npm test this session</p>`,
    );
    expect(html.indexOf('approval-grant')).toBeGreaterThan(html.lastIndexOf('More answers'));
    // Only a grant needs it: Allow once and No say what they do, and Edit first opens a box before anything runs.
    expect(card(approval({ choices: ['yes', 'edit', 'feedback', 'no'] }))).not.toContain('approval-grant');
    expect(card(approval({ answer: 'always' }))).not.toContain('approval-grant');
  });

  it('still never allows on plain Enter from the composer', () => {
    const block = approval();
    const key = (k: string, mods: { ctrlKey?: boolean; metaKey?: boolean } = {}) =>
      approvalKey({ key: k, ctrlKey: false, metaKey: false, ...mods }, block);
    expect(key('Enter')).toBeUndefined();
    expect(key('Enter', { ctrlKey: true })).toBe('yes');
    expect(key('Enter', { metaKey: true })).toBe('yes');
    expect(key('Escape')).toBe('no');
    // Safari's Escape that ends a composition comes once the message box is empty again.
    expect(approvalKey({ key: 'Escape', ctrlKey: false, metaKey: false, keyCode: 229 }, block)).toBeUndefined();
    expect(approvalKey({ key: 'Enter', ctrlKey: true, metaKey: false }, approval({ answer: 'no' }))).toBeUndefined();
    // A held key repeats, and would allow each card as it appears.
    for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
      expect(
        approvalKey({ key: 'Enter', ctrlKey: false, metaKey: false, repeat: true, ...mods }, block),
      ).toBeUndefined();
    }
    // The arrows keep moving through the composer's text and history, and Space types a space.
    expect(key('ArrowDown')).toBeUndefined();
    expect(key('ArrowUp')).toBeUndefined();
    expect(key(' ')).toBeUndefined();
  });

  it('keeps a held Ctrl or Cmd+Enter from the app’s menu, whose Allow Once takes the same key, card or no card', () => {
    const page = new EventTarget();
    const stop = keepHeldAllowFromMenu(page as unknown as Window);
    const taken = (init: { key: string; ctrlKey?: boolean; metaKey?: boolean; repeat?: boolean }) =>
      !page.dispatchEvent(
        Object.assign(new Event('keydown', { cancelable: true }), { ctrlKey: false, metaKey: false, ...init }),
      );
    expect(taken({ key: 'Enter', metaKey: true, repeat: true })).toBe(true);
    expect(taken({ key: 'Enter', ctrlKey: true, repeat: true })).toBe(true);
    // A new press is the card's, or the menu's; and other keys may repeat.
    expect(taken({ key: 'Enter', metaKey: true })).toBe(false);
    expect(taken({ key: 'Enter', repeat: true })).toBe(false);
    expect(taken({ key: 'z', metaKey: true, repeat: true })).toBe(false);
    stop();
    expect(taken({ key: 'Enter', metaKey: true, repeat: true })).toBe(false);
  });

  it('names the allow key as the keyboard labels it: ⌘↩ on a Mac, Ctrl+Enter elsewhere', () => {
    expect(allowKeyName('MacIntel')).toBe('⌘↩');
    expect(allowKeyName('iPad')).toBe('⌘↩');
    expect(allowKeyName('Win32')).toBe('Ctrl+Enter');
    expect(allowKeyName('Linux x86_64')).toBe('Ctrl+Enter');
    expect(allowKeyName('')).toBe('Ctrl+Enter');
    // Both keys allow on either, so the hint can't name one that doesn't work.
    const block = approval();
    expect(approvalKey({ key: 'Enter', ctrlKey: false, metaKey: true }, block)).toBe('yes');
    expect(approvalKey({ key: 'Enter', ctrlKey: true, metaKey: false }, block)).toBe('yes');
  });

  it('names its keys inside Allow once and No only on the card that owns the window’s keys', () => {
    for (const [platform, allowKey] of [
      ['MacIntel', '⌘↩'],
      ['Win32', 'Ctrl+Enter'],
    ]) {
      vi.stubGlobal('navigator', { platform });
      const owner = card(approval(), { autoFocus: true });
      expect(
        [...owner.matchAll(/<span class="approval-key" aria-hidden="true">([^<]+)<\/span>/g)].map((m) => m[1]),
        platform,
      ).toEqual([allowKey, 'Esc']);
      // A screen reader hears the keys from aria-keyshortcuts, not from the hint.
      expect(named(owner, 'aria-keyshortcuts')).toEqual(['Control+Enter Meta+Enter', 'Escape']);
      const other = card(approval(), { autoFocus: false });
      expect(other, platform).not.toContain('approval-key');
      expect(other).not.toContain('aria-keyshortcuts');
    }
    vi.unstubAllGlobals();
    // No separate line about the keys under the buttons.
    expect(card(approval(), { autoFocus: true })).not.toContain('approval-keys');
  });

  it('never allows on Ctrl or Cmd+Enter while the Edit or the note form is open', () => {
    // Opening Edit means the owner wants a different command; opening the note means they decline with words.
    // Either way the original command must not run from the window's keys, and Escape stays the form's.
    const block = approval();
    const press = (key: string, mods: { ctrlKey?: boolean; metaKey?: boolean }, open?: 'edit' | 'feedback') =>
      approvalKey({ key, ctrlKey: false, metaKey: false, ...mods }, block, open);
    for (const open of ['edit', 'feedback'] as const) {
      expect(press('Enter', { ctrlKey: true }, open), `Ctrl+Enter, ${open} open`).toBeUndefined();
      expect(press('Enter', { metaKey: true }, open), `Cmd+Enter, ${open} open`).toBeUndefined();
      expect(press('Escape', {}, open), `Escape, ${open} open`).toBeUndefined();
    }
    // With no form open, Ctrl+Enter still allows.
    expect(press('Enter', { ctrlKey: true })).toBe('yes');
    expect(press('Enter', { metaKey: true }, undefined)).toBe('yes');
  });

  it('leaves Escape to a map that has the focus, to a field with text in it, and to an open menu', () => {
    const block = approval();
    /** A stand-in for a DOM element: its tag, its value, and whether it sits inside one matching a selector. */
    const element = (tagName: string, inside: string[] = [], value = '') => ({
      tagName,
      value,
      closest: (selector: string) => (inside.some((i) => selector.includes(i)) ? {} : null),
    });
    const pressEscape = (target: unknown) =>
      approvalKey({ key: 'Escape', ctrlKey: false, metaKey: false, target }, block);
    // The map's drawing uses Escape to hand the keyboard back; a waiting approval must not take it as a no.
    expect(pressEscape(element('svg', ['[data-keeps-escape]']))).toBeUndefined();
    expect(pressEscape(element('path', ['[data-keeps-escape]']))).toBeUndefined();
    expect(pressEscape(element('TEXTAREA', [], 'stop'))).toBeUndefined();
    // What is open over the page closes on Escape first: the model picker, the image viewer, the Share menu, and a
    // split button's own menu of more answers.
    expect(pressEscape(element('INPUT', ['[role="dialog"]']))).toBeUndefined();
    expect(pressEscape(element('BUTTON', ['dialog']))).toBeUndefined();
    expect(pressEscape(element('DIV', ['[role="menu"]']))).toBeUndefined();
    expect(pressEscape(element('DIV', ['[aria-modal="true"]']))).toBeUndefined();
    // The card's own buttons own no Escape: on one, Escape declines.
    expect(pressEscape(element('BUTTON', ['[role="group"]', 'section']))).toBe('no');
    // Anywhere else, Escape declines, an empty field and the page itself included.
    expect(pressEscape(element('TEXTAREA'))).toBe('no');
    expect(pressEscape(element('BUTTON'))).toBe('no');
    expect(pressEscape(null)).toBe('no');
    expect(pressEscape(undefined)).toBe('no');
    // Ctrl+Enter still allows from the map.
    const allow = { key: 'Enter', ctrlKey: true, metaKey: false, target: element('svg', ['[data-keeps-escape]']) };
    expect(approvalKey(allow, block)).toBe('yes');
  });

  it('declines on Escape where the browser has no popovers to ask about, and not when the asking itself is broken', () => {
    const page = (error: Error) => ({
      querySelector: (selector: string) => {
        if (selector.includes('popover')) throw error;
        return null;
      },
      querySelectorAll: () => [],
    });
    const press = (error: Error) =>
      approvalKey(
        {
          key: 'Escape',
          ctrlKey: false,
          metaKey: false,
          target: { tagName: 'BODY', value: '', closest: () => null, ownerDocument: page(error) },
        },
        approval(),
      );
    expect(press(new SyntaxError('unknown pseudo-class'))).toBe('no');
    expect(() => press(new TypeError('not a selector'))).toThrow('not a selector');
  });

  it('marks an answered card’s outcome, and marks it answered only once the answer shows', () => {
    const allowed = card(approval({ answer: 'always' }));
    expect(allowed).toMatch(/class="[^"]*\bapproval risk-exec\b[^"]*"[^>]*data-answered=""/);
    expect(allowed).toMatch(
      /<p class="approval-answer"><span aria-hidden="true">✓ <\/span>Allowed for this session<\/p>/,
    );
    for (const answer of ['no', 'feedback', 'expired']) {
      expect(card(approval({ answer })), answer).toContain('<span aria-hidden="true">✗ </span>');
    }
    expect(card(approval({ answer: 'edit' }))).toContain('✓ </span>Allowed after an edit');
    expect(card(approval())).not.toContain('data-answered');
  });

  it('shows the answered line under the code block, in place of the buttons', () => {
    const html = card(approval({ answer: 'yes', reason: 'it reads a secret file' }));
    expect(html.indexOf('approval-preview')).toBeLessThan(html.indexOf('approval-answer'));
    expect(html).not.toContain('approval-actions');
    expect(html).not.toContain('<button');
  });

  it('an approval answered in another tab shows as answered', () => {
    let state = emptyConversation();
    const frames = [
      { kind: 'event', sessionId: 's', seq: 1, controller: { kind: 'turn.started', turnId: 't', input: 'go' } },
      {
        kind: 'event',
        sessionId: 's',
        seq: 2,
        controller: {
          kind: 'approval.requested',
          decisionId: 'd1',
          tool: 'edit_file',
          label: 'a.ts',
          risk: 'write',
          choices: ['yes', 'no'],
        },
      },
      {
        kind: 'event',
        sessionId: 's',
        seq: 3,
        controller: { kind: 'approval.answered', decisionId: 'd1', answer: 'yes' },
      },
    ] as EventFrame[];
    for (const f of frames) state = applyFrame(state, f, 0);
    const block = state.transcript.blocks.at(-1) as Approval;
    const html = card(block);
    expect(html).not.toContain('<button');
    expect(html).toContain('Allowed');
    expect(card({ ...block, answer: 'expired' })).toContain('Timed out');
  });

  it('a refused answer to an approval another tab already answered is not an error', () => {
    const blocks = [approval({ answer: 'yes' })];
    expect(answerError(blocks, 'd1', 'That decision was already answered.')).toBeUndefined();
    expect(answerError([approval()], 'd1', 'The connection closed.')).toBe('The connection closed.');
  });

  it('names the app Quail on the decline answers, whatever the terminal calls it', () => {
    const labels = (block: Approval) => approvalButtons(block).map((b) => b.label);
    expect(labels(approval())).toContain('No, tell Quail what to do instead');
    expect(labels(approval()).join(' ')).not.toContain('quail');
    expect(row(approvalActions(approval())).join(' ')).toContain('tell Quail');
    // A command or rule shown in a menu is never re-cased.
    const project = approvalButtons(
      approval({ command: 'quail web enroll', rule: 'quail web *', choices: ['project', 'no'] }),
    ).find((b) => b.answer === 'project');
    expect(project?.label).toContain('quail web *');
  });
});

describe('the approval card’s question', () => {
  const ask = (tool: string, label = 'src/a.ts', folder?: string) => approvalQuestion({ tool, label }, folder);

  it('says when a command keeps running in the background', () => {
    const dev = { tool: 'run_command', label: 'npm run dev &', background: true as const };
    expect(approvalQuestion(dev, 'quail')).toBe('Run this in quail and keep it running in the background?');
    expect(approvalQuestion(dev, undefined)).toBe('Run this command and keep it running in the background?');
    // A command that ends in & itself is stopped with the call, so the label alone doesn't say it.
    expect(approvalQuestion({ tool: 'run_command', label: 'sleep 9 &' }, 'quail')).toBe('Run this in quail?');
  });

  it('names a question to the expert by what is asked: the card shows the question and its files under it', () => {
    expect(ask('ask_expert', 'Why does it fail?')).toBe('Ask the expert?');
  });

  it('asks about a command in the folder it runs in, or as a command when the folder is unknown', () => {
    expect(ask('run_command', 'npm test', 'quail')).toBe('Run this in quail?');
    expect(ask('run_command', 'npm test')).toBe('Run this command?');
    expect(card(approval(), { folder: '/Users/someone/projects' })).toContain(
      '<p class="approval-question">Run this in projects?</p>',
    );
    expect(card(approval())).toContain('<p class="approval-question">Run this command?</p>');
  });

  it('asks about each tool in its own words, naming what it acts on', () => {
    expect(ask('edit_file')).toBe('Edit src/a.ts?');
    expect(ask('write_file')).toBe('Write src/a.ts?');
    expect(ask('fetch_url', 'https://example.com')).toBe('Fetch https://example.com?');
    expect(ask('web_search', 'llama.cpp flags')).toBe('Search the web for llama.cpp flags?');
    expect(ask('screen', 'click button "Save"')).toBe('Use click button "Save"?');
    expect(ask('browser', 'click button "Save" on example.com')).toBe(
      'In the browser, click button "Save" on example.com?',
    );
    expect(ask('exit_plan', 'present plan')).toBe('Ready to implement this plan?');
    // A folder never names a file's change: the question names the file.
    expect(ask('edit_file', 'src/a.ts', 'quail')).toBe('Edit src/a.ts?');
    expect(ask('reminders', 'add "milk"')).toBe('Allow reminders?');
  });

  it('writes a line break or a tab in a name, a reason or a grant as the terminal does', () => {
    expect(ask('write_file', 'a\nb\tc.ts')).toBe('Write a\\nb\\tc.ts?');
    expect(reasonSentence('it changes a\nb.ts', false)).toBe('Needs your OK: it changes a\\nb.ts.');
    const command = "mytool 'a\nb'";
    const block = approval({ command, rule: `run_command(${command})`, choices: ['always', 'project', 'no'] });
    for (const { answer, label } of approvalButtons(block).slice(0, 2))
      expect(label, answer).toContain("mytool 'a\\nb'");
  });

  it('says what was asked, once answered, in the words of a row that has yet to run', () => {
    expect(answeredAsk({ tool: 'now', label: 'Tokyo' })).toBe('Check the time in Tokyo');
    expect(answeredAsk({ tool: 'web_search', label: 'quail' })).toBe('Search the web for quail');
    expect(answeredAsk({ tool: 'write_file', label: 'a\nb.ts' })).toMatch(/ a\\nb\.ts$/);
  });

  it('shows a command in the code block, as it would run, with no prompt before it', () => {
    const html = card(approval({ label: 'npm test', command: 'npm test', preview: undefined }));
    expect(html).toContain('<pre class="approval-preview">npm test</pre>');
    expect(approvalCode({ tool: 'run_command', label: 'npm test', preview: 'other' })).toBe('npm test');
  });

  it('shows a diff or a plan in the code block, and a tool it has no words for by its label', () => {
    expect(approvalCode({ tool: 'edit_file', label: 'a.ts', preview: '-old\n+new' })).toBe('-old\n+new');
    expect(approvalCode({ tool: 'exit_plan', label: 'present plan', preview: '1. Do it' })).toBe('1. Do it');
    // The question already names the file or the address, so there is nothing more to show.
    expect(approvalCode({ tool: 'edit_file', label: 'a.ts' })).toBeUndefined();
    expect(approvalCode({ tool: 'fetch_url', label: 'https://example.com' })).toBeUndefined();
    expect(approvalCode({ tool: 'reminders', label: 'add "milk"' })).toBe('add "milk"');
    expect(card(approval({ tool: 'edit_file', label: 'a.ts', preview: undefined }))).not.toContain('<pre');
  });
});

describe('a tool the card has no preview for', () => {
  const ARGS = 'repo: acme/site\ntitle: Drop the users table\nclose_others: true';
  const issue = (over: Partial<Approval> = {}) =>
    approval({
      tool: 'tracker_create_issue',
      label: 'acme/site',
      risk: 'network',
      command: undefined,
      preview: undefined,
      args: ARGS,
      ...over,
    });

  it('shows every argument it would send, not only the first', () => {
    const html = card(issue());
    expect(html).toContain('Allow tracker_create_issue?');
    expect(html).toContain(
      '<div class="approval-preview approval-args"><p>repo: acme/site</p><p>title: Drop the users table</p><p>close_others: true</p></div>',
    );
  });

  it('shows them as text, never as HTML, Markdown or a change', () => {
    const html = card(issue({ args: 'body: <img src=x onerror=alert(1)>\n  14 + **x**' }));
    expect(html).not.toContain('<img');
    // One block, whose later lines and wrapped ones are both set in from the margin (.approval-args).
    expect(html).toContain('<p>body: &lt;img src=x onerror=alert(1)&gt;\n14 + **x**</p></div>');
    // An edit whose preview could not be made: its arguments are not a diff either.
    expect(card(issue({ tool: 'edit_file', label: 'a.ts', args: 'new:\n  14 + x' }))).not.toContain('diff-add');
  });

  it('says that there is more to scroll to until the end is in sight', () => {
    const box = { scrollHeight: 900, clientHeight: 256, scrollTop: 0 };
    expect(hasMoreBelow(box, 0)).toBe(true);
    expect(hasMoreBelow({ ...box, scrollTop: 600 }, 0)).toBe(true);
    // At the end, give or take a zoomed page's fraction of a pixel; and when it all fits.
    expect(hasMoreBelow({ ...box, scrollTop: 643.4 }, 0.5)).toBe(false);
    expect(hasMoreBelow({ ...box, scrollHeight: 256 }, -40)).toBe(false);
    // On a phone the buttons, held on the dock's edge, cover the end of the box.
    expect(hasMoreBelow({ ...box, scrollHeight: 256 }, 30)).toBe(true);
  });

  it('shows them under a question that names only the first, and not when the question says it all', () => {
    const fetching = (args: string) => approvalCode(issue({ tool: 'fetch_url', label: 'https://a.test', args }));
    expect(fetching('url: https://a.test\nprompt: the price')).toBe('url: https://a.test\nprompt: the price');
    expect(fetching('url: https://a.test')).toBeUndefined();
  });

  it('draws no empty box for a call with no arguments', () => {
    expect(card(issue({ label: '', args: undefined }))).not.toContain('approval-preview');
  });

  it('keeps them for the owner’s decision only: the answered line opens to what it always did', () => {
    const answered = renderToStaticMarkup(createElement(AnsweredCard, { block: issue({ answer: 'yes' }) }));
    expect(answered).toContain('acme/site');
    expect(answered).not.toContain('Drop the users table');
  });
});

describe('a request from a subagent', () => {
  it('names the subagent on every kind of card, and says nothing for the conversation’s own', () => {
    const asks = '<p class="approval-agent">Asked by the explore agent</p>';
    expect(card(approval({ agent: 'explore' }))).toContain(asks);
    expect(card(approval({ agent: 'explore', tool: 'edit_file', command: undefined }))).toContain(asks);
    expect(card(approval({ agent: 'explore', answer: 'yes' }))).toContain(asks);
    expect(card(approval())).not.toContain('approval-agent');
    const answered = renderToStaticMarkup(
      createElement(AnsweredCard, { block: approval({ agent: 'explore', answer: 'yes' }) }),
    );
    expect(answered).toContain('Asked by the explore agent');
  });
});

describe('a change on the approval card', () => {
  // The engine's numbered diff (previewDiff in src/tools/edit.ts).
  const DIFF = ['  13   function add() {', '  14 -   const a = 1;', '  14 +   const a = 2;', '   ⋮', '1015 + x'].join(
    '\n',
  );

  it('tells added and removed lines from the engine’s sign, never from the code’s own', () => {
    expect(diffLineKind('  14 -   code')).toBe('del');
    expect(diffLineKind('  14 +   code')).toBe('add');
    expect(diffLineKind('12345 + code')).toBe('add');
    // An added line that is empty.
    expect(diffLineKind('  14 + ')).toBe('add');
    // Code that starts with a sign: unchanged, added and removed.
    expect(diffLineKind('  14   + b')).toBeUndefined();
    expect(diffLineKind('  14   - b')).toBeUndefined();
    expect(diffLineKind('  14 + - b')).toBe('add');
    expect(diffLineKind('  14 - + b')).toBe('del');
    // What the diff says between its lines, and lines that are not its own.
    for (const line of ['   ⋮', '   … 12 more diff lines', '+ code', '- code', '14+ code', '']) {
      expect(diffLineKind(line), line).toBeUndefined();
    }
  });

  it('colours them waiting and answered, the signs kept and the text as the engine sent it', () => {
    for (const answer of [undefined, 'yes', 'no']) {
      for (const tool of ['edit_file', 'write_file']) {
        const html = card(approval({ tool, label: 'a.ts', preview: DIFF, command: undefined, answer }));
        expect(html).toContain('<span class="diff-del">  14 -   const a = 1;</span>');
        expect(html).toContain('<span class="diff-add">  14 +   const a = 2;</span>');
        const pre = /<pre class="approval-preview">(.*?)<\/pre>/s.exec(html)?.[1] ?? '';
        expect(pre.replace(/<[^>]+>/g, '')).toBe(DIFF);
        expect(pre.match(/<span/g)).toHaveLength(3);
      }
    }
  });

  it('never colours a command, or another tool’s text, that looks like a change', () => {
    const command = card(approval({ label: '  14 + x', command: '  14 + x' }));
    expect(command).toContain('<pre class="approval-preview">  14 + x</pre>');
    expect(card(approval({ tool: 'reminders', label: '  14 + x', preview: undefined }))).not.toContain('diff-add');
  });
});

describe('a plan on the approval card', () => {
  const plan = (over: Partial<Approval> = {}) =>
    approval({
      tool: 'exit_plan',
      label: 'plan',
      risk: 'safe',
      command: undefined,
      preview:
        '## Goal\n\nAdd a `priority` field.\n\n1. Edit it\n2. <img src=x onerror=alert(1)>\n\n![p](https://x.test/p.png)',
      choices: ['always', 'yes', 'feedback', 'no'],
      ...over,
    });

  it('is drawn as an answer’s Markdown, waiting and answered, with no HTML or picture of its own', () => {
    for (const answer of [undefined, 'yes']) {
      const html = card(plan({ answer }));
      expect(html).toContain('<div class="approval-preview approval-plan"><div class="md"><h2 dir="auto">Goal</h2>');
      expect(html).toContain('<code dir="ltr">priority</code>');
      expect(html).toContain('<ol dir="auto">');
      expect(html).not.toContain('## Goal');
      expect(html).not.toContain('<img');
      // The picture's address is words to read, and nothing the page loads.
      expect(html).toContain('p (https://x.test/p.png)');
      expect(html).not.toMatch(/(src|href|url\()[^>]*x\.test/);
    }
    expect(approvalPreview(plan({ preview: undefined }))).toBeUndefined();
  });

  it('says once answered what was agreed, as the terminal says it', () => {
    const said = (answer: string) => answeredText(plan({ answer }));
    expect(said('yes')).toBe('Plan approved, edits ask first');
    expect(said('always')).toBe('Plan approved, auto mode on');
    expect(said('no')).toBe('Plan rejected');
    expect(said('feedback')).toBe('Plan changes requested');
    expect(said('expired')).toBe('Timed out without an answer');
    expect(said('unknown')).toBe('Answered');
    expect(card(plan({ answer: 'always' }))).not.toContain('for this session');
  });
});

describe('the approval card’s reason', () => {
  it('names auto mode only while it is on, and never on an answered card, whose mode then is not known', () => {
    const block = approval({ reason: 'uses a substitution, so quail cannot see what it runs or touches' });
    const plain = 'Needs your OK: uses a substitution, so Quail cannot see what it runs or touches.';
    expect(card(block)).toContain(plain);
    expect(card(block, { auto: false })).toContain(plain);
    expect(card(block, { auto: true })).toContain('Needs your OK even in auto mode: uses a substitution, so Quail');
    expect(card({ ...block, answer: 'yes' }, { auto: true })).toContain(plain);
  });

  it('names the app Quail wherever a reason speaks of it', () => {
    for (const [reason, said] of [
      ["quail can't tell where src/x leads", "Quail can't tell where src/x leads"],
      ['ran a command quail could not read', 'ran a command Quail could not read'],
      ["read x through the skill tool, which quail can't check now", "which Quail can't check now"],
      ["changes quail's project settings (.quail/settings.toml)", "changes Quail's project settings (.quail/"],
      [
        "~/.config/quail/credentials.json holds quail's saved API keys",
        "~/.config/quail/credentials.json holds Quail's",
      ],
      ['was summarized before quail kept track of what it read', 'before Quail kept track'],
      ["quail found this project's build command", "Quail found this project's build command"],
      ['Run quail in a project folder (cd into it first)', 'Run Quail in a project folder'],
    ]) {
      expect(reasonSentence(reason, false), reason).toContain(said);
    }
  });

  it('leaves a folder, a file and a command of that name as they are', () => {
    for (const reason of [
      'writes outside the project: quail leads to /tmp/x through a symlink',
      'writes outside the project (/src/quail)',
      'quail/.env is an environment file outside the project',
      'changes .quail/settings.toml',
      "quail runs the project's code",
      'runs quail web enroll',
      "reads '/src/quail can'",
      '~/quail holds your SSH keys',
    ]) {
      expect(reasonSentence(reason, false), reason).toBe(`Needs your OK: ${reason}.`);
    }
  });

  it('says why it asks even in auto mode in the terminal’s words, the reason as given, whatever its grammar', () => {
    // Reasons have no common grammar, so the card never rewrites one: it follows a colon, as the terminal shows it.
    expect(reasonSentence("changes git's config, which can make git run programs (hooksPath, aliases)", true)).toBe(
      "Needs your OK even in auto mode: changes git's config, which can make git run programs (hooksPath, aliases).",
    );
    expect(reasonSentence('it would run outside the sandbox', true)).toBe(
      'Needs your OK even in auto mode: it would run outside the sandbox.',
    );
    expect(reasonSentence('an "ask" rule in your permissions', true)).toBe(
      'Needs your OK even in auto mode: an "ask" rule in your permissions.',
    );
    // A reason that ends a sentence of its own gets no second stop.
    expect(reasonSentence('it changed again while you were deciding.', true)).toBe(
      'Needs your OK even in auto mode: it changed again while you were deciding.',
    );
    expect(reasonSentence('is this the right folder?', true)).toBe(
      'Needs your OK even in auto mode: is this the right folder?',
    );
  });

  it('shows the reason under the code block, with no glyph, only when there is one', () => {
    const html = card(approval({ reason: 'it reads a secret file' }));
    expect(html).toContain('<p class="approval-reason">Needs your OK: it reads a secret file.</p>');
    expect(html.indexOf('SECRET-PREVIEW')).toBe(-1);
    expect(html.indexOf('approval-preview')).toBeLessThan(html.indexOf('approval-reason'));
    expect(card(approval())).not.toContain('approval-reason');
  });
});

describe('the approval card’s buttons', () => {
  const NOTE = 'feedback: No, with a note | No, tell Quail what to do instead';

  it('allows once, always, after an edit or not at all, with the project rule and the note under More', () => {
    const actions = approvalActions(
      approval({
        label: 'npm test',
        command: 'npm test',
        rule: 'run_command(npm test*)',
        choices: ['yes', 'always', 'project', 'edit', 'feedback', 'no'],
      }),
    );
    expect(row(actions)).toEqual([
      'yes: Allow once',
      "always: Always allow | Yes, and don't ask again for npm test this session",
      'edit: Edit first | Edit the command first',
      'no: No',
    ]);
    expect(menu(actions)).toEqual([
      'project: Yes, and always allow npm test in this project',
      'feedback: No, tell Quail what to do instead',
    ]);
  });

  it('keeps its order whatever order the frame lists the answers in', () => {
    const actions = approvalActions(
      approval({ rule: 'run_command(rm -rf build)', choices: ['no', 'feedback', 'edit', 'project', 'always', 'yes'] }),
    );
    expect(actions.buttons.map((b) => b.answer)).toEqual(['yes', 'always', 'edit', 'no']);
    expect(actions.more.map((b) => b.answer)).toEqual(['project', 'feedback']);
  });

  it('shows a lone rarer answer as a button of its own, with no menu to open for it', () => {
    const lone = approval({ choices: ['yes', 'edit', 'feedback', 'no'] });
    const html = card(lone);
    expect(html).not.toContain('aria-haspopup');
    expect(html).not.toContain('More answers');
    expect(html).toContain('No, with a note');
    expect(descriptions(html)).toContain('No, tell Quail what to do instead');
    // Two of them keep the menu.
    expect(card(approval({ rule: 'run_command(cat x)', choices: ['yes', 'project', 'feedback', 'no'] }))).toContain(
      'More answers',
    );
    // A grant shown so says what it grants where no tooltip shows, as Always allow does.
    expect(card(approval({ rule: 'run_command(cat x)', choices: ['yes', 'project', 'no'] }))).toContain(
      '<p class="approval-grant" aria-hidden="true">Allow in this project: Yes, and always allow cat x in this project</p>',
    );
  });

  it('leaves out a button, or the More menu, whose answers the frame does not offer', () => {
    const bare = approvalActions(approval({ choices: ['yes', 'no'] }));
    expect(row(bare)).toEqual(['yes: Allow once', 'no: No']);
    expect(menu(bare)).toEqual([]);
    expect(card(approval({ choices: ['yes', 'no'] }))).not.toContain('aria-haspopup');
    const noNote = approvalActions(approval({ choices: ['yes', 'edit', 'no'] }));
    expect(menu(noNote)).toEqual([]);
    expect(approvalActions(approval({ choices: ['no'] })).buttons.map((b) => b.answer)).toEqual(['no']);
    expect(approvalActions(approval({ choices: ['yes'] })).buttons.map((b) => b.answer)).toEqual(['yes']);
    // The project rule alone is a button, with no Always allow beside it.
    const project = approvalActions(approval({ rule: 'run_command(cat x)', choices: ['yes', 'project', 'no'] }));
    expect(row(project)).toEqual([
      'yes: Allow once',
      'project: Allow in this project | Yes, and always allow cat x in this project',
      'no: No',
    ]);
    expect(menu(project)).toEqual([]);
  });

  it('offers no grants for a request with a reason, and words any other tool’s grant from the terminal', () => {
    const command = approvalActions(
      approval({ reason: 'it reads a secret file', choices: ['yes', 'edit', 'feedback', 'no'] }),
    );
    expect(row(command)).toEqual(['yes: Allow once', 'edit: Edit first | Edit the command first', 'no: No', NOTE]);
    expect(menu(command)).toEqual([]);
    const fetch = approvalActions(
      approval({ tool: 'fetch_url', command: undefined, choices: ['yes', 'always', 'feedback', 'no'] }),
    );
    expect(row(fetch)).toEqual([
      'yes: Allow once',
      "always: Always allow | Yes, and don't ask again for URL fetches this session",
      'no: No',
      NOTE,
    ]);
  });

  it('words a sandbox rerun’s grant from the terminal, naming the prefix it remembers', () => {
    const rerun = (choices: string[]) =>
      approvalActions(
        approval({
          label: 'npm install -g x',
          command: undefined,
          reason: 'it would run outside the sandbox',
          ...(choices.includes('always') ? { rerunPrefix: 'npm install' } : {}),
          choices,
        }),
      );
    expect(row(rerun(['yes', 'always', 'feedback', 'no']))).toEqual([
      'yes: Allow once',
      "always: Always allow | Yes, and don't ask again for commands starting npm install this session",
      'no: No',
      NOTE,
    ]);
    // After a taint the sandbox remembers no prefix, so the rerun offers no grant.
    const without = rerun(['yes', 'feedback', 'no']);
    expect(row(without)).toEqual(['yes: Allow once', 'no: No', NOTE]);
    expect(menu(without)).toEqual([]);
  });

  it('approves a plan, with or without auto-approving its edits, or keeps planning', () => {
    const plan = approvalActions(
      approval({ tool: 'exit_plan', command: undefined, choices: ['always', 'yes', 'feedback', 'no'] }),
    );
    // A plan is not a call to allow once or always: its answers are named for what they do, worded as the terminal.
    expect(row(plan)).toEqual([
      'yes: Approve | Yes, but ask before each edit and command',
      'always: Auto-approve edits | Yes, and auto-approve edits',
      'no: No',
      'feedback: Change the plan | No, keep planning — tell Quail what to change',
    ]);
    expect(menu(plan)).toEqual([]);
  });
});

describe('the approval dock', () => {
  const waiting = (n: number) =>
    approval({ id: `t:${n}`, decisionId: `d${n}`, label: `step ${n}`, command: `step ${n}` });
  const user = { id: 't:1', kind: 'user', turnId: 't', text: 'go' } as Block;

  it('docks every approval still waiting, oldest first, and none the engine has answered', () => {
    const blocks = [user, approval({ answer: 'yes' }), waiting(3), waiting(4)];
    expect(dockedApprovals(blocks, new Set()).map((b) => b.id)).toEqual(['t:3', 't:4']);
    expect(dockedApprovals([user, approval({ answer: 'no' })], new Set())).toEqual([]);
  });

  it('keeps one answered from the dock there until its fold is over, and only that one', () => {
    const blocks = [approval({ id: 't:2', decisionId: 'd2', answer: 'yes' }), approval({ answer: 'no' }), waiting(5)];
    expect(dockedApprovals(blocks, new Set(['d2'])).map((b) => b.id)).toEqual(['t:2', 't:5']);
  });
});

describe('attention', () => {
  it('the notification text holds the project name and nothing from the label or preview', () => {
    const block = approval();
    const n = notificationFor({ kind: 'approval', block }, '/srv/projects/quail');
    const text = `${n.title} ${n.body}`;
    expect(text).toContain('quail');
    expect(text).not.toContain('ssh');
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain('run_command');
    for (const kind of ['done', 'error'] as const) {
      const other = notificationFor({ kind }, '/srv/projects/quail');
      expect(`${other.title} ${other.body}`).toContain('quail');
    }
  });

  it('names the app Quail in every notification title', () => {
    const block = approval();
    expect(notificationFor({ kind: 'approval', block }, '/p/site').title).toBe('Quail is waiting for you');
    expect(notificationFor({ kind: 'done' }, '/p/site').title).toBe('Quail has finished');
    expect(notificationFor({ kind: 'error' }, '/p/site').title).toBe('Quail stopped with an error');
    // A page told only that something waits claims neither an approval nor a question.
    expect(notificationFor({ kind: 'approval', block: undefined }, '/p/site').body).toBe(
      'The conversation in site needs your answer.',
    );
    // With no folder to name, the body names the app.
    expect(notificationFor({ kind: 'done' }, '/').body).toBe('The reply in Quail is ready.');
  });

  it('puts the number waiting in the tab title', () => {
    expect(attentionTitle('Quail', 0)).toBe('Quail');
    expect(attentionTitle('Quail', 2)).toBe('(2) Quail');
  });
});

describe('the attention tracker', () => {
  const setup = (hidden: boolean) => {
    const sent: string[] = [];
    const titles: string[] = [];
    let now = 0;
    const tracker = new Attention({
      hidden: () => hidden,
      now: () => now,
      notify: (n) => sent.push(n.body),
      onCounts: (c) => titles.push(attentionTitle('Quail', c.waiting)),
      notifyAfterMs: 20_000,
    });
    const frame = (seq: number, controller: object) =>
      tracker.onFrame({ kind: 'event', sessionId: 's', seq, controller } as EventFrame, '/p/site');
    return { sent, titles, frame, tick: (ms: number) => (now += ms) };
  };

  it('notifies for an approval and counts it in the title only while the tab is hidden', () => {
    const hidden = setup(true);
    hidden.frame(1, { kind: 'approval.requested', decisionId: 'd1', tool: 'x', label: 'y', risk: 'exec', choices: [] });
    expect(hidden.sent).toEqual(['An approval is waiting in site.']);
    expect(hidden.titles.at(-1)).toBe('(1) Quail');
    hidden.frame(2, { kind: 'approval.answered', decisionId: 'd1', answer: 'yes' });
    expect(hidden.titles.at(-1)).toBe('Quail');
    const shown = setup(false);
    shown.frame(1, { kind: 'approval.requested', decisionId: 'd1', tool: 'x', label: 'y', risk: 'exec', choices: [] });
    expect(shown.sent).toEqual([]);
  });

  it('says nothing for a conversation whose owner turned ui.notify off', () => {
    const sent: string[] = [];
    const tracker = new Attention({
      hidden: () => true,
      now: () => 0,
      notify: (n) => sent.push(n.body),
      onCounts: () => {},
      notifyAfterMs: 0,
      wants: (id) => id !== 'quiet',
    });
    const approval = { kind: 'approval.requested', decisionId: 'd', tool: 'x', label: 'y', risk: 'exec', choices: [] };
    tracker.onFrame({ kind: 'event', sessionId: 'quiet', seq: 1, controller: approval } as EventFrame, '/p/a');
    tracker.onFrame({ kind: 'event', sessionId: 'loud', seq: 1, controller: approval } as EventFrame, '/p/b');
    expect(sent).toEqual(['An approval is waiting in b.']);
  });

  it('notifies for a finished reply only when it took longer than notifyAfter, and always for an error', () => {
    const t = setup(true);
    t.frame(1, { kind: 'turn.started', turnId: 'a', input: 'hi' });
    t.tick(3_000);
    t.frame(2, { kind: 'turn.ended', turnId: 'a', outcome: 'done' });
    expect(t.sent).toEqual([]);
    t.frame(3, { kind: 'turn.started', turnId: 'b', input: 'build it' });
    t.tick(25_000);
    t.frame(4, { kind: 'turn.ended', turnId: 'b', outcome: 'done' });
    t.frame(5, { kind: 'turn.started', turnId: 'c', input: 'again' });
    t.frame(6, { kind: 'turn.ended', turnId: 'c', outcome: 'error' });
    expect(t.sent).toEqual(['The reply in site is ready.', 'Open site to see what went wrong.']);
  });
});

describe('the prompt dialog', () => {
  const render = (prompt: object) =>
    renderToStaticMarkup(createElement(PromptDialog, { prompt: prompt as never, onAnswer: () => {} }));

  it("lists a pick prompt's items with their hints, and a way to cancel", () => {
    const html = render({
      kind: 'prompt.requested',
      promptId: 'p1',
      type: 'pick',
      title: 'Switch model',
      items: [
        { label: 'ornith', value: 'ornith', hint: 'current' },
        { label: 'qwen', value: 'qwen' },
      ],
    });
    expect(html).toContain('role="dialog"');
    expect(html).toContain('ornith');
    expect(html).toContain('current');
    expect(html).toMatch(/<button[^>]*>.*?>Cancel<\/span>/);
  });

  it("shows a confirm prompt's body and patch, with its answers as buttons", () => {
    const html = render({
      kind: 'prompt.requested',
      promptId: 'p2',
      type: 'confirm',
      title: 'Rewind and overwrite?',
      body: 'Two files changed since then.',
      patch: '-old\n+new',
      items: [
        { label: 'Overwrite', value: 'yes' },
        { label: 'Keep my files', value: 'no' },
      ],
    });
    expect(html).toContain('Two files changed since then.');
    expect(html).toContain('+new');
    expect(html).toMatch(/<button[^>]*>.*?>Keep my files<\/span>/);
    expect(html).not.toContain('Cancel');
  });
});

describe('a long pick list, such as every OpenRouter model', () => {
  const models = [
    { label: 'local/ornith-35b-gguf', value: 'local/ornith-35b-gguf', hint: 'loaded' },
    {
      label: 'openrouter/anthropic/claude-sonnet-5.5',
      value: 'openrouter/anthropic/claude-sonnet-5.5',
      hint: '1M ctx · tools',
    },
    { label: 'openrouter/qwen/qwen3-coder', value: 'openrouter/qwen/qwen3-coder', hint: '262k ctx · tools' },
    ...Array.from({ length: 300 }, (_, i) => ({
      label: `openrouter/vendor/model-${i}`,
      value: `openrouter/vendor/model-${i}`,
    })),
  ];

  it('filters by every word typed, in the name or its hint, and caps what it shows', () => {
    expect(filterPickItems(models, 'sonnet').map((m) => m.value)).toEqual(['openrouter/anthropic/claude-sonnet-5.5']);
    expect(filterPickItems(models, 'QWEN tools').map((m) => m.value)).toEqual(['openrouter/qwen/qwen3-coder']);
    expect(filterPickItems(models, 'loaded')).toHaveLength(1);
    const cafe = { label: 'Café notes'.normalize('NFD'), value: 'c' };
    expect(filterPickItems([cafe], 'CAFÉ'.normalize('NFC'))).toEqual([cafe]);
    expect(filterPickItems(models, '')).toHaveLength(50);
    expect(filterPickItems(models, 'nothing like this')).toEqual([]);
  });

  it('has a search box when the list is long, and says how many there are', () => {
    const html = renderToStaticMarkup(
      createElement(PromptDialog, {
        prompt: { kind: 'prompt.requested', promptId: 'm', type: 'pick', title: 'Model', items: models } as never,
        onAnswer: () => {},
      }),
    );
    expect(html).toMatch(/<input[^>]*type="search"/);
    expect(html).toContain('303 to choose from');
  });

  it('the model name in the status bar opens the picker', () => {
    const html = renderToStaticMarkup(
      createElement(StatusBar, {
        status: { mode: 'chat', model: 'openrouter/qwen/qwen3-coder', auto: false } as never,
        modelButton: { current: null },
      }),
    );
    expect(html).toMatch(/<button[^>]*aria-label="Model: Qwen 3 Coder"/);
    expect(html).toContain('openrouter/qwen/qwen3-coder · Change the model (/model)');
  });
});
