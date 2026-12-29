import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SPINNER } from '../src/art/motion';
import type { Block } from '../src/interaction/blocks';
import type { RequestStat, TurnStats, TurnStatsState } from '../src/interaction/turnstats';
import { toolRowVerb } from '../web/src/activity';
import { Restart } from '../web/src/icons';
import { forgetModels, rememberModels } from '../web/src/modelpicker';
import { transcriptRows } from '../web/src/rows';
import { declinedTurns, statsAnswers } from '../web/src/turnfoot';
import { type MessageAction, MessageActions } from '../web/src/views/MessageActions';
import { StatusBar } from '../web/src/views/StatusBar';
import { clickOffersCopy, dividerClass, markAfterClick, rowClass, Transcript } from '../web/src/views/Transcript';
import { declaredAtTop } from './css';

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
  output: { id: 'j', kind: 'output', turnId: t, markdown: 'The **help** text' },
};

const render = (blocks: Block[]) =>
  renderToStaticMarkup(createElement(Transcript, { blocks, onAnswer: async () => true }));
const tool = (over: Record<string, unknown>) => ({ ...FIXTURES.tool, ...over }) as Block;
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
/** The three dots of live thinking: hidden from a screen reader, which hears the words beside them once. */
const DOTS = '<span class="thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span>';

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
      output: 'The <strong>help</strong> text',
    };
    expect(out).toContain(words[kind]);
  });

  it('has a tile for each image a reopened message was sent with, and says which are gone', () => {
    const message = { ...FIXTURES.user, images: ['id1', 'id2', 'id1'], imagesGone: 1 } as Block;
    const out = render([message]);
    expect(count(out, '<button type="button" class="sent-image')).toBe(2);
    expect(count(out, 'Image not found')).toBe(1);
    expect(render([FIXTURES.user])).not.toContain('sent-images');
    // The page's own copy of what it sent wins: it is here already.
    const sentImages = new Map([['a', ['iVBORw0KGgo=']]]);
    const own = renderToStaticMarkup(
      createElement(Transcript, { blocks: [message], onAnswer: async () => true, sentImages }),
    );
    expect(own).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(own).not.toContain('Image not found');
  });

  it('draws a group of tool calls as one card, one line per call', () => {
    const second = { ...FIXTURES.tool, id: 'd2', callId: 'c2', label: 'src/lexer.ts' } as Block;
    const out = render([FIXTURES.tool, second]);
    expect(out.match(/class="tools"/g)).toHaveLength(1);
    expect(out.match(/data-kind="tool"/g)).toHaveLength(2);
  });

  it('offers the answers an approval allows, and shows the one given', () => {
    expect(render([FIXTURES.approval])).toMatch(/<button[^>]*>.*?>Allow once<\/span>/);
    const answered = render([{ ...FIXTURES.approval, answer: 'yes' } as Block]);
    expect(answered).not.toContain('Allow once');
    expect(answered).toContain('Allowed');
  });

  it('leaves out the approvals docked on the composer, and draws the rest where their calls were', () => {
    const waiting = { ...FIXTURES.approval, id: 'j', decisionId: 'd2', label: 'npm run lint' } as Block;
    const answered = { ...FIXTURES.approval, answer: 'yes' } as Block;
    const out = renderToStaticMarkup(
      createElement(Transcript, {
        blocks: [FIXTURES.user, answered, FIXTURES.tool, waiting],
        onAnswer: async () => true,
        docked: new Set(['j']),
      }),
    );
    expect(count(out, 'data-kind="approval"')).toBe(1);
    expect(out).toContain('npm test');
    expect(out).not.toContain('npm run lint');
    // Nothing is left in its place: no empty row, and the rows around it are drawn as before.
    expect(out).toContain('src/parser.ts');
    expect(out).not.toMatch(/<li[^>]*>\s*<\/li>/);
  });

  it('keeps the approval card a labelled region: a section with a name', () => {
    expect(render([FIXTURES.approval])).toMatch(/<section[^>]*aria-label="Approve run_command"/);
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
    const retry: MessageAction = { id: 'retry', label: 'Try again', icon: Restart, onAct: () => {} };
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

  it('leaves the row off an answer that is still streaming', () => {
    expect(rows(render([{ ...FIXTURES.assistant, streaming: true } as Block]))).toEqual([]);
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
  });
});

