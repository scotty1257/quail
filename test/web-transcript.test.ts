import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RotateCcw } from 'lucide-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SPINNER, TWINKLE } from '../src/art/motion';
import type { Block } from '../src/interaction/blocks';
import type { RequestStat, TurnStats, TurnStatsState } from '../src/interaction/turnstats';
import { toolRowVerb } from '../web/src/activity';
import { forgetModels, rememberModels } from '../web/src/modelpicker';
import { declinedTurns, statsAnswers, statsView } from '../web/src/turnfoot';
import { type MessageAction, MessageActions } from '../web/src/views/MessageActions';
import { StatusBar } from '../web/src/views/StatusBar';
import {
  clickOffersCopy,
  DETAIL_FITS,
  groupBlocks,
  hasActions,
  LABEL_FITS,
  markAfterClick,
  Transcript,
  toolHasMore,
} from '../web/src/views/Transcript';

const t = 't1';
const FIXTURES: Record<Block['kind'], Block> = {
  user: { id: 'a', kind: 'user', turnId: t, text: 'Fix the parser' },
  assistant: { id: 'b', kind: 'assistant', turnId: t, text: 'Done: **all green**.', streaming: false, toolCalls: [] },
  thinking: { id: 'c', kind: 'thinking', turnId: t, text: 'Weighing two fixes', streaming: true },
  tool: {
    id: 'd',
    kind: 'tool',
    turnId: t,
    callId: 'c1',
    name: 'read_file',
    label: 'src/parser.ts',
    state: 'done',
    ms: 8,
    summary: 'read 3 lines',
  },
  plan: {
    id: 'e',
    kind: 'plan',
    turnId: t,
    steps: [
      { text: 'Write the test', status: 'done' },
      { text: 'Fix it', status: 'in_progress' },
    ],
  },
  notice: { id: 'f', kind: 'notice', turnId: t, text: 'Remembered 2 things about you.', ends: false },
  compaction: { id: 'g', kind: 'compaction', turnId: t, state: 'done', before: 0.867 },
  escalation: { id: 'h', kind: 'escalation', turnId: t, from: 'small', to: 'big', reason: 'two failed edits' },
  approval: {
    id: 'i',
    kind: 'approval',
    turnId: t,
    decisionId: 'd1',
    tool: 'run_command',
    label: 'npm test',
    risk: 'exec',
    choices: ['yes', 'always', 'no'],
  },
};

const render = (blocks: Block[]) =>
  renderToStaticMarkup(createElement(Transcript, { blocks, onAnswer: async () => true }));
const tool = (over: Record<string, unknown>) => ({ ...FIXTURES.tool, ...over }) as Block;
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe('the transcript', () => {
  it.each(Object.entries(FIXTURES))('each block kind renders: %s', (kind, block) => {
    const out = render([block]);
    expect(out).toContain(`data-kind="${kind}"`);
    const words: Record<string, string> = {
      user: 'Fix the parser',
      assistant: '<strong>all green</strong>',
      thinking: 'Weighing two fixes',
      tool: 'src/parser.ts',
      plan: 'Write the test',
      notice: 'Remembered 2 things',
      compaction: '87% full',
      escalation: 'two failed edits',
      approval: 'npm test',
    };
    expect(out).toContain(words[kind]);
  });

  it('groups a run of tool calls into one card, one line per call', () => {
    const second = { ...FIXTURES.tool, id: 'd2', callId: 'c2', label: 'src/lexer.ts' } as Block;
    const groups = groupBlocks([FIXTURES.user, FIXTURES.tool, second, FIXTURES.assistant]);
    expect(groups.map((g) => (Array.isArray(g) ? g.length : g.kind))).toEqual(['user', 2, 'assistant']);
    const out = render([FIXTURES.tool, second]);
    expect(out.match(/class="tools"/g)).toHaveLength(1);
    expect(out.match(/data-kind="tool"/g)).toHaveLength(2);
  });

  it('draws no row for a plan call that worked, since the plan list shows it, and keeps one that failed', () => {
    const planCall = (over: Record<string, unknown>) =>
      tool({ id: 'p', callId: 'cp', name: 'plan', label: '4 steps', summary: '0/4 done', ...over });
    // A screen showed three such rows ("plan 4 steps · 0/4 done · 1 ms"…) over the list that already said it.
    for (const state of ['done', 'running']) {
      const out = render([FIXTURES.user, planCall({ state }), FIXTURES.plan]);
      expect(out, state).not.toContain('data-kind="tool"');
      expect(out, state).not.toContain('class="tools"');
      expect(out, state).toContain('data-kind="plan"');
    }
    // Left out, it does not part the tool calls either side of it.
    const second = { ...FIXTURES.tool, id: 'd2', callId: 'c2', label: 'src/lexer.ts' } as Block;
    const groups = groupBlocks([FIXTURES.tool, planCall({}), second, FIXTURES.plan]);
    expect(groups.map((g) => (Array.isArray(g) ? g.map((b) => b.id) : g.kind))).toEqual([['d', 'd2'], 'plan']);
    // A failure is not in the plan list, so its row stays.
    const failed = render([planCall({ state: 'error', summary: 'step 9 does not exist' }), FIXTURES.plan]);
    expect(failed).toContain('data-kind="tool"');
    expect(failed).toContain('step 9 does not exist');
    // With no plan list in its turn there is nothing it echoes: an MCP server's tool named plan keeps its row.
    expect(render([FIXTURES.user, planCall({ label: 'trip to Skye' })])).toContain('trip to Skye');
  });

  it('draws no activity line for a folded turn whose only calls were plan, so nothing opens to an empty list', () => {
    const reply = { ...FIXTURES.assistant, id: 'r', text: '', toolCalls: ['plan'] } as Block;
    const planCall = tool({ id: 'p', callId: 'cp', name: 'plan', label: '4 steps', summary: '0/4 done' });
    const out = renderToStaticMarkup(
      createElement(Transcript, {
        blocks: [FIXTURES.user, reply, planCall, FIXTURES.plan, FIXTURES.assistant],
        onAnswer: async () => true,
        fold: true,
      }),
    );
    expect(out).not.toContain('activity');
    expect(out).not.toContain('data-kind="tool"');
    expect(out).toContain('data-kind="plan"');
  });

  it('offers the answers an approval allows, and shows the one given', () => {
    expect(render([FIXTURES.approval])).toMatch(/<li[^>]*role="option"[^>]*>.*?Yes.*?<\/li>/);
    const answered = render([{ ...FIXTURES.approval, answer: 'yes' } as Block]);
    expect(answered).not.toContain('role="option"');
    expect(answered).toContain('Allowed');
  });

  it('keeps the approval card a labelled region, since a Card is a plain div', () => {
    expect(render([FIXTURES.approval])).toMatch(/<div[^>]*role="region"[^>]*aria-label="Approve run_command"/);
  });

  it('shows the user text as text, never as markup', () => {
    expect(render([{ ...FIXTURES.user, text: '<script>alert(1)</script>' } as Block])).toContain('&lt;script&gt;');
  });
});

