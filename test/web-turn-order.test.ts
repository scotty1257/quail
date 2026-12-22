import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { EventFrame } from '../web/src/connection';
import { transcriptRows, withoutDocked } from '../web/src/rows';
import { applyFrame, type ConversationState, emptyConversation, withPhase } from '../web/src/store';
import { BusyLine, DraftLine } from '../web/src/views/BusyLine';
import { Transcript } from '../web/src/views/Transcript';
import { declaredAtTop } from './css';

/*
 * A coding turn as the engine sends it, frame by frame, and what the page makes of it: each thing in the order it
 * happened, an answered card folded to a line before the step it allowed, and a live line whenever quail works.
 */

type Line = Partial<Pick<EventFrame, 'event' | 'controller'>> & { at?: number };

/** The conversation after the frames, each at its own engine time or a second after the last; the page is caught up. */
function replayed(lines: unknown[], now = 0): ConversationState {
  return (lines as Line[]).reduce<ConversationState>(
    (state, line, i) => applyFrame(state, { sessionId: 's', seq: i + 1, at: i * 1000, ...line } as EventFrame, now),
    withPhase({ ...emptyConversation({ mode: 'code' }), caughtUp: true }, 's'),
  );
}

const say = (turnId: string, input: string) => ({ controller: { kind: 'turn.started', turnId, input } });
const busy = (on: boolean) => ({ controller: { kind: 'status.changed', busy: on } });
const ended = (turnId: string, outcome = 'done') => ({ controller: { kind: 'turn.ended', turnId, outcome } });
const printed = (markdown: string) => ({ controller: { kind: 'command.output', markdown } });
const text = (words: string) => ({ event: { type: 'text', text: words } });
const reply = (content: string, calls: string[] = []) => ({
  event: {
    type: 'assistant',
    message: { role: 'assistant', content, tool_calls: calls.map((name) => ({ function: { name, arguments: {} } })) },
    stats: {},
  },
});
const ask = (tool: string, label: string, over = {}) => ({
  controller: {
    kind: 'approval.requested',
    decisionId: `d:${label}`,
    tool,
    label,
    risk: 'write',
    preview: '',
    choices: ['yes', 'feedback', 'no'],
    ...over,
  },
});
const answer = (label: string, a: unknown) => ({
  controller: { kind: 'approval.answered', decisionId: `d:${label}`, answer: a },
});
const start = (name: string, label: string) => ({
  event: { type: 'tool_start', id: label, name, label, risk: 'exec' },
});
const end = (name: string, label: string, summary: string, isError = false) => ({
  event: { type: 'tool_end', id: label, name, label, result: { output: summary, summary, isError }, ms: 5 },
});
const request = { event: { type: 'request', promptTokens: 9, newTokens: 9 } };
const thinking = (words: string) => ({ event: { type: 'thinking', text: words } });
const notice = (words: string, discard = false) => ({ event: { type: 'notice', text: words, discard } });
const plan = { event: { type: 'plan', steps: [{ text: 'Add parsePriority', status: 'in_progress' }] } };
const draft = (name: string, label?: string) => ({ event: { type: 'tool_draft', name, label } });

const draw = (state: ConversationState) =>
  renderToStaticMarkup(
    createElement(Transcript, {
      blocks: state.transcript.blocks,
      draft: state.draft,
      live: state.status.busy,
      mode: 'code',
      onAnswer: async () => true,
    }),
  );
const rowsOf = (state: ConversationState) =>
  transcriptRows({
    blocks: state.transcript.blocks,
    draft: state.draft,
    live: state.status.busy,
    mode: 'code',
  } as Parameters<typeof transcriptRows>[0]);
const lineOf = (state: ConversationState) => {
  const row = rowsOf(state).find((r) => r.kind === 'activity');
  if (row?.kind !== 'activity') throw new Error('no activity line');
  return row;
};
/** The words in the order given, each found after the one before it. */
function expectInOrder(html: string, words: string[]) {
  const at = words.map((w) => html.indexOf(w));
  expect(
    at.every((n) => n >= 0),
    `${words} in ${html}`,
  ).toBe(true);
  expect(at).toEqual([...at].sort((a, b) => a - b));
}

const EDIT = [
  busy(true),
  say('t1', 'Fix the due date'),
  text('Looking.'),
  reply('Looking.', ['edit_file']),
  ask('edit_file', 'src/store.js'),
];
const EDITED = [
  ...EDIT,
  answer('src/store.js', 'yes'),
  start('edit_file', 'src/store.js'),
  end('edit_file', 'src/store.js', '+4'),
];

