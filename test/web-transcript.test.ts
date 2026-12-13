import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SPINNER, TWINKLE } from '../src/art/motion';
import type { Block } from '../src/interaction/blocks';
import { StatusBar } from '../web/src/views/StatusBar';
import { DETAIL_FITS, groupBlocks, hasActions, LABEL_FITS, Transcript, toolHasMore } from '../web/src/views/Transcript';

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
    expect(render([FIXTURES.approval])).toMatch(/<button[^>]*>.*Yes.*<\/button>/);
    const answered = render([{ ...FIXTURES.approval, answer: 'yes' } as Block]);
    expect(answered).not.toContain('<button');
    expect(answered).toContain('Allowed');
  });

  it('keeps the approval card a labelled region, since a Card is a plain div', () => {
    expect(render([FIXTURES.approval])).toMatch(/<div[^>]*role="region"[^>]*aria-label="Approve run_command"/);
  });

  it('shows the user text as text, never as markup', () => {
    expect(render([{ ...FIXTURES.user, text: '<script>alert(1)</script>' } as Block])).toContain('&lt;script&gt;');
  });
});

describe("an answer's actions", () => {
  const withActions = (blocks: Block[]) =>
    renderToStaticMarkup(
      createElement(Transcript, {
        blocks,
        onAnswer: () => {},
        answerActions: (markdown) => createElement('button', { type: 'button' }, `share:${markdown}`),
      }),
    );

  it('puts them under a finished answer, given the Markdown it shows', () => {
    const out = withActions([FIXTURES.user, FIXTURES.assistant, FIXTURES.thinking, FIXTURES.tool]);
    expect(out.match(/class="message-actions"/g)).toHaveLength(1);
    expect(out).toContain('<div class="message-actions"><button type="button">share:Done: **all green**.</button>');
  });

  it('leaves them off an answer that is still streaming or has no words, and off when none are given', () => {
    expect(withActions([{ ...FIXTURES.assistant, streaming: true } as Block])).not.toContain('message-actions');
    expect(withActions([{ ...FIXTURES.assistant, text: ' \n' } as Block])).not.toContain('message-actions');
    expect(render([FIXTURES.assistant])).not.toContain('message-actions');
    expect(hasActions({ streaming: false, text: 'x' })).toBe(true);
  });
});

type LastOutput = { name: string; label: string; text: string };
const renderWith = (blocks: Block[], lastOutput?: LastOutput) =>
  renderToStaticMarkup(createElement(Transcript, { blocks, onAnswer: () => {}, lastOutput }));
