import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import { StatusBar } from '../web/src/views/StatusBar';
import { groupBlocks, Transcript } from '../web/src/views/Transcript';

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
  compaction: { id: 'g', kind: 'compaction', turnId: t, state: 'done', before: 41000 },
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

const render = (blocks: Block[]) => renderToStaticMarkup(createElement(Transcript, { blocks, onAnswer: () => {} }));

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
      compaction: '41',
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

  it('offers the answers an approval allows, and shows the one given', () => {
    expect(render([FIXTURES.approval])).toMatch(/<button[^>]*>Yes<\/button>/);
    const answered = render([{ ...FIXTURES.approval, answer: 'yes' } as Block]);
    expect(answered).not.toContain('<button');
    expect(answered).toContain('Allowed');
  });

  it('shows the user text as text, never as markup', () => {
    expect(render([{ ...FIXTURES.user, text: '<script>alert(1)</script>' } as Block])).toContain('&lt;script&gt;');
  });
});

describe('the status bar', () => {
  it('shows mode, model, auto, plan mode and context use', () => {
    const out = renderToStaticMarkup(
      createElement(StatusBar, {
        status: { mode: 'code', model: 'ornith', auto: true, planMode: true, busy: false },
        context: { used: 12000, limit: 32768 },
      }),
    );
    for (const text of ['code', 'ornith', 'auto', 'plan', '37%']) expect(out).toContain(text);
  });

  it('the auto switch is disabled while an approval waits', () => {
    const bar = (approvalWaiting: boolean) =>
      renderToStaticMarkup(
        createElement(StatusBar, {
          status: { mode: 'code', model: 'm', auto: false, planMode: false, busy: true },
          approvalWaiting,
          onToggleAuto: () => {},
        }),
      );
    expect(bar(false)).toMatch(/<button[^>]*aria-pressed="false"[^>]*>auto<\/button>/);
    expect(bar(true)).toMatch(/<button[^>]*disabled=""[^>]*>auto<\/button>/);
  });
});