describe('a command’s output', () => {
  const first = [busy(true), say('t1', 'First question'), text('First answer'), reply('First answer'), ended('t1')];
  const second = [busy(true), say('t2', 'Second question'), text('Second answer'), reply('Second answer')];

  it('stands where it was printed, with later messages and answers after it', () => {
    const html = draw(replayed([...first, busy(false), printed('The diff'), ...second]));
    expectInOrder(html, ['First answer', 'The diff', 'Second question', 'Second answer']);
  });

  it('stands there in a conversation reopened from its saved messages', () => {
    const reset = { controller: { kind: 'transcript.reset' } };
    const html = draw(
      replayed([reset, ...first, busy(false), printed('The diff'), ...second, ended('t2'), busy(false)]),
    );
    expectInOrder(html, ['First question', 'The diff', 'Second question']);
  });
});

describe('an answered card', () => {
  it('comes before the step it allowed and all that follows, while the turn runs and after', () => {
    const later = [text('Both pass.'), reply('Both pass.')];
    for (const lines of [EDITED, [...EDITED, ...later], [...EDITED, ...later, ended('t1'), busy(false)]]) {
      const state = replayed(lines);
      const steps = lineOf(state).steps.map((s) => s.kind);
      expect(steps.indexOf('approval')).toBeLessThan(steps.indexOf('tools'));
      expect(steps).toContain('approval');
      expectInOrder(draw(state), ['Edit src/store.js', 'Allowed', 'data-tool="edit_file"']);
    }
  });

  it('is one line of what was asked and the answer, which a button opens', () => {
    const html = draw(replayed(EDITED));
    const card = html.slice(html.indexOf('class="answered"'));
    expect(card).toMatch(/<button[^>]*aria-expanded="false"/);
    expect(card).toContain('<span class="sr-only">Approval: </span>');
    expect(card).toContain('<span class="answered-ask" title="Edit src/store.js">Edit src/store.js</span>');
    expect(card).toContain('<span class="answered-answer"> · Allowed</span>');
    expect(html).not.toContain('Allow once');
  });

  it('declined with a note keeps the note in view, on a row of its own that parts the line', () => {
    const state = replayed([
      ...EDIT,
      answer('src/store.js', { feedback: 'Use the helper instead' }),
      // A call declined before it ran only ends: it never started, so it has no row.
      end('edit_file', 'src/store.js', 'declined', true),
      start('read_file', 'src/helper.js'),
    ]);
    const kinds = rowsOf(state).map((r) => r.kind);
    expect(kinds.slice(-3)).toEqual(['activity', 'approval', 'activity']);
    const html = draw(state);
    expect(html).toContain('<p class="answered-note">Use the helper instead</p>');
    expectInOrder(html, ['Use the helper instead', 'Reading src/helper.js…']);
  });

  it('declined, leaves the next call after it when the reply made two of the same tool', () => {
    const state = replayed([
      busy(true),
      say('t1', 'Clean up'),
      reply('', ['run_command', 'run_command']),
      ask('run_command', 'rm -r build'),
      answer('rm -r build', { feedback: 'Keep the build' }),
      end('run_command', 'rm -r build', 'declined', true),
      start('run_command', 'npm test'),
      end('run_command', 'npm test', 'exit 0'),
    ]);
    expectInOrder(draw(state), ['Keep the build', 'data-tool="run_command"']);
  });

  it('of an approved plan stays outside the closed line, a click from the plan while it is carried out', () => {
    const state = replayed([
      busy(true),
      say('t1', 'Add priorities'),
      start('read_file', 'src/store.js'),
      end('read_file', 'src/store.js', '9 lines'),
      ask('exit_plan', 'plan', { preview: '1. Add parsePriority' }),
      answer('plan', 'always'),
      plan,
      end('exit_plan', 'plan', 'approved'),
      start('edit_file', 'src/store.js'),
    ]);
    expect(rowsOf(state).map((r) => r.kind)).toEqual(['user', 'activity', 'approval', 'plan', 'activity']);
    const html = draw(state);
    expectInOrder(html, ['Plan approved, auto mode on', '<li>Add parsePriority</li>', 'Editing src/store.js…']);
  });

  it('stays out of the transcript while the dock still draws it, also among a turn’s steps', () => {
    const state = replayed(EDITED);
    const card = state.transcript.blocks.find((b) => b.kind === 'approval');
    const rows = withoutDocked(rowsOf(state), new Set([card?.id ?? '']));
    const line = rows.find((r) => r.kind === 'activity');
    expect(line?.kind === 'activity' && line.steps.some((s) => s.kind === 'approval')).toBe(false);
  });
});

