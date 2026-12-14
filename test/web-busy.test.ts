import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { flowT, SPINNER, VERB_MS, VERBS, verbAt } from '../src/art/motion';
import type { Block } from '../src/interaction/blocks';
import { BUSY_HOLD_MS, busyLineState, busySeed } from '../web/src/busy';
import { bandIndex } from '../web/src/pixel/bands';
import { BusyLine, Held } from '../web/src/views/BusyLine';

describe('the busy line', () => {
  it('has plenty of bird words, none twice', () => {
    expect(VERBS.length).toBeGreaterThanOrEqual(30);
    expect(new Set(VERBS).size).toBe(VERBS.length);
  });

  it('moves on to the next word every few seconds, wrapping round and tolerating negatives', () => {
    expect(VERB_MS).toBeGreaterThanOrEqual(3000);
    expect(VERB_MS).toBeLessThanOrEqual(6000);
    expect(verbAt(0, 0)).toBe(VERBS[0]);
    expect(verbAt(0, VERB_MS - 1)).toBe(VERBS[0]);
    expect(verbAt(0, VERB_MS)).toBe(VERBS[1]);
    expect(verbAt(5, 2 * VERB_MS)).toBe(VERBS[7]);
    expect(verbAt(VERBS.length, 0)).toBe(VERBS[0]);
    expect(verbAt(-1, 0)).toBe(VERBS[VERBS.length - 1]);
  });

  it('starts the first turn of different conversations on different words, never always the same one', () => {
    // The bug: the word was chosen by the turn count alone, so every conversation's first turn said "Foraging".
    const firsts = new Set(
      ['s-1', 's-2', 's-3', 's-4', 's-5', 's-6', 's-7', 's-8'].map((id) => verbAt(busySeed(id, 1), 0)),
    );
    expect(firsts.size).toBeGreaterThanOrEqual(5);
  });

  it('keeps a turn on the same word across redraws, and gives the next turn another', () => {
    expect(busySeed('s-1', 1)).toBe(busySeed('s-1', 1));
    expect(verbAt(busySeed('s-1', 2), 0)).not.toBe(verbAt(busySeed('s-1', 1), 0));
    expect(Number.isInteger(busySeed('s-1', 1))).toBe(true);
    expect(busySeed('s-1', 1)).toBeGreaterThanOrEqual(0);
  });

  it('is a status: the braille spinner and the verb, both flowing through the twilight bands', () => {
    const out = renderToStaticMarkup(createElement(BusyLine, { seed: 0 }));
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
    const out = renderToStaticMarkup(createElement(BusyLine, { seed: 3 }));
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
  const state = (
    blocks: Block[],
    o: { busy?: boolean; approvalWaiting?: boolean; awaiting?: boolean; activityRunning?: boolean } = {},
  ) => busyLineState({ busy: true, approvalWaiting: false, awaiting: false, activityRunning: false, blocks, ...o });

  it('shows while quail waits for the first token, thinks or runs a tool', () => {
    expect(state([], { awaiting: true })).toBe('shown');
    expect(state([user], { awaiting: true })).toBe('shown');
    expect(state([user])).toBe('shown');
    expect(state([user, thinking])).toBe('shown');
    expect(state([user, thinking, tool])).toBe('shown');
  });

  it('hides while the answer is receiving text: the words arriving already say quail is working', () => {
    expect(state([user, answer('A covey is', true)])).toBe('hidden');
    expect(state([user, thinking, tool, answer('A covey is', true)])).toBe('hidden');
  });

  it('is held back once the answer is complete: the turn usually ends at once, and a flash under it helps nobody', () => {
    expect(state([user, answer('A covey is a small flock.', false)])).toBe('held');
  });

  it('holds for a moment only: a Stop hook or a check that runs after the answer must not look idle', () => {
    // Nothing is sent while a hook runs, so time is all the page has to go on.
    expect(BUSY_HOLD_MS).toBeGreaterThanOrEqual(300);
    expect(BUSY_HOLD_MS).toBeLessThanOrEqual(1000);
  });

  it('shows again once the text is complete and it called tools: the turn goes on', () => {
    expect(state([user, answer('Let me look.', false, ['web_search'])])).toBe('shown');
    expect(state([user, answer('Let me look.', false, ['web_search']), tool])).toBe('shown');
  });

  it('shows again when the turn asks the model once more after an answer (a check sent it back)', () => {
    expect(state([user, answer('Done.', false)], { awaiting: true })).toBe('shown');
  });

  it('still shows for an answer block with no words yet', () => {
    expect(state([user, answer(' \n', true)])).toBe('shown');
  });

  it('never shows when no turn runs, or while an approval waits for the owner', () => {
    expect(state([user, thinking], { busy: false })).toBe('hidden');
    expect(state([user], { busy: false, awaiting: true })).toBe('hidden');
    expect(state([user, tool], { approvalWaiting: true })).toBe('hidden');
    expect(state([user, answer('Done.', false)], { busy: false })).toBe('hidden');
  });

  it('hides while an activity line is running (chat and ask): that line moves, and one moving line is enough', () => {
    expect(state([user, thinking], { activityRunning: true })).toBe('hidden');
    expect(state([user, thinking, tool], { activityRunning: true })).toBe('hidden');
    // Also between steps, when a new model request is out: the line says "Thinking…" then.
    expect(state([user, thinking, tool], { activityRunning: true, awaiting: true })).toBe('hidden');
  });

  it('still shows before the first step of a folded turn, when no line exists yet', () => {
    expect(state([user], { activityRunning: false, awaiting: true })).toBe('shown');
    expect(state([user], { activityRunning: false })).toBe('shown');
  });
});

describe('a held busy line', () => {
  it('draws nothing at first: it appears only if the turn outlasts the hold', () => {
    const out = renderToStaticMarkup(createElement(Held, { ms: BUSY_HOLD_MS }, createElement('p', null, 'Foraging…')));
    expect(out).toBe('');
  });
});
