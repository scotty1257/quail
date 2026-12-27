import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { EventFrame } from '../web/src/connection';
import { applyFrame, type ConversationState, emptyConversation, withPhase } from '../web/src/store';
import { BusyLine } from '../web/src/views/BusyLine';
import { Transcript } from '../web/src/views/Transcript';

/* How far the model has read a long prompt, on the page: which line says it, how it is drawn, and when it goes. */

type Line = Partial<Pick<EventFrame, 'event' | 'controller'>>;

/** The conversation after these frames, on a page that has caught up. */
function conversation(lines: unknown[], mode: 'chat' | 'work' = 'chat'): ConversationState {
  return (lines as Line[]).reduce<ConversationState>(
    (state, line, i) => applyFrame(state, { sessionId: 's', seq: i + 1, ...line } as EventFrame, i * 1000),
    withPhase({ ...emptyConversation({ mode }), caughtUp: true }, 's'),
  );
}
const busy = (on: boolean) => ({ controller: { kind: 'status.changed', busy: on } });
const started = { controller: { kind: 'turn.started', turnId: 't1', input: 'What is a covey?' } };
const ended = { controller: { kind: 'turn.ended', turnId: 't1', outcome: 'interrupted' } };
const request = { event: { type: 'request', promptTokens: 9, newTokens: 9 } };
const reading = (processed: number, total = 18_400) => ({ event: { type: 'reading', processed, total } });
const text = { event: { type: 'text', text: 'A covey is' } };
const thinking = { event: { type: 'thinking', text: 'hm' } };
const call = { id: 'c1', name: 'read_file', label: 'a.txt' };
const toolStart = { event: { type: 'tool_start', ...call, risk: 'safe' } };
const toolEnd = { event: { type: 'tool_end', ...call, result: { output: '', summary: '5 lines' }, ms: 3 } };
const notice = { event: { type: 'notice', text: 'The reply was cut off — trying again', discard: true } };

const line = (s: ConversationState) => ('busyLine' in s.phase ? s.phase.busyLine : undefined);
const asking = [busy(true), started, request];

describe('what the page knows of a read', () => {
  it('is the newest report, while the wait for the first token goes on', () => {
    const s = conversation([...asking, reading(2049), reading(11_300)]);
    expect(s.reading).toEqual({ processed: 11_300, total: 18_400 });
    expect(s.awaiting).toBe(true);
    expect(s.phase.kind).toBe('first-token');
    expect(line(s)).toMatchObject({ held: false, reading: s.reading });
  });

  it.each([
    ['the first word', text],
    ['the first thought', thinking],
    ['a call', toolStart],
    ['a notice that the request failed', notice],
    ['the next request', request],
    ['a Stop', ended],
    ['a conversation built again', { controller: { kind: 'transcript.reset' } }],
  ])('goes with %s', (_what, frame) => {
    expect(conversation([...asking, reading(2049), frame]).reading).toBeUndefined();
  });

  it('stays through what says nothing about the request', () => {
    const queued = { controller: { kind: 'queue.updated', items: ['then this'] } };
    expect(conversation([...asking, reading(2049), queued]).reading).toEqual({ processed: 2049, total: 18_400 });
  });

  it('is shown to a page that is told of the turn only now', () => {
    const s = conversation([{ controller: { kind: 'transcript.reset' } }, busy(true), reading(2049)]);
    expect(s.awaiting).toBe(true);
    expect(line(s)?.reading).toEqual({ processed: 2049, total: 18_400 });
  });

  it('adds nothing to the transcript', () => {
    expect(conversation([...asking, reading(2049)]).transcript.blocks).toEqual(conversation(asking).transcript.blocks);
  });
});

describe('the busy line of a read', () => {
  const out = renderToStaticMarkup(createElement(BusyLine, { seed: 0, reading: { processed: 11_300, total: 18_400 } }));
  const [said, rest] = out.split('</p>');

  it('keeps the egg, and says what is read in place of the bird word', () => {
    expect(said).toMatch(/^<p class="busy-line" role="status">/);
    expect(said).toContain('egg-busy');
    expect(said).toContain('<span class="sr-only">Reading the conversation</span>');
  });

  it('has a progress bar with a name and a value in words', () => {
    const bar = /<[^>]*role="progressbar"[^>]*>/.exec(rest)?.[0];
    expect(bar).toContain('aria-valuenow="11300"');
    expect(bar).toContain('aria-valuemin="0"');
    expect(bar).toContain('aria-valuemax="18400"');
    expect(bar).toContain('aria-valuetext="11.3k of 18.4k tokens"');
    expect(rest).toContain('Reading the conversation');
  });

  it('is announced once and not at every step: the count is outside the live region, and seen only', () => {
    expect(said).not.toMatch(/11\.3k|progressbar/);
    expect(rest).toMatch(/<span[^>]*aria-hidden="true"[^>]*>11\.3k of 18\.4k tokens<\/span>/);
  });
});

describe('a read in the middle of a turn', () => {
  const steps = [...asking, toolStart, toolEnd, request];
  const draw = (s: ConversationState) =>
    renderToStaticMarkup(
      createElement(Transcript, {
        blocks: s.transcript.blocks,
        reading: s.reading,
        live: s.status.busy,
        mode: s.status.mode,
        onAnswer: async () => true,
      }),
    );

  it('is on the folded line, which is the one that moves: no second line comes for it', () => {
    const s = conversation([...steps, reading(11_300)]);
    expect(line(s)).toBeUndefined();
    const html = draw(s);
    expect(html).toContain('Reading the conversation');
    expect(html).toContain('11.3k of 18.4k tokens');
    expect(html).not.toContain('Thinking…');
    // The line is a button: its name is the words and the count, once, and the bar in it is only drawn.
    const button = /<button[\s\S]*?<\/button>/.exec(html.slice(html.indexOf('activity-running')))?.[0];
    expect(button?.replace(/<[^>]+>/g, '')).toBe('Reading the conversation11.3k of 18.4k tokens');
    expect(draw(conversation(steps))).toContain('Thinking…');
  });

  it('is on the busy line where the steps are not folded', () => {
    const s = conversation([...steps, reading(11_300)], 'work');
    expect(line(s)?.reading).toEqual({ processed: 11_300, total: 18_400 });
    expect(draw(s)).not.toContain('Reading the conversation');
  });
});