describe("a conversation's exchanges", () => {
  const now = new Date(2026, 11, 18, 16, 30).getTime();
  const at = (h: number, m: number) => new Date(2026, 11, 18, h, m).getTime();
  const draw = (blocks: Block[], tail?: ReactNode) =>
    renderToStaticMarkup(createElement(Transcript, { blocks, onAnswer: async () => true, now, locale: 'en-US', tail }));
  /** The owner's message `n` and quail's turn answering it: a thought, a tool call and the answer. */
  const exchange = (n: number, when?: number): Block[] => [
    { ...FIXTURES.user, id: `u${n}`, turnId: `t${n}`, ...(when === undefined ? {} : { at: when }) } as Block,
    { ...FIXTURES.thinking, id: `c${n}`, turnId: `t${n}`, streaming: false } as Block,
    tool({ id: `d${n}`, callId: `c${n}`, turnId: `t${n}` }),
    { ...FIXTURES.assistant, id: `b${n}`, turnId: `t${n}` } as Block,
  ];
  // Some ICU versions part the time from AM/PM with a narrow no-break space.
  const plain = (text: string) => text.replace(/[\u00a0\u202f]/g, ' ');

  it('marks the message and the turn of an earlier exchange as at rest, and nothing of the newest', () => {
    const out = draw([...exchange(1), ...exchange(2)]);
    const [first, newest] = out.split(/(?=<li [^>]*data-message="u2")/);
    expect(first.match(/<li [^>]*data-rests=""[^>]*>/g)?.map((li) => /data-message|turn-band/.exec(li)?.[0])).toEqual([
      'data-message',
      'turn-band',
    ]);
    expect(newest).not.toContain('data-rests');
  });

  it("sets each of quail's turns in one list item of its own, its thought and steps inside and the owner's outside", () => {
    const out = draw([...exchange(1), ...exchange(2)]);
    const [before, first, second] = out.split(/<li class="turn-band"(?: data-rests="")?><ol class="turn-rows">/);
    expect(count(out, 'class="turn-band"')).toBe(2);
    expect(before).toContain('data-message="u1"');
    for (const kind of ['thinking', 'tool', 'assistant']) expect(first).toContain(`data-kind="${kind}"`);
    expect(first).toContain('data-message="b1"');
    // The owner's next message is outside the first turn, before the second.
    expect(first).toContain('data-message="u2"');
    expect(first.indexOf('data-message="u2"')).toBeGreaterThan(first.lastIndexOf('</ol></li>'));
    expect(second).toContain('data-message="b2"');
    expect(second).not.toContain('data-message="u');
  });

  it('marks an exchange after a gap of more than 15 minutes with its time, which a screen reader hears from the message', () => {
    const out = draw([
      ...exchange(1, at(14, 30)),
      ...exchange(2, at(15, 41)),
      ...exchange(3),
      ...exchange(4, at(15, 50)),
    ]);
    const dividers = [...out.matchAll(/<li class="exchange-divider"[^>]*>(.*?)<\/li>/g)];
    // None before the first exchange, none for a message with no time (none is made up), and none nine minutes on.
    expect(dividers).toHaveLength(1);
    const [divider] = dividers;
    expect(divider[0]).toContain('aria-hidden="true"');
    expect(plain(divider[1])).toMatch(/<time dateTime="[^"]+"[^>]*>3:41 PM<\/time>/);
    expect(out.indexOf(divider[0])).toBeGreaterThan(out.indexOf('data-message="b1"'));
    expect(out.indexOf(divider[0])).toBeLessThan(out.indexOf('data-message="u2"'));
  });

  it('shows a message its own time only where no divider above it does, and keeps it for a screen reader there', () => {
    const out = draw([...exchange(1, at(14, 30)), ...exchange(2, at(15, 41))]);
    /** The message's time element, as its row draws it. */
    const timeOf = (id: string) => {
      const row = out.slice(out.indexOf(`data-message="${id}"`));
      return plain(row.slice(0, row.indexOf('</li>'))).match(/<time class="([^"]+)"[^>]*>([^<]+)<\/time>/);
    };
    // The first exchange has no divider, so its message shows its time.
    expect(timeOf('u1')?.slice(1)).toEqual(['message-time', '2:30 PM']);
    // Under a divider the time is still in the row, out of sight: the divider is hidden from a screen reader.
    expect(timeOf('u2')?.slice(1)).toEqual(['message-time sr-only', '3:41 PM']);
  });

  it("draws what comes before the owner's first message on the page, outside any turn", () => {
    const notice = { ...FIXTURES.notice, id: 'n0', turnId: 't0' } as Block;
    const out = draw([notice, ...exchange(1)]);
    const [opening] = out.split('<li class="turn-band">');
    expect(opening).toContain('data-kind="notice"');
    expect(opening).toContain('data-message="u1"');
    expect(count(out, 'class="turn-band"')).toBe(1);
  });

  it("draws the busy line at the end of the newest turn, and in a turn of its own before quail's first row", () => {
    const busy = createElement('p', { className: 'busy-line' }, 'Rummaging');
    const running = draw([...exchange(1)], busy);
    const turn = running.slice(running.indexOf('<li class="turn-band">'));
    expect(turn).toContain('data-message="b1"');
    expect(turn.endsWith('<li class="turn-tail"><p class="busy-line">Rummaging</p></li></ol></li></ol>')).toBe(true);
    // Just sent: the owner's message has a turn already, holding the busy line alone.
    const sent = draw([...exchange(1), { ...FIXTURES.user, id: 'u2', turnId: 't2' } as Block], busy);
    expect(count(sent, 'class="turn-band"')).toBe(2);
    expect(sent).toMatch(
      /data-message="u2".*<li class="turn-band"><ol class="turn-rows"><li class="turn-tail"><p class="busy-line">/,
    );
    // Only one turn has it.
    expect(count(sent, 'class="busy-line"')).toBe(1);
  });

  it('rises the divider with its message when the message arrived live, and holds it still otherwise', () => {
    const arrived = new Map([['u2', 0]]);
    expect(dividerClass('u2', arrived)).toBe('exchange-divider rise-message');
    expect(dividerClass('u3', arrived)).toBe('exchange-divider');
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
  const draw = (blocks: Block[], o: { live?: boolean } = {}) =>
    renderToStaticMarkup(createElement(Transcript, { blocks, onAnswer: async () => true, mode: 'chat', ...o }));

  it('is a disclosure like a tool row: closed, a button that says so, and the steps as they were drawn', () => {
    const out = draw(TURN);
    const line = out.slice(out.indexOf('data-kind="activity"'));
    expect(line).toMatch(
      /^[^>]*>\s*<div class="astryx-collapsible[^"]* activity activity-done"><button type="button" aria-expanded="false"/,
    );
    const steps = line.slice(line.indexOf('<ol class="activity-steps">'), line.indexOf('</ol>'));
    expect(count(steps, 'data-kind="tool"')).toBe(5);
    expect(steps).toContain('Let me read the report.');
    expect(steps).toContain('quail census 2026');
  });

  it("starts the line's words on the chat edge, with the chevron after them", () => {
    const out = draw([FIXTURES.user, thought('k1'), words('w9', 'A covey is a small flock.')]);
    const line = out.slice(out.indexOf('data-kind="activity"'));
    expect(line).toMatch(/^[^>]*>\s*<div [^>]*><button [^>]*data-chevron-position="end"/);
    // The trigger hugs its words, so the chevron follows them rather than standing at the column's far edge.
    expect(declaredAtTop('.activity > .astryx-collapsible-trigger', 'width')).toBe('fit-content');
    // Opened, the thought reads from the same edge.
    expect(declaredAtTop('.activity .thinking-text', 'padding-inline-start')).toBe('0');
  });

  it('names the step at work while the turn runs, after three pulsing dots, in still words', () => {
    const running = [...TURN.slice(0, 3), search('s1', 'quail census 2026', { state: 'running', summary: undefined })];
    const out = draw(running, { live: true });
    expect(out).toContain('activity activity-running');
    // The words are said once: the dots are hidden from a screen reader, and nothing shimmers a copy of the words.
    expect(out).toContain(
      `<span class="activity-title">${DOTS}<span class="activity-text" title="Searching the web for quail census 2026…">Searching the web for quail census 2026…</span></span>`,
    );
    // Said again only at the end of the opened steps, for the eye alone: opened, the line itself scrolls away.
    expect(count(out, '>Searching the web for quail census 2026…<')).toBe(2);
    expect(count(out, '<li class="activity-live" aria-hidden="true">')).toBe(1);
    expect(out).not.toMatch(/twinkle|shimmer/);
    expect(out).toContain('aria-expanded="false"');
    // The same blocks with no turn running are a summary, with the cut-off step said.
    const stopped = draw(running, { live: false });
    expect(stopped).toContain('<span class="activity-text">1 step stopped</span>');
    expect(stopped).not.toContain('thinking-dots');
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
    const asking = draw([FIXTURES.user, fetching, card], { live: true });
    expect(asking).toContain('activity activity-waiting');
    expect(asking).toContain(
      '<span class="activity-title"><span class="activity-text">Waiting for your answer</span></span>',
    );
    // The line itself is still; the step inside it (closed) is the one still running.
    expect(asking.slice(0, asking.indexOf('<ol class="activity-steps">'))).not.toContain('thinking-dots');
    const allowed = draw([FIXTURES.user, fetching, { ...card, answer: 'yes' } as Block], { live: true });
    expect(allowed).toContain('activity activity-running');
    expect(allowed).toContain(
      `${DOTS}<span class="activity-text" title="Reading https://example.org/private…">Reading`,
    );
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
  });
});