describe('the row under a message', () => {
  const now = new Date(2026, 11, 13, 16, 30).getTime();
  const share = (text: string): MessageAction => ({
    id: 'share',
    render: () => createElement('button', { type: 'button', className: 'share' }, `share:${text}`),
  });
  const withActions = (blocks: Block[]) =>
    renderToStaticMarkup(
      createElement(Transcript, {
        blocks,
        onAnswer: async () => true,
        now,
        locale: 'en-GB',
        actionsFor: (m) => (m.kind === 'assistant' ? [share(m.text)] : []),
      }),
    );
  /** Each message's row, cut out of the markup. */
  const rows = (out: string) =>
    out
      .split('<div class="message-meta')
      .slice(1)
      .map((part) => part.split('</li>')[0]);

  it("gives every message a Copy button, the owner's own included", () => {
    const out = render([FIXTURES.user, FIXTURES.assistant]);
    expect(rows(out)).toHaveLength(2);
    expect(count(out, 'aria-label="Copy message"')).toBe(2);
    expect(out).toMatch(/<div class="message-meta message-meta-user">/);
    expect(out).toMatch(/<div class="message-meta message-meta-assistant">/);
  });

  it('puts Copy first, then the actions the conversation adds, given the message they act on', () => {
    const out = withActions([FIXTURES.user, FIXTURES.assistant, FIXTURES.thinking, FIXTURES.tool]);
    const [user, answer] = rows(out);
    expect(user).not.toContain('share:');
    expect(answer).toContain('share:Done: **all green**.');
    expect(answer.indexOf('aria-label="Copy message"')).toBeGreaterThan(0);
    expect(answer.indexOf('aria-label="Copy message"')).toBeLessThan(answer.indexOf('share:'));
  });

  it('draws a plain action as a small ghost icon button with its name', () => {
    const retry: MessageAction = { id: 'retry', label: 'Try again', icon: RotateCcw, onAct: () => {} };
    const out = renderToStaticMarkup(
      createElement(MessageActions, { side: 'assistant', copy: 'x', actions: [retry], now, locale: 'en-GB' }),
    );
    expect(out).toMatch(/<button[^>]*aria-label="Try again"/);
    expect(count(out, '<button')).toBe(2);
  });

  it('is always in the markup: nothing waits for a hover', () => {
    const css = readFileSync(join(__dirname, '../web/src/app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    // A Delete question open in the row may take the room of its Copy and time on a phone; that waits for no hover.
    const hidden = [...css.matchAll(/([^{}]*message-(?:actions|meta)[^{}]*)\{([^}]*)\}/g)].filter(
      (m) =>
        !m[1].split(',').every((s) => s.includes(':has(.message-confirm)')) &&
        /opacity:\s*0(?:\.0*)?\s*(?:;|$)|visibility:\s*hidden|display:\s*none/.test(m[2]),
    );
    expect(hidden.map((m) => m[1].trim())).toEqual([]);
  });

  it('leaves the row off an answer that is still streaming or has no words', () => {
    expect(rows(render([{ ...FIXTURES.assistant, streaming: true } as Block]))).toEqual([]);
    expect(rows(render([{ ...FIXTURES.assistant, text: ' \n' } as Block]))).toEqual([]);
    expect(hasActions({ streaming: false, text: 'x' })).toBe(true);
  });

  it('draws no row at all for a reply with no words: a step that only called tools', () => {
    const silent = { ...FIXTURES.assistant, id: 'b0', text: '', toolCalls: ['read_file'] } as Block;
    const out = render([FIXTURES.user, silent, FIXTURES.tool, FIXTURES.assistant]);
    expect(count(out, 'data-kind="assistant"')).toBe(1);
    // With no empty row between them, the two tool calls either side of a silent step are one group.
    const two = render([FIXTURES.tool, silent, tool({ id: 'd2', callId: 'c2' })]);
    expect(count(two, 'class="tools"')).toBe(1);
  });

  it('shows when each message was said: the time alone today, the date too before that', () => {
    const today = new Date(2026, 11, 13, 14, 5).getTime();
    const yesterday = new Date(2026, 11, 12, 9, 15).getTime();
    const out = withActions([
      { ...FIXTURES.user, at: yesterday } as Block,
      { ...FIXTURES.assistant, at: today } as Block,
    ]);
    const [user, answer] = rows(out);
    expect(user).toContain(`<time class="message-time" dateTime="${new Date(yesterday).toISOString()}"`);
    expect(user).toContain('>12 Dec, 09:15</time>');
    expect(answer).toContain('>14:05</time>');
  });

  it('shows no time for a message that has none, and makes none up', () => {
    const out = withActions([FIXTURES.user, FIXTURES.assistant]);
    expect(out).not.toContain('<time');
    expect(rows(out)).toHaveLength(2);
  });

  it('names each message so a click on it can light its Copy button', () => {
    const out = render([FIXTURES.user, FIXTURES.assistant, FIXTURES.notice]);
    expect(out).toContain('data-message="a"');
    expect(out).toContain('data-message="b"');
    expect(count(out, 'data-message=')).toBe(2);
    expect(count(out, 'copy-button')).toBe(2);
    expect(out).not.toContain('data-marked');
  });

  it('lights the Copy button of the message that was clicked, and of no other', () => {
    const out = renderToStaticMarkup(
      createElement(Transcript, {
        blocks: [FIXTURES.user, FIXTURES.assistant],
        onAnswer: async () => true,
        marked: 'b',
      }),
    );
    expect(out).toMatch(/<li[^>]*data-message="b"[^>]*data-marked=""/);
    expect(count(out, 'data-marked')).toBe(1);
  });

  it('gives a message with no words (attachments only) no Copy, and no empty row', () => {
    const out = withActions([{ ...FIXTURES.user, text: '  ' } as Block]);
    expect(out).not.toContain('copy-button');
    expect(rows(out)).toEqual([]);
    // With a time to show, the row is the time alone.
    const timed = withActions([{ ...FIXTURES.user, text: '', at: now } as Block]);
    expect(timed).not.toContain('copy-button');
    expect(rows(timed)).toHaveLength(1);
  });

  describe('an aside before a tool call', () => {
    const aside = (id: string, text: string) =>
      ({ ...FIXTURES.assistant, id, text, toolCalls: ['read_file'], at: now }) as Block;
    const TURN: Block[] = [
      FIXTURES.user,
      aside('n1', 'Let me read the parser first.'),
      tool({ id: 'd1', callId: 'c1' }),
      aside('n2', 'Now the tests.'),
      tool({ id: 'd2', callId: 'c2' }),
      { ...FIXTURES.assistant, at: now } as Block,
    ];

    it('gets Copy only: no Share and no time, so each step of a code turn does not grow a full row', () => {
      const [, first, second, answer] = rows(withActions(TURN));
      for (const row of [first, second]) {
        expect(row).toContain('aria-label="Copy message"');
        expect(row).not.toContain('share:');
        expect(row).not.toContain('<time');
      }
      // The answer of the turn keeps everything.
      expect(answer).toContain('share:Done: **all green**.');
      expect(answer).toContain('<time');
    });

    it('keeps everything when it is all the turn said: an answer that came with a tool call', () => {
      const [, only] = rows(withActions(TURN.slice(0, 3)));
      expect(only).toContain('share:Let me read the parser first.');
      expect(only).toContain('<time');
    });

    it('is not taken for an answer while its turn still runs', () => {
      const live = renderToStaticMarkup(
        createElement(Transcript, {
          blocks: TURN.slice(0, 3),
          onAnswer: async () => true,
          live: true,
          now,
          locale: 'en-GB',
          actionsFor: (m) => (m.kind === 'assistant' ? [share(m.text)] : []),
        }),
      );
      const [, only] = rows(live);
      expect(only).toContain('aria-label="Copy message"');
      expect(only).not.toContain('share:');
      expect(only).not.toContain('<time');
    });
  });
});

describe('which message is marked after a click', () => {
  const plain = { message: 'm1', clicks: 1, selecting: false, onControl: false };

  it('is the one clicked', () => {
    expect(markAfterClick(undefined, plain)).toBe('m1');
    expect(markAfterClick('m0', plain)).toBe('m1');
  });

  it('is none after a click anywhere else', () => {
    expect(markAfterClick('m1', { ...plain, message: undefined })).toBeUndefined();
  });

  it('does not change for a click that selects text or lands on a control, so Copy can be pressed', () => {
    expect(markAfterClick('m1', { ...plain, selecting: true })).toBe('m1');
    expect(markAfterClick('m1', { ...plain, message: 'm2', clicks: 2 })).toBe('m1');
    expect(markAfterClick('m1', { ...plain, onControl: true })).toBe('m1');
    expect(markAfterClick(undefined, { ...plain, onControl: true })).toBeUndefined();
  });
});

describe('a click on a message', () => {
  const click = { clicks: 1, selecting: false, onControl: false };

  it('offers Copy', () => {
    expect(clickOffersCopy(click)).toBe(true);
  });

  it('does not when it ends a drag that selected text, so selecting still works', () => {
    expect(clickOffersCopy({ ...click, selecting: true })).toBe(false);
  });

  it('does not on the second click of a double click, which selects a word', () => {
    expect(clickOffersCopy({ ...click, clicks: 2 })).toBe(false);
  });

  it('does not when the click was on a link, a button or another control', () => {
    expect(clickOffersCopy({ ...click, onControl: true })).toBe(false);
  });
});

type LastOutput = { name: string; label: string; text: string };
const renderWith = (blocks: Block[], lastOutput?: LastOutput) =>
  renderToStaticMarkup(createElement(Transcript, { blocks, onAnswer: async () => true, lastOutput }));

describe("a turn's steps folded into one line (chat and ask)", () => {
  const step = (over: Record<string, unknown>) => ({ ...FIXTURES.tool, ...over }) as Block;
  const search = (id: string, label: string, over: Record<string, unknown> = {}) =>
    step({ id, callId: id, name: 'web_search', label, summary: '5 results', ...over });
  const page = (id: string, label: string, over: Record<string, unknown> = {}) =>
    step({ id, callId: id, name: 'fetch_url', label, summary: 'Census · 6,112 chars', ...over });
  const thought = (id: string, streaming = false) => ({ ...FIXTURES.thinking, id, streaming }) as Block;
  const words = (id: string, text: string, toolCalls: string[] = []) =>
    ({ ...FIXTURES.assistant, id, text, toolCalls }) as Block;
  const TURN: Block[] = [
    FIXTURES.user,
    thought('k1'),
    words('w1', '', ['web_search']),
    search('s1', 'quail census 2026'),
    thought('k2'),
    words('w2', 'Let me read the report.', ['web_search', 'web_search', 'fetch_url', 'fetch_url']),
    search('s2', 'bobwhite covey count'),
    search('s3', 'hedgerow scheme funding'),
    page('p1', 'https://example.org/report'),
    page('p2', 'https://example.org/news'),
    thought('k3'),
    words('w3', 'The count found **12% more coveys**.'),
  ];
  const draw = (blocks: Block[], o: { fold?: boolean; live?: boolean } = { fold: true }) =>
    renderToStaticMarkup(createElement(Transcript, { blocks, onAnswer: async () => true, ...o }));
  const rowKinds = (out: string) =>
    [...out.matchAll(/<li[^>]*class="(?:row row-(\w+)|(tools))"/g)].map((m) => m[1] ?? m[2]);

  it('draws the whole turn as the message, one line and the answer', () => {
    const out = draw(TURN);
    expect(count(out, 'data-kind="activity"')).toBe(1);
    expect(out).toContain('<span class="activity-text">Searched the web 3 times, read 2 pages</span>');
    // Only the answer's words are outside the line.
    const [before, after] = out.split('</ol></div></div></div></li>');
    expect(before).toContain('data-kind="activity"');
    expect(after).toContain('<strong>12% more coveys</strong>');
    expect(after).not.toMatch(/data-kind="(tool|thinking)"/);
    expect(out.indexOf('data-kind="user"')).toBeLessThan(out.indexOf('data-kind="activity"'));
  });

  it('is a disclosure like a tool row: closed, a button that says so, and the steps as they were drawn', () => {
    const out = draw(TURN);
    const line = out.slice(out.indexOf('data-kind="activity"'));
    expect(line).toMatch(
      /^[^>]*>\s*<div class="astryx-collapsible[^"]* activity activity-done"><button type="button" aria-expanded="false"/,
    );
    const steps = line.slice(line.indexOf('<ol class="activity-steps">'), line.indexOf('</ol>'));
    // The same rows as code mode draws for these blocks, in the same order.
    const plain = draw(TURN.slice(1, 11), { fold: false });
    expect(rowKinds(steps)).toEqual(rowKinds(plain));
    expect(rowKinds(steps)).toEqual(['thinking', 'tools', 'thinking', 'assistant', 'tools', 'thinking']);
    expect(count(steps, 'data-kind="tool"')).toBe(5);
    expect(steps).toContain('Let me read the report.');
    expect(steps).toContain('quail census 2026');
  });

  it('shows every step, unfolded, when the conversation does not fold (code and work)', () => {
    for (const o of [{}, { fold: false }]) {
      const out = draw(TURN, o);
      expect(out).not.toContain('activity');
      expect(rowKinds(out)).toEqual([
        'user',
        'thinking',
        'tools',
        'thinking',
        'assistant',
        'tools',
        'thinking',
        'assistant',
      ]);
    }
  });

  it('names the step at work while the turn runs, twinkling and shimmering like a live thought', () => {
    const running = [...TURN.slice(0, 3), search('s1', 'quail census 2026', { state: 'running', summary: undefined })];
    const out = draw(running, { fold: true, live: true });
    expect(out).toContain('activity activity-running');
    expect(out).toContain(
      `<span class="activity-title"><span class="twinkle" aria-hidden="true">${TWINKLE[0]}</span><span class="activity-text"><span class="shimmer"><span class="sr-only">Searching the web: quail census 2026</span>`,
    );
    expect(out).toContain('aria-expanded="false"');
    // The same blocks with no turn running are a summary, with the cut-off step said.
    const stopped = draw(running, { fold: true, live: false });
    expect(stopped).toContain('<span class="activity-text">1 step stopped</span>');
    expect(stopped).not.toMatch(/activity-title[^/]*twinkle/);
  });

  it("draws the owner's own acts (declined, stopped) like the rest of the line, and only a failure as an error", () => {
    const failed = page('p9', 'https://council.example.org', { state: 'error', summary: 'HTTP 503' });
    const declined = page('p8', 'https://example.org/private', { state: 'error', summary: 'declined' });
    const out = draw([
      FIXTURES.user,
      search('s9', 'hedgerows'),
      failed,
      declined,
      words('w9', 'Two pages I could not read.'),
    ]);
    expect(out).toContain(
      '<span class="activity-text">Searched the web, <span class="activity-trouble">1 step failed</span>, 1 step declined</span>',
    );
    expect(count(out, 'activity-trouble')).toBe(1);
  });

  it('stands still and says it is waiting while an approval has no answer, then runs again', () => {
    const fetching = page('p1', 'https://example.org/private', { state: 'running', summary: undefined });
    const card = { ...FIXTURES.approval, tool: 'fetch_url', label: 'https://example.org/private' } as Block;
    const asking = draw([FIXTURES.user, fetching, card], { fold: true, live: true });
    expect(asking).toContain('activity activity-waiting');
    expect(asking).toContain(
      '<span class="activity-title"><span class="activity-text">Waiting for your answer</span></span>',
    );
    // The line itself is still; the step inside it (closed) is the one still running.
    expect(asking.slice(0, asking.indexOf('<ol class="activity-steps">'))).not.toMatch(/twinkle|shimmer/);
    const allowed = draw([FIXTURES.user, fetching, { ...card, answer: 'yes' } as Block], { fold: true, live: true });
    expect(allowed).toContain('activity activity-running');
    expect(allowed).toContain('<span class="sr-only">Reading https://example.org/private</span>');
  });

  it('keeps an answer that also called a tool outside the line, with its Copy, while the turn runs and after', () => {
    const plan = 'Here is the plan.\n\n1. Monday: census.\n2. Tuesday: hedgerows.';
    const note = step({ id: 'n1', callId: 'n1', name: 'notes', label: 'add', summary: 'saved' });
    const blocks = [FIXTURES.user, words('w1', plan, ['notes']), note, words('w2', 'Noted.')];
    for (const live of [true, false]) {
      const out = draw(blocks, { fold: true, live });
      expect(rowKinds(out.replace(/<ol class="activity-steps">.*?<\/ol>/, ''))).toEqual([
        'user',
        'assistant',
        'activity',
        'assistant',
      ]);
      expect(out).toContain('<span class="activity-text">Used notes</span>');
      const steps = out.slice(out.indexOf('<ol class="activity-steps">'), out.indexOf('</ol>'));
      expect(steps).not.toContain('Monday: census');
      expect(out).toContain('Monday: census');
    }
  });

  it('shows what quail had said when an interrupted turn has no other words', () => {
    const aside = words('w1', 'Coveys are up 12%. Let me check the rest.', ['web_search']);
    const cut = search('s1', 'quail census', { state: 'error', summary: 'interrupted' });
    const running = draw([FIXTURES.user, aside, { ...cut, state: 'running' } as Block], { fold: true, live: true });
    expect(rowKinds(running.replace(/<ol class="activity-steps">.*?<\/ol>/, ''))).toEqual(['user', 'activity']);
    const stopped = draw([FIXTURES.user, aside, cut], { fold: true, live: false });
    expect(rowKinds(stopped.replace(/<ol class="activity-steps">.*?<\/ol>/, ''))).toEqual([
      'user',
      'assistant',
      'activity',
    ]);
    expect(stopped).toContain('<span class="activity-text">1 step stopped</span>');
  });

  it('says "Thinking…" for a thought, without opening it', () => {
    const out = draw([FIXTURES.user, thought('k1', true)], { fold: true, live: true });
    expect(out).toContain('<span class="sr-only">Thinking…</span>');
    expect(out).toContain('aria-expanded="false"');
  });

  it('opens a turn that only thought straight to the thought, with no second row to open', () => {
    const out = draw([FIXTURES.user, thought('k1'), words('w9', 'A covey is a small flock.')]);
    expect(out).toContain('<span class="activity-text">Thought for a moment</span>');
    expect(count(out, 'aria-expanded')).toBe(1);
    expect(out).toContain('<p class="thinking-text">Weighing two fixes</p>');
    expect(out).not.toContain('activity-steps');
  });

  it('marks a failed step in the summary, in words and in the error colour', () => {
    const failed = page('p9', 'https://council.example.org', { state: 'error', summary: 'HTTP 503' });
    const out = draw([
      FIXTURES.user,
      search('s9', 'council hedgerows'),
      failed,
      words('w9', 'The council page is down.'),
    ]);
    expect(out).toContain(
      '<span class="activity-text">Searched the web, <span class="activity-trouble">1 step failed</span></span>',
    );
    const css = readFileSync(join(import.meta.dirname, '..', 'web', 'src', 'app.css'), 'utf8');
    expect(css).toMatch(/\.activity-trouble\s*\{[^}]*color:\s*var\(--color-text-error\)/);
  });

  it('never folds an approval card: it is a row of its own after the line, with its answers', () => {
    const asking = [
      FIXTURES.user,
      search('s1', 'quail census 2026'),
      page('p1', 'https://example.org/private', { state: 'running', summary: undefined }),
      { ...FIXTURES.approval, tool: 'fetch_url', label: 'https://example.org/private' } as Block,
    ];
    const out = draw(asking, { fold: true, live: true });
    expect(rowKinds(out.replace(/<ol class="activity-steps">.*?<\/ol>/, ''))).toEqual(['user', 'activity', 'approval']);
    const card = out.slice(out.indexOf('data-kind="approval"'));
    expect(card).toContain('Approve fetch_url');
    expect(card).toMatch(/<li[^>]*role="option"[^>]*>.*?Yes.*?<\/li>/);
    expect(out.indexOf('</ol>')).toBeLessThan(out.indexOf('data-kind="approval"'));
  });

  it('leaves a turn with no steps alone', () => {
    const out = draw([FIXTURES.user, FIXTURES.assistant]);
    expect(out).not.toContain('activity');
    expect(rowKinds(out)).toEqual(['user', 'assistant']);
  });

  it("keeps the newest tool's full output reachable inside the line", () => {
    const blocks = [FIXTURES.user, search('s1', 'quail census 2026'), words('w9', 'Here.')];
    const out = renderToStaticMarkup(
      createElement(Transcript, {
        blocks,
        onAnswer: async () => true,
        fold: true,
        lastOutput: { name: 'web_search', label: 'quail census 2026', text: '1. Quail count 2026 report' },
      }),
    );
    expect(out).toContain('1. Quail count 2026 report');
  });
});

