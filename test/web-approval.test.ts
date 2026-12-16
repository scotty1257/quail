import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { acceptedAnswers } from '../src/interaction/approvals';
import { Attention, attentionTitle, notificationFor } from '../src/interaction/attention';
import type { Block } from '../src/interaction/blocks';
import { answerError, approvalButtons, approvalKey, keysHint, listKey, riskLine } from '../web/src/approval';
import type { EventFrame } from '../web/src/connection';
import { applyFrame, emptyConversation } from '../web/src/store';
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

const card = (block: Approval) =>
  renderToStaticMarkup(createElement(ApprovalCard, { block, onAnswer: async () => true, autoFocus: false }));

describe('the approval card waiting state', () => {
  it('carries its risk class whether it waits or has been answered, with no attribute no rule reads', () => {
    const waiting = card(approval());
    const answered = card(approval({ answer: 'yes' }));
    expect(waiting).toMatch(/class="[^"]*\bapproval risk-exec\b/);
    expect(answered).toMatch(/class="[^"]*\bapproval risk-exec\b/);
    expect(waiting).not.toContain('data-waiting');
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
    const html = card(approval({ choices: ['yes', 'no'], command: undefined }));
    expect(html.match(/role="option"/g)).toHaveLength(2);
    expect(html).not.toContain('Edit the command');
  });

  it('words the standing answers from the command, the command in italic', () => {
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
      parts: ["Yes, and don't ask again for ", 'npm test', ' this session'],
    });
    expect(buttons.find((b) => b.answer === 'project')?.label).toBe('Yes, and always allow npm test in this project');
    const html = card(block).replaceAll('&#x27;', "'");
    expect(html).toContain("Yes, and don't ask again for <i>npm test</i> this session");
    expect(html).toContain('Yes, and always allow <i>npm test</i> in this project');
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

  it('words a sandbox rerun’s answers as the terminal does, in its order', () => {
    // The rerun offers "always" for a command with a reason, which the page can't rebuild: the frame carries no sandbox
    // details. The terminal names the remembered prefix there; the frame doesn't send it, so the label leaves it out.
    const rerun = approvalButtons(
      approval({
        label: 'npm install -g node-gyp',
        command: undefined,
        reason: 'it would run outside the sandbox',
        choices: ['yes', 'always', 'feedback', 'no'],
      }),
    );
    expect(rerun).toEqual([
      { answer: 'yes', label: 'Yes' },
      { answer: 'always', label: "Yes, and don't ask again for commands starting the same way this session" },
      { answer: 'feedback', label: 'No, tell Quail what to do instead' },
      { answer: 'no', label: 'No' },
    ]);
  });

  it('never shows an answer as its bare word', () => {
    const words = ['yes', 'always', 'project', 'edit', 'feedback', 'no'];
    for (const tool of ['run_command', 'read_file', 'exit_plan']) {
      const offered = approvalButtons(approval({ tool, reason: 'it reads a secret', choices: words }));
      expect(
        offered.map((b) => b.answer),
        tool,
      ).toEqual(words);
      for (const b of offered) expect(b.label, `${tool} ${b.answer}`).toMatch(/^(Yes|No|Edit)\b/);
    }
  });

  it('lists the answers numbered, with the bar on the first and the list one stop for Tab', () => {
    const html = card(approval({ rule: 'run_command(cat ~/.ssh/id_ed25519)' }));
    expect(html).toMatch(/<ol class="approval-answers" role="listbox" aria-labelledby="[^"]+"/);
    const options = [...html.matchAll(/<li ([^>]*)>(.*?)<\/li>/g)];
    expect(options.map((o) => o[2].replace(/<[^>]+>/g, '').replaceAll('&#x27;', "'"))).toEqual([
      '1.Yes',
      "2.Yes, and don't ask again for cat ~/.ssh/id_ed25519 this session",
      '3.Edit the command first',
      '4.No, tell Quail what to do instead',
      '5.No',
    ]);
    expect(options.map((o) => o[1].match(/aria-selected="(\w+)"/)?.[1])).toEqual([
      'true',
      'false',
      'false',
      'false',
      'false',
    ]);
    expect(options.map((o) => o[1].match(/tabindex="(-?\d)"/)?.[1])).toEqual(['0', '-1', '-1', '-1', '-1']);
    // Nothing in the card takes the focus as it appears: the owner may be typing in the composer.
    expect(html).not.toMatch(/autofocus/i);
  });

  it('moves the bar with the arrows and answers with Enter or Space, inside the list only', () => {
    expect(listKey('ArrowDown', 0, 3)).toBe(1);
    expect(listKey('ArrowUp', 0, 3)).toBe(0);
    expect(listKey('ArrowDown', 2, 3)).toBe(2);
    expect(listKey('ArrowUp', 2, 3)).toBe(1);
    expect(listKey('Enter', 1, 3)).toBe('answer');
    expect(listKey(' ', 1, 3)).toBe('answer');
    expect(listKey('a', 1, 3)).toBeUndefined();
    expect(listKey('Escape', 1, 3)).toBeUndefined();
    expect(listKey('Tab', 1, 3)).toBeUndefined();
  });

  it('still never allows on plain Enter from the composer', () => {
    const block = approval();
    const key = (k: string, mods: { ctrlKey?: boolean; metaKey?: boolean } = {}) =>
      approvalKey({ key: k, ctrlKey: false, metaKey: false, ...mods }, block);
    expect(key('Enter')).toBeUndefined();
    expect(key('Enter', { ctrlKey: true })).toBe('yes');
    expect(key('Enter', { metaKey: true })).toBe('yes');
    expect(key('Escape')).toBe('no');
    expect(approvalKey({ key: 'Enter', ctrlKey: true, metaKey: false }, approval({ answer: 'no' }))).toBeUndefined();
    // The arrows keep moving through the composer's text and history, and Space types a space.
    expect(key('ArrowDown')).toBeUndefined();
    expect(key('ArrowUp')).toBeUndefined();
    expect(key(' ')).toBeUndefined();
  });

  it('names the keys as the keyboard labels them: ⌘↩ on a Mac, Ctrl+Enter elsewhere', () => {
    expect(keysHint('MacIntel')).toBe('⌘↩ allows once. Esc declines.');
    expect(keysHint('iPad')).toBe('⌘↩ allows once. Esc declines.');
    expect(keysHint('Win32')).toBe('Ctrl+Enter allows once. Esc declines.');
    expect(keysHint('Linux x86_64')).toBe('Ctrl+Enter allows once. Esc declines.');
    expect(keysHint('')).toBe('Ctrl+Enter allows once. Esc declines.');
    // Both keys allow on either, so the hint can't name one that doesn't work.
    const block = approval();
    expect(approvalKey({ key: 'Enter', ctrlKey: false, metaKey: true }, block)).toBe('yes');
    expect(approvalKey({ key: 'Enter', ctrlKey: true, metaKey: false }, block)).toBe('yes');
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

  it('leaves Escape to a map that has the focus, and to a field with text in it', () => {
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
    // What is open over the page closes on Escape first: the model picker, the image viewer, the Share menu.
    expect(pressEscape(element('INPUT', ['[role="dialog"]']))).toBeUndefined();
    expect(pressEscape(element('BUTTON', ['dialog']))).toBeUndefined();
    expect(pressEscape(element('DIV', ['[role="menu"]']))).toBeUndefined();
    expect(pressEscape(element('DIV', ['[aria-modal="true"]']))).toBeUndefined();
    // The card's own answer list is a listbox, not an owner of Escape.
    expect(pressEscape(element('LI', ['[role="listbox"]']))).toBe('no');
    // Anywhere else, Escape declines, an empty field and the page itself included.
    expect(pressEscape(element('TEXTAREA'))).toBe('no');
    expect(pressEscape(element('BUTTON'))).toBe('no');
    expect(pressEscape(null)).toBe('no');
    expect(pressEscape(undefined)).toBe('no');
    // Ctrl+Enter still allows from the map.
    const allow = { key: 'Enter', ctrlKey: true, metaKey: false, target: element('svg', ['[data-keeps-escape]']) };
    expect(approvalKey(allow, block)).toBe('yes');
  });

  it('marks an answered card’s outcome, and draws its edge as answered only once the answer shows', () => {
    const allowed = card(approval({ answer: 'always' }));
    expect(allowed).toMatch(/class="[^"]*\bapproval risk-exec\b[^"]*"[^>]*data-answered=""/);
    expect(allowed).toMatch(
      /<p class="approval-answer"><span aria-hidden="true">✓ <\/span>Allowed for this session<\/p>/,
    );
    for (const answer of ['no', 'feedback', 'expired']) {
      expect(card(approval({ answer })), answer).toContain('<span aria-hidden="true">✗ </span>');
    }
    expect(card(approval({ answer: 'edit' }))).toContain('✓ </span>Allowed after an edit');
    // A card that waits keeps its risk edge.
    expect(card(approval())).not.toContain('data-answered');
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
    expect(html).not.toContain('role="option"');
    expect(html).toContain('Allowed');
    expect(card({ ...block, answer: 'expired' })).toContain('Timed out');
  });

  it('a refused answer to an approval another tab already answered is not an error', () => {
    const blocks = [approval({ answer: 'yes' })];
    expect(answerError(blocks, 'd1', 'That decision was already answered.')).toBeUndefined();
    expect(answerError([approval()], 'd1', 'The connection closed.')).toBe('The connection closed.');
  });

  it('names the conversation’s folder where the call happens there, and leaves the line as it is otherwise', () => {
    expect(riskLine({ tool: 'run_command', risk: 'exec' }, 'projects')).toBe('Runs a command in projects');
    expect(riskLine({ tool: 'edit_file', risk: 'write' }, 'quail')).toBe('Changes files in quail');
    // A write outside the project always carries a reason, so the folder would be wrong there.
    expect(riskLine({ tool: 'write_file', risk: 'write', reason: 'writes outside the project (../x)' }, 'quail')).toBe(
      'Changes files',
    );
    // A write that isn't a file in the project (a reminder in Apple Reminders) happens nowhere in the folder.
    expect(riskLine({ tool: 'reminders', risk: 'write' }, 'quail')).toBe('Changes files');
    // The network may reach anywhere; and with no folder known the line stays as it was.
    expect(riskLine({ tool: 'fetch_url', risk: 'network' }, 'quail')).toBe('Uses the network');
    expect(riskLine({ tool: 'run_command', risk: 'exec' }, undefined)).toBe('Runs a command');
    const html = renderToStaticMarkup(
      createElement(ApprovalCard, {
        block: approval(),
        onAnswer: async () => true,
        autoFocus: false,
        folder: '/Users/someone/projects',
      }),
    );
    expect(html).toContain('Runs a command in projects');
    expect(card(approval())).toContain('Runs a command<');
  });

  it('shows the reason and the rule a grant would add', () => {
    const html = card(approval({ reason: 'reads a secret file' }));
    expect(html).toContain('reads a secret file');
    expect(html).toContain('SECRET-PREVIEW');
    expect(html).toContain('Quail asks because it');
  });

  it('names the app Quail on the decline button, whatever the terminal calls it', () => {
    const labels = (block: Approval) => approvalButtons(block).map((b) => b.label);
    expect(labels(approval())).toContain('No, tell Quail what to do instead');
    expect(labels(approval()).join(' ')).not.toContain('quail');
    // A command or rule shown on a button is never re-cased.
    const project = approvalButtons(
      approval({ command: 'quail web enroll', rule: 'quail web *', choices: ['project', 'no'] }),
    ).find((b) => b.answer === 'project');
    expect(project?.label).toContain('quail web *');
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
    expect(html).toMatch(/<button[^>]*>.*?>Qwen 3 Coder<\/span>/);
    expect(html).toContain('openrouter/qwen/qwen3-coder · Change the model (/model)');
  });
});