describe('a run of tool calls (code and work)', () => {
  const grep = tool({ id: 'g1', callId: 'g1', name: 'grep', label: '"notchCell" in .', summary: 'no matches', ms: 23 });
  const read = tool({ id: 'r1', callId: 'r1', name: 'read_file', label: 'notes.md', summary: '3 lines', ms: 1 });
  const run = (over: Record<string, unknown> = {}) =>
    tool({ id: 'c1', callId: 'c1', name: 'run_command', label: 'npm test', summary: '12 passed', ms: 4200, ...over });
  /** The run's line, from its wrapper to the end of its trigger. */
  const line = (html: string) => html.match(/<div class="tool" data-kind="tool-run"[^>]*>.*?<\/button>/)?.[0] ?? '';

  it('folds three or more into one line that says what they did, closed, opening to their rows', () => {
    const out = render([FIXTURES.user, grep, read, run(), FIXTURES.assistant]);
    expect(count(out, 'data-kind="tool-run"')).toBe(1);
    expect(line(out)).toContain('aria-expanded="false"');
    expect(line(out)).toContain(
      '<span class="tool-cell tool-run-words">Searched once, read 1 file, ran 1 command</span>',
    );
    // Their time together, at the far edge where the rows' times are.
    expect(line(out)).toContain('<span class="tool-cell tool-time">4.2 s</span>');
    // Its chevron follows the time, so its words start where a tool row's do.
    expect(line(out)).toContain('data-chevron-position="end"');
    const opened = out.slice(out.indexOf('<div class="tool-run-calls">'));
    expect(count(opened, 'data-kind="tool"')).toBe(3);
    expect(count(out, 'data-kind="tool"')).toBe(3);
    expect(badNesting(out)).toEqual([]);
  });

  it("lets the line's words shrink on a phone, though its chevron, not its words, is the trigger's last child", () => {
    const trigger = line(render([FIXTURES.user, grep, read, run(), FIXTURES.assistant]));
    // The trigger ends in the chevron's icon, after the span that holds the row's words.
    expect(trigger).toMatch(
      /<\/span><span aria-hidden="true" class="astryx-icon[^"]*"[^>]*><svg[^>]*>.*<\/svg><\/span><\/button>$/,
    );
    // So `> :last-child` held the chevron to its width and let the words run past the turn's edge.
    expect(declaredAtTop('.tool .astryx-collapsible-trigger > :not(.astryx-icon)', 'min-width')).toBe('0');
  });

  it("gives the line's ring its calls' kind when all of them are one kind, and the neutral dot when they are mixed", () => {
    const reads = ['a.ts', 'b.ts', 'c.ts'].map((label, n) =>
      tool({ id: `r${n}`, callId: `r${n}`, name: 'read_file', label, summary: '3 lines' }),
    );
    const one = line(render([FIXTURES.user, ...reads, FIXTURES.assistant]));
    expect(one).toContain('data-tool-kind="read"');
    expect(one).toContain('<span class="tool-ring"><svg');
    expect(one).toContain('iconoir-page');
    const mixed = line(render([FIXTURES.user, grep, read, run(), FIXTURES.assistant]));
    expect(mixed).toContain('data-tool-kind="other"');
    expect(mixed).toContain('<span class="tool-ring"><span class="tool-dot"></span></span>');
  });

  it('keeps a failed call on its own row with its ✗, after the line, and one that left a failed check with its ▲', () => {
    const failed = run({ state: 'error', summary: 'exit 1: 1 failed, 11 passed' });
    const out = render([FIXTURES.user, grep, read, failed]);
    expect(line(out)).toContain('Searched once, read 1 file</span>');
    const after = out.slice(out.indexOf('<div class="tool tool-error"'));
    expect(after).toContain('<span class="tool-ring" aria-hidden="true">✗</span>');
    expect(out.indexOf('data-kind="tool-run"')).toBeLessThan(out.indexOf('tool tool-error'));
    // Outside the line: the failed row is not inside what it opens to.
    const opened = out.slice(out.indexOf('<div class="tool-run-calls">'), out.indexOf('<div class="tool tool-error"'));
    expect(count(opened, 'data-kind="tool"')).toBe(2);
    const warned = render([grep, read, run(), tool({ id: 'e1', callId: 'e1', name: 'edit_file', state: 'warning' })]);
    expect(warned.slice(warned.indexOf('tool tool-warning'))).toContain(
      '<span class="tool-ring" aria-hidden="true">▲</span>',
    );
  });

  it('folds the asides between the calls into the line, drawn as asides with no row of buttons when opened', () => {
    const aside = (id: string, text: string) =>
      ({ ...FIXTURES.assistant, id, text, toolCalls: ['read_file', 'read_file'] }) as Block;
    const out = render([
      FIXTURES.user,
      aside('n1', 'Let me read the parser first.'),
      grep,
      read,
      aside('n2', 'Now the tests.'),
      run(),
      FIXTURES.assistant,
    ]);
    expect(count(out, 'data-kind="tool-run"')).toBe(1);
    const from = out.indexOf('<div class="tool-run-calls">');
    const opened = out.slice(from, out.indexOf('</li>', from));
    expect(opened).toContain('Let me read the parser first.');
    expect(opened.indexOf('Let me read the parser first.')).toBeLessThan(opened.indexOf('notes.md'));
    expect(opened.indexOf('notes.md')).toBeLessThan(opened.indexOf('Now the tests.'));
    expect(opened).not.toContain('copy-button');
    // Only the owner's message and the answer have their rows: the asides are drawn once, inside the line.
    expect(count(out, 'copy-button')).toBe(2);
    expect(count(out, 'Now the tests.')).toBe(1);
    expect(badNesting(out)).toEqual([]);
  });
});

