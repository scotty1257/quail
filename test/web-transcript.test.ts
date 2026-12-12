import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import { StatusBar } from '../web/src/views/StatusBar';
import { DETAIL_FITS, groupBlocks, LABEL_FITS, Transcript, toolHasMore } from '../web/src/views/Transcript';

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

type LastOutput = { name: string; label: string; text: string };
const renderWith = (blocks: Block[], lastOutput?: LastOutput) =>
  renderToStaticMarkup(createElement(Transcript, { blocks, onAnswer: () => {}, lastOutput }));
const tool = (over: Record<string, unknown>) => ({ ...FIXTURES.tool, ...over }) as Block;
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe('tool rows, plan steps and thinking', () => {
  it('draws a short tool as a plain row with a pixel status square and its words', () => {
    const out = render([FIXTURES.tool]);
    expect(out).toMatch(/<div class="tool tool-done" data-kind="tool"><div class="tool-row">/);
    expect(out).not.toContain('<details');
    expect(out).not.toContain('tool-more');
    expect(out).toContain('<span class="tool-caret" aria-hidden="true"></span>');
    expect(out).toContain('px-status px-status-done');
    expect(out).toContain('<span class="sr-only">Done</span>');
    expect(render([tool({ state: 'running' })])).toContain('px-status-running');
    expect(render([tool({ state: 'running' })])).toContain('>Running<');
    expect(render([tool({ state: 'error' })])).toContain('px-status-error');
    expect(render([tool({ state: 'error' })])).toContain('>Failed<');
  });

  it('shimmers the name of a running tool and says it once to a screen reader', () => {
    const out = render([tool({ state: 'running', ms: undefined, progress: 'reading' })]);
    expect(out).toMatch(/<span class="tool-name"><span class="shimmer">/);
    expect(count(out, '<span class="sr-only">read_file</span>')).toBe(1);
    expect(render([FIXTURES.tool])).toContain('<span class="tool-name">read_file</span>');
  });

  it('opens a row with the last output, its caret and the full call', () => {
    const output = { name: 'read_file', label: 'src/parser.ts', text: 'PARSER BODY' };
    const out = renderWith([FIXTURES.tool], output);
    expect(out).toMatch(/<details class="tool tool-done" data-kind="tool"><summary class="tool-row">/);
    expect(out).toContain('aria-hidden="true">▸</span>');
    expect(out).toContain('<pre class="code tool-more">read_file src/parser.ts\nread 3 lines\n\nPARSER BODY</pre>');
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
    expect(count(out, '<details')).toBe(1);
    // The same output offered for the first row, or for a different label, is not shown.
    expect(renderWith([FIXTURES.tool, second], { ...output, label: 'src/parser.ts' })).not.toContain('LEXER BODY');
    expect(renderWith([FIXTURES.tool, second], { ...output, name: 'grep' })).not.toContain('LEXER BODY');
    expect(renderWith([FIXTURES.tool], output)).not.toContain('LEXER BODY');
  });

  it('hides the plan step state in words for a screen reader', () => {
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
    expect(out).toContain('<span class="sr-only">Done: </span>a');
    expect(out).toContain('<span class="sr-only">In progress: </span>b');
    expect(out).toContain('<span class="sr-only">To do: </span>c');
  });

  it('twinkles while thinking and settles to a still star when done', () => {
    const live = render([FIXTURES.thinking]);
    expect(live).toContain('class="twinkle"');
    expect(live).toContain('class="shimmer"');
    expect(live).toContain('Thinking');
    const done = render([{ ...FIXTURES.thinking, streaming: false } as Block]);
    expect(done).toContain('<span class="twinkle" aria-hidden="true">✻</span> Thought');
    expect(done).not.toContain('shimmer');
  });

  it('keeps the Thought disclosure at the minimum target height', () => {
    const css = readFileSync(new URL('../web/src/app.css', import.meta.url), 'utf8');
    const rule = css.match(/\.thinking summary \{([^}]*)\}/)?.[1];
    expect(rule).toContain('min-height: var(--target-min)');
  });

  it('gives the tool caret a fixed cell so every row shares its columns', () => {
    const css = readFileSync(new URL('../web/src/app.css', import.meta.url), 'utf8');
    const rule = css.match(/\.tool-caret \{([^}]*)\}/)?.[1];
    expect(rule).toContain('width: var(--caret-w)');
  });

  it('sets no inline style anywhere', () => {
    const everything = render([...Object.values(FIXTURES), tool({ state: 'running' })]);
    expect(everything).not.toMatch(/\sstyle=/);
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
