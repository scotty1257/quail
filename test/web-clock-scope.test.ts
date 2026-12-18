import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/interaction/blocks';

// Server rendering always draws frame 0, so markup alone can't show which rows listen to the page clock. A spy on
// useFrame records whether each caller asked for the live clock (`active`, true when left out).
const calls = vi.hoisted(() => [] as boolean[]);
vi.mock('../web/src/pixel/frame', () => ({
  useFrame: (_tickMs: number, active = true) => {
    calls.push(active);
    return 0;
  },
}));

const { Transcript } = await import('../web/src/views/Transcript');

const t = 't1';
const tool = (state: 'running' | 'done' | 'error'): Block => ({
  id: `tool-${state}`,
  kind: 'tool',
  turnId: t,
  callId: `c-${state}`,
  name: 'read_file',
  label: 'src/parser.ts',
  state,
  ms: state === 'running' ? undefined : 8,
  summary: 'read 3 lines',
});
const thought = (streaming: boolean): Block => ({
  id: `thought-${streaming}`,
  kind: 'thinking',
  turnId: t,
  text: 'Weighing two fixes',
  streaming,
});

const render = (blocks: Block[]) =>
  renderToStaticMarkup(createElement(Transcript, { blocks, onAnswer: async () => true }));

beforeEach(() => {
  calls.length = 0;
});

describe('which transcript rows listen to the page clock', () => {
  it('a finished transcript never asks for the live clock, so a long one costs nothing per frame', () => {
    render([thought(false), tool('done'), tool('error'), { id: 'u', kind: 'user', turnId: t, text: 'Fix it' }]);
    expect(calls.every((active) => !active)).toBe(true);
  });

  it('a running tool and a streaming thought do not either: their ring and dots are moved by the stylesheet', () => {
    // The shimmer re-rendered a row every frame; the filled ring is still and the thinking dots are a CSS pulse.
    render([tool('running')]);
    render([thought(true)]);
    expect(calls.filter(Boolean)).toEqual([]);
  });
});
