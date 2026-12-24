import { describe, expect, it } from 'vitest';
import type { HfModel, HfModelDetails, HfQuant } from '../src/models/hf';
import type { LocalModel } from '../src/models/local';
import {
  count,
  type Effect,
  FIND_VALUE,
  initialState,
  type KeyResult,
  listEntries,
  type PickerKey,
  type PickerState,
  pickerEvent,
  pickerKey,
  pickerPaste,
  pickerScreen,
  resultHint,
} from '../src/ui/modelpicker';

const NOW = Date.parse('2026-12-11T12:00:00Z');

const LOCAL: LocalModel[] = [
  {
    id: 'ornith-35b-gguf',
    status: 'loaded',
    path: '/m/ornith-35b-gguf/Ornith-1.5-35B-A3B-Q4_K_M.gguf',
    size: 21.7e9,
    projector: '/m/ornith-35b-gguf/mmproj-F16.gguf',
    vision: true,
  },
  { id: 'tiny', status: 'unloaded', path: '/m/tiny/stories15M-q8_0.gguf', size: 40e6 },
];
const OTHERS = [
  { label: 'openrouter/qwen/qwen3-coder', value: 'openrouter/qwen/qwen3-coder', hint: 'hosted' },
  { label: 'Connect nvidia…', value: '__connect:nvidia', hint: 'paste an API key' },
];

const quant = (name: string, size: number | undefined, complete = true): HfQuant => ({
  name,
  files: [{ path: `M-${name}.gguf`, size }],
  size,
  complete,
});

const DETAILS: HfModelDetails = {
  id: 'ornith-ai/Ornith-1.5-9B-GGUF',
  author: 'ornith-ai',
  downloads: 4_914_842,
  likes: 2921,
  gated: false,
  license: 'mit',
  parameters: 9_197_093_888,
  contextLength: 262_144,
  architecture: 'qwen35',
  summary: 'A 9B model for agentic coding.',
  quants: [
    quant('Q2_K', 3.6e9),
    quant('Q4_K_M', 5.6e9),
    quant('Q6_K', undefined),
    quant('Q8_0', 28e9),
    quant('Q5_K_M', 7e9, false),
    quant('BF16', 40e9),
  ],
  projectors: [{ path: 'mmproj-F16.gguf', size: 9e8 }],
};

const HITS: HfModel[] = [
  {
    id: 'ornith-ai/Ornith-1.5-9B-GGUF',
    author: 'ornith-ai',
    downloads: 4_914_842,
    likes: 2921,
    createdAt: '2026-08-19T00:02:44.000Z',
  },
  { id: 'someone/Ornith-tiny-GGUF', author: 'someone', downloads: 12, likes: 0, lastModified: '2026-12-11T09:00:00Z' },
];

/** Feed keys one after another, returning the last result and every effect on the way. */
function press(state: PickerState, ...keys: (PickerKey | string)[]): KeyResult & { effects: Effect[] } {
  let r: KeyResult = { state };
  const effects: Effect[] = [];
  for (const k of keys) {
    r = pickerKey(r.state, typeof k === 'string' ? { input: k } : k);
    if (r.effect) effects.push(r.effect);
  }
  return { ...r, effects };
}

const ENTER = { input: '', enter: true };
const ESC = { input: '', escape: true };
const DOWN = { input: '', down: true };
const RIGHT = { input: '', right: true };

const start = (current = 'local/ornith-35b-gguf') => initialState(listEntries(LOCAL, OTHERS, current));
const text = (s: PickerState) =>
  pickerScreen(s, { now: NOW })
    .lines.map((l) => `${l.selected ? '❯ ' : ''}${l.text}${l.hint ? ` ${l.hint}` : ''}`)
    .join('\n');
const top = (s: PickerState) => s.stack[s.stack.length - 1];

/** The picker on the details of DETAILS, reached through Find. */
function onDetails(): PickerState {
  const { state } = press(start(), { input: '', up: true }, ENTER, ...'ornith', ENTER);
  const searched = pickerEvent(state, { kind: 'searched', seq: state.seq, results: HITS });
  const { state: fetching } = press(searched, ENTER);
  return pickerEvent(fetching, { kind: 'details', seq: fetching.seq, details: DETAILS });
}