const tool = (over: Record<string, unknown>) => ({ ...FIXTURES.tool, ...over }) as Block;
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe('tool rows, plan steps and thinking', () => {
  it('draws a short tool as a plain row with a status dot, an empty chevron slot and its words', () => {
    const out = render([FIXTURES.tool]);
    expect(out).toMatch(/<div class="tool tool-done" data-kind="tool"><div class="tool-row">/);
    expect(out).not.toContain('astryx-collapsible');
    expect(out).toContain('<span class="tool-chevron-slot" aria-hidden="true"></span>');
    expect(out).toMatch(/role="img" aria-label="Done"[^>]*data-variant="success"/);
    const running = render([tool({ state: 'running' })]);
    // Running is the terminal's braille spinner flowing through the twilight, still named for a screen reader.
    expect(running).toMatch(
      new RegExp(
        `<span class="tool-status"><span role="progressbar" aria-label="Running" class="flow-spinner tw-\\d"><span aria-hidden="true">${SPINNER[0]}</span></span></span>`,
      ),
    );
    expect(running).not.toContain('astryx-spinner');
    expect(render([tool({ state: 'error' })])).toMatch(/role="img" aria-label="Failed"[^>]*data-variant="error"/);
  });

  it("shimmers a running tool's name, said once, and leaves a finished one plain", () => {
    const out = render([tool({ state: 'running', ms: undefined, progress: 'reading' })]);
    expect(out).toContain(
      '<span class="tool-cell tool-name"><span class="shimmer"><span class="sr-only">read_file</span>',
    );
    expect(count(out, 'read_file')).toBe(1);
    const letters = out.match(
      /<span class="shimmer"><span class="sr-only">read_file<\/span><span aria-hidden="true">(.*?)<\/span><\/span><\/span>/,
    )?.[1];
    expect(letters?.replace(/<[^>]+>/g, '')).toBe('read_file');
    expect(out).toContain('reading');
    for (const state of ['done', 'error']) {
      const finished = render([tool({ state })]);
      expect(finished).toContain('<span class="tool-cell tool-name">read_file</span>');
      expect(finished).not.toMatch(/shimmer|flow-spinner|aria-hidden="true">.<\/span>/);
    }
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
    expect(out).not.toContain('tool-chevron-slot');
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

  it('shows plan steps with a status dot each and the state in words for a screen reader', () => {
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
    expect(out).toMatch(/data-variant="success"[^>]*><\/span><\/span><span class="sr-only">Done: /);
    expect(out).toMatch(/data-variant="neutral"[^>]*><\/span><\/span><span class="sr-only">In progress: /);
    // The in-progress dot is neutral like the to-do one but pulses, so its markup differs from the to-do dot's.
    const dot = (word: string) =>
      out.match(new RegExp(`<span role="img"[^>]*></span></span><span class="sr-only">${word}`))?.[0];
    expect(dot('In progress')).not.toBe(dot('To do'));
    expect(out).toMatch(/data-variant="neutral"[^>]*><\/span><\/span><span class="sr-only">To do: /);
  });

  it('opens a thinking row with the twinkling star and a shimmering "Thinking…" while it streams', () => {
    const live = render([FIXTURES.thinking]);
    expect(live).toContain(
      `<span class="thinking-title"><span class="twinkle" aria-hidden="true">${TWINKLE[0]}</span> <span class="shimmer"><span class="sr-only">Thinking…</span><span aria-hidden="true">`,
    );
    expect(count(live, 'Thinking…')).toBe(1);
    expect(live).not.toContain('role="progressbar"');
    expect(live).not.toContain('astryx-spinner');
    expect(live).toContain('aria-expanded="true"');
    expect(live).toContain('Weighing two fixes');
  });

  it('folds a finished thought to a plain "Thought", with no star and no shimmer', () => {
    const done = render([{ ...FIXTURES.thinking, streaming: false } as Block]);
    expect(done).toContain('<span class="thinking-title">Thought</span>');
    expect(done).not.toContain('Thinking…');
    expect(done).not.toMatch(/twinkle|shimmer|role="progressbar"/);
    expect(done).toContain('aria-expanded="false"');
  });

  it('draws notices, compaction and escalation as system messages and the owner as a purple bubble', () => {
    const out = render([FIXTURES.user, FIXTURES.notice, FIXTURES.compaction, FIXTURES.escalation]);
    expect(count(out, 'astryx-chat-system-message')).toBe(3);
    expect(out).toContain('data-sender="user"');
    expect(out).toMatch(/class="astryx-chat-message-bubble[^"]*user-bubble"/);
    expect(render([FIXTURES.assistant])).toContain('data-sender="assistant"');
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
    const slot = rule('.tool-chevron-slot');
    expect(slot).toMatch(/width:\s*var\(--spacing-\d+\)/);
    expect(slot).toMatch(/flex:\s*none/);
    expect(css).toMatch(/\.tool \.astryx-collapsible-trigger > \.astryx-icon[^{]*\{[^}]*width:\s*var\(--spacing-\d+\)/);
  });

  it('paints a code block on the muted background, which stays visible on the light theme, with a readable label', () => {
    expect(rule('.code-block')).toMatch(/background-color:\s*var\(--color-background-muted\)/);
    expect(rule('.code-head')).toMatch(/font-size:\s*var\(--font-size-sm\)/);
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
  it('shows mode, model, auto, plan mode and context use', () => {
    const out = renderToStaticMarkup(
      createElement(StatusBar, {
        status: { mode: 'code', model: 'ornith', auto: true, planMode: true, busy: false },
        context: { used: 12000, limit: 32768 },
      }),
    );
    for (const text of ['code', 'ornith', 'auto', 'plan', '37%']) expect(out).toContain(text);
  });

  it('wears the mode as a badge the stylesheet tints purple', () => {
    const out = renderToStaticMarkup(
      createElement(StatusBar, { status: { mode: 'ask', model: 'm', auto: false } as never }),
    );
    expect(out).toMatch(/class="[^"]*mode-badge[^"]*"[^>]*>.*?>ask</);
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
    expect(bar(false)).toMatch(/<button[^>]*aria-pressed="false"[^>]*>.*?>auto<\/span>/);
    expect(bar(true)).toMatch(
      /<button[^>]*aria-pressed="false"[^>]*(disabled=""|aria-disabled="true")[^>]*>.*?>auto<\/span>/,
    );
  });
});