describe('tool rows, plan steps and thinking', () => {
  /** A row's mark: the ring with what it holds, then the step's state in words for a screen reader. */
  const mark = (inside: string, word: string) =>
    `<span class="mark-slot"><span class="tool-ring" aria-hidden="true">${inside}</span><span class="sr-only">${word}</span></span>`;
  /** What a row's ring holds. */
  const ringOf = (out: string) =>
    out.match(
      /<span class="tool-ring" aria-hidden="true">(.*?)<\/span>(?=<span class="sr-only">|<\/span><span class="tool-call")/,
    )?.[1];

  it('draws a short tool as a plain row: its ring on the chat edge, its words, an empty chevron slot at the end', () => {
    const out = render([FIXTURES.tool]);
    // The mark leads, so the row starts where the messages do; the slot at the end lines its time up with a row that opens.
    expect(out).toMatch(
      /<div class="tool tool-done" data-kind="tool" data-tool="read_file" data-tool-kind="read"><div class="tool-row" title="read_file"><span class="mark-slot"><span class="tool-ring"/,
    );
    expect(out).not.toContain('astryx-collapsible');
    expect(out).toMatch(/<span class="chevron-slot" aria-hidden="true"><\/span><\/div><\/div>/);
    expect(out).toMatch(
      /<span class="sr-only">Done<\/span><\/span><span class="tool-call"><span class="tool-cell tool-verb">/,
    );
    // The coloured squares are gone: the ring and its icon are the mark.
    expect(out).not.toContain('astryx-status-dot');
  });

  it('groups a step into its call and its result, so a phone can put the result under the call whole', () => {
    // The verb and the label are the call; what it reported and its time are the result, which wraps as one piece.
    const failed = render([
      tool({ name: 'run_command', label: 'npx vitest run', state: 'error', summary: '2 of 20 failed', ms: 14_000 }),
    ]);
    expect(failed).toContain(
      '<span class="tool-call"><span class="tool-cell tool-verb">Ran<span class="sr-only"> (run_command)</span></span>' +
        '<span class="tool-cell tool-label">npx vitest run</span></span>' +
        '<span class="tool-result"><span class="tool-cell tool-detail">2 of 20 failed</span>' +
        '<span class="tool-cell tool-time">14.0 s</span></span>',
    );
    // A running step has no time yet: its progress is the result alone.
    const running = render([
      tool({
        name: 'run_command',
        label: 'npm run check',
        state: 'running',
        ms: undefined,
        progress: 'vitest 212 of 412',
      }),
    ]);
    expect(running).toContain(
      '<span class="tool-result"><span class="tool-cell tool-detail">vitest 212 of 412</span></span>',
    );
  });

  it('leaves the detail cell empty when a step reported nothing, which keeps its time on the call’s line on a phone', () => {
    // app.css keeps such a row from wrapping with `:has(> .tool-result > .tool-detail:empty)`: no text, not a space.
    for (const summary of ['', undefined]) {
      expect(render([tool({ label: 'src/parser.ts', summary, ms: 300 })]), String(summary)).toContain(
        '<span class="tool-result"><span class="tool-cell tool-detail"></span>' +
          '<span class="tool-cell tool-time">300 ms</span></span>',
      );
    }
  });

  it("holds an icon of the step's kind in its ring: a file, a magnifier, a terminal, a pencil, or a plain dot", () => {
    const icon = (name: string) => ringOf(render([tool({ name })]));
    for (const name of ['read_file', 'list_dir', 'fetch_url'])
      expect(icon(name), name).toMatch(/class="iconoir-page tool-icon"/);
    for (const name of ['grep', 'web_search']) expect(icon(name), name).toMatch(/class="iconoir-search tool-icon"/);
    expect(icon('run_command')).toMatch(/class="iconoir-terminal tool-icon"/);
    for (const name of ['edit_file', 'write_file']) {
      expect(icon(name), name).toMatch(/class="iconoir-edit-pencil tool-icon"/);
    }
    // Any other tool, quail's own or an MCP server's, has a neutral dot.
    expect(icon('memory')).toBe('<span class="tool-dot"></span>');
    expect(icon('github__create_issue')).toBe('<span class="tool-dot"></span>');
    // The kind is on the row, where the stylesheet gives its ring and icon the kind's colour.
    expect(render([tool({ name: 'grep' })])).toContain('data-tool="grep" data-tool-kind="search"');
  });

  it('fills the ring while a step runs, by its row, with nothing that spins or shimmers', () => {
    const running = render([tool({ state: 'running', ms: undefined, progress: 'reading' })]);
    expect(running).toContain('<div class="tool tool-running" data-kind="tool" data-tool="read_file"');
    expect(ringOf(running)).toMatch(/class="iconoir-page tool-icon"/);
    // Its verb says it is under way ("Reading"): a state word before it said so twice ("Running Reading").
    expect(running).toMatch(
      /<\/svg><\/span><\/span><span class="tool-call"><span class="tool-cell tool-verb">Reading</,
    );
    expect(running).not.toMatch(/flow-spinner|shimmer|astryx-spinner|role="progressbar"/);
  });

  it('says a running step waits while an approval of its turn has no answer, its ring still filled', () => {
    const running = tool({ name: 'run_command', label: 'npm install', state: 'running', ms: undefined });
    const asked = { ...FIXTURES.approval, label: 'npm install' } as Block;
    const draw = (blocks: Block[]) =>
      renderToStaticMarkup(createElement(Transcript, { blocks, onAnswer: async () => true, live: true }));
    const waiting = draw([FIXTURES.user, running, asked]);
    expect(waiting).toContain('<div class="tool tool-running tool-waiting" data-kind="tool" data-tool="run_command"');
    expect(waiting).toContain('<span class="sr-only">Waiting for your answer</span>');
    const answered = draw([FIXTURES.user, running, { ...asked, answer: 'yes' } as Block]);
    expect(answered).not.toContain('tool-waiting');
    // A screen reader hears "Running npm install", not "Running Running npm install".
    expect(answered).not.toContain('<span class="sr-only">Running</span>');
    expect(answered).toContain(
      '<span class="tool-call"><span class="tool-cell tool-verb">Running<span class="sr-only"> (run_command)</span>',
    );
  });

  it('marks a failed call and one that left a failed check by shape, as the terminal does: ✗ and ▲ in the ring', () => {
    // A red ring would differ from a done one by colour alone; the terminal draws ● ▲ ✗.
    const failed = render([tool({ state: 'error', summary: 'no such file' })]);
    expect(failed).toMatch(/<div class="tool tool-error" data-kind="tool" data-tool="read_file"/);
    expect(failed).toContain(mark('✗', 'Failed'));
    // A warning: the edit was made, but a check after it failed.
    const warned = render([tool({ name: 'edit_file', state: 'warning', summary: 'done · 1 error' })]);
    expect(warned).toMatch(/<div class="tool tool-warning" data-kind="tool" data-tool="edit_file"/);
    expect(warned).toContain(mark('▲', 'Check failed'));
    expect(warned).toContain('<span class="tool-cell tool-detail">done · 1 error</span>');
    for (const out of [failed, warned]) expect(out).not.toContain('tool-icon');
  });

  it("leads a row with a plain verb, the tool's name in its tooltip: still while it runs, past tense after", () => {
    const out = render([tool({ state: 'running', ms: undefined, progress: 'reading' })]);
    expect(out).toContain(
      '<span class="tool-cell tool-verb">Reading<span class="sr-only"> (read_file)</span></span><span class="tool-cell tool-label">',
    );
    expect(out).toContain('reading');
    // The tool's own name is the row's tooltip, not its words; a screen reader hears it after the verb.
    expect(out).toContain('<div class="tool-row" title="read_file">');
    for (const state of ['done', 'warning', 'error']) {
      const finished = render([tool({ state })]);
      expect(finished).toContain(
        '<span class="tool-cell tool-verb">Read<span class="sr-only"> (read_file)</span></span><span class="tool-cell tool-label">',
      );
      expect(finished).toContain('title="read_file"');
      for (const frame of SPINNER) expect(finished).not.toContain(`>${frame}<`);
    }
    // A row that opens has the name in its tooltip too, and at the head of what it opens to.
    const opens = renderWith([FIXTURES.tool], { name: 'read_file', label: 'src/parser.ts', text: 'BODY' });
    expect(opens).toContain('<span class="tool-row" title="read_file">');
    expect(opens).toContain('<pre class="tool-more">read_file src/parser.ts');
  });

  it('words each tool as chat’s activity line does, and a tool it does not know as using it', () => {
    const verbs = (name: string) =>
      (['running', 'done', 'unrun'] as const).map((phase) => toolRowVerb(name, phase, 'x'));
    expect(verbs('read_file')).toEqual(['Reading', 'Read', 'Read']);
    expect(verbs('grep')).toEqual(['Searching for', 'Searched for', 'Search for']);
    expect(verbs('run_command')).toEqual(['Running', 'Ran', 'Run']);
    expect(verbs('edit_file')).toEqual(['Editing', 'Edited', 'Edit']);
    expect(verbs('write_file')).toEqual(['Writing', 'Wrote', 'Write']);
    expect(verbs('web_search')).toEqual(['Searching the web for', 'Searched the web for', 'Search the web for']);
    expect(verbs('fetch_url')).toEqual(['Reading', 'Read', 'Read']);
    expect(verbs('ask_expert')).toEqual(['Asking the expert', 'Asked the expert', 'Ask the expert']);
    expect(verbs('browser')).toEqual(Array(3).fill('In the browser:'));
    expect(verbs('github__create_issue')).toEqual([
      'Using github__create_issue',
      'Used github__create_issue',
      'Use github__create_issue',
    ]);
  });

  it('leads into what a tool acted on, and drops the word that did when nothing is named', () => {
    const verbs = (label: string) =>
      (['running', 'done', 'unrun'] as const).map((phase) => toolRowVerb('now', phase, label));
    expect(verbs('Tokyo')).toEqual(['Checking the time in', 'Checked the time in', 'Check the time in']);
    expect(verbs('')).toEqual(['Checking the time', 'Checked the time', 'Check the time']);
    expect(toolRowVerb('grep', 'done', ' ')).toBe('Searched');
  });

  it('opens a row with the last output, a chevron and the full call', () => {
    const output = { name: 'read_file', label: 'src/parser.ts', text: 'PARSER BODY' };
    const out = renderWith([FIXTURES.tool], output);
    expect(out).toMatch(
      /<div class="tool tool-done" data-kind="tool" data-tool="read_file" data-tool-kind="read"><div class="astryx-collapsible/,
    );
    expect(out).toContain('aria-expanded="false"');
    expect(out).not.toContain('chevron-slot');
    // The chevron is at the row's end, so its mark sits on the chat edge as a plain row's does.
    expect(out).toContain('data-chevron-position="end"');
    expect(out).not.toContain('data-chevron-position="start"');
    expect(out).toContain('<pre class="tool-more">read_file src/parser.ts\nread 3 lines\n\nPARSER BODY</pre>');
  });

  it("marks plan steps with the terminal's tick, arrow and circle, and the state in words for a screen reader", () => {
    const out = render([
      {
        ...FIXTURES.plan,
        steps: [
          { text: 'a', status: 'done' },
          { text: 'b', status: 'in_progress' },
          { text: '`npm test`', status: 'pending' },
        ],
      } as Block,
    ]);
    // A dot told the states apart by colour alone, and the current one only by a pulse that stops under Reduce Motion.
    expect(out).not.toContain('astryx-status-dot');
    // Each step is on the rows' grid: its mark on the chat edge, then its words.
    const step = (status: string, mark: string, word: string, text: string) =>
      `<li class="mark-line step step-${status}">` +
      `<span class="mark-slot" aria-hidden="true">${mark}</span>` +
      `<span class="mark-line-text"><span class="sr-only">${word}: </span>${text}</span></li>`;
    expect(out).toContain(step('done', '✓', 'Done', 'a'));
    expect(out).toContain(step('in_progress', '▸', 'In progress', 'b'));
    expect(out).toContain(step('pending', '○', 'To do', '<code>npm test</code>'));
  });

  it('opens a thinking row with three pulsing dots and a still "Thinking…" while it streams', () => {
    const live = render([FIXTURES.thinking]);
    // The dots stand where the star stood, in the row's mark slot; the words are said once, with no copy to shimmer.
    expect(live).toContain(
      `<span class="thinking-title"><span class="mark-slot" aria-hidden="true">${DOTS}</span>Thinking…</span>`,
    );
    expect(live).not.toMatch(/twinkle|shimmer/);
    expect(count(live, 'Thinking…')).toBe(1);
    expect(live).not.toContain('role="progressbar"');
    expect(live).not.toContain('astryx-spinner');
    expect(live).toContain('aria-expanded="true"');
    expect(live).toContain('Weighing two fixes');
    // Its chevron is at the row's end, so the dots sit on the chat edge as a tool row's mark does.
    expect(live).toContain('data-chevron-position="end"');
  });

  it('folds a finished thought to how long it took, with no dots and no shimmer', () => {
    const title = (ms?: number) => {
      const out = render([{ ...FIXTURES.thinking, streaming: false, ms } as Block]);
      return out.match(/<span class="thinking-title">([^<]*)<\/span>/)?.[1];
    };
    expect(title(4200)).toBe('Thought for 4 s');
    expect(title(600)).toBe('Thought for a moment');
    // A thought whose frames carried no times says only that it happened.
    expect(title(undefined)).toBe('Thought');
    const done = render([{ ...FIXTURES.thinking, streaming: false } as Block]);
    // Done, the dots' box goes, so "Thought" starts on the chat edge with the rest of the turn's text.
    expect(done).toContain('<span class="thinking-title">Thought</span>');
    expect(done).not.toContain('Thinking…');
    expect(done).not.toMatch(/thinking-dots|twinkle|shimmer|role="progressbar"/);
    expect(done).toContain('aria-expanded="false"');
  });

  it('draws the owner as a purple bubble and quail as an assistant message', () => {
    const out = render([FIXTURES.user]);
    expect(out).toContain('data-sender="user"');
    expect(out).toMatch(/class="astryx-chat-message-bubble[^"]*user-bubble"/);
    expect(render([FIXTURES.assistant])).toContain('data-sender="assistant"');
  });

  /**
   * A system line as the transcript draws it: its mark on the chat's edge, where the messages start, with no empty
   * chevron slot before it (that put the mark under a tool row's status, indented from the chat).
   */
  const line = (tone: string, mark: string, text: string, spoken = '') =>
    `<p class="mark-line system-line-${tone}">` +
    `<span class="mark-slot" aria-hidden="true">${mark}</span>` +
    `<span class="mark-line-text">${spoken ? `<span class="sr-only">${spoken}: </span>` : ''}${text}</span></p>`;

  it('draws a notice as the terminal does, a warning line with its ▲, not a centred system message', () => {
    // Centred and grey, "the reply hit the token limit, so it wasn't run" looked like "Remembered 2 things".
    const limit = 'The reply hit the 8192-token limit before its tool call was complete, so the call was not run.';
    const out = render([{ ...FIXTURES.notice, text: limit } as Block]);
    expect(out).not.toContain('astryx-chat-system-message');
    expect(out).toContain(line('warn', '▲', limit, 'Warning'));
  });

  it("draws a command's good news with a tick and its failure with a cross, and a screen reader hears which", () => {
    const said = (tone: string, text: string) => render([{ ...FIXTURES.notice, tone, text } as Block]);
    expect(said('ok', 'Renamed to Birds')).toContain(line('ok', '✓', 'Renamed to Birds', 'Done'));
    expect(said('error', 'No job 9')).toContain(line('error', '✗', 'No job 9', 'Error'));
  });

  it("draws a notice about one of quail's routine steps as a quiet line with the terminal's info mark", () => {
    const out = render([{ ...FIXTURES.notice, tone: 'info' } as Block]);
    expect(out).toContain(line('info', '·', 'Remembered 2 things about you.'));
    expect(out).not.toContain('▲');
  });

  it('draws an accent notice (a conversation reopened from its last save) in the accent tone, not as a warning', () => {
    const out = render([{ ...FIXTURES.notice, tone: 'accent' } as Block]);
    expect(out).toContain('<p class="mark-line system-line-accent"><span class="mark-slot" aria-hidden="true"><svg');
    expect(out).toContain('iconoir-clock-rotate-right system-line-icon');
    expect(out).toContain('<span class="mark-line-text">Remembered 2 things about you.</span>');
    expect(out).not.toContain('▲');
    // The info dot read as a stray full stop before the words; the accent has an icon instead.
    expect(out).not.toContain('>·<');
  });

  it("draws a notice about thinking with the brain, on the line, when the owner's own switch caused it", () => {
    const text = 'Switching thinking made tiny re-read the whole conversation.';
    const out = render([{ ...FIXTURES.notice, tone: 'info', topic: 'thinking', text } as Block]);
    expect(out).toContain('<p class="mark-line system-line-info"><span class="mark-slot" aria-hidden="true"><svg');
    expect(out).toContain('iconoir-brain system-line-icon');
    expect(out).toContain(`<span class="mark-line-text">${text}</span>`);
    expect(out).not.toContain('system-chip');
  });

  it('draws a notice with a chip as the small chip, its explanation as the tooltip and for a screen reader', () => {
    const text = 'Switching thinking for one step made tiny re-read the whole conversation.';
    const block = { ...FIXTURES.notice, tone: 'info', topic: 'thinking', chip: 'Thinking changed', text } as Block;
    const out = render([block]);
    expect(out).toContain(`<p class="system-chip-line system-line-info"><span class="system-chip" title="${text}">`);
    expect(out).toContain('iconoir-brain system-line-icon');
    expect(out).toContain(`Thinking changed<span class="sr-only">: ${text}</span>`);
    expect(out).not.toContain('mark-line-text');
  });

  it('draws compaction as information and a switch of model as a warning, as the terminal does', () => {
    const out = render([FIXTURES.compaction, FIXTURES.escalation]);
    expect(out).not.toContain('astryx-chat-system-message');
    expect(out).toContain(line('info', '·', 'Summarized the earlier conversation. The context was 87% full.'));
    expect(out).toContain(line('warn', '▲', 'Switched from small to big: two failed edits.', 'Warning'));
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

describe('the files a turn changed', () => {
  const edit = (id: string, label: string, summary: string) =>
    tool({ id, callId: id, name: 'edit_file', label, summary });
  const draw = (blocks: Block[], mode = 'work') =>
    renderToStaticMarkup(createElement(Transcript, { blocks, onAnswer: async () => true, mode, session: 's1' }));
  const TURN = [
    FIXTURES.user,
    edit('e1', 'src/parser.ts', '+12 -3'),
    tool({ id: 'r1', callId: 'r1', name: 'run_command', label: 'npm test', summary: '12 passed' }),
    tool({ id: 'w1', callId: 'w1', name: 'write_file', label: 'test/parser.test.ts', summary: 'created, 1 line' }),
    FIXTURES.assistant,
  ];

  it("are a chip each under the turn's last step, buttons named for a screen reader, the path in the tooltip", () => {
    const out = draw(TURN);
    const group = out.slice(out.indexOf('<li class="tools">'), out.indexOf('</li>', out.indexOf('<li class="tools">')));
    // The chips come after the steps, inside the group, so they read as the turn's outcome.
    expect(group.indexOf('<ul class="tool-changes" aria-label="Files changed">')).toBeGreaterThan(
      group.lastIndexOf('data-kind="tool"'),
    );
    // They start on the chat edge, where the answer's text does, not stood in under the steps' words.
    expect(declaredAtTop('.tool-changes', 'margin-inline-start')).toBeUndefined();
    expect(out).toContain(
      '<li><button type="button" class="tool-change" title="src/parser.ts" aria-label="parser.ts, 12 lines added, 3 removed, open in Changes">' +
        '<span class="tool-change-name">parser.ts</span><span class="tool-change-added">+12</span><span class="tool-change-removed">−3</span></button></li>',
    );
    // A file the turn created has nothing removed to show: its chip has no "−0".
    expect(out).toContain(
      '<button type="button" class="tool-change" title="test/parser.test.ts" aria-label="parser.test.ts, 1 line added, none removed, open in Changes">' +
        '<span class="tool-change-name">parser.test.ts</span><span class="tool-change-added">+1</span></button>',
    );
    expect(count(out, 'class="tool-change"')).toBe(2);
    expect(badNesting(out)).toEqual([]);
  });

  it("sit under a code turn's one activity line, which hides the steps, and before the answer", () => {
    const out = draw(TURN, 'code');
    expect(out).toContain('data-kind="activity"');
    expect(out).toContain('<span class="activity-text">Edited 1 file, wrote 1 file, ran 1 command</span>');
    // The steps sit inside the closed line, and the chips come after it, once, before the answer.
    expect(count(out, 'class="tool-change"')).toBe(2);
    expect(out.indexOf('<ol class="activity-steps">')).toBeLessThan(out.indexOf('<ul class="tool-changes"'));
    expect(out.indexOf('<ul class="tool-changes"')).toBeLessThan(out.indexOf('data-kind="assistant"'));
    expect(badNesting(out)).toEqual([]);
  });

  it('shows a file with no counts by its name alone, as a conversation reopened from its save has them', () => {
    const out = draw([FIXTURES.user, edit('e1', 'src/parser.ts', 'earlier'), FIXTURES.assistant]);
    expect(out).toContain(
      '<button type="button" class="tool-change" title="src/parser.ts" aria-label="parser.ts, open in Changes"><span class="tool-change-name">parser.ts</span></button>',
    );
  });

  it('are none in chat or ask, which have no Changes pane, and none for a turn that changed nothing', () => {
    for (const mode of ['chat', 'ask']) expect(draw(TURN, mode), mode).not.toContain('tool-change');
    expect(draw([FIXTURES.user, FIXTURES.tool, FIXTURES.assistant])).not.toContain('tool-change');
  });
});

describe('the transcript stylesheet', () => {
  const css = readFileSync(join(__dirname, '../web/src/app.css'), 'utf8');

  it("hides a turn's stats only where a pointer can hover, so a touch screen always shows them", () => {
    // Only where the pointer can hover; the answer's focus (Tab to Copy, or to the stats) shows them, and so does open.
    const hover = [...css.matchAll(/@media \(hover: hover\)\s*\{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');
    expect(hover).toMatch(
      /\.row-assistant:not\(:hover, :focus-within\) \.turn-stats-pill\[aria-expanded="false"\]\s*\{\s*opacity:\s*0;/,
    );
    const elsewhere = css.replace(/@media \(hover: hover\)\s*\{[\s\S]*?\n\}/g, '');
    expect(elsewhere).not.toMatch(/turn-stats-pill[^{]*\{[^}]*(opacity:\s*0|visibility:\s*hidden|display:\s*none)/);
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

/** Runs `draw` inside a render, so the function components it calls by hand may use hooks (useId). */
function InRender({ draw }: { draw: () => void }): null {
  draw();
  return null;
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
        modelButton: { current: null },
      }),
    );
    for (const text of ['Mode: code', 'Model: Ornith', 'auto', 'plan']) expect(out).toContain(text);
    for (const gone of ['37%', '12k', 'tokens', 'context']) expect(out).not.toContain(gone);
  });

  it('wears the mode as an icon the stylesheet tints purple', () => {
    const out = renderToStaticMarkup(
      createElement(StatusBar, {
        status: { mode: 'ask', model: 'm', auto: false } as never,
        modelButton: { current: null },
      }),
    );
    expect(out).toMatch(/<span class="mode-icon" role="img" aria-label="Mode: ask"/);
  });

  const withAuto = (o: { auto: boolean; approvalWaiting?: boolean; onToggleAuto?: () => void }) =>
    createElement(StatusBar, {
      status: { mode: 'code', model: 'm', auto: o.auto, planMode: false, busy: true },
      modelButton: { current: null },
      approvalWaiting: o.approvalWaiting,
      onToggleAuto: o.onToggleAuto ?? (() => {}),
    });

  it('shows auto mode as a switch labelled "Auto", on or off as the conversation is', () => {
    for (const auto of [false, true]) {
      const out = renderToStaticMarkup(withAuto({ auto }));
      const id = /<label for="([^"]+)" class="[^"]*\bastryx-switch-label\b[^"]*"><span[^>]*>Auto<\/span><\/label>/.exec(
        out,
      )?.[1];
      expect(id, out).toBeTruthy();
      const input = new RegExp(`<input id="${id}" type="checkbox" role="switch"[^>]*>`).exec(out)?.[0] ?? '';
      expect(input).toBeTruthy();
      expect(input.includes('checked=""'), String(auto)).toBe(auto);
      // The lower-case badge is gone: the label names the switch, and the switch looks pressable.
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
      const drawn = typeof el.type === 'function' && ['StatusBar', 'StatusSwitch'].includes(el.type.name);
      return [el, ...nodes(drawn ? (el.type as (p: unknown) => unknown)(el.props) : el.props.children)];
    };
    // A switch takes an id for its full name (useId), so the parts are drawn inside a render, whose hooks they use.
    let toggle: Node | undefined;
    renderToStaticMarkup(
      createElement(InRender, {
        draw: () => {
          toggle = nodes(withAuto({ auto: false, onToggleAuto: () => toggles++ })).find(
            (n) => n.props.label === 'Auto',
          );
        },
      }),
    );
    if (!toggle) throw new Error('no Auto-approve switch');
    // Astryx's Switch calls onChange with the new value when it is pressed.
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
  const draw = (blocks: Block[], stats: TurnStatsState, o: { models?: Record<string, string> } = {}) =>
    renderToStaticMarkup(
      createElement(Transcript, {
        blocks,
        onAnswer: async () => true,
        stats,
        turnModels: o.models,
        now,
        locale: 'en-GB',
      }),
    );
  const text = (html: string) => html.replace(/<[^>]+>/g, '');
  /** The pill in a row, from its button to its end. */
  const pill = (html: string) => html.match(/<button type="button" class="turn-stats-pill".*?<\/button>/)?.[0] ?? '';
  /** The card a pill opens, from its start to the end of the page: the nth turn's, counting from 0. */
  const card = (html: string, n = 0) =>
    html
      .split('<div class="turn-stats-card"')
      .slice(1)
      .map((c) => `<div class="turn-stats-card"${c}`)[n] ?? '';
  /** The answer's row, cut out of the markup: its words, the row under them and what the stats open to. */
  const answerRow = (html: string, id = 'b') =>
    html.match(new RegExp(`<li[^>]*data-message="${id}".*?</li>`))?.[0] ?? '';
  const one = { turns: { t1: finished(metrics()) }, current: null };

  it('puts the speed and the turn’s time in a pill in the answer’s row, just before its time', () => {
    const out = draw([FIXTURES.user, FIXTURES.tool, answer], one, { models: { t1: 'ornith-35b' } });
    const row = answerRow(out);
    // The first turn: no cache share, as there was nothing before it to reuse. The model's name is said, not shown.
    expect(text(pill(row))).toBe('Turn stats for Ornith 35B: 87 tok/s · 5.0 s');
    const meta = row.slice(row.indexOf('<div class="message-meta message-meta-assistant">'));
    expect(meta.indexOf('message-actions')).toBeLessThan(meta.indexOf('turn-stats-pill'));
    expect(meta.indexOf('turn-stats-pill')).toBeLessThan(meta.indexOf('<time'));
    expect(out).not.toContain('data-kind="turn-stats"');
  });

  it('makes the pill a button the keyboard reaches, the speed in ink, with no chevron or flash', () => {
    const button = pill(draw([FIXTURES.user, answer], one));
    expect(button).toMatch(
      /^<button type="button" class="turn-stats-pill" aria-expanded="false" aria-controls="[^"]+"><span class="sr-only">Turn stats: <\/span><span class="turn-stats-pill-text"><span class="turn-stats-speed">87 tok\/s<\/span>/,
    );
    expect(button).not.toContain('<svg');
    expect(button).not.toContain('⚡');
  });

  it('opens to a card under the row, hidden until then, that names the model by its full id', () => {
    const out = draw([answer], one, { models: { t1: 'smoke/Ornith-1.5-35B-A3B' } });
    const id = pill(out).match(/aria-controls="([^"]+)"/)?.[1];
    expect(card(out)).toMatch(
      new RegExp(`^<div class="turn-stats-card" id="${id}" hidden=""><div class="turn-stats-head">`),
    );
    expect(out.indexOf('<div class="turn-stats-card"')).toBeGreaterThan(out.indexOf('<time'));
    expect(card(out)).toContain(
      '<span class="turn-stats-title">Where the 5.0 s went</span><span class="turn-stats-model" title="smoke/Ornith-1.5-35B-A3B">smoke/Ornith-1.5-35B-A3B</span>',
    );
    expect(pill(out)).not.toContain('smoke/');
    expect(text(pill(out))).toMatch(/^Turn stats for Ornith 1.5 35B-A3B: 87 tok\/s · 5.0 s/);
  });

  it('names the model as the model buttons do: by its catalogue name when the page has the catalogue', () => {
    const id = 'openrouter/qwen/qwen3-coder';
    rememberModels({
      models: [{ id, name: 'Qwen: Qwen3 Coder 480B A35B', label: id, lab: 'unknown', location: 'local', cost: 'free' }],
      defaults: { chat: id },
    });
    try {
      expect(text(pill(draw([answer], one, { models: { t1: id } })))).toMatch(
        /^Turn stats for Qwen3 Coder 480B A35B: /,
      );
    } finally {
      forgetModels();
    }
  });

  it('draws one request as a bar of where its time went, with the key and the numbers as text', () => {
    const shown = card(draw([FIXTURES.user, answer], one));
    const bar = shown.match(/<span class="turn-stats-bar" aria-hidden="true">.*?<\/span><\/span>/)?.[0] ?? '';
    expect([...bar.matchAll(/turn-stats-seg-(\w+)" style="flex-grow:(\d+)"/g)].map((m) => [m[1], m[2]])).toEqual([
      ['wait', '190'],
      ['prefill', '210'],
      ['write', '3900'],
    ]);
    const legend = [
      ...shown.matchAll(/<li><span class="turn-stats-swatch [^"]+" aria-hidden="true"><\/span>(.*?)<\/li>/g),
    ];
    expect(legend.map((m) => text(m[1]))).toEqual(['Waiting 0.2 s', 'Prefill 0.2 s', 'Writing 3.9 s']);
    expect(shown).toContain('<dt>First token</dt><dd class="turn-stats-value">0.4 s</dd>');
    expect(shown).toContain(
      '<dt>Output</dt><dd class="turn-stats-value">340 tok</dd><dd class="turn-stats-sub">87 tok/s</dd>',
    );
    expect(shown).not.toContain('turn-stats-waterfall');
    expect(badNesting(shown)).toEqual([]);
  });

  it('draws several requests as a waterfall, a row each with its time', () => {
    const two = finished(metrics({ endedAt: 5300 }), metrics({ ttftMs: 300, endedAt: 9800 }));
    const out = draw([FIXTURES.user, answer], { turns: { t1: { ...two, endedAt: 10_000 } }, current: null });
    const shown = card(out);
    expect(shown).toContain('Where the 9.0 s went · 2 requests');
    const rows = [...shown.matchAll(/<li class="turn-stats-request">(.*?)<\/li>/g)].map((m) => m[1]);
    expect(rows.map((r) => text(r))).toEqual(['Request 14.3 s', 'Request 24.3 s']);
    expect(rows[1]).toContain('<span class="turn-stats-track" aria-hidden="true"><span class="turn-stats-seg-gap"');
    expect(shown).toContain('Tools and approvals</li>');
    expect(shown).toContain('<dt>Total</dt><dd class="turn-stats-value">9.0 s</dd>');
    expect(badNesting(out)).toEqual([]);
  });

  it('says what each request of a waterfall cost beside its time, and the turn in the pill and the card', () => {
    const out = draw([answer], {
      turns: { t1: finished(metrics({ costUsd: 0.0031 }), metrics({ costUsd: 0.0011 })) },
      current: null,
    });
    const rows = [...card(out).matchAll(/<li class="turn-stats-request">(.*?)<\/li>/g)].map((m) => text(m[1]));
    expect(rows).toEqual(['Request 14.3 s · $0.0031', 'Request 24.3 s · $0.0011']);
    expect(text(pill(out))).toMatch(/ · \$0\.0042$/);
    expect(card(out)).toContain('<dt>Cost</dt><dd class="turn-stats-value">$0.0042</dd>');
    expect(card(out)).not.toContain('turn-stats-spent');
  });

  it('says under the requests what else the turn paid for', () => {
    const paid = { ...finished(metrics()), spent: [{ on: 'advice', costUsd: 0.02 }] };
    const out = draw([answer], { turns: { t1: paid as TurnStats }, current: null });
    expect(card(out)).toContain('<p class="turn-stats-spent">Also $0.02: advice</p>');
    expect(text(pill(out))).toMatch(/ · \$0\.02$/);
    expect(badNesting(out)).toEqual([]);
  });

  it('colours the cache share by how good it is, on the pill’s dot and the card’s cell, after the first turn', () => {
    const later = (m: RequestStat) =>
      draw([FIXTURES.user, answer, user2, { ...answer2, streaming: false } as Block], {
        turns: { t1: finished(metrics()), t2: finished(m) },
        current: null,
      });
    const good = answerRow(later(metrics()), 'b2');
    const goodCard = card(later(metrics()), 1);
    expect(pill(good)).toContain(
      '<span class="turn-stats-dot turn-stats-good" aria-hidden="true"></span><span>92% cached</span>',
    );
    expect(goodCard).toContain('<dt>Cache</dt><dd class="turn-stats-value turn-stats-good">92%</dd>');
    expect(pill(answerRow(later(metrics({ cachedTokens: 9000 })), 'b2'))).toContain('turn-stats-dot turn-stats-fair');
    expect(pill(answerRow(later(metrics({ cachedTokens: 1500 })), 'b2'))).toContain('turn-stats-dot turn-stats-poor');
  });

  it("leaves the cache share muted on the conversation's first turn, where there was nothing to reuse", () => {
    const cold = metrics({ cachedTokens: 0 });
    const out = draw([FIXTURES.user, answer, user2, { ...answer2, streaming: false } as Block], {
      turns: { t1: finished(cold), t2: finished(cold) },
      current: null,
    });
    const [first, second] = [answerRow(out), answerRow(out, 'b2')];
    expect(pill(first)).not.toContain('cached');
    expect(card(out, 0)).toContain(
      '<dt>Cache</dt><dd class="turn-stats-value turn-stats-muted">0%</dd><dd class="turn-stats-sub">first turn</dd>',
    );
    // A later turn is coloured by how good its share is.
    expect(pill(second)).toContain('turn-stats-dot turn-stats-poor');
  });

  it('draws a line of its own as a list item holding the pill', () => {
    const notice = { ...FIXTURES.notice, id: 'n1', turnId: 't1' } as Block;
    const out = draw([FIXTURES.user, FIXTURES.tool, notice], one);
    expect(count(out, 'data-kind="turn-stats"')).toBe(1);
    expect(out).toMatch(
      /<li class="row-turn-stats" data-kind="turn-stats"><button type="button" class="turn-stats-pill"/,
    );
  });

  it('knows the turns that ended on a decline with no answer after it', () => {
    const no = (turnId: string) => ({ ...FIXTURES.approval, turnId, answer: 'no' }) as Block;
    const said = (turnId: string, id: string) => ({ ...answer, id, turnId }) as Block;
    const blocks = [no('t1'), no('t2'), said('t2', 'a2'), said('t3', 'a3'), no('t3')];
    expect([...declinedTurns(blocks)]).toEqual(['t1', 't3']);
    expect(declinedTurns([{ ...FIXTURES.approval, answer: 'expired' } as Block]).size).toBe(0);
  });

  it('finds the answer that carries each turn’s stats: the last with its full row', () => {
    const aside = { ...FIXTURES.assistant, id: 'n1', text: 'Let me look.', toolCalls: ['read_file'] } as Block;
    const streaming = { ...answer2, id: 'b3' } as Block;
    const blocks = [FIXTURES.user, answer, aside, user2, streaming];
    expect([...statsAnswers(blocks, new Set(['n1']))]).toEqual([['t1', 'b']]);
    expect([...statsAnswers(blocks, new Set())]).toEqual([['t1', 'n1']]);
  });
});

describe('row markup', () => {
  it('puts a 200-character label in a cell that truncates, whole in the opened row', () => {
    const label = 'x'.repeat(200);
    const out = render([tool({ label })]);
    expect(out).toContain(`<span class="tool-cell tool-label">${label}</span>`);
    expect(out).toContain(`<pre class="tool-more">read_file ${label}`);
  });

  it('draws the verb of a declined, stopped or failed call with the tool name for a screen reader', () => {
    const verb = (over: Record<string, unknown>) =>
      render([tool(over)]).match(/<span class="tool-cell tool-verb">(.*?)<\/span><span class="tool-cell/)?.[1];
    expect(verb({ name: 'edit_file', state: 'error', summary: 'declined' })).toBe(
      'Edit<span class="sr-only"> (edit_file)</span>',
    );
    expect(verb({ name: 'run_command', state: 'error', summary: 'interrupted' })).toBe(
      'Run<span class="sr-only"> (run_command)</span>',
    );
    expect(verb({ name: 'run_command', state: 'error', summary: 'exit 1' })).toBe(
      'Ran<span class="sr-only"> (run_command)</span>',
    );
  });

  it('rings the message being edited, and no other', () => {
    const out = renderToStaticMarkup(
      createElement(Transcript, {
        blocks: [FIXTURES.user, FIXTURES.assistant],
        onAnswer: async () => true,
        editing: 'a',
      }),
    );
    expect(out).toMatch(/<li[^>]*data-message="a"[^>]*data-editing=""/);
    expect(count(out, 'data-editing')).toBe(1);
  });

  it('draws a map row as its own list item', () => {
    const map = { kind: 'map', points: [{ lat: 45.52, lon: -122.68, label: 'Stumptown' }] };
    const out = renderToStaticMarkup(
      createElement(Transcript, {
        blocks: [FIXTURES.user, tool({ name: 'places', map }), FIXTURES.assistant],
        onAnswer: async () => true,
        mode: 'chat',
      }),
    );
    expect(out).toMatch(/<li class="row-map" data-kind="map"><figure class="map"/);
  });

  it('draws a weather row as its own list item, in chat and under the tool row in code', () => {
    const weather = {
      kind: 'weather',
      place: 'Portland, Oregon',
      imperial: true,
      at: Date.UTC(2026, 11, 20, 17, 14),
      days: [{ date: '2026-12-20', code: 63, hi: 49, lo: 42, rain: 85, sunset: '16:30' }],
    };
    const draw = (mode: string) =>
      renderToStaticMarkup(
        createElement(Transcript, {
          blocks: [FIXTURES.user, tool({ name: 'weather', weather }), FIXTURES.assistant],
          onAnswer: async () => true,
          mode,
        }),
      );
    expect(draw('chat')).toMatch(/<li class="row-weather" data-kind="weather"><figure class="weather"/);
    expect(draw('work')).toMatch(/<li class="tools">.*<figure class="weather"/);
  });

  it('draws a finance row as its own list item, in chat and under the tool row in work', () => {
    const at = Date.UTC(2026, 11, 23, 21);
    const quoted = {
      symbol: 'AAPL',
      name: 'Apple Inc.',
      exchange: 'NasdaqGS',
      asset: 'stock',
      currency: 'USD',
      decimals: 2,
      price: 342.43,
      previousClose: 341.54,
      marketTime: at,
      state: 'closed',
      series: [],
    };
    const { asset, decimals, marketTime, state, series, ...listed } = quoted;
    const cards = [
      { kind: 'quote', at, range: '1d', quotes: [quoted] },
      { ...listed, kind: 'company', at, facts: {}, years: [], quarters: [] },
    ];
    for (const finance of cards) {
      const draw = (mode: string) =>
        renderToStaticMarkup(
          createElement(Transcript, {
            blocks: [FIXTURES.user, tool({ name: finance.kind, finance }), FIXTURES.assistant],
            onAnswer: async () => true,
            mode,
          }),
        );
      expect(draw('chat')).toMatch(/<li class="row-finance" data-kind="finance"><figure class="finance"/);
      expect(draw('work')).toMatch(/<li class="tools">.*<figure class="finance"/);
    }
  });

  it('draws a card row as its own list item, in chat and under the tool row in code', () => {
    const card = { kind: 'table', title: 'Birds', columns: [{ label: 'Name' }], rows: [['Quail']] };
    const draw = (mode: string, name: string) =>
      renderToStaticMarkup(
        createElement(Transcript, {
          blocks: [FIXTURES.user, tool({ name, card }), FIXTURES.assistant],
          onAnswer: async () => true,
          mode,
        }),
      );
    expect(draw('chat', 'mcp_db_query')).toMatch(/<li class="row-card" data-kind="card"><section class="tool-card"/);
    expect(draw('code', 'mcp_db_query')).toMatch(/<li class="tools">.*<section class="tool-card"/);
    // A command's card waits inside its row, and is first drawn when that opens.
    for (const mode of ['chat', 'work']) expect(draw(mode, 'run_command')).not.toContain('tool-card');
  });

  describe('tool images', () => {
    const shown = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        path: `/work/.quail/images/2026-12-18-0000000${i}.png`,
        mime: 'image/png',
      }));
    const draw = (n: number, mode: string) =>
      renderToStaticMarkup(
        createElement(Transcript, {
          blocks: [FIXTURES.user, tool({ name: 'generate_image', shownImages: shown(n) }), FIXTURES.assistant],
          onAnswer: async () => true,
          mode,
        }),
      );

    it('draws one image as a button named Open image, with a placeholder until the bytes arrive', () => {
      const out = draw(1, 'chat');
      expect(out).toMatch(/<li class="row-images" data-kind="images">/);
      expect(out).toContain('aria-label="Open image"');
      expect(out).toContain('tool-image-pending');
    });

    it('numbers two images, in a code conversation too', () => {
      const out = draw(2, 'code');
      expect(out).toContain('aria-label="Open image 1 of 2"');
      expect(out).toContain('aria-label="Open image 2 of 2"');
    });
  });

  it('moves a row into place only when it arrived live, an activity line by its first step', () => {
    const [mine, line, reply] = transcriptRows({
      blocks: [FIXTURES.user, FIXTURES.tool, FIXTURES.assistant],
      mode: 'chat',
      live: false,
    });
    const at = (...ids: string[]) => new Map(ids.map((id) => [id, 0]));
    const arrived = at('a', 'd', 'b');
    expect(rowClass(mine, arrived)).toBe('row row-user rise-message');
    expect(rowClass(line, arrived)).toBe('row row-activity step-in');
    expect(rowClass(line, at(line.id))).toBe('row row-activity');
    expect(rowClass(reply, arrived)).toBe('row row-assistant');
    expect(rowClass(mine, at())).toBe('row row-user');
    const [card] = transcriptRows({ blocks: [FIXTURES.approval], mode: 'code', live: false });
    expect(rowClass(card, at('i'))).toBe('row row-approval rise-card');
  });
});