describe('the /model list', () => {
  it('lists installed local models first, then the other choices, then Find', () => {
    const entries = listEntries(LOCAL, OTHERS, 'local/ornith-35b-gguf');
    expect(entries.map((e) => e.label)).toEqual([
      'local/ornith-35b-gguf',
      'local/tiny',
      'openrouter/qwen/qwen3-coder',
      'Connect nvidia…',
      'Find a model on Hugging Face…',
    ]);
    expect(entries[0].hint).toBe('ornith · local · free · Q4_K_M · 22 GB · loaded · vision · (current)');
    expect(entries[1].hint).toBe('local · free · Q8_0 · 40 MB');
    expect(entries.at(-1)?.value).toBe(FIND_VALUE);
  });

  it('gives a big local model its size and says nothing about whether it fits', () => {
    const big: LocalModel = { id: 'huge', status: 'unloaded', path: '/m/huge/H-Q8_0.gguf', size: 600e9 };
    expect(listEntries([big], [], '')[0].hint).toBe('local · free · Q8_0 · 600 GB');
  });

  it('filters as you type, always keeps Find, and starts the search from what was typed', () => {
    const { state } = press(start(), ...'qwen');
    expect(text(state)).toContain('openrouter/qwen/qwen3-coder');
    expect(text(state)).not.toContain('local/tiny');
    expect(text(state)).toContain('Find “qwen” on Hugging Face…');
    const { state: query } = press(state, DOWN, ENTER);
    expect(top(query)).toEqual({ name: 'query', draft: 'qwen' });
  });

  it('narrows on the facts in a row: local, remote, free or a lab name', () => {
    const others = [
      { label: 'openrouter/qwen/qwen3-coder', value: 'openrouter/qwen/qwen3-coder', hint: 'qwen · remote · free' },
      {
        label: 'openrouter/anthropic/claude-sonnet-5',
        value: 'openrouter/anthropic/claude-sonnet-5',
        hint: 'anthropic · remote · $3.00/$15.00 per M',
      },
    ];
    const typed = (word: string) => text(press(initialState(listEntries(LOCAL, others, '')), ...word).state);
    expect(typed('remote')).toContain('openrouter/qwen/qwen3-coder');
    expect(typed('remote')).toContain('openrouter/anthropic/claude-sonnet-5');
    expect(typed('remote')).not.toContain('local/tiny');
    expect(typed('local')).toContain('local/tiny');
    expect(typed('local')).not.toContain('openrouter/');
    expect(typed('free')).toContain('local/ornith-35b-gguf');
    expect(typed('free')).toContain('openrouter/qwen/qwen3-coder');
    expect(typed('free')).not.toContain('claude-sonnet-5');
    expect(typed('anthropic')).not.toContain('qwen3-coder');
  });

  it('finds a folder’s accented name, stored as macOS writes it, by the letter a keyboard types', () => {
    const others = [{ label: 'local/modèle'.normalize('NFD'), value: 'x', hint: 'local' }];
    const { state } = press(initialState(listEntries(LOCAL, others, '')), ...'modè'.normalize('NFC'));
    expect(text(state)).toContain('local/modèle'.normalize('NFD'));
    expect(text(state)).not.toContain('local/tiny');
  });

  it('switches at once to a loaded model, and loads an unloaded one first', () => {
    const loaded = press(start(), ENTER);
    expect(loaded.effect).toMatchObject({ kind: 'switch', value: 'local/ornith-35b-gguf' });
    expect(top(loaded.state).name).toBe('list');
    const unloaded = press(start(), DOWN, ENTER);
    expect(unloaded.effect).toMatchObject({ kind: 'switch', value: 'local/tiny', model: LOCAL[1] });
    expect(top(unloaded.state)).toMatchObject({ name: 'loading', id: 'tiny' });
    expect(pickerScreen(unloaded.state).title).toBe('Loading tiny…');
  });

  it('hands any other choice to the caller', () => {
    expect(press(start(), DOWN, DOWN, ENTER).effect).toEqual({ kind: 'select', value: 'openrouter/qwen/qwen3-coder' });
    expect(press(start(), '4').effect).toEqual({ kind: 'select', value: '__connect:nvidia' });
  });

  it('opens an installed model’s details with →, and only for a local model', () => {
    const r = press(start(), DOWN, RIGHT);
    expect(r.effect).toMatchObject({ kind: 'localDetails', model: LOCAL[1] });
    expect(top(r.state)).toMatchObject({ name: 'local', hfState: 'reading' });
    expect(press(start(), DOWN, DOWN, RIGHT).effect).toBeUndefined();
    expect(pickerScreen(press(start()).state).footer).toContain('→ details');
  });

  it('closes on esc, after clearing a filter first', () => {
    expect(press(start(), 'x', ESC).effect).toBeUndefined();
    expect(press(start(), 'x', ESC, ESC).effect).toEqual({ kind: 'close' });
  });
});

