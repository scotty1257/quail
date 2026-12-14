import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Attention, attentionTitle, notificationFor } from '../src/interaction/attention';
import type { Block } from '../src/interaction/blocks';
import { answerError, approvalButtons, approvalKey } from '../web/src/approval';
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
  choices: ['yes', 'edit', 'always', 'feedback', 'no'],
  command: 'cat ~/.ssh/id_ed25519',
  ...over,
});

const card = (block: Approval) =>
  renderToStaticMarkup(createElement(ApprovalCard, { block, onAnswer: () => {}, autoFocus: false }));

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
  it('offers only the choices in the frame', () => {
    const offered = approvalButtons(approval({ choices: ['yes', 'feedback', 'no'], command: undefined }));
    expect(offered.map((b) => b.answer)).toEqual(['no', 'feedback', 'yes']);
    expect(offered.at(-1)?.label).toBe('Yes');
    const all = approvalButtons(
      approval({ rule: 'cat *', choices: ['yes', 'edit', 'always', 'project', 'feedback', 'no'] }),
    );
    expect(all.map((b) => b.answer)).toEqual(['no', 'feedback', 'edit', 'project', 'always', 'yes']);
    expect(all.find((b) => b.answer === 'project')?.label).toContain('cat *');
    const html = card(approval({ choices: ['yes', 'no'], command: undefined }));
    expect(html.match(/<button/g)).toHaveLength(2);
    expect(html).not.toContain('Edit the command');
  });

  it('enter alone sends nothing; ctrl+enter sends yes; escape sends no', () => {
    const block = approval();
    const key = (k: string, mods: { ctrlKey?: boolean; metaKey?: boolean } = {}) =>
      approvalKey({ key: k, ctrlKey: false, metaKey: false, ...mods }, block);
    expect(key('Enter')).toBeUndefined();
    expect(key('Enter', { ctrlKey: true })).toBe('yes');
    expect(key('Enter', { metaKey: true })).toBe('yes');
    expect(key('Escape')).toBe('no');
    expect(approvalKey({ key: 'Enter', ctrlKey: true, metaKey: false }, approval({ answer: 'no' }))).toBeUndefined();
  });

  it('leaves Escape to a map that has the focus, and to a field with text in it', () => {
    const block = approval();
    /** A stand-in for a DOM element: its tag, its value, and whether it sits inside one matching a selector. */
    const element = (tagName: string, inside: string[] = [], value = '') => ({
      tagName,
      value,
      closest: (selector: string) => (inside.includes(selector) ? {} : null),
    });
    const pressEscape = (target: unknown) =>
      approvalKey({ key: 'Escape', ctrlKey: false, metaKey: false, target }, block);
    // The map's drawing uses Escape to hand the keyboard back; a waiting approval must not take it as a no.
    expect(pressEscape(element('svg', ['[data-keeps-escape]']))).toBeUndefined();
    expect(pressEscape(element('path', ['[data-keeps-escape]']))).toBeUndefined();
    expect(pressEscape(element('TEXTAREA', [], 'stop'))).toBeUndefined();
    // Anywhere else, Escape declines, an empty field and the page itself included.
    expect(pressEscape(element('TEXTAREA'))).toBe('no');
    expect(pressEscape(element('BUTTON'))).toBe('no');
    expect(pressEscape(null)).toBe('no');
    expect(pressEscape(undefined)).toBe('no');
    // Ctrl+Enter still allows from the map.
    const allow = { key: 'Enter', ctrlKey: true, metaKey: false, target: element('svg', ['[data-keeps-escape]']) };
    expect(approvalKey(allow, block)).toBe('yes');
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
    for (const f of frames) state = applyFrame(state, f);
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
        onPickModel: () => {},
      }),
    );
    expect(html).toMatch(/<button[^>]*>.*?>openrouter\/qwen\/qwen3-coder<\/span>/);
    expect(html).toContain('Change the model (/model)');
  });
});
