import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import chalk from 'chalk';
import { renderToString } from 'ink';
import { createElement } from 'react';
import stringWidth from 'string-width';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLinks } from '../src/links';
import { readEffect } from '../src/store/assistant';
import { compactSummary, ThoughtLine, ToolLine } from '../src/ui/components';
import { compactTurns } from '../src/ui/items';
import { theme } from '../src/ui/theme';
import {
  assistantAtWork,
  assistantGone,
  became,
  goingOut,
  mail,
  mayDo,
  propose,
  reminder,
} from './fakes/assistant-rows';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('../src/tools/assistant/effecttools', async (real) =>
  (await import('./fakes/effect-tools')).withFakeTools(await real()),
);
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
const render = (props: Record<string, unknown>, columns: number) =>
  plain(renderToString(createElement(ToolLine, props as never), { columns }));

const longCurl = `curl -sSL https://example.com/a/very/long/path/${'segment-'.repeat(20)}end`;

describe('a tool line wider than the terminal', () => {
  // The dot and the verb are flex children that shrank with the label: a 2-column dot got 1 column and wrapped.
  it('keeps the dot, the verb and a space before the label on one line', () => {
    const out = render({ name: 'run_command', label: 'cd sign_in && npm install', risk: 'exec' }, 30);
    const lines = out.split('\n');
    expect(lines[0].startsWith('● Run cd')).toBe(true);
    expect(lines.slice(0, -1).every((l) => l.trim() !== '')).toBe(true);
    expect(lines.at(-1)).toBe('');
  });

  it('cuts a long label to one line with an ellipsis, and keeps the result under it', () => {
    const out = render(
      { name: 'run_command', label: longCurl, risk: 'exec', result: { output: 'x', summary: 'exit 0' } },
      40,
    );
    const lines = out.split('\n');
    expect(lines[0].startsWith('● Run curl')).toBe(true);
    expect(lines[0]).toContain('…');
    expect(stringWidth(lines[0])).toBeLessThanOrEqual(40);
    expect(lines[1].startsWith('  ⎿')).toBe(true);
  });

  it('cuts a long label to one line when there is no result yet', () => {
    const out = render({ name: 'run_command', label: longCurl, risk: 'exec' }, 40);
    const lines = out.split('\n');
    expect(lines[0].startsWith('● Run curl')).toBe(true);
    expect(lines[0]).toContain('…');
    expect(stringWidth(lines[0])).toBeLessThanOrEqual(40);
  });

  it('keeps the spinner, the verb and the elapsed time of a running tool on one line', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:10Z'));
    try {
      const since = Date.now() - 5000;
      const out = render({ name: 'run_command', label: longCurl, risk: 'exec', running: true, since, frame: 0 }, 30);
      const first = out.split('\n')[0];
      expect(first).toMatch(/^\S Run /);
      expect(first.endsWith('5s')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a place or route result', () => {
  const map = {
    kind: 'map',
    points: [
      { lat: 45.5223, lon: -122.6734, label: 'Stumptown Coffee' },
      { lat: 45.5194, lon: -122.6815, label: 'Case Study Coffee' },
    ],
    origin: { lat: 45.52025, lon: -122.67419, label: 'Portland, Oregon', you: true },
  };
  const url = 'https://maps.apple.com/?ll=45.52230,-122.67340&q=Stumptown%20Coffee';
  const props = (result: Record<string, unknown>) => ({ name: 'places', label: 'coffee', risk: 'network', result });
  const raw = (p: Record<string, unknown>) => renderToString(createElement(ToolLine, p as never), { columns: 120 });

  it('gets one line under its summary that opens it in Maps, as a link when links are on', () => {
    setLinks('on');
    try {
      const out = raw(props({ output: 'text', summary: '2 found', map }));
      expect(out).toContain(`\x1b]8;;${url}\x07`);
      const lines = plain(out).split('\n');
      expect(lines[1]).toBe('  ⎿ 2 found');
      expect(lines[2]).toBe('    Open in Maps: Stumptown Coffee (first of 2)');
      expect(lines[3]).toBe('');
    } finally {
      setLinks('off');
    }
  });

  it('writes the address out when links are off', () => {
    setLinks('off');
    const lines = render(props({ output: 'text', summary: '2 found', map }), 120).split('\n');
    expect(lines[2]).toBe(`    Open in Maps: Stumptown Coffee (first of 2) ${url}`);
  });

  it('shows the line again for a result replayed from a saved conversation', () => {
    setLinks('off');
    const out = render(props({ output: '', summary: 'earlier', map }), 120);
    expect(out).toContain('Open in Maps: Stumptown Coffee');
  });

  it('has no such line without a map, for a failed call, or for a map that does not check out', () => {
    setLinks('off');
    expect(render(props({ output: 'text', summary: 'none found' }), 120)).not.toContain('Maps');
    expect(render(props({ output: 'No route', isError: true, map }), 120)).not.toContain('Maps');
    const bad = { ...map, points: [{ lat: 200, lon: 0, label: 'x' }] };
    expect(render(props({ output: 'text', summary: '1 found', map: bad }), 120)).not.toContain('Maps');
  });
});

describe('a result that shows images', () => {
  const props = (result: Record<string, unknown>) => ({
    name: 'generate_image',
    label: 'a quail',
    risk: 'network',
    result,
  });
  const raw = (p: Record<string, unknown>) => renderToString(createElement(ToolLine, p as never), { columns: 120 });
  const inside = join(process.cwd(), '.quail', 'images', 'x.png');
  const shownImages = [{ path: inside, mime: 'image/png' }];

  it('gets one line a picture, with the path from the folder, as a link to the file when links are on', () => {
    setLinks('on');
    try {
      const out = raw(props({ output: 'text', summary: 'made 1', shownImages }));
      expect(out).toContain(`\x1b]8;;${pathToFileURL(inside).href}\x07`);
      expect(plain(out).split('\n')[2]).toBe('    image: .quail/images/x.png');
    } finally {
      setLinks('off');
    }
  });

  it('writes the whole path for a picture outside the folder, and shows none for a failed call', () => {
    setLinks('off');
    const outside = [{ path: '/elsewhere/y.png', mime: 'image/png' }];
    expect(render(props({ output: 'text', summary: 'made 1', shownImages: outside }), 120)).toContain(
      'image: /elsewhere/y.png',
    );
    expect(render(props({ output: 'no', isError: true, shownImages }), 120)).not.toContain('image:');
  });
});

describe('how a finished call is marked', () => {
  const edit = (result: Record<string, unknown>) => ({ name: 'edit_file', label: 'a.ts', risk: 'write', result });
  const raw = (p: Record<string, unknown>) => renderToString(createElement(ToolLine, p as never), { columns: 80 });
  let level: typeof chalk.level;
  beforeEach(() => {
    level = chalk.level;
    chalk.level = 3;
  });
  afterEach(() => {
    chalk.level = level;
  });

  it('draws a call that did its job but left a failed check with a warning triangle, in the warning colour', () => {
    const out = raw(edit({ output: 'edited', summary: 'done · 1 error', warning: true }));
    const [line, summary] = plain(out).split('\n');
    expect(line.startsWith('▲ ')).toBe(true);
    expect(summary).toBe('  ⎿ done · 1 error');
    // Ink merges the codes of neighbouring texts, so only the colour each one opens with is compared.
    const warn = chalk.hex(theme.warn)('|').split('|')[0];
    expect(out).toContain(`${warn}▲ `);
    expect(out).toContain(`${warn}done · 1 error`);
  });

  it('keeps the dot for a clean call and the cross for a failed one', () => {
    expect(plain(raw(edit({ output: 'edited', summary: 'done' }))).startsWith('● ')).toBe(true);
    expect(plain(raw(edit({ output: 'no match', summary: 'no match', isError: true }))).startsWith('✗ ')).toBe(true);
  });
});

describe('a compact tool line (code mode, ctrl+o off)', () => {
  const edit = {
    name: 'edit_file',
    label: 'src/math.js',
    risk: 'write',
    ms: 12,
    result: { output: 'ok', summary: '+3 -1', display: '- a\n+ b' },
    compact: true,
  };

  it('is one row: the verb, the label and the summary, with no result line, display or blank line', () => {
    const out = render(edit, 80);
    expect(out.split('\n')).toHaveLength(1);
    expect(out).toContain('src/math.js');
    expect(out).toContain('· +3 -1');
    expect(out).not.toContain('⎿');
    expect(out).not.toContain('- a');
  });

  it('puts the time on the row only when the call took over half a second', () => {
    expect(render({ ...edit, ms: 1800 }, 80)).toContain('· +3 -1 · 1.8s');
    expect(render(edit, 80)).not.toContain('0.0s');
  });

  it('keeps the whole result and display when not compact, as ctrl+o shows them', () => {
    const out = render({ ...edit, compact: false }, 80);
    expect(out).toContain('⎿ +3 -1');
    expect(out).toContain('- a');
  });

  it('keeps the detail of a failed call and of one that left a failed check', () => {
    const failed = render({ ...edit, result: { output: 'no match', isError: true, summary: 'no match' } }, 80);
    expect(failed).toContain('⎿ no match');
    const warned = render(
      { ...edit, result: { output: 'ok', warning: '1 error', summary: '+3 -1', display: '- a' } },
      80,
    );
    expect(warned).toContain('⎿ +3 -1');
    expect(warned).toContain('- a');
  });

  it('cuts a long label so the summary stays on the same row', () => {
    const out = render(
      { ...edit, name: 'run_command', label: longCurl, result: { output: 'x', summary: 'exit 0' } },
      40,
    );
    expect(out.split('\n')).toHaveLength(1);
    expect(out).toContain('…');
    expect(out).toContain('· exit 0');
    expect(stringWidth(out.split('\n')[0])).toBeLessThanOrEqual(40);
  });

  it('uses the first line of a multi-line summary, and "done" for none', () => {
    expect(compactSummary({ output: '', summary: 'exit 1\nsecond' } as never)).toBe('exit 1');
    expect(compactSummary({ output: '' } as never)).toBe('done');
  });
});

describe('a finished thought in code mode', () => {
  it('is left out when compact and shown otherwise', () => {
    const thought = (props: Record<string, unknown>) =>
      plain(
        renderToString(createElement(ThoughtLine, { seconds: 3.2, text: 'hmm', ...props } as never), { columns: 80 }),
      );
    expect(thought({ compact: true }).trim()).toBe('');
    expect(thought({})).toContain('Thought for 3.2s');
  });
});

describe('which turns are drawn trimmed', () => {
  it('is code mode with ctrl+o off', () => {
    expect(compactTurns('code', false)).toBe(true);
    expect(compactTurns('code', true)).toBe(false);
    for (const mode of ['work', 'chat', 'ask']) expect(compactTurns(mode, false), mode).toBe(false);
  });
});

describe('the row of a call that did something in the owner’s name', () => {
  beforeEach(assistantAtWork);
  afterEach(assistantGone);

  const added = { name: 'reminders', label: 'add Milk', risk: 'write', ms: 900 };
  /** The row of a call that names the row `effect`, by its key as the tool runner kept it unless `effectKey` says. */
  const row = (effect: number | undefined, over: object = {}, effectKey = effect && readEffect(effect)?.key) =>
    render({ ...added, result: { output: 'Added.', summary: 'added to Quail', effect, effectKey }, ...over }, 100);

  it('ends with what to type to take it back, in one row as in full', () => {
    const id = became(propose(reminder()), 'done');
    expect(row(id)).toContain(`added to Quail · 0.9s · undo: /assistant back ${id}`);
    expect(row(id, { compact: true })).toContain(`· added to Quail · 0.9s · undo: /assistant back ${id}`);
  });

  it('says how to stop what has not gone out yet', () => {
    const { id } = goingOut(mail(), mayDo());
    expect(row(id)).toContain(`· stop: /assistant back ${id}`);
  });

  it('says nothing of what can’t be taken back, was taken back, or wrote no row', () => {
    const [sent, undone] = [became(propose(mail()), 'done'), became(propose(reminder()), 'undone')];
    for (const effect of [sent, undone, 999, undefined]) expect(row(effect)).not.toContain('/assistant');
  });

  it('says nothing for a row that has the id since, as after a database was put back from an older copy', () => {
    const id = became(propose(reminder()), 'done');
    expect(row(id, {}, 'the key of an act in the copy that was replaced')).not.toContain('/assistant');
    expect(row(id, {}, '')).not.toContain('/assistant');
  });
});