describe('Find', () => {
  it('searches what was typed, then lists the hits with downloads, likes and age', () => {
    const r = press(start(), { input: '', up: true }, ENTER, ...'ornith 9b', ENTER);
    expect(r.effects.at(-1)).toEqual({ kind: 'search', query: 'ornith 9b', seq: 1 });
    expect(top(r.state)).toMatchObject({ name: 'searching', query: 'ornith 9b' });
    const results = pickerEvent(r.state, { kind: 'searched', seq: 1, results: HITS });
    expect(text(results)).toBe(
      '❯ ornith-ai/Ornith-1.5-9B-GGUF ↓ 4.9M · ♥ 2.9k · 3mo ago\nsomeone/Ornith-tiny-GGUF ↓ 12 · ♥ 0 · 3h ago',
    );
  });

  it('empties the search, and the list’s filter, on ctrl+u', () => {
    const CTRL_U = { input: 'u', ctrl: true };
    const query = press(start(), { input: '', up: true }, ENTER, ...'ornith', CTRL_U, ...'qwen');
    expect(top(query.state)).toEqual({ name: 'query', draft: 'qwen' });
    expect(top(press(start(), ...'tiny', CTRL_U).state)).toMatchObject({ name: 'list', filter: '' });
  });

  it('adds a paste to the search or the list’s filter, and nowhere else', () => {
    const query = press(start(), { input: '', up: true }, ENTER, ...'ornith ').state;
    expect(top(pickerPaste(query, '35b'))).toEqual({ name: 'query', draft: 'ornith 35b' });
    expect(top(pickerPaste(press(start(), DOWN).state, '1'))).toMatchObject({ name: 'list', filter: '1', cursor: 0 });
    const details = onDetails();
    expect(pickerPaste(details, 'q4')).toBe(details);
  });

  it('ignores an empty query and a stale answer', () => {
    const q = press(start(), { input: '', up: true }, ENTER, ' ', ENTER);
    expect(q.effects).toEqual([]);
    const r = press(q.state, 'x', ENTER, ESC, ENTER);
    // The first search (seq 1) was left; its answer arriving now must not replace the second one's view.
    expect(pickerEvent(r.state, { kind: 'searched', seq: 1, results: HITS })).toBe(r.state);
  });

  it('goes back to the query on esc while searching, stopping the search', () => {
    const r = press(start(), { input: '', up: true }, ENTER, 'x', ENTER, ESC);
    expect(r.effect).toEqual({ kind: 'cancel' });
    expect(top(r.state)).toEqual({ name: 'query', draft: 'x' });
  });

  it('shows a failed search under the query, ready to try again', () => {
    const r = press(start(), { input: '', up: true }, ENTER, 'x', ENTER);
    const failed = pickerEvent(r.state, { kind: 'failed', seq: r.state.seq, message: 'Hugging Face is down' });
    expect(top(failed)).toEqual({ name: 'query', draft: 'x' });
    expect(text(failed)).toContain('Hugging Face is down');
  });

  it('says when nothing matches', () => {
    const r = press(start(), { input: '', up: true }, ENTER, 'zzz', ENTER);
    expect(text(pickerEvent(r.state, { kind: 'searched', seq: 1, results: [] }))).toContain('No GGUF models match');
  });

  it('formats counts compactly', () => {
    expect([count(12), count(2921), count(49_000), count(4_914_842), count(49_148_420)]).toEqual([
      '12',
      '2.9k',
      '49k',
      '4.9M',
      '49M',
    ]);
    expect(resultHint({ id: 'a/b', author: 'a', downloads: 0, likes: 0 }, NOW)).toBe('↓ 0 · ♥ 0');
  });
});