describe('the live line', () => {
  it('names the file being written once the words before it have stopped', () => {
    const talking = [busy(true), say('t1', 'Add a test'), text('A test first.')];
    // Words arriving say quail works by themselves.
    expect(replayed(talking).phase).not.toHaveProperty('busyLine');
    const line = (state: ConversationState) => ('busyLine' in state.phase ? state.phase.busyLine?.text : undefined);
    expect(line(replayed([...talking, draft('write_file')]))).toBe('Writing a file…');
    expect(line(replayed([...talking, draft('write_file', 'test/due.test.js')]))).toBe('Writing test/due.test.js…');
    expect(line(replayed([...talking, draft('run_command')]))).toBe('Writing a command…');
  });

  it('is the running activity line’s own words when the turn already has one', () => {
    const state = replayed([...EDITED, draft('write_file', 'test/due.test.js')]);
    expect(lineOf(state).title.text).toBe('Writing test/due.test.js…');
    expect(state.phase).not.toHaveProperty('busyLine');
    // Opened, the steps push the line off the screen, so its words stand at their end too, for the eye alone.
    const html = draw(state);
    expect(html).toMatch(/<li class="activity-live" aria-hidden="true">.*Writing test\/due\.test\.js…/);
  });

  it('goes once the call starts, and when the turn is stopped', () => {
    const drafting = [...EDITED, draft('write_file', 'a.js')];
    expect(replayed(drafting).draft).toEqual({ name: 'write_file', label: 'a.js' });
    expect(replayed([...drafting, start('write_file', 'a.js')]).draft).toBeUndefined();
    expect(replayed([...drafting, ended('t1', 'interrupted')]).draft).toBeUndefined();
  });

  it('moves the dots thinking has, and reads its words to a screen reader', () => {
    const html = renderToStaticMarkup(createElement(DraftLine, { text: 'Writing a.js…' }));
    expect(html).toMatch(/^<p class="draft-line" role="status"><span class="thinking-dots" aria-hidden="true">/);
    expect(html).toContain('Writing a.js…');
    // Loading a model and reading the prompt have no call to name: the busy line itself moves then.
    const waiting = replayed([
      busy(true),
      say('t1', 'Hi'),
      { event: { type: 'request', promptTokens: 9, newTokens: 9 } },
    ]);
    expect(waiting.phase).toMatchObject({ kind: 'first-token', busyLine: { held: false } });
    expect(renderToStaticMarkup(createElement(BusyLine, { seed: 1 }))).not.toBe('');
  });
});

/** What moves to say quail works: the running activity lines, and the busy line under the transcript. */
function liveLines(state: ConversationState): string[] {
  const running = rowsOf(state).flatMap((r) => (r.kind === 'activity' && r.phase === 'running' ? [r.title.text] : []));
  const busyLine = 'busyLine' in state.phase ? state.phase.busyLine : undefined;
  return busyLine ? [...running, busyLine.text ?? 'busy'] : running;
}