describe('a run of tool calls (code and work)', () => {
  const grep = tool({ id: 'g1', callId: 'g1', name: 'grep', label: '"notchCell" in .', summary: 'no matches', ms: 23 });
  const read = tool({ id: 'r1', callId: 'r1', name: 'read_file', label: 'notes.md', summary: '3 lines', ms: 1 });
  const run = (over: Record<string, unknown> = {}) =>
    tool({ id: 'c1', callId: 'c1', name: 'run_command', label: 'npm test', summary: '12 passed', ms: 4200, ...over });
  /** The run's line, from its wrapper to the end of its trigger. */
  const line = (html: string) => html.match(/<div class="tool" data-kind="tool-run">.*?<\/button>/)?.[0] ?? '';

  it('folds three or more into one line that says what they did, closed, opening to their rows', () => {
    const out = render([FIXTURES.user, grep, read, run(), FIXTURES.assistant]);
    expect(count(out, 'data-kind="tool-run"')).toBe(1);
    expect(line(out)).toContain('aria-expanded="false"');
    expect(line(out)).toContain(
      '<span class="tool-cell tool-run-words">Searched once, read 1 file, ran 1 command</span>',
    );
    // Their time together, at the far edge where the rows' times are.
    expect(line(out)).toContain('<span class="tool-cell tool-time">4.2 s</span>');
    const opened = out.slice(out.indexOf('<div class="tool-run-calls">'));
    expect(count(opened, 'data-kind="tool"')).toBe(3);
    expect(count(out, 'data-kind="tool"')).toBe(3);
    expect(badNesting(out)).toEqual([]);
  });

  it('keeps a failed call on its own row with its ✗, after the line, and one that left a failed check with its ▲', () => {
    const failed = run({ state: 'error', summary: 'exit 1: 1 failed, 11 passed' });
    const out = render([FIXTURES.user, grep, read, failed]);
    expect(line(out)).toContain('Searched once, read 1 file</span>');
    const after = out.slice(out.indexOf('<div class="tool tool-error"'));
    expect(after).toContain('<span aria-hidden="true">✗</span>');
    expect(out.indexOf('data-kind="tool-run"')).toBeLessThan(out.indexOf('tool tool-error'));
    // Outside the line: the failed row is not inside what it opens to.
    const opened = out.slice(out.indexOf('<div class="tool-run-calls">'), out.indexOf('<div class="tool tool-error"'));
    expect(count(opened, 'data-kind="tool"')).toBe(2);
    const warned = render([grep, read, run(), tool({ id: 'e1', callId: 'e1', name: 'edit_file', state: 'warning' })]);
    expect(warned.slice(warned.indexOf('tool tool-warning'))).toContain('<span aria-hidden="true">▲</span>');
  });

  it('leaves a run of two as rows', () => {
    const out = render([FIXTURES.user, grep, read, FIXTURES.assistant]);
    expect(out).not.toContain('tool-run');
    expect(count(out, 'data-kind="tool"')).toBe(2);
  });

  it("leaves the newest call's full output reachable inside the line", () => {
    const out = renderWith([grep, read, run()], { name: 'run_command', label: 'npm test', text: 'TEST OUTPUT' });
    expect(out.slice(out.indexOf('<div class="tool-run-calls">'))).toContain('TEST OUTPUT');
  });

  it("folds nothing inside a chat turn's activity line, which has folded the turn already", () => {
    const out = renderToStaticMarkup(
      createElement(Transcript, {
        blocks: [FIXTURES.user, grep, read, run(), FIXTURES.assistant],
        onAnswer: async () => true,
        fold: true,
      }),
    );
    expect(out).toContain('data-kind="activity"');
    expect(out).not.toContain('tool-run');
  });
});