describe('a repo’s details', () => {
  it('shows the summary, the facts and each complete quant with its size', () => {
    const s = onDetails();
    expect(pickerScreen(s).title).toBe('ornith-ai/Ornith-1.5-9B-GGUF');
    expect(text(s)).toBe(
      [
        'A 9B model for agentic coding.',
        '9.2B parameters · 256K context · license mit · architecture qwen35',
        '↓ 4.9M · ♥ 2.9k',
        '',
        'Q2_K      3.6 GB',
        '❯ Q4_K_M    5.6 GB',
        'Q6_K    size unknown',
        'Q8_0       28 GB',
        'BF16       40 GB',
        '',
        '[ ] with vision projector (v)',
      ].join('\n'),
    );
    expect(text(s)).not.toContain('Q5_K_M');
  });

  it('says a gated repo needs its terms accepted and HF_TOKEN', () => {
    const { state } = press(start(), { input: '', up: true }, ENTER, 'g', ENTER);
    const r = press(pickerEvent(state, { kind: 'searched', seq: 1, results: HITS }), ENTER);
    const gated = pickerEvent(r.state, { kind: 'details', seq: 2, details: { ...DETAILS, gated: true } });
    expect(text(gated)).toContain(
      'Gated: accept its terms at huggingface.co/ornith-ai/Ornith-1.5-9B-GGUF and set HF_TOKEN',
    );
  });

  it('downloads the chosen quant, with the projector when ticked', () => {
    const r = press(onDetails(), 'v', ENTER);
    expect(text(press(onDetails(), 'v').state)).toContain('[x] with vision projector');
    expect(r.effect).toEqual({
      kind: 'pull',
      repo: 'ornith-ai/Ornith-1.5-9B-GGUF',
      quant: 'Q4_K_M',
      projector: true,
      seq: r.state.seq,
    });
    expect(top(r.state)).toMatchObject({ name: 'pulling', quant: 'Q4_K_M' });
  });

  it('downloads the largest quant on the first enter, without a warning about memory', () => {
    const once = press(onDetails(), DOWN, DOWN, DOWN, ENTER);
    expect(once.effect).toMatchObject({ kind: 'pull', quant: 'BF16' });
    expect(once.state.message).toBeUndefined();
  });

  it('goes back to the results on esc', () => {
    expect(top(press(onDetails(), ESC).state).name).toBe('results');
  });
});