describe('exactly one live line', () => {
  const DECLINED = [
    ...EDITED,
    request,
    reply('', ['edit_file']),
    ask('edit_file', 'src/cli.js'),
    answer('src/cli.js', { feedback: 'Leave the CLI alone' }),
    end('edit_file', 'src/cli.js', 'declined', true),
  ];

  it.each([
    ['after a declined card', DECLINED, 'busy'],
    ['after a declined card, with a request out', [...DECLINED, request], 'busy'],
    ['after a declined card, writing a call', [...DECLINED, request, draft('write_file', 'a.js')], 'Writing a.js…'],
    ['after a declined card, thinking', [...DECLINED, request, thinking('Hm')], 'Thinking…'],
    ['between steps', [...EDITED, request], 'Thinking…'],
    ['after a notice', [...EDITED, notice('Finish check'), request], 'busy'],
    ['running a tool after a notice', [...EDITED, notice('Finish check'), start('grep', 'due')], 'Searching for due…'],
    ['after a command’s output', [...EDITED, request, printed('The diff')], 'busy'],
  ])('%s', (_when, lines, words) => {
    expect(liveLines(replayed(lines))).toEqual([words]);
  });

  it('is there while a local server starts again after its connection was lost', () => {
    // A turn with steps behind it: its own line is far up the page, and nothing at the end of it moved.
    const lost = [
      ...EDITED,
      request,
      thinking('Next, the CLI'),
      notice('The reply was cut off — trying again', true),
      request,
      notice('Lost the connection to llama-server — restarting it and trying again', true),
    ];
    const state = replayed(lost);
    expect(state.phase).toMatchObject({ kind: 'working', busyLine: { held: false } });
    expect(liveLines(state)).toEqual(['busy']);
    // The server is back and reads the whole prompt again.
    expect(liveLines(replayed([...lost, request]))).toEqual(['busy']);
  });

  it.each([
    ['a subagent’s card was declined', [ask('run_command', 'rm x'), answer('rm x', { feedback: 'No' })]],
    ['a command printed its output', [printed('The diff')]],
    ['a notice came', [notice('Heads up')]],
  ])('is the running step’s own when %s under it', (_what, lines) => {
    const state = replayed([busy(true), say('t1', 'Look around'), start('task', 'find the tests'), ...lines]);
    expect(lineOf(state).phase).toBe('running');
    expect(draw(state)).not.toContain('step stopped');
    expect(liveLines(state)).toHaveLength(1);
  });

  it('says it waits when a subagent asks again after a declined card', () => {
    const state = replayed([
      busy(true),
      say('t1', 'Look around'),
      start('task', 'find the tests'),
      ask('run_command', 'rm x'),
      answer('rm x', { feedback: 'No' }),
      ask('run_command', 'rm y'),
    ]);
    expect(lineOf(state).title.text).toBe('Waiting for your answer');
    expect(liveLines(state)).toEqual([]);
  });

  it('is one thought when a command prints in the middle of it', () => {
    const state = replayed([
      busy(true),
      say('t1', 'Hi'),
      request,
      thinking('First '),
      printed('Diff'),
      thinking('then'),
    ]);
    expect(state.transcript.blocks.filter((b) => b.kind === 'thinking')).toMatchObject([{ text: 'First then' }]);
    expect(liveLines(state)).toEqual(['Thinking…']);
  });
});

describe('a running command', () => {
  const command = `node --test ${'test/a-long-name.test.js '.repeat(12)}`.trim();

  it('is worded as its finished row is, on one line that keeps the whole command as its title', () => {
    const html = draw(replayed([busy(true), say('t1', 'Run them'), start('run_command', command)]));
    expect(html).toContain(`<span class="activity-text" title="Running ${command}…">`);
    expect(html).not.toContain('Using run_command');
    expect(declaredAtTop('.activity-text', 'text-overflow')).toBe('ellipsis');
    // The words' own span has to be able to shrink, or the line runs past the reply's edge instead.
    const css = '.activity > .astryx-collapsible-trigger > :not(.astryx-icon)';
    expect(declaredAtTop(css, 'min-width')).toBe('0');
  });

  it('the owner stopped counts as stopped: neither failed nor in the error colour', () => {
    const run = (summary: string) =>
      replayed([
        busy(true),
        say('t1', 'Run them'),
        start('run_command', 'npm test'),
        end('run_command', 'npm test', summary, true),
        ended('t1', summary.startsWith('interrupted') ? 'interrupted' : 'done'),
        busy(false),
      ]);
    const stopped = run('interrupted · 12 lines');
    expect(lineOf(stopped).title).toEqual({ text: '', unrun: '1 step stopped' });
    const html = draw(stopped);
    expect(html).toContain('stopped · 12 lines');
    expect(html).toContain('tool-stopped');
    expect(html).not.toMatch(/tool-error|failed/);
    // A command that failed by itself is still a failure.
    expect(lineOf(run('exit 1 · 12 lines')).title).toMatchObject({ failed: '1 step failed' });
  });
});

describe('how long a turn took', () => {
  it('is one time, by the engine’s clock, in the hatch and in the turn’s stats', () => {
    // The page draws the last frames late: its own clock says 99 s, the engine's frames 30 s.
    const at = (ms: number, line: object) => ({ ...line, at: ms });
    const lines = [
      at(0, busy(true)),
      at(0, say('t1', 'Go')),
      at(1000, start('run_command', 'npm test')),
      at(2000, end('run_command', 'npm test', 'exit 0')),
      at(29_000, text('Done.')),
      at(29_500, reply('Done.')),
      at(30_000, ended('t1')),
      at(30_000, busy(false)),
    ];
    const state = lines.reduce<ConversationState>(
      (s, line, i) => applyFrame(s, { sessionId: 's', seq: i + 1, ...line } as unknown as EventFrame, i * 14_000),
      withPhase({ ...emptyConversation({ mode: 'code' }), caughtUp: true }, 's'),
    );
    expect(state.phase).toMatchObject({ kind: 'idle', hatch: { seconds: 30 } });
    const stats = Object.values(state.stats.turns)[0];
    expect(JSON.stringify(stats)).toContain('30000');
  });
});
