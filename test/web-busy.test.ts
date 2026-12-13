import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { flowT, SPINNER, VERBS } from '../src/art/motion';
import type { Block } from '../src/interaction/blocks';
import { busyVerb, showsBusyLine } from '../web/src/busy';
import { bandIndex } from '../web/src/pixel/bands';
import { BusyLine } from '../web/src/views/BusyLine';

describe('the busy line', () => {
  it("picks the terminal's verb by turn, wrapping round and tolerating negatives", () => {
    expect(busyVerb(0)).toBe(VERBS[0]);
    expect(busyVerb(1)).toBe(VERBS[1]);
    expect(busyVerb(VERBS.length)).toBe(VERBS[0]);
    expect(busyVerb(VERBS.length + 1)).toBe(VERBS[1]);
    expect(busyVerb(-1)).toBe(VERBS[VERBS.length - 1]);
  });

  it('is a status: the braille spinner and the verb, both flowing through the twilight bands', () => {
    const out = renderToStaticMarkup(createElement(BusyLine, { turn: 0 }));
    expect(out).toMatch(/^<p class="busy-line" role="status">/);
    // The page renders frame 0 on the server, so the bands are frame 0's.
    expect(out).toContain(
      `<span aria-hidden="true" class="flow-spinner tw-${bandIndex(flowT(0, 1, 0))}">${SPINNER[0]}</span>`,
    );
    const word = `${VERBS[0]}…`;
    const letters = [...out.matchAll(/<span class="(tw-\d)">(.)<\/span>/g)].map((m) => [m[2], m[1]]);
    expect(letters).toEqual(Array.from(word, (ch, i) => [ch, `tw-${bandIndex(flowT(i, word.length, 0))}`]));
    expect(out).not.toContain('astryx-spinner');
    expect(out).not.toContain('Working');
    expect(out).not.toMatch(/\sstyle=/);
  });

  it('is said once: the plain words for a screen reader, every letter and the spinner hidden', () => {
    const out = renderToStaticMarkup(createElement(BusyLine, { turn: 3 }));
    const word = `${VERBS[3]}…`;
    expect(out.split(`<span class="sr-only">${word}</span>`)).toHaveLength(2);
    // Outside the screen-reader copy, nothing a reader hears: the letters and the spinner sit in aria-hidden spans.
    const heard = out
      .replace(`<span class="sr-only">${word}</span>`, '')
      .replace(/<span aria-hidden="true"[^>]*>(?:<span[^>]*>.<\/span>|[^<])*<\/span>/g, '')
      .replace(/<[^>]+>/g, '')
      .trim();
    expect(heard).toBe('');
  });
});

describe('when the busy line shows', () => {
  const user: Block = { id: 'u', kind: 'user', turnId: 't1', text: 'hi' };
  const thinking: Block = { id: 't', kind: 'thinking', turnId: 't1', text: 'hm', streaming: true };
  const tool: Block = {
    id: 'c',
    kind: 'tool',
    turnId: 't1',
    callId: 'c1',
    name: 'web_search',
    label: 'q',
    state: 'running',
  };
  const answer = (text: string, streaming: boolean, toolCalls: string[] = []): Block => ({
    id: 'a',
    kind: 'assistant',
    turnId: 't1',
    text,
    streaming,
    toolCalls,
  });
  const shows = (
    blocks: Block[],
    o: { busy?: boolean; approvalWaiting?: boolean; awaiting?: boolean; activityRunning?: boolean } = {},
  ) => showsBusyLine({ busy: true, approvalWaiting: false, awaiting: false, activityRunning: false, blocks, ...o });

  it('hides while an activity line is running (chat and ask): that line moves, and one moving line is enough', () => {
    expect(shows([user, thinking], { activityRunning: true })).toBe(false);
    expect(shows([user, thinking, tool], { activityRunning: true })).toBe(false);
    // Also between steps, when a new model request is out: the line says "Thinking…" then.
    expect(shows([user, thinking, tool], { activityRunning: true, awaiting: true })).toBe(false);
  });

  it('still shows before the first step of a folded turn, when no line exists yet', () => {
    expect(shows([user], { activityRunning: false, awaiting: true })).toBe(true);
    expect(shows([user], { activityRunning: false })).toBe(true);
  });

  it('shows while quail waits for the first token, thinks or runs a tool', () => {
    expect(shows([], { awaiting: true })).toBe(true);
    expect(shows([user], { awaiting: true })).toBe(true);
    expect(shows([user])).toBe(true);
    expect(shows([user, thinking])).toBe(true);
    expect(shows([user, thinking, tool])).toBe(true);
  });

  it('hides while the answer is receiving text: the words arriving already say quail is working', () => {
    expect(shows([user, answer('A covey is', true)])).toBe(false);
    expect(shows([user, thinking, tool, answer('A covey is', true)])).toBe(false);
  });

  it("stays hidden between the answer's last word and the end of the turn, so it does not flash under it", () => {
    expect(shows([user, answer('A covey is a small flock.', false)])).toBe(false);
  });

  it('shows again once the text is complete and it called tools: the turn goes on', () => {
    expect(shows([user, answer('Let me look.', false, ['web_search'])])).toBe(true);
    expect(shows([user, answer('Let me look.', false, ['web_search']), tool])).toBe(true);
  });

  it('shows again when the turn asks the model once more after an answer (a check sent it back)', () => {
    expect(shows([user, answer('Done.', false)], { awaiting: true })).toBe(true);
  });

  it('still shows for an answer block with no words yet', () => {
    expect(shows([user, answer(' \n', true)])).toBe(true);
  });

  it('never shows when no turn runs, or while an approval waits for the owner', () => {
    expect(shows([user, thinking], { busy: false })).toBe(false);
    expect(shows([user], { busy: false, awaiting: true })).toBe(false);
    expect(shows([user, tool], { approvalWaiting: true })).toBe(false);
  });
});