describe('a download', () => {
  const pulling = () => press(onDetails(), ENTER).state;

  it('shows its progress line', () => {
    const s = pulling();
    const next = pickerEvent(s, { kind: 'progress', seq: s.seq, line: 'Q4_K_M  ▕█████░░░░░▏ 50%' });
    expect(text(next)).toBe('Q4_K_M  ▕█████░░░░░▏ 50%');
    expect(pickerScreen(next).footer).toContain('esc stop');
  });

  it('stops on esc, keeps the parts, and says how to resume', () => {
    const r = press(pulling(), ESC);
    expect(r.effect).toEqual({ kind: 'cancel' });
    expect(text(r.state)).toContain('Stopping…');
    expect(press(r.state, ESC).effect).toBeUndefined();
    const stopped = pickerEvent(r.state, { kind: 'stopped', seq: r.state.seq, folder: '/tmp/models' });
    expect(top(stopped).name).toBe('details');
    expect(text(stopped)).toContain('kept as .part files in /tmp/models: choose Q4_K_M again to resume');
  });

  it('goes back to the details with the reason when it fails', () => {
    const s = pulling();
    const failed = pickerEvent(s, { kind: 'failed', seq: s.seq, message: 'Not enough disk space' });
    expect(top(failed).name).toBe('details');
    expect(text(failed)).toContain('Not enough disk space');
  });

  it('offers to switch to the new model once done, with the router note', () => {
    const s = pulling();
    const done = pickerEvent(s, {
      kind: 'pulled',
      seq: s.seq,
      id: 'ornith-1.5-9b-q4_k_m',
      dir: '/tmp/models/ornith-1.5-9b-q4_k_m',
      projector: false,
      listed: true,
      note: 'Restarted llama-server so it lists the new model.',
    });
    expect(text(done)).toContain('It is local/ornith-1.5-9b-q4_k_m');
    expect(text(done)).toContain('Restarted llama-server');
    expect(pickerScreen(done).footer).toBe('enter switch to local/ornith-1.5-9b-q4_k_m · esc close');
    const sw = press(done, ENTER);
    expect(sw.effect).toMatchObject({ kind: 'switch', value: 'local/ornith-1.5-9b-q4_k_m' });
    expect(top(sw.state)).toMatchObject({ name: 'loading' });
    expect(press(done, ESC).effect).toMatchObject({ kind: 'close', notice: { tone: 'ok' } });
  });
});

describe('switching and installed models', () => {
  it('offers to switch anyway when the model fails to load', () => {
    const r = press(start(), DOWN, ENTER);
    const failed = pickerEvent(r.state, {
      kind: 'failed',
      seq: r.state.seq,
      message: 'llama-server couldn’t load tiny',
    });
    expect(pickerScreen(failed).footer).toBe('enter switch anyway · esc back');
    expect(press(failed, ENTER).effect).toEqual({ kind: 'select', value: 'local/tiny' });
    expect(top(press(failed, ESC).state).name).toBe('list');
  });

  it('shows the local facts, and the Hugging Face ones for a pulled model', () => {
    const r = press(start(), RIGHT);
    const withSource = pickerEvent(r.state, {
      kind: 'source',
      seq: r.state.seq,
      source: { repo: 'ornith-ai/Ornith-1.5-35B-A3B-GGUF', quant: 'Q4_K_M' },
    });
    expect(text(withSource)).toContain('Reading its page on Hugging Face…');
    const full = pickerEvent(withSource, { kind: 'details', seq: r.state.seq, details: DETAILS });
    expect(text(full)).toBe(
      [
        'Status   loaded',
        'File     /m/ornith-35b-gguf/Ornith-1.5-35B-A3B-Q4_K_M.gguf',
        'Size     22 GB',
        'Quant    Q4_K_M',
        'Vision   yes (mmproj-F16.gguf)',
        'From     ornith-ai/Ornith-1.5-35B-A3B-GGUF Q4_K_M',
        '',
        'A 9B model for agentic coding.',
        '9.2B parameters · 256K context · license mit · architecture qwen35',
      ].join('\n'),
    );
    expect(press(full, ENTER).effect).toMatchObject({ kind: 'switch', value: 'local/ornith-35b-gguf' });
  });

  it('says plainly when a model was not pulled by quail', () => {
    const r = press(start(), DOWN, RIGHT);
    const none = pickerEvent(r.state, { kind: 'source', seq: r.state.seq });
    expect(text(none)).toContain("Not downloaded by quail, so its Hugging Face page isn't known.");
    expect(text(none)).toContain('Vision   no');
  });
});