describe('tool rows, plan steps and thinking', () => {
  it('draws a short tool as a plain row with a status dot, an empty chevron slot and its words', () => {
    const out = render([FIXTURES.tool]);
    expect(out).toMatch(/<div class="tool tool-done" data-kind="tool"><div class="tool-row" title="read_file">/);
    expect(out).not.toContain('astryx-collapsible');
    expect(out).toContain('<span class="chevron-slot" aria-hidden="true"></span>');
    expect(out).toMatch(/role="img" aria-label="Done"[^>]*data-variant="success"/);
    const running = render([tool({ state: 'running' })]);
    // Running is the terminal's braille spinner in the muted grey, still named for a screen reader.
    expect(running).toMatch(
      new RegExp(
        `<span class="mark-slot"><span role="progressbar" aria-label="Running" class="flow-spinner"><span aria-hidden="true">${SPINNER[0]}</span></span></span>`,
      ),
    );
    expect(running).not.toContain('astryx-spinner');
  });

  it('marks a failed call and one that left a failed check by shape, as the terminal does: ✗ and ▲', () => {
    // A red square differed from the green one by colour alone; the terminal draws ● ▲ ✗.
    const mark = (glyph: string, word: string) =>
      `<span class="mark-slot"><span aria-hidden="true">${glyph}</span><span class="sr-only">${word}</span></span>`;
    const failed = render([tool({ state: 'error', summary: 'no such file' })]);
    expect(failed).toMatch(/<div class="tool tool-error" data-kind="tool">/);
    expect(failed).toContain(mark('✗', 'Failed'));
    expect(failed).not.toContain('astryx-status-dot');
    // A warning: the edit was made, but a check after it failed.
    const warned = render([tool({ name: 'edit_file', state: 'warning', summary: 'done · 1 error' })]);
    expect(warned).toMatch(/<div class="tool tool-warning" data-kind="tool">/);
    expect(warned).toContain(mark('▲', 'Check failed'));
    expect(warned).toContain('<span class="tool-cell tool-detail">done · 1 error</span>');
    expect(warned).not.toContain('astryx-status-dot');
    // A call that worked keeps its success square, named for a screen reader.
    expect(render([FIXTURES.tool])).toMatch(/role="img" aria-label="Done"[^>]*data-variant="success"/);
  });

  it("leads a row with a plain verb, the tool's name in its tooltip: shimmering while it runs, past tense after", () => {
    const out = render([tool({ state: 'running', ms: undefined, progress: 'reading' })]);
    expect(out).toContain(
      '<span class="tool-cell tool-verb"><span class="shimmer"><span class="sr-only">Reading</span>',
    );
    const letters = out.match(
      /<span class="shimmer"><span class="sr-only">Reading<\/span><span aria-hidden="true">(.*?)<\/span><\/span><\/span>/,
    )?.[1];
    expect(letters?.replace(/<[^>]+>/g, '')).toBe('Reading');
    expect(out).toContain('reading');
    // The tool's own name is the row's tooltip, not its words; a screen reader hears it after the verb.
    expect(out).toContain('<div class="tool-row" title="read_file">');
    expect(out).toContain('<span class="sr-only"> (read_file)</span></span><span class="tool-cell tool-label">');
    for (const state of ['done', 'warning', 'error']) {
      const finished = render([tool({ state })]);
      expect(finished).toContain(
        '<span class="tool-cell tool-verb">Read<span class="sr-only"> (read_file)</span></span><span class="tool-cell tool-label">',
      );
      expect(finished).toContain('title="read_file"');
      expect(finished).not.toMatch(/shimmer|flow-spinner/);
      for (const frame of SPINNER) expect(finished).not.toContain(`>${frame}<`);
    }
    // A row that opens has the name in its tooltip too, and at the head of what it opens to.
    const opens = renderWith([FIXTURES.tool], { name: 'read_file', label: 'src/parser.ts', text: 'BODY' });
    expect(opens).toContain('<span class="tool-row" title="read_file">');
    expect(opens).toContain('<pre class="tool-more">read_file src/parser.ts');
  });

  it('words each tool as chat’s activity line does, and a tool it does not know as using it', () => {
    const verbs = (name: string) => (['running', 'done', 'unrun'] as const).map((phase) => toolRowVerb(name, phase));
    expect(verbs('read_file')).toEqual(['Reading', 'Read', 'Read']);
    expect(verbs('grep')).toEqual(['Searching for', 'Searched for', 'Search for']);
    expect(verbs('run_command')).toEqual(['Running', 'Ran', 'Run']);
    expect(verbs('edit_file')).toEqual(['Editing', 'Edited', 'Edit']);
    expect(verbs('write_file')).toEqual(['Writing', 'Wrote', 'Write']);
    expect(verbs('web_search')).toEqual(['Searching the web for', 'Searched the web for', 'Search the web for']);
    expect(verbs('fetch_url')).toEqual(['Reading', 'Read', 'Read']);
    expect(verbs('github__create_issue')).toEqual([
      'Using github__create_issue',
      'Used github__create_issue',
      'Use github__create_issue',
    ]);
  });

  it('words a call that never ran (declined, or stopped before it ran) by what it would have done', () => {
    const declined = render([tool({ name: 'edit_file', label: 'src/a.ts', state: 'error', summary: 'declined' })]);
    expect(declined).toContain('<span class="tool-cell tool-verb">Edit<span class="sr-only"> (edit_file)</span>');
    expect(declined).toContain('<span class="tool-cell tool-detail">declined</span>');
    expect(declined).not.toContain('Edited');
    const stopped = render([
      tool({ name: 'run_command', label: 'rm -rf build', state: 'error', summary: 'interrupted' }),
    ]);
    expect(stopped).toContain('<span class="tool-cell tool-verb">Run<span class="sr-only">');
    // A call that ran and failed did what its verb says.
    const failed = render([tool({ name: 'run_command', label: 'npm test', state: 'error', summary: 'exit 1' })]);
    expect(failed).toContain('<span class="tool-cell tool-verb">Ran<span class="sr-only">');
  });

  it('leaves the name out of what a screen reader hears when the verb already says it', () => {
    const other = render([tool({ name: 'github__create_issue', label: 'bug' })]);
    expect(other).toContain('<span class="tool-cell tool-verb">Used github__create_issue</span>');
  });

  it('writes a call’s time with a space before its unit, as the stats line and the Done line do', () => {
    const time = (ms: number) => render([tool({ ms })]).match(/<span class="tool-cell tool-time">([^<]*)</)?.[1];
    expect(time(23)).toBe('23 ms');
    expect(time(4200)).toBe('4.2 s');
    expect(time(75_000)).toBe('1 min 15 s');
  });

  it('puts a 200-character label in a cell that truncates, whole in the opened row', () => {
    const label = 'x'.repeat(200);
    const out = render([tool({ label })]);
    expect(out).toContain(`<span class="tool-cell tool-label">${label}</span>`);
    expect(out).toContain(`read_file ${label}`);
  });

  it('opens a row with the last output, a chevron and the full call', () => {
    const output = { name: 'read_file', label: 'src/parser.ts', text: 'PARSER BODY' };
    const out = renderWith([FIXTURES.tool], output);
    expect(out).toMatch(/<div class="tool tool-done" data-kind="tool"><div class="astryx-collapsible/);
    expect(out).toContain('aria-expanded="false"');
    expect(out).not.toContain('chevron-slot');
    expect(out).toContain('<pre class="tool-more">read_file src/parser.ts\nread 3 lines\n\nPARSER BODY</pre>');
  });

  it('decides whether a row has more to show', () => {
    const block = { name: 'read_file', label: 'src/parser.ts' };
    const output = { ...block, text: 'body' };
    expect(toolHasMore(block, 'read 3 lines', undefined)).toBe(false);
    expect(toolHasMore(block, 'read 3 lines', output)).toBe(true);
    expect(toolHasMore(block, 'read 3 lines', { ...output, label: 'other.ts' })).toBe(false);
    expect(toolHasMore({ ...block, label: 'x'.repeat(LABEL_FITS) }, undefined, undefined)).toBe(false);
    expect(toolHasMore({ ...block, label: 'x'.repeat(LABEL_FITS + 1) }, undefined, undefined)).toBe(true);
    expect(toolHasMore(block, 'x'.repeat(DETAIL_FITS), undefined)).toBe(false);
    expect(toolHasMore(block, 'x'.repeat(DETAIL_FITS + 1), undefined)).toBe(true);
    expect(toolHasMore(block, 'a\nb', undefined)).toBe(true);
  });

  it('adds the last output to the last tool row when its name and label match', () => {
    const second = tool({ id: 'd2', callId: 'c2', label: 'src/lexer.ts' });
    const output = { name: 'read_file', label: 'src/lexer.ts', text: 'LEXER BODY' };
    const out = renderWith([FIXTURES.tool, second], output);
    expect(count(out, 'LEXER BODY')).toBe(1);
    expect(out).toContain('read 3 lines\n\nLEXER BODY</pre>');
    expect(count(out, 'astryx-collapsible-trigger')).toBe(1);
    // The same output offered for the first row, or for a different label, is not shown.
    expect(renderWith([FIXTURES.tool, second], { ...output, label: 'src/parser.ts' })).not.toContain('LEXER BODY');
    expect(renderWith([FIXTURES.tool, second], { ...output, name: 'grep' })).not.toContain('LEXER BODY');
    expect(renderWith([FIXTURES.tool], output)).not.toContain('LEXER BODY');
  });

  it("marks plan steps with the terminal's tick, arrow and circle, and the state in words for a screen reader", () => {
    const out = render([
      {
        ...FIXTURES.plan,
        steps: [
          { text: 'a', status: 'done' },
          { text: 'b', status: 'in_progress' },
          { text: 'c', status: 'pending' },
        ],
      } as Block,
    ]);
    // A dot told the states apart by colour alone, and the current one only by a pulse that stops under Reduce Motion.
    expect(out).not.toContain('astryx-status-dot');
    // Each step is on the rows' grid: an empty chevron slot, its mark, then its words.
    const step = (status: string, mark: string, word: string, text: string) =>
      `<li class="mark-line step step-${status}"><span class="chevron-slot" aria-hidden="true"></span>` +
      `<span class="mark-slot" aria-hidden="true">${mark}</span>` +
      `<span class="mark-line-text"><span class="sr-only">${word}: </span>${text}</span></li>`;
    expect(out).toContain(step('done', '✓', 'Done', 'a'));
    expect(out).toContain(step('in_progress', '▸', 'In progress', 'b'));
    expect(out).toContain(step('pending', '○', 'To do', 'c'));
  });

  it('opens a thinking row with the twinkling star and a shimmering "Thinking…" while it streams', () => {
    const live = render([FIXTURES.thinking]);
    expect(live).toContain(
      `<span class="thinking-title"><span class="mark-slot" aria-hidden="true"><span class="twinkle" aria-hidden="true">${TWINKLE[0]}</span></span><span class="shimmer"><span class="sr-only">Thinking…</span><span aria-hidden="true">`,
    );
    expect(count(live, 'Thinking…')).toBe(1);
    expect(live).not.toContain('role="progressbar"');
    expect(live).not.toContain('astryx-spinner');
    expect(live).toContain('aria-expanded="true"');
    expect(live).toContain('Weighing two fixes');
  });

  it('folds a finished thought to how long it took, with no star and no shimmer', () => {
    const title = (ms?: number) => {
      const out = render([{ ...FIXTURES.thinking, streaming: false, ms } as Block]);
      return out.match(
        /<span class="thinking-title"><span class="mark-slot" aria-hidden="true"><\/span>([^<]*)<\/span>/,
      )?.[1];
    };
    expect(title(4200)).toBe('Thought for 4 s');
    expect(title(600)).toBe('Thought for a moment');
    // A thought whose frames carried no times says only that it happened.
    expect(title(undefined)).toBe('Thought');
    const done = render([{ ...FIXTURES.thinking, streaming: false } as Block]);
    // The star's box stays, empty, so "Thought" starts where "Thinking…" did: on the tool rows' words.
    expect(done).toContain(
      '<span class="thinking-title"><span class="mark-slot" aria-hidden="true"></span>Thought</span>',
    );
    expect(done).not.toContain('Thinking…');
    expect(done).not.toMatch(/twinkle|shimmer|role="progressbar"/);
    expect(done).toContain('aria-expanded="false"');
  });

  it('draws the owner as a purple bubble and quail as an assistant message', () => {
    const out = render([FIXTURES.user]);
    expect(out).toContain('data-sender="user"');
    expect(out).toMatch(/class="astryx-chat-message-bubble[^"]*user-bubble"/);
    expect(render([FIXTURES.assistant])).toContain('data-sender="assistant"');
  });

  /** A system line as the transcript draws it: on the rows' grid, its mark in the mark slot. */
  const line = (tone: string, mark: string, text: string) =>
    `<p class="mark-line system-line-${tone}"><span class="chevron-slot" aria-hidden="true"></span>` +
    `<span class="mark-slot" aria-hidden="true">${mark}</span><span class="mark-line-text">${text}</span></p>`;

  it('draws a notice as the terminal does, a warning line with its ▲, not a centred system message', () => {
    // Centred and grey, "the reply hit the token limit, so it wasn't run" looked like "Remembered 2 things".
    const limit = 'The reply hit the 8192-token limit before its tool call was complete, so the call was not run.';
    const out = render([{ ...FIXTURES.notice, text: limit } as Block]);
    expect(out).not.toContain('astryx-chat-system-message');
    expect(out).toContain(line('warn', '▲', limit));
  });

  it("draws a notice about one of quail's routine steps as a quiet line with the terminal's info mark", () => {
    const out = render([{ ...FIXTURES.notice, tone: 'info' } as Block]);
    expect(out).toContain(line('info', '·', 'Remembered 2 things about you.'));
    expect(out).not.toContain('▲');
  });

  it('draws compaction as information and a switch of model as a warning, as the terminal does', () => {
    const out = render([FIXTURES.compaction, FIXTURES.escalation]);
    expect(out).not.toContain('astryx-chat-system-message');
    expect(out).toContain(line('info', '·', 'Summarised the earlier conversation. The context was 87% full.'));
    expect(out).toContain(line('warn', '▲', 'Switched from small to big: two failed edits.'));
  });

  it('says how full the context was before a compaction as a share, as the terminal does', () => {
    const line = (block: object) => render([{ ...FIXTURES.compaction, ...block } as Block]);
    expect(line({ before: 0.867 })).toContain('Summarised the earlier conversation. The context was 87% full.');
    expect(line({ before: 1.04 })).toContain('The context was 104% full.');
    // Never as a count of tokens, which is what a share printed as it comes would look like.
    expect(line({ before: 0.867 })).not.toContain('tokens');
    expect(line({ before: 0.867 })).not.toContain('0.867');
    expect(line({ before: undefined })).toContain('Summarised the earlier conversation.');
    expect(line({ before: undefined })).not.toContain('full');
    expect(line({ state: 'running', before: undefined })).toContain(
      'Making room: summarising the earlier conversation…',
    );
  });

  it('sets no inline style of quail’s own', () => {
    const everything = render([...Object.values(FIXTURES), tool({ state: 'running' })]);
    const styled = everything.match(/<[^>]*\sstyle=[^>]*>/g) ?? [];
    for (const tag of styled) expect(tag, tag).toContain('astryx-');
  });

  it('nests validly: no block inside a paragraph, span or button', () => {
    const output = { name: 'read_file', label: 'src/parser.ts', text: 'PARSER BODY' };
    const withCode = {
      ...FIXTURES.assistant,
      text: 'Here:\n\n```ts\nconst x = 1;\n```\n\n- a\n- b\n\n| h |\n|---|\n| c |',
    } as Block;
    const running = tool({ id: 'r', callId: 'c9', state: 'running', progress: 'x'.repeat(80) });
    const blocks = [...Object.values(FIXTURES), withCode, running, FIXTURES.tool];
    expect(badNesting(renderWith(blocks, output))).toEqual([]);
    expect(badNesting(render([{ ...FIXTURES.approval, preview: 'diff', command: 'npm test' } as Block]))).toEqual([]);
  });
});

describe('the transcript stylesheet', () => {
  it('keeps purple out of the plan and marks the current step by text colour', () => {
    const css = readFileSync(join(__dirname, '../web/src/app.css'), 'utf8');
    const colours = [...css.matchAll(/\.plan \.step\s*\{([^}]*)}/g)].map((m) => m[1]).join('');
    expect(colours).toMatch(/color:\s*var\(--color-text-secondary\)/);
    expect(css.match(/\.plan \.step-in_progress\s*\{[^}]*}/)?.[0]).toMatch(/color:\s*var\(--color-text-primary\)/);
  });

  const css = readFileSync(join(__dirname, '../web/src/app.css'), 'utf8');
  const rule = (selector: string) =>
    css.match(new RegExp(`${selector.replace(/[.>]/g, '\\$&')}\\s*[,{][^}]*}`))?.[0] ?? '';

  it('gives the thinking trigger and the tool row trigger a minimum target size', () => {
    expect(rule('.thinking > .astryx-collapsible-trigger')).toMatch(/min-block-size:\s*var\(--size-element-sm\)/);
    expect(rule('.tool > .astryx-collapsible > .astryx-collapsible-trigger')).toMatch(
      /min-block-size:\s*var\(--size-element-sm\)/,
    );
  });

  it('gives the chevron slot a fixed width from tokens, the same as Astryx’s own chevron', () => {
    const slot = rule('.chevron-slot');
    expect(slot).toMatch(/width:\s*var\(--spacing-\d+\)/);
    expect(slot).toMatch(/flex:\s*none/);
    for (const row of ['.tool .astryx-collapsible-trigger', '.thinking > .astryx-collapsible-trigger']) {
      const chevron = new RegExp(
        `${row.replace(/[.>]/g, '\\$&')} > \\.astryx-icon[^{]*\\{[^}]*width:\\s*var\\(--spacing-\\d+\\)`,
      );
      expect(css, row).toMatch(chevron);
    }
  });

  it('paints a code block on the muted background, which stays visible on the light theme, with a readable label', () => {
    expect(rule('.code-block')).toMatch(/background-color:\s*var\(--color-background-muted\)/);
    expect(rule('.code-head')).toMatch(/font-size:\s*var\(--font-size-sm\)/);
  });

  it("sets a turn's stats small in the secondary colour, and turns their chevron only with motion allowed", () => {
    for (const selector of ['.turn-stats-toggle', '.turn-stats-details']) {
      expect(rule(selector), selector).toMatch(/color:\s*var\(--color-text-secondary\)/);
      expect(rule(selector), selector).toMatch(/font-size:\s*var\(--quail-stats-size\)/);
    }
    const astryx = readFileSync(join(__dirname, '../web/src/astryx.css'), 'utf8');
    expect(astryx).toMatch(/--quail-stats-size:\s*0\.6875rem;/);
    expect(css).toMatch(/\.turn-stats-toggle\[aria-expanded="true"\] \.turn-stats-chevron\s*\{[^}]*rotate:\s*90deg/);
    expect(css).toMatch(
      /prefers-reduced-motion: reduce\)\s*\{\s*\.turn-stats-toggle,\s*\.turn-stats-chevron\s*\{\s*transition:\s*none/,
    );
  });

  it('keeps the chevron on the stats’ line: the reset makes an svg a block', () => {
    const reset = readFileSync(join(__dirname, '../node_modules/@astryxdesign/core/src/reset.css'), 'utf8');
    expect(reset).toMatch(/:where\([^)]*svg[^)]*\)\s*\{\s*display:\s*block/);
    expect(rule('.turn-stats-chevron')).toMatch(/display:\s*inline-block/);
    expect(rule('.turn-stats-toggle')).toMatch(/display:\s*inline-flex/);
  });

  it('puts the stats at the end of the answer’s row, before the time, and hides them until the answer is hovered', () => {
    expect(rule('.message-meta-assistant > .turn-stats-toggle')).toMatch(/margin-inline-start:\s*auto/);
    // Only where the pointer can hover; the answer's focus (Tab to Copy, or to the stats) shows them, and so does open.
    const hover = [...css.matchAll(/@media \(hover: hover\)\s*\{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');
    expect(hover).toMatch(
      /\.row-assistant:not\(:hover, :focus-within\) \.turn-stats-toggle\[aria-expanded="false"\]\s*\{\s*opacity:\s*0;/,
    );
    // Nowhere else are they hidden, so a touch screen always shows them.
    const elsewhere = css.replace(/@media \(hover: hover\)\s*\{[\s\S]*?\n\}/g, '');
    expect(elsewhere).not.toMatch(/turn-stats-toggle[^{]*\{[^}]*(opacity:\s*0|visibility:\s*hidden|display:\s*none)/);
  });

  it('truncates the tool cells with an ellipsis', () => {
    expect(rule('.tool-cell')).toMatch(/text-overflow:\s*ellipsis/);
  });

  it('uses tokens only in the conversation section', () => {
    const section = css.slice(css.indexOf('/* == Conversation == */'), css.indexOf('/* == Composer == */'));
    expect(section).not.toMatch(/#[0-9a-f]{3,8}\b|\d+(px|rem|em|ms)\b|\d+s\b/i);
  });
});

/** Block elements found inside an inline one: the nesting browsers reject. */
function badNesting(markup: string): string[] {
  const inline = new Set(['p', 'span', 'label', 'a', 'button']);
  const block = new Set(['form', 'ol', 'ul', 'div', 'section', 'pre', 'table', 'h2', 'h3', 'textarea', 'article']);
  const stack: string[] = [];
  const bad: string[] = [];
  for (const m of markup.matchAll(/<(\/?)([a-z0-9]+)\b[^>]*?(\/?)>/g)) {
    const [, close, tag, selfClose] = m;
    if (['input', 'br', 'img', 'hr', 'circle', 'path'].includes(tag) || selfClose) continue;
    if (close) {
      stack.length = Math.max(0, stack.lastIndexOf(tag));
      continue;
    }
    const parent = stack.find((t) => inline.has(t));
    if (parent && block.has(tag)) bad.push(`<${tag}> in <${parent}>`);
    stack.push(tag);
  }
  return bad;
}

describe('the status bar', () => {
  it('shows mode, model, auto and plan mode, and leaves the context count to the meter in the corner', () => {
    const out = renderToStaticMarkup(
      createElement(StatusBar, {
        status: {
          mode: 'code',
          model: 'ornith',
          auto: true,
          planMode: true,
          busy: false,
          contextUsed: 12000,
          contextLimit: 32768,
        },
      }),
    );
    for (const text of ['code', 'Ornith', 'auto', 'plan']) expect(out).toContain(text);
    for (const gone of ['37%', '12k', 'tokens', 'context']) expect(out).not.toContain(gone);
  });

  it('wears the mode as a badge the stylesheet tints purple', () => {
    const out = renderToStaticMarkup(
      createElement(StatusBar, { status: { mode: 'ask', model: 'm', auto: false } as never }),
    );
    expect(out).toMatch(/class="[^"]*mode-badge[^"]*"[^>]*>.*?>ask</);
  });

  const withAuto = (o: { auto: boolean; approvalWaiting?: boolean; onToggleAuto?: () => void }) =>
    createElement(StatusBar, {
      status: { mode: 'code', model: 'm', auto: o.auto, planMode: false, busy: true },
      approvalWaiting: o.approvalWaiting,
      onToggleAuto: o.onToggleAuto ?? (() => {}),
    });

  it('shows auto mode as a switch labelled "Auto-approve", on or off as the conversation is', () => {
    for (const auto of [false, true]) {
      const out = renderToStaticMarkup(withAuto({ auto }));
      const id =
        /<label for="([^"]+)" class="[^"]*\bastryx-switch-label\b[^"]*"><span[^>]*>Auto-approve<\/span><\/label>/.exec(
          out,
        )?.[1];
      expect(id, out).toBeTruthy();
      const input = new RegExp(`<input id="${id}" type="checkbox" role="switch"[^>]*>`).exec(out)?.[0] ?? '';
      expect(input).toBeTruthy();
      expect(input.includes('checked=""'), String(auto)).toBe(auto);
      // The bare word is gone: what it does is in the label, and the switch looks pressable.
      expect(out).not.toMatch(/>auto</);
      expect(out).toContain('class="astryx-switch-field auto-switch"');
      expect(out).toContain('Approve edits and commands without asking');
    }
  });

  it('turns auto mode on and off through the page, which asks the engine', () => {
    let toggles = 0;
    type Node = { type: unknown; props: Record<string, unknown> };
    /** The elements a tree holds, the status line's own parts drawn (they hold no state), Astryx's left as they are. */
    const nodes = (node: unknown): Node[] => {
      if (Array.isArray(node)) return node.flatMap(nodes);
      if (!node || typeof node !== 'object' || !('props' in node)) return [];
      const el = node as Node;
      const drawn = typeof el.type === 'function' && ['StatusBar', 'AutoSwitch'].includes(el.type.name);
      return [el, ...nodes(drawn ? (el.type as (p: unknown) => unknown)(el.props) : el.props.children)];
    };
    const toggle = nodes(withAuto({ auto: false, onToggleAuto: () => toggles++ })).find(
      (n) => n.props.label === 'Auto-approve',
    );
    if (!toggle) throw new Error('no Auto-approve switch');
    (toggle.props.onChange as (on: boolean) => void)(true);
    expect(toggles).toBe(1);
  });

  it('keeps the auto switch off while an approval waits, and says why', () => {
    const free = renderToStaticMarkup(withAuto({ auto: false }));
    const waiting = renderToStaticMarkup(withAuto({ auto: false, approvalWaiting: true }));
    expect(free).not.toMatch(/role="switch"[^>]*aria-disabled="true"/);
    expect(waiting).toMatch(/role="switch"[^>]*aria-disabled="true"/);
    expect(waiting).toContain('Answer the waiting approval first');
  });
});

describe('the images sent with a message', () => {
  const withImages = (sentImages: ReadonlyMap<string, string[]>) =>
    renderToStaticMarkup(
      createElement(Transcript, {
        blocks: [FIXTURES.user, FIXTURES.assistant],
        onAnswer: async () => true,
        sentImages,
      }),
    );

  it('draws each one under the message as a button that opens it', () => {
    const out = withImages(new Map([['a', ['iVBORw0KGgo=', '/9j/4AAQSkZJRg==']]]));
    expect(out.match(/<button type="button" class="sent-image"/g)).toHaveLength(2);
    expect(out).toContain('aria-label="Open image 1 of 2"');
    expect(out).toContain('aria-label="Open image 2 of 2"');
    expect(out).toContain('<img src="data:image/png;base64,iVBORw0KGgo=" alt=""/>');
    expect(out).toContain('<img src="data:image/jpeg;base64,/9j/4AAQSkZJRg==" alt=""/>');
    // In the owner's row, after the bubble with their words.
    expect(out.indexOf('sent-image')).toBeGreaterThan(out.indexOf('Fix the parser'));
    expect(out.indexOf('sent-image')).toBeLessThan(out.indexOf('all green'));
  });

  it('names a lone image without a count, and draws nothing for a message sent without one', () => {
    expect(withImages(new Map([['a', ['iVBORw0KGgo=']]]))).toContain('aria-label="Open image"');
    expect(withImages(new Map())).not.toContain('sent-image');
    expect(withImages(new Map([['zz', ['iVBORw0KGgo=']]]))).not.toContain('sent-image');
    expect(render([FIXTURES.user])).not.toContain('sent-image');
  });
});

describe("a finished turn's stats", () => {
  const metrics = (over: Partial<RequestStat> = {}): RequestStat => ({
    backend: 'llama-server',
    promptTokens: 15_000,
    cachedTokens: 13_800,
    cachedEstimated: false,
    evaluatedTokens: 1200,
    prefillMs: 210,
    decodeTokens: 340,
    decodeMs: 3900,
    reasoningTokens: 0,
    loadMs: 0,
    reloaded: false,
    wallMs: 4300,
    ttftMs: 400,
    ...over,
  });
  const finished = (...requests: RequestStat[]): TurnStats => ({
    requests,
    startedAt: 1000,
    endedAt: 6000,
    outcome: 'done',
  });
  const now = new Date(2026, 11, 13, 16, 30).getTime();
  const answer = { ...FIXTURES.assistant, at: now } as Block;
  const user2 = { ...FIXTURES.user, id: 'u2', turnId: 't2', text: 'And the lexer?' } as Block;
  const answer2 = { ...FIXTURES.assistant, id: 'b2', turnId: 't2', text: 'Looking.', streaming: true } as Block;
  const draw = (blocks: Block[], stats: TurnStatsState, o: { fold?: boolean; models?: Record<string, string> } = {}) =>
    renderToStaticMarkup(
      createElement(Transcript, {
        blocks,
        onAnswer: async () => true,
        stats,
        turnModels: o.models,
        fold: o.fold,
        now,
        locale: 'en-GB',
      }),
    );
  const GLANCE = '87 tok/s · ⚡92% cached';
  // With a space before each unit, as the tool rows write a time; the terminal's own line packs them on.
  const LINE = '340 tokens · 87 tok/s · 4.3 s · first token 0.4 s · prefill 0.2 s · ⚡92% cached';
  const text = (html: string) => html.replace(/<[^>]+>/g, '');
  /** The toggle in a row, from its button to its end. */
  const toggle = (html: string) =>
    html.match(/<button type="button" class="turn-stats-toggle".*?<\/button>/)?.[0] ?? '';
  /** The answer's row, cut out of the markup: its words, the row under them and what the stats open to. */
  const answerRow = (html: string, id = 'b') =>
    html.match(new RegExp(`<li[^>]*data-message="${id}".*?</li>`))?.[0] ?? '';

  it('puts the model, the speed and the cache share in the answer’s row, just before its time', () => {
    const stats = { turns: { t1: finished(metrics()) }, current: null };
    const out = draw([FIXTURES.user, FIXTURES.tool, answer], stats, { models: { t1: 'ornith-35b' } });
    const row = answerRow(out);
    expect(text(toggle(row))).toBe(`Turn stats: Ornith 35B · ${GLANCE}`);
    // In the row under the answer: after the actions, before the time.
    const meta = row.slice(row.indexOf('<div class="message-meta message-meta-assistant">'));
    expect(meta.indexOf('message-actions')).toBeLessThan(meta.indexOf('turn-stats-toggle'));
    expect(meta.indexOf('turn-stats-toggle')).toBeLessThan(meta.indexOf('<time'));
    // No line of its own any more.
    expect(out).not.toContain('data-kind="turn-stats"');
  });

  it('leads with the chevron, on the stats’ own line, before the model', () => {
    const out = draw([answer], { turns: { t1: finished(metrics()) }, current: null }, { models: { t1: 'ornith-35b' } });
    expect(toggle(out)).toMatch(
      /^<button[^>]*><svg[^>]*turn-stats-chevron[^>]*>.*?<\/svg><span class="turn-stats-glance"><span class="sr-only">Turn stats: <\/span><span>Ornith 35B<\/span>/,
    );
  });

  it('names the model by its short name, not the id it is routed on, which the details keep', () => {
    const view = statsView(finished(metrics()), 'smoke/Ornith-1.5-35B-A3B');
    expect(view?.glance[0]).toEqual({ kind: 'model', text: 'Ornith 1.5 35B-A3B' });
    expect(view?.line[0]).toEqual({ kind: 'model', text: 'smoke/Ornith-1.5-35B-A3B' });
    const out = draw(
      [answer],
      { turns: { t1: finished(metrics()) }, current: null },
      { models: { t1: 'smoke/Ornith-1.5-35B-A3B' } },
    );
    expect(text(toggle(out))).toBe(`Turn stats: Ornith 1.5 35B-A3B · ${GLANCE}`);
    expect(toggle(out)).not.toContain('smoke/');
    const details = /<p class="turn-stats-line">(.*?)<\/p>/.exec(out)?.[1] ?? '';
    expect(text(details)).toBe(`smoke/Ornith-1.5-35B-A3B · ${LINE}`);
  });

  it('names the model as the model buttons do: by its catalogue name when the page has the catalogue', () => {
    const id = 'openrouter/qwen/qwen3-coder';
    const models = [{ id, name: 'Qwen: Qwen3 Coder 480B A35B' }];
    expect(statsView(finished(metrics()), id)?.glance[0].text).toBe('Qwen 3 Coder');
    expect(statsView(finished(metrics()), id, { models })?.glance[0].text).toBe('Qwen3 Coder 480B A35B');
    rememberModels({
      models: [{ id, name: models[0].name, label: id, lab: 'unknown', location: 'local', cost: 'free' }],
      defaults: { chat: id },
    });
    try {
      const out = draw([answer], { turns: { t1: finished(metrics()) }, current: null }, { models: { t1: id } });
      expect(text(toggle(out))).toBe(`Turn stats: Qwen3 Coder 480B A35B · ${GLANCE}`);
    } finally {
      forgetModels();
    }
  });

  it('leaves the model out when the page does not know it', () => {
    const out = draw([FIXTURES.user, answer], { turns: { t1: finished(metrics()) }, current: null });
    expect(text(toggle(out))).toBe(`Turn stats: ${GLANCE}`);
  });

  it('opens, as a button the keyboard reaches, to the whole turn line and one row per request', () => {
    const stats = { turns: { t1: finished(metrics(), metrics({ ttftMs: 300 })) }, current: null };
    const out = draw([FIXTURES.user, answer], stats);
    const button = toggle(out);
    expect(button).toMatch(
      /^<button type="button" class="turn-stats-toggle" aria-expanded="false" aria-controls="([^"]+)"/,
    );
    const id = button.match(/aria-controls="([^"]+)"/)?.[1];
    const details = out.slice(out.indexOf('<div class="turn-stats-details"'));
    // Closed, the details are in the page but hidden, under the row and named by the button.
    expect(details).toMatch(new RegExp(`^<div class="turn-stats-details" id="${id}" hidden="">`));
    expect(out.indexOf('<div class="turn-stats-details"')).toBeGreaterThan(out.indexOf('<time'));
    expect(text(details)).toContain(
      '680 tokens · 87 tok/s · 8.6 s · first token 0.4 s · prefill 0.4 s · ⚡92% cached · 2 requests',
    );
    const rows = [...details.matchAll(/<li class="turn-stats-request">([^<]*)<\/li>/g)].map((m) => m[1]);
    expect(rows).toEqual([
      '#1  first token 0.40 s · prefill 1,200 tok in 0.21 s (5,714 tok/s) · 340 tok in 3.9 s (87 tok/s)',
      '#2  first token 0.30 s · prefill 1,200 tok in 0.21 s (5,714 tok/s) · 340 tok in 3.9 s (87 tok/s)',
    ]);
    expect(badNesting(out)).toEqual([]);
  });

  it('colours the cache share by how good it is, in the glance and the whole line, after the first turn', () => {
    const later = (m: RequestStat) =>
      draw([FIXTURES.user, answer, user2, { ...answer2, streaming: false } as Block], {
        turns: { t1: finished(metrics()), t2: finished(m) },
        current: null,
      });
    const good = answerRow(later(metrics()), 'b2');
    expect(count(good, '<span class="turn-stats-cache turn-stats-good">⚡92% cached</span>')).toBe(2);
    expect(answerRow(later(metrics({ cachedTokens: 9000 })), 'b2')).toContain('turn-stats-cache turn-stats-fair');
    expect(answerRow(later(metrics({ cachedTokens: 1500 })), 'b2')).toContain('turn-stats-cache turn-stats-poor');
  });

  it("leaves the cache share muted on the conversation's first turn, where there was nothing to reuse", () => {
    const cold = metrics({ cachedTokens: 0 });
    const out = draw([FIXTURES.user, answer, user2, { ...answer2, streaming: false } as Block], {
      turns: { t1: finished(cold), t2: finished(cold) },
      current: null,
    });
    const [first, second] = [answerRow(out), answerRow(out, 'b2')];
    expect(first).toContain('<span>⚡0% cached</span>');
    expect(first).not.toContain('turn-stats-cache');
    // A later turn is coloured by how good its share is.
    expect(second).toContain('<span class="turn-stats-cache turn-stats-poor">⚡0% cached</span>');
    expect(statsView(finished(cold), undefined, { first: true })?.line.find((p) => p.kind === 'cache')?.tone).toBe(
      undefined,
    );
  });

  it('finds the first turn by its first message, past a notice that came before it', () => {
    const cold = metrics({ cachedTokens: 0 });
    const early = { ...FIXTURES.notice, id: 'n0', turnId: 't0' } as Block;
    const out = draw([early, FIXTURES.user, answer], { turns: { t1: finished(cold) }, current: null });
    expect(answerRow(out)).toContain('<span>⚡0% cached</span>');
    expect(answerRow(out)).not.toContain('turn-stats-cache');
  });

  it('gives one finished turn its stats, under its own answer, and none to the turn still running', () => {
    const stats: TurnStatsState = {
      turns: { t1: finished(metrics()), t2: { requests: [metrics()], startedAt: 7000 } },
      current: 't2',
    };
    const out = draw([FIXTURES.user, answer, user2, answer2], stats);
    expect(count(out, 'turn-stats-toggle')).toBe(1);
    expect(out.indexOf('turn-stats-toggle')).toBeLessThan(out.indexOf('And the lexer?'));
  });

  it('gives no stats to a turn that produced no tokens, or one the page has no stats for', () => {
    const silent = { turns: { t1: finished(metrics({ decodeTokens: 0 })) }, current: null };
    expect(draw([FIXTURES.user, answer], silent)).not.toContain('turn-stats');
    expect(draw([FIXTURES.user, answer], { turns: {}, current: null })).not.toContain('turn-stats');
  });

  it("goes in the row of a folded turn's answer, after its activity line", () => {
    const out = draw(
      [FIXTURES.user, FIXTURES.tool, answer],
      { turns: { t1: finished(metrics()) }, current: null },
      {
        fold: true,
      },
    );
    expect(count(out, 'turn-stats-toggle')).toBe(1);
    expect(answerRow(out)).toContain('turn-stats-toggle');
  });

  it("goes under the turn's last answer, not an aside before a tool call", () => {
    const aside = { ...FIXTURES.assistant, id: 'n1', text: 'Let me look.', toolCalls: ['read_file'] } as Block;
    const out = draw([FIXTURES.user, aside, FIXTURES.tool, answer], {
      turns: { t1: finished(metrics()) },
      current: null,
    });
    expect(count(out, 'turn-stats-toggle')).toBe(1);
    expect(answerRow(out)).toContain('turn-stats-toggle');
    expect(answerRow(out, 'n1')).not.toContain('turn-stats');
  });

  it('stays in the answer’s row when a notice of the finished turn arrives after it ends', () => {
    const notice = { ...FIXTURES.notice, id: 'n1', turnId: 't1' } as Block;
    const out = draw([FIXTURES.user, answer, notice], { turns: { t1: finished(metrics()) }, current: null });
    expect(count(out, 'turn-stats-toggle')).toBe(1);
    expect(answerRow(out)).toContain('turn-stats-toggle');
  });

  it('has a line of its own after a turn with no answer to carry it, after its last row that is not a notice', () => {
    const notice = { ...FIXTURES.notice, id: 'n1', turnId: 't1' } as Block;
    const stats = { turns: { t1: finished(metrics()) }, current: null };
    const out = draw([FIXTURES.user, FIXTURES.tool, notice], stats);
    expect(count(out, 'data-kind="turn-stats"')).toBe(1);
    const line = out.indexOf('data-kind="turn-stats"');
    expect(line).toBeGreaterThan(out.indexOf('data-kind="tool"'));
    expect(line).toBeLessThan(out.indexOf('data-kind="notice"'));
    expect(out).toMatch(
      /<li class="row-turn-stats" data-kind="turn-stats"><button type="button" class="turn-stats-toggle"/,
    );
    // A turn of notices alone still has its line, after the last one.
    const lone = draw([notice], stats);
    expect(lone.indexOf('data-kind="turn-stats"')).toBeGreaterThan(lone.indexOf('data-kind="notice"'));
  });

  it('leaves the stats off a turn that ended on a decline with no answer: the card’s "Declined" closes it', () => {
    const stats = { turns: { t1: finished(metrics()) }, current: null };
    for (const answer of ['no', 'feedback']) {
      const declined = { ...FIXTURES.approval, answer } as Block;
      const out = draw([FIXTURES.user, declined], stats);
      expect(out, answer).not.toContain('turn-stats');
      // In chat, where the steps fold, too.
      expect(draw([FIXTURES.user, declined], stats, { fold: true }), answer).not.toContain('turn-stats');
    }
    // A turn that answered after the decline keeps its stats, in its answer's row.
    const after = { ...answer, id: 'b-after' } as Block;
    const answered = draw([FIXTURES.user, { ...FIXTURES.approval, answer: 'no' } as Block, after], stats);
    expect(answerRow(answered, 'b-after')).toContain('turn-stats-toggle');
    // So does one that answered before it, and then asked for a call the owner declined: only a line of their own goes.
    const before = draw([FIXTURES.user, answer, { ...FIXTURES.approval, answer: 'no' } as Block], stats);
    expect(answerRow(before)).toContain('turn-stats-toggle');
    expect(before).not.toContain('data-kind="turn-stats"');
    // An approval that was allowed is no decline: the turn's line stays.
    expect(draw([FIXTURES.user, { ...FIXTURES.approval, answer: 'yes' } as Block], stats)).toContain(
      'data-kind="turn-stats"',
    );
  });

  it('knows the turns that ended on a decline with no answer after it', () => {
    const no = (turnId: string) => ({ ...FIXTURES.approval, turnId, answer: 'no' }) as Block;
    const said = (turnId: string, id: string) => ({ ...answer, id, turnId }) as Block;
    const blocks = [no('t1'), no('t2'), said('t2', 'a2'), said('t3', 'a3'), no('t3')];
    expect([...declinedTurns(blocks)]).toEqual(['t1', 't3']);
    expect(declinedTurns([{ ...FIXTURES.approval, answer: 'expired' } as Block]).size).toBe(0);
  });

  it('gives no stats to an interrupted or failed turn, as the terminal draws none', () => {
    for (const outcome of ['interrupted', 'error'] as const) {
      const stats = { turns: { t1: { ...finished(metrics()), outcome } }, current: null };
      expect(draw([FIXTURES.user, answer], stats)).not.toContain('turn-stats');
    }
  });

  it('finds the answer that carries each turn’s stats: the last with its full row', () => {
    const aside = { ...FIXTURES.assistant, id: 'n1', text: 'Let me look.', toolCalls: ['read_file'] } as Block;
    const streaming = { ...answer2, id: 'b3' } as Block;
    const blocks = [FIXTURES.user, answer, aside, user2, streaming];
    expect([...statsAnswers(blocks, new Set(['n1']))]).toEqual([['t1', 'b']]);
    expect([...statsAnswers(blocks, new Set())]).toEqual([['t1', 'n1']]);
  });

  it('tells the glance from the whole line, and has nothing for a turn with no output', () => {
    const view = statsView(finished(metrics()), 'ornith-35b');
    expect(view?.glance.map((p) => p.text)).toEqual(['Ornith 35B', '87 tok/s', '⚡92% cached']);
    expect(view?.glance.at(-1)?.tone).toBe('good');
    expect(view?.line.map((p) => p.text).join(' · ')).toBe(`ornith-35b · ${LINE}`);
    expect(
      statsView(finished(metrics()))
        ?.line.map((p) => p.text)
        .join(' · '),
    ).toBe(LINE);
    expect(statsView(finished(metrics({ decodeTokens: 0 })))).toBeUndefined();
  });
});