describe('what reaches the terminal', () => {
  const ESCAPE = /[\x1b\x07\x9b]/;

  it('cleans a folder name carrying terminal escapes, in the list and on its page', () => {
    const evil: LocalModel = { id: 'evil\x1b]0;pwned\x07name', status: 'unloaded', path: '/m/evil/E-Q4_K_M.gguf' };
    const entries = listEntries([evil], [], '');
    expect(entries[0].label).not.toMatch(ESCAPE);
    const list = pickerScreen(initialState(entries));
    const page = pickerScreen(press(initialState(entries), RIGHT).state);
    for (const s of [list, page])
      for (const t of [s.title, s.footer, ...s.lines.flatMap((l) => [l.text, l.hint ?? ''])])
        expect(t).not.toMatch(ESCAPE);
    expect(page.title).toBe('local/evilname');
  });

  it('flattens a message that spans lines', () => {
    const r = press(start(), { input: '', up: true }, ENTER, 'x', ENTER);
    const failed = pickerEvent(r.state, {
      kind: 'failed',
      seq: r.state.seq,
      message: 'No quant Q9 here. It has:\n  Q4_K_M 5 GB',
    });
    const lines = pickerScreen(failed).lines.map((l) => l.text);
    expect(lines).toContain('No quant Q9 here. It has:   Q4_K_M 5 GB');
  });

  it('cuts list rows to the width, and shows as many rows as the height allows', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ label: `m${i}`, value: `m${i}`, hint: 'x'.repeat(200) }));
    const s = pickerScreen(initialState(listEntries([], many, '')), { width: 60, visible: 5 });
    const rows = s.lines.filter((l) => l.selected !== undefined);
    expect(rows).toHaveLength(5);
    const row = (l: { text: string; hint?: string }) => `${l.text}${l.hint ? ` ${l.hint}` : ''}`;
    for (const l of rows) expect(row(l).length).toBeLessThanOrEqual(60);
    expect(rows[0].hint?.endsWith('…')).toBe(true);
    const q = pickerScreen(onDetails(), { width: 20 });
    for (const l of q.lines.filter((x) => x.selected !== undefined)) expect(row(l).length).toBeLessThanOrEqual(20);
  });
});

describe('the current local model', () => {
  it('stays in the list when it is not in the folder', () => {
    const entries = listEntries(LOCAL, [], 'local/gone');
    expect(entries.map((e) => e.label)).toContain('local/gone');
    expect(entries.find((e) => e.label === 'local/gone')?.hint).toBe(
      'local · free · not in the models folder · (current)',
    );
    expect(listEntries(LOCAL, [], 'openrouter/x/y').map((e) => e.label)).not.toContain('openrouter/x/y');
  });
});

describe('after a download', () => {
  const pulling = () => press(onDetails(), ENTER).state;

  it('says the download is done while llama-server is checked, and esc closes saying so', () => {
    const s = pulling();
    const checking = pickerEvent(s, { kind: 'downloaded', seq: s.seq, id: 'ornith-1.5-9b-q4_k_m' });
    expect(text(checking)).toContain('Downloaded. Checking llama-server…');
    expect(pickerScreen(checking).footer).toBe('esc close (the download is done)');
    expect(press(checking, ESC).effect).toEqual({
      kind: 'close',
      notice: {
        text: 'Downloaded local/ornith-1.5-9b-q4_k_m: /model local/ornith-1.5-9b-q4_k_m switches to it',
        tone: 'ok',
      },
    });
  });

  it('switches without loading when llama-server could not be restarted to list it, keeping the note', () => {
    const s = pulling();
    const note = 'llama-server reads the models folder only when it starts: restart it.';
    const done = pickerEvent(s, {
      kind: 'pulled',
      seq: s.seq,
      id: 'new',
      dir: '/m/new',
      projector: false,
      listed: false,
      note,
    });
    expect(press(done, ENTER).effect).toEqual({
      kind: 'select',
      value: 'local/new',
      notice: { text: note, tone: 'info' },
    });
  });

  it('says the old model may be gone when the wait for a load is stopped', () => {
    const r = press(start(), DOWN, ENTER, ESC);
    expect(r.effect).toEqual({ kind: 'cancel' });
    expect(text(r.state)).toContain(
      'Stopped waiting for tiny. llama-server may already have unloaded the model you were using',
    );
  });
});
