import { describe, expect, it } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import type { CardDisplay } from '../src/interaction/card';
import type { FinanceDisplay } from '../src/interaction/finance';
import type { MapDisplay } from '../src/interaction/map';
import type { RequestStat, TurnStats, TurnStatsState } from '../src/interaction/turnstats';
import type { WeatherDisplay } from '../src/interaction/weather';
import {
  type ActivityRow,
  type AnswerRow,
  DETAIL_FITS,
  groupBlocks,
  LABEL_FITS,
  type RowsInput,
  type ToolCallRow,
  type ToolPiece,
  type ToolsRow,
  type TranscriptPart,
  type TranscriptRow,
  toolHasMore,
  transcriptParts,
  transcriptRows,
} from '../web/src/rows';
import { hasActions } from '../web/src/turnfoot';

const t = 't1';
const user = { id: 'a', kind: 'user', turnId: t, text: 'Fix the parser' } as Block;
const answer = {
  id: 'b',
  kind: 'assistant',
  turnId: t,
  text: 'Done: **all green**.',
  streaming: false,
  toolCalls: [],
} as Block;
const thinking = { id: 'c', kind: 'thinking', turnId: t, text: 'Weighing two fixes', streaming: true } as Block;
const read = {
  id: 'd',
  kind: 'tool',
  turnId: t,
  callId: 'c1',
  name: 'read_file',
  label: 'src/parser.ts',
  state: 'done',
  ms: 8,
  summary: 'read 3 lines',
} as Block;
const plan = {
  id: 'e',
  kind: 'plan',
  turnId: t,
  steps: [
    { text: 'Write the test', status: 'done' },
    { text: 'Fix it', status: 'in_progress' },
  ],
} as Block;
const notice = { id: 'f', kind: 'notice', turnId: t, text: 'Remembered 2 things about you.', ends: false } as Block;
const compaction = { id: 'g', kind: 'compaction', turnId: t, state: 'done', before: 0.867 } as Block;
const escalation = {
  id: 'h',
  kind: 'escalation',
  turnId: t,
  from: 'small',
  to: 'big',
  reason: 'two failed edits',
} as Block;
const approval = {
  id: 'i',
  kind: 'approval',
  turnId: t,
  decisionId: 'd1',
  tool: 'run_command',
  label: 'npm test',
  risk: 'exec',
  choices: ['yes', 'always', 'no'],
} as Block;

const tool = (over: Record<string, unknown>) => ({ ...read, ...over }) as Block;
const words = (id: string, text: string, toolCalls: string[] = []) => ({ ...answer, id, text, toolCalls }) as Block;
const rows = (blocks: Block[], o: Partial<RowsInput> = {}) =>
  transcriptRows({ blocks, mode: 'work', live: false, ...o });
const chat = (blocks: Block[], o: Partial<RowsInput> = {}) => rows(blocks, { mode: 'chat', ...o });
const kinds = (list: readonly TranscriptRow[]) => list.map((r) => r.kind);
const ofKind = <K extends TranscriptRow['kind']>(list: readonly TranscriptRow[], kind: K) =>
  list.filter((r): r is Extract<TranscriptRow, { kind: K }> => r.kind === kind);
const activity = (list: readonly TranscriptRow[]): ActivityRow => {
  const [line] = ofKind(list, 'activity');
  if (!line) throw new Error('no activity line');
  return line;
};
const answerRow = (list: readonly TranscriptRow[], id = 'b'): AnswerRow | undefined =>
  ofKind(list, 'assistant').find((r) => r.id === id);
/** Every tool call's row in a tools row, those folded into a run included. */
const calls = (row: ToolsRow): ToolCallRow[] =>
  row.pieces.flatMap((p) =>
    p.kind === 'run' ? p.steps.flatMap((s) => (s.kind === 'call' ? [s.call] : [])) : [p.call],
  );
/** What a run's line opens to: a call by its id, an aside by its id in quotes. */
const opened = (piece: ToolPiece) =>
  piece.kind === 'run' ? piece.steps.map((s) => (s.kind === 'call' ? s.call.id : `"${s.answer.id}"`)) : [];
const onlyCall = (list: readonly TranscriptRow[]): ToolCallRow => {
  const [group] = ofKind(list, 'tools');
  return calls(group)[0];
};

describe('the transcript rows', () => {
  it('gives each block kind a row of its kind, a tool call a group of tools', () => {
    const blocks = [user, answer, thinking, read, plan, notice, compaction, escalation, approval];
    expect(kinds(rows(blocks))).toEqual([
      'user',
      'assistant',
      'thinking',
      'tools',
      'plan',
      'notice',
      'compaction',
      'escalation',
      'approval',
    ]);
  });

  it('groups a run of tool calls into one row, one call each', () => {
    const second = tool({ id: 'd2', callId: 'c2', label: 'src/lexer.ts' });
    const groups = groupBlocks([user, read, second, answer]);
    expect(groups.map((g) => (Array.isArray(g) ? g.length : g.kind))).toEqual(['user', 2, 'assistant']);
    const list = rows([read, second]);
    expect(kinds(list)).toEqual(['tools']);
    expect(calls(list[0] as ToolsRow).map((c) => c.id)).toEqual(['d', 'd2']);
  });

  it('draws no row for a reply with no words, which then does not part the tool calls either side of it', () => {
    const silent = words('b0', '', ['read_file']);
    expect(kinds(rows([user, silent, read, answer]))).toEqual(['user', 'tools', 'assistant']);
    const two = rows([read, silent, tool({ id: 'd2', callId: 'c2' })]);
    expect(kinds(two)).toEqual(['tools']);
    expect(calls(two[0] as ToolsRow)).toHaveLength(2);
  });

  it('draws no row for a plan call that worked, since the plan list shows it, and keeps one that failed', () => {
    const planCall = (over: Record<string, unknown>) =>
      tool({ id: 'p', callId: 'cp', name: 'plan', label: '4 steps', summary: '0/4 done', ...over });
    for (const state of ['done', 'running']) {
      expect(kinds(rows([user, planCall({ state }), plan])), state).toEqual(['user', 'plan']);
    }
    // Left out, it does not part the tool calls either side of it.
    const second = tool({ id: 'd2', callId: 'c2', label: 'src/lexer.ts' });
    const groups = groupBlocks([read, planCall({}), second, plan]);
    expect(groups.map((g) => (Array.isArray(g) ? g.map((b) => b.id) : g.kind))).toEqual([['d', 'd2'], 'plan']);
    // A failure is not in the plan list, so its row stays.
    const failed = rows([planCall({ state: 'error', summary: 'step 9 does not exist' }), plan]);
    expect(kinds(failed)).toEqual(['tools', 'plan']);
    expect(onlyCall(failed).detail).toBe('step 9 does not exist');
    // With no plan list in its turn there is nothing it echoes: an MCP server's tool named plan keeps its row.
    expect(onlyCall(rows([user, planCall({ label: 'trip to Skye' })])).label).toBe('trip to Skye');
  });

  it('draws no activity line for a folded turn whose only calls were plan, so nothing opens to an empty list', () => {
    const reply = words('r', '', ['plan']);
    const planCall = tool({ id: 'p', callId: 'cp', name: 'plan', label: '4 steps', summary: '0/4 done' });
    expect(kinds(chat([user, reply, planCall, plan, answer]))).toEqual(['user', 'plan', 'assistant']);
  });

  it('focuses the approval still waiting for an answer, and no other', () => {
    expect(ofKind(rows([approval]), 'approval')[0].focused).toBe(true);
    const answered = { ...approval, answer: 'yes' } as Block;
    expect(ofKind(rows([answered]), 'approval')[0].focused).toBe(false);
    const later = { ...approval, id: 'i2', decisionId: 'd2' } as Block;
    expect(ofKind(rows([approval, later]), 'approval').map((r) => r.focused)).toEqual([false, true]);
  });

  it('carries the images this page sent with a message, and none for a message sent without', () => {
    const sentImages = new Map([['a', ['iVBORw0KGgo=']]]);
    expect(ofKind(rows([user], { sentImages }), 'user')[0].sent).toEqual(['iVBORw0KGgo=']);
    expect(ofKind(rows([user], { sentImages: new Map([['zz', ['x']]]) }), 'user')[0].sent).toBeUndefined();
    expect(ofKind(rows([user]), 'user')[0].sent).toBeUndefined();
  });
});

describe('the row under an answer', () => {
  it('is there once the answer has finished with words, never while it streams', () => {
    expect(answerRow(rows([answer]))?.actions).toBe(true);
    expect(answerRow(rows([{ ...answer, streaming: true } as Block]))?.actions).toBe(false);
    // A reply with no words has no row at all (see groupBlocks).
    expect(rows([{ ...answer, text: ' \n' } as Block])).toEqual([]);
    expect(hasActions({ streaming: false, text: 'x' })).toBe(true);
  });

  describe('an aside before a tool call', () => {
    const TURN: Block[] = [
      user,
      words('n1', 'Let me read the parser first.', ['read_file']),
      tool({ id: 'd1', callId: 'c1' }),
      words('n2', 'Now the tests.', ['read_file']),
      tool({ id: 'd2', callId: 'c2' }),
      answer,
    ];

    it('is an aside, so its row has Copy alone; the answer of the turn is not', () => {
      const list = rows(TURN);
      expect(answerRow(list, 'n1')?.aside).toBe(true);
      expect(answerRow(list, 'n2')?.aside).toBe(true);
      expect(answerRow(list, 'b')?.aside).toBe(false);
    });

    it('is no aside when it is all the turn said: an answer that came with a tool call', () => {
      expect(answerRow(rows(TURN.slice(0, 3)), 'n1')?.aside).toBe(false);
    });

    it('is not taken for an answer while its turn still runs', () => {
      expect(answerRow(rows(TURN.slice(0, 3), { live: true }), 'n1')?.aside).toBe(true);
    });
  });
});

describe("a turn's steps folded into one line (chat and ask)", () => {
  const search = (id: string, label: string, over: Record<string, unknown> = {}) =>
    tool({ id, callId: id, name: 'web_search', label, summary: '5 results', ...over });
  const page = (id: string, label: string, over: Record<string, unknown> = {}) =>
    tool({ id, callId: id, name: 'fetch_url', label, summary: 'Census · 6,112 chars', ...over });
  const thought = (id: string, streaming = false) => ({ ...thinking, id, streaming }) as Block;
  const TURN: Block[] = [
    user,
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

  it('makes the whole turn the message, one line and the answer, with a summary of what was done', () => {
    const list = chat(TURN);
    expect(kinds(list)).toEqual(['user', 'activity', 'assistant']);
    const line = activity(list);
    expect(line.phase).toBe('done');
    expect(line.title).toEqual({ text: 'Searched the web 3 times, read 2 pages' });
    expect(line.firstStep).toBe('k1');
  });

  it('folds in ask and code as in chat, and not in work', () => {
    for (const mode of ['ask', 'code'])
      expect(kinds(rows(TURN, { mode })), mode).toEqual(['user', 'activity', 'assistant']);
    // In work the aside before the four calls folds into their line, and the answer keeps its row.
    expect(kinds(rows(TURN, { mode: 'work' }))).toEqual([
      'user',
      'thinking',
      'tools',
      'thinking',
      'tools',
      'thinking',
      'assistant',
    ]);
  });

  it('opens to the steps as code mode draws them, in the same order', () => {
    const steps = activity(chat(TURN)).steps;
    expect(kinds(steps)).toEqual(kinds(rows(TURN.slice(1, 11))));
    expect(kinds(steps)).toEqual(['thinking', 'tools', 'thinking', 'assistant', 'tools', 'thinking']);
    expect(ofKind(steps, 'tools').flatMap(calls)).toHaveLength(5);
    expect(answerRow(steps, 'w2')?.block.text).toBe('Let me read the report.');
  });

  it('names the step at work while the turn runs, and says what was cut off once it is not', () => {
    const running = [...TURN.slice(0, 3), search('s1', 'quail census 2026', { state: 'running', summary: undefined })];
    const live = activity(chat(running, { live: true }));
    expect(live.phase).toBe('running');
    expect(live.title).toEqual({ text: 'Searching the web for quail census 2026…' });
    const stopped = activity(chat(running));
    expect(stopped.phase).toBe('done');
    expect(stopped.title).toEqual({ text: '', unrun: '1 step stopped' });
  });

  it("says the owner's own acts (declined, stopped) apart from a failure", () => {
    const failed = page('p9', 'https://council.example.org', { state: 'error', summary: 'HTTP 503' });
    const declined = page('p8', 'https://example.org/private', { state: 'error', summary: 'declined' });
    const line = activity(chat([user, search('s9', 'hedgerows'), failed, declined, words('w9', 'Two pages failed.')]));
    expect(line.title).toEqual({ text: 'Searched the web', failed: '1 step failed', unrun: '1 step declined' });
  });

  it('waits while an approval has no answer, then runs again', () => {
    const fetching = page('p1', 'https://example.org/private', { state: 'running', summary: undefined });
    const card = { ...approval, tool: 'fetch_url', label: 'https://example.org/private' } as Block;
    const asking = chat([user, fetching, card], { live: true });
    expect(activity(asking).phase).toBe('waiting');
    expect(activity(asking).title).toEqual({ text: 'Waiting for your answer' });
    // The card is not folded while it waits: it is a row of its own after the line.
    expect(kinds(asking)).toEqual(['user', 'activity', 'approval']);
    const allowed = activity(chat([user, fetching, { ...card, answer: 'yes' } as Block], { live: true }));
    expect(allowed.phase).toBe('running');
    expect(allowed.title).toEqual({ text: 'Reading https://example.org/private…' });
  });

  it('keeps an answer that also called a tool outside the line, while the turn runs and after', () => {
    const answered = 'Here is the plan.\n\n1. Monday: census.\n2. Tuesday: hedgerows.';
    const note = tool({ id: 'n1', callId: 'n1', name: 'notes', label: 'add', summary: 'saved' });
    for (const live of [true, false]) {
      const list = chat([user, words('w1', answered, ['notes']), note, words('w2', 'Noted.')], { live });
      expect(kinds(list)).toEqual(['user', 'assistant', 'activity', 'assistant']);
      expect(activity(list).title.text).toBe('Used notes');
      expect(kinds(activity(list).steps)).toEqual(['tools']);
      expect(answerRow(list, 'w1')?.aside).toBe(false);
    }
  });

  it('shows what quail had said when an interrupted turn has no other words', () => {
    const aside = words('w1', 'Coveys are up 12%. Let me check the rest.', ['web_search']);
    const cut = search('s1', 'quail census', { state: 'error', summary: 'interrupted' });
    expect(kinds(chat([user, aside, { ...cut, state: 'running' } as Block], { live: true }))).toEqual([
      'user',
      'activity',
    ]);
    const stopped = chat([user, aside, cut]);
    expect(kinds(stopped)).toEqual(['user', 'assistant', 'activity']);
    expect(activity(stopped).title).toEqual({ text: '', unrun: '1 step stopped' });
  });

  it('says "Thinking…" while a thought streams', () => {
    expect(activity(chat([user, thought('k1', true)], { live: true })).title).toEqual({ text: 'Thinking…' });
  });

  it('opens a turn that only thought straight to the thought, with no rows inside', () => {
    const line = activity(chat([user, thought('k1'), words('w9', 'A covey is a small flock.')]));
    expect(line.title).toEqual({ text: 'Thought for a moment' });
    expect(line.thought).toBe('Weighing two fixes');
    expect(line.steps).toEqual([]);
  });

  it('leaves a turn with no steps alone', () => {
    expect(kinds(chat([user, answer]))).toEqual(['user', 'assistant']);
  });

  it("keeps the newest tool's full output reachable inside the line", () => {
    const lastOutput = { name: 'web_search', label: 'quail census 2026', text: '1. Quail count 2026 report' };
    const steps = activity(chat([user, search('s1', 'quail census 2026'), words('w9', 'Here.')], { lastOutput })).steps;
    expect(calls(ofKind(steps, 'tools')[0])[0].more).toContain('1. Quail count 2026 report');
  });

  it('is only ever running for the newest turn', () => {
    const second = { ...user, id: 'u2', turnId: 't2' } as Block;
    const list = chat([user, search('s1', 'a'), second, { ...search('s2', 'b', { state: 'running' }), turnId: 't2' }], {
      live: true,
    });
    expect(ofKind(list, 'activity').map((r) => r.phase)).toEqual(['done', 'running']);
  });
});

describe('a run of tool calls (code and work)', () => {
  const grep = tool({ id: 'g1', callId: 'g1', name: 'grep', label: '"notchCell" in .', summary: 'no matches', ms: 23 });
  const file = tool({ id: 'r1', callId: 'r1', name: 'read_file', label: 'notes.md', summary: '3 lines', ms: 1 });
  const run = (over: Record<string, unknown> = {}) =>
    tool({ id: 'c1', callId: 'c1', name: 'run_command', label: 'npm test', summary: '12 passed', ms: 4200, ...over });
  const pieces = (list: readonly TranscriptRow[]) => ofKind(list, 'tools')[0].pieces;

  it('folds three or more into one line that says what they did and how long they took together', () => {
    const [only, ...rest] = pieces(rows([user, grep, file, run(), answer]));
    expect(rest).toEqual([]);
    if (only.kind !== 'run') throw new Error('not a run');
    expect(only.words).toBe('Searched once, read 1 file, ran 1 command');
    expect(only.time).toBe('4.2 s');
    expect(opened(only)).toEqual(['g1', 'r1', 'c1']);
  });

  it('keeps a failed call on its own row after the line, and one that left a failed check', () => {
    const failed = run({ state: 'error', summary: 'exit 1: 1 failed, 11 passed' });
    const shape = (list: readonly TranscriptRow[]) =>
      pieces(list).map((p) => (p.kind === 'run' ? opened(p) : `${p.call.id}:${p.call.state}`));
    expect(shape(rows([user, grep, file, failed]))).toEqual([['g1', 'r1'], 'c1:error']);
    const warned = tool({ id: 'e1', callId: 'e1', name: 'edit_file', state: 'warning' });
    expect(shape(rows([grep, file, run(), warned]))).toEqual([['g1', 'r1', 'c1'], 'e1:warning']);
  });

  it('leaves a run of two as rows', () => {
    expect(pieces(rows([user, grep, file, answer])).map((p) => p.kind)).toEqual(['call', 'call']);
  });

  it("leaves the newest call's full output reachable inside the line", () => {
    const lastOutput = { name: 'run_command', label: 'npm test', text: 'TEST OUTPUT' };
    const [line] = pieces(rows([grep, file, run()], { lastOutput }));
    expect(calls(ofKind(rows([grep, file, run()], { lastOutput }), 'tools')[0]).at(-1)?.more).toContain('TEST OUTPUT');
    expect(line.kind).toBe('run');
  });

  it("folds nothing inside a chat turn's activity line, which has folded the turn already", () => {
    const steps = activity(chat([user, grep, file, run(), answer])).steps;
    expect(ofKind(steps, 'tools')[0].pieces.map((p) => p.kind)).toEqual(['call', 'call', 'call']);
  });
});

describe('the asides between tool calls (code and work)', () => {
  const reading = (n: number) => tool({ id: `r${n}`, callId: `r${n}`, label: `src/views/v${n}.tsx`, ms: 10 });
  const aside = (n: number) => words(`n${n}`, `Let me look at view ${n}.`, ['read_file']);
  /** The owner's message, then `rounds` rounds of an aside and two reads: how the local model works through files. */
  const narrated = (rounds: number): Block[] => [
    user,
    ...Array.from({ length: rounds }, (_, i) => [aside(i + 1), reading(2 * i + 1), reading(2 * i + 2)]).flat(),
  ];
  const shape = (list: readonly TranscriptRow[]) =>
    list.map((r) =>
      r.kind === 'tools' ? r.pieces.map((p) => (p.kind === 'run' ? opened(p) : `${p.call.id}:${p.call.state}`)) : r.id,
    );

  it('folds a turn that narrates before every two reads into one line, its asides inside in order', () => {
    const list = rows([...narrated(6), answer]);
    expect(kinds(list)).toEqual(['user', 'tools', 'assistant']);
    const [line] = ofKind(list, 'tools')[0].pieces;
    if (line.kind !== 'run') throw new Error('not a run');
    expect(line.words).toBe('Read 12 files');
    expect(line.time).toBe('120 ms');
    expect(opened(line)).toEqual([1, 2, 3, 4, 5, 6].flatMap((i) => [`"n${i}"`, `r${2 * i - 1}`, `r${2 * i}`]));
    // Inside the line an aside is drawn as an aside, with no row of buttons under it.
    const asides = line.steps.flatMap((s) => (s.kind === 'aside' ? [s.answer] : []));
    expect(asides.map((a) => [a.aside, a.actions])).toEqual(Array(6).fill([true, false]));
  });

  it('keeps a failed call among them on its own row after the line', () => {
    const blocks = narrated(3);
    blocks[3] = { ...(blocks[3] as Extract<Block, { kind: 'tool' }>), state: 'error', summary: 'no such file' };
    expect(shape(rows([...blocks, answer]))).toEqual([
      'a',
      [['"n1"', 'r1', '"n2"', 'r3', 'r4', '"n3"', 'r5', 'r6'], 'r2:error'],
      'b',
    ]);
  });

  it('keeps the newest aside out of the line while the turn runs, and folds it in once the turn is done', () => {
    const running = [...narrated(3), reading(7)].map((b) =>
      b.id === 'r7' ? ({ ...b, state: 'running', summary: undefined } as Block) : b,
    );
    expect(shape(rows(running, { live: true }))).toEqual([
      'a',
      [['"n1"', 'r1', 'r2', '"n2"', 'r3', 'r4', 'r5', 'r6']],
      'n3',
      ['r7:running'],
    ]);
    expect(shape(rows([...narrated(3), answer]))).toEqual([
      'a',
      [['"n1"', 'r1', 'r2', '"n2"', 'r3', 'r4', '"n3"', 'r5', 'r6']],
      'b',
    ]);
  });

  it('keeps the same line as its only leading aside stops being held, so an opened line stays open', () => {
    const runId = (list: readonly TranscriptRow[]) =>
      ofKind(list, 'tools').flatMap((r) => r.pieces.flatMap((p) => (p.kind === 'run' ? [p.id] : [])));
    const blocks = [user, aside(1), reading(1), reading(2), reading(3)];
    const live = runId(rows(blocks, { live: true }));
    expect(live).toHaveLength(1);
    expect(runId(rows([...blocks, answer]))).toEqual(live);
    expect(runId(rows([...blocks, aside(2), reading(4)], { live: true }))).toEqual(live);
  });

  it('draws a run too short to fold as before: each aside its own row, Copy under it', () => {
    const list = rows([...narrated(1), answer]);
    expect(shape(list)).toEqual(['a', 'n1', ['r1:done', 'r2:done'], 'b']);
    expect(answerRow(list, 'n1')).toMatchObject({ aside: true, actions: true });
  });

  it('is split by a real answer between two runs, which keeps its own row', () => {
    const found = words('found', 'Found it.\n\n- the loop\n- the guard', ['read_file']);
    const later = [aside(7), reading(7), reading(8), reading(9)];
    expect(shape(rows([...narrated(2), found, ...later, answer]))).toEqual([
      'a',
      [['"n1"', 'r1', 'r2', '"n2"', 'r3', 'r4']],
      'found',
      [['"n7"', 'r7', 'r8', 'r9']],
      'b',
    ]);
  });

  it('pulls in no aside that no call follows', () => {
    const left = words('left', 'Let me check one more thing.', ['read_file']);
    expect(shape(rows([...narrated(2), left, answer]))).toEqual([
      'a',
      [['"n1"', 'r1', 'r2', '"n2"', 'r3', 'r4']],
      'left',
      'b',
    ]);
  });

  it("leaves a chat turn's asides to its activity line", () => {
    expect(kinds(chat([...narrated(3), answer]))).toEqual(['user', 'activity', 'assistant']);
  });
});

describe('a tool call row', () => {
  it("leads with a plain verb in the call's phase, and says the tool's name when the verb hides it", () => {
    expect(onlyCall(rows([tool({ state: 'running', ms: undefined })]))).toMatchObject({
      verb: 'Reading',
      sayName: true,
      detail: 'running',
    });
    expect(onlyCall(rows([tool({ state: 'running', progress: 'reading' })])).detail).toBe('reading');
    for (const state of ['done', 'warning', 'error']) {
      expect(onlyCall(rows([tool({ state })])).verb, state).toBe('Read');
    }
    expect(onlyCall(rows([tool({ name: 'github__create_issue', label: 'bug' })]))).toMatchObject({
      verb: 'Used github__create_issue',
      sayName: false,
    });
  });

  it('words a call that never ran (declined, or stopped before it ran) by what it would have done', () => {
    const declined = onlyCall(
      rows([tool({ name: 'edit_file', label: 'src/a.ts', state: 'error', summary: 'declined' })]),
    );
    expect(declined).toMatchObject({ verb: 'Edit', detail: 'declined' });
    const stopped = rows([tool({ name: 'run_command', state: 'error', summary: 'interrupted' })]);
    expect(onlyCall(stopped).verb).toBe('Run');
    // A call that ran and failed did what its verb says.
    expect(onlyCall(rows([tool({ name: 'run_command', state: 'error', summary: 'exit 1' })])).verb).toBe('Ran');
  });

  it('writes its time with a space before the unit, and none when it is not known', () => {
    const time = (ms?: number) => onlyCall(rows([tool({ ms })])).time;
    expect(time(23)).toBe('23 ms');
    expect(time(4200)).toBe('4.2 s');
    expect(time(75_000)).toBe('1 min 15 s');
    expect(time(undefined)).toBe('');
  });

  it('opens only when it has more to show: a long label whole, or the last output with the full call', () => {
    expect(onlyCall(rows([read])).more).toBeUndefined();
    const label = 'x'.repeat(200);
    expect(onlyCall(rows([tool({ label })])).more).toBe(`read_file ${label}\nread 3 lines`);
    const lastOutput = { name: 'read_file', label: 'src/parser.ts', text: 'PARSER BODY' };
    expect(onlyCall(rows([read], { lastOutput })).more).toBe('read_file src/parser.ts\nread 3 lines\n\nPARSER BODY');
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

  it('gives the last output to the last tool row only, when its name and label match', () => {
    const second = tool({ id: 'd2', callId: 'c2', label: 'src/lexer.ts' });
    const output = { name: 'read_file', label: 'src/lexer.ts', text: 'LEXER BODY' };
    const more = (lastOutput: typeof output, blocks = [read, second]) =>
      calls(ofKind(rows(blocks, { lastOutput }), 'tools')[0]).map((c) => c.more);
    expect(more(output)).toEqual([undefined, 'read_file src/lexer.ts\nread 3 lines\n\nLEXER BODY']);
    // The same output offered for the first row, or for a different name, is not shown.
    expect(more({ ...output, label: 'src/parser.ts' })).toEqual([undefined, undefined]);
    expect(more({ ...output, name: 'grep' })).toEqual([undefined, undefined]);
    expect(more(output, [read])).toEqual([undefined]);
  });
});

describe("a step on a turn's timeline (code and work)", () => {
  it('carries its kind, which picks its icon and its colour', () => {
    const kind = (name: string) => onlyCall(rows([tool({ name })])).kind;
    expect(['read_file', 'grep', 'run_command', 'edit_file', 'memory'].map(kind)).toEqual([
      'read',
      'search',
      'run',
      'edit',
      'other',
    ]);
  });

  it('waits while it runs and an approval of its turn has no answer: a command the sandbox stopped, a subagent', () => {
    const running = tool({ name: 'run_command', label: 'npm install', state: 'running', ms: undefined });
    const asked = { ...approval, id: 'j', label: 'npm install' } as Block;
    const waiting = (blocks: Block[]) => onlyCall(rows(blocks, { live: true })).waiting;
    expect(waiting([user, running, asked])).toBe(true);
    expect(waiting([user, running, { ...asked, answer: 'yes' } as Block])).toBe(false);
    expect(waiting([user, running])).toBe(false);
    // A step that is done no longer waits for anything, and neither does one of an earlier turn.
    expect(waiting([user, tool({ name: 'run_command' }), asked])).toBe(false);
    const later = { ...asked, turnId: 't2' } as Block;
    expect(waiting([user, running, { ...user, id: 'a2', turnId: 't2' } as Block, later])).toBe(false);
  });
});

describe('the files a turn changed (code and work)', () => {
  const edit = (id: string, label: string, summary: string, turnId = t) =>
    tool({ id, callId: id, turnId, name: 'edit_file', label, summary });
  const groups = (list: readonly TranscriptRow[]) => ofKind(list, 'tools');

  it("go under the turn's last steps, once, however many groups its asides split the steps into", () => {
    const list = rows([
      user,
      edit('e1', 'src/parser.ts', '+10 -2'),
      words('w1', 'Now the tests.', ['run_command']),
      tool({ id: 'r1', callId: 'r1', name: 'run_command', label: 'npm test' }),
      answer,
    ]);
    const [first, last] = groups(list);
    expect(first.changes).toBeUndefined();
    expect(last.changes?.files.map((f) => [f.path, f.counts])).toEqual([['src/parser.ts', { added: 10, removed: 2 }]]);
  });

  it('are none for a turn that changed no file, and none in chat or ask, which have no Changes pane', () => {
    expect(groups(rows([user, read, answer]))[0].changes).toBeUndefined();
    const blocks = [user, edit('e1', 'src/parser.ts', '+10 -2'), answer];
    expect(groups(rows(blocks, { mode: 'work' }))[0].changes?.files).toHaveLength(1);
    for (const mode of ['chat', 'ask']) {
      const steps = activity(rows(blocks, { mode })).steps;
      expect(groups(steps).map((g) => g.changes)).toEqual([undefined]);
    }
  });

  it("sit on a code turn's activity line, once, since code folds the steps into it", () => {
    const blocks = [user, edit('e1', 'src/parser.ts', '+10 -2'), edit('e2', 'src/lexer.ts', '+1 -0'), answer];
    const [line] = ofKind(rows(blocks, { mode: 'code' }), 'activity');
    expect(line.changes?.files.map((f) => f.path)).toEqual(['src/parser.ts', 'src/lexer.ts']);
    expect(line.changes?.scope).toBe('turn');
    // The steps inside the line carry none: the chips are drawn once, under the line.
    expect(ofKind(line.steps, 'tools').map((g) => g.changes)).toEqual([undefined]);
    // A chat turn has no Changes pane, so its line has none.
    expect(ofKind(rows(blocks, { mode: 'chat' }), 'activity')[0].changes).toBeUndefined();
  });

  it("open the newest turn's files in the Changes pane's last turn, and an earlier turn's in the session", () => {
    const list = rows([
      user,
      edit('e1', 'src/parser.ts', '+10 -2'),
      answer,
      { ...user, id: 'a2', turnId: 't2' } as Block,
      edit('e2', 'src/lexer.ts', '+1 -1', 't2'),
      { ...answer, id: 'b2', turnId: 't2' } as Block,
    ]);
    expect(groups(list).map((g) => g.changes?.scope)).toEqual(['session', 'turn']);
    // A newer turn that changed nothing still makes the earlier one's changes the session's.
    const quiet = rows([
      user,
      edit('e1', 'src/parser.ts', '+10 -2'),
      answer,
      { ...user, id: 'a2', turnId: 't2' } as Block,
    ]);
    expect(groups(quiet)[0].changes?.scope).toBe('session');
  });

  it('look through the blocks once for every turn together, not once for each turn', () => {
    // A long conversation: each turn's message and one edit. The block's kind is read through a counter.
    const turns = 300;
    let reads = 0;
    const counted = (block: Block): Block => {
      const { kind, ...rest } = block;
      const get = () => {
        reads++;
        return kind;
      };
      return Object.defineProperty(rest, 'kind', { get, enumerable: true }) as Block;
    };
    const blocks = Array.from({ length: turns }, (_, n) => [
      counted({ ...user, id: `u${n}`, turnId: `t${n}` } as Block),
      counted(edit(`e${n}`, `src/f${n}.ts`, '+1 -0', `t${n}`)),
    ]).flat();
    const list = rows(blocks);
    expect(groups(list).filter((g) => g.changes)).toHaveLength(turns);
    // Every other step reads a block's kind a few times; a pass over every block for each turn reads it 600 times.
    expect(reads / blocks.length).toBeLessThan(50);
  });

  it('count the files of a run folded into one line too', () => {
    const list = rows([
      user,
      edit('e1', 'src/a.ts', '+1 -0'),
      edit('e2', 'src/b.ts', '+2 -0'),
      edit('e3', 'src/c.ts', '+3 -0'),
      answer,
    ]);
    const [group] = groups(list);
    expect(group.pieces.map((p) => p.kind)).toEqual(['run']);
    expect(group.changes?.files.map((f) => f.name)).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });
});

describe('thoughts, plans and system lines', () => {
  it('titles a thought "Thinking…" while it streams, how long it took once done', () => {
    const title = (over: Record<string, unknown>) => ofKind(rows([{ ...thinking, ...over } as Block]), 'thinking')[0];
    expect(title({})).toMatchObject({ streaming: true, title: 'Thinking…', text: 'Weighing two fixes' });
    expect(title({ streaming: false, ms: 4200 }).title).toBe('Thought for 4 s');
    expect(title({ streaming: false, ms: 600 }).title).toBe('Thought for a moment');
    // A thought whose frames carried no times says only that it happened.
    expect(title({ streaming: false }).title).toBe('Thought');
  });

  it("carries the plan's steps as they are", () => {
    expect(ofKind(rows([plan]), 'plan')[0].steps).toEqual((plan as Extract<Block, { kind: 'plan' }>).steps);
  });

  it('makes a notice a warning unless the engine marks it as information', () => {
    expect(rows([notice])[0]).toMatchObject({ kind: 'notice', tone: 'warn', text: 'Remembered 2 things about you.' });
    // In the order it is written, as the terminal draws it.
    const marked = { ...notice, text: 'Could not read a\u202Eb.txt' } as Block;
    expect(rows([marked])[0]).toMatchObject({ text: 'Could not read ab.txt' });
    expect(rows([{ ...notice, tone: 'info' } as Block])[0]).toMatchObject({ tone: 'info' });
  });

  it('makes a compaction information and a switch of model a warning, as the terminal does', () => {
    expect(rows([compaction, escalation])).toMatchObject([
      { kind: 'compaction', tone: 'info', text: 'Summarized the earlier conversation. The context was 87% full.' },
      { kind: 'escalation', tone: 'warn', text: 'Switched from small to big: two failed edits.' },
    ]);
  });

  it('says how full the context was before a compaction as a share, never a count of tokens', () => {
    const line = (over: object) => (rows([{ ...compaction, ...over } as Block])[0] as { text: string }).text;
    expect(line({ before: 1.04 })).toBe('Summarized the earlier conversation. The context was 104% full.');
    expect(line({ before: undefined })).toBe('Summarized the earlier conversation.');
    expect(line({ state: 'running', before: undefined })).toBe('Making room: summarizing the earlier conversation…');
  });
});

describe('the map a turn found', () => {
  const CAFES: MapDisplay = {
    kind: 'map',
    points: [
      { lat: 45.5226, lon: -122.6814, label: 'Stumptown' },
      { lat: 45.5191, lon: -122.6795, label: 'Heart' },
    ],
    origin: { lat: 45.520247, lon: -122.674194, label: 'Portland, Oregon', you: true },
  };
  const HERE: MapDisplay = { kind: 'map', points: [], origin: CAFES.origin };
  const places = (id: string, over: Record<string, unknown> = {}) =>
    tool({ id, callId: id, name: 'places', label: 'coffee', summary: '2 found', map: CAFES, ...over });
  const reply = words('w', 'Stumptown is the closest.');

  it('goes under its tool row where every step is a row (code and work)', () => {
    const list = rows([user, places('p1'), reply]);
    expect(kinds(list)).toEqual(['user', 'tools', 'assistant']);
    expect(ofKind(list, 'tools')[0].pieces[0].map).toEqual({ id: 'p1', map: CAFES });
  });

  it('is a row of its own in chat, after the activity line and above the answer, never in the fold', () => {
    const list = chat([user, places('p1'), reply]);
    expect(kinds(list)).toEqual(['user', 'activity', 'map', 'assistant']);
    expect(ofKind(list, 'map')[0]).toMatchObject({ id: 'map-p1', map: CAFES });
    expect(ofKind(activity(list).steps, 'tools')[0].pieces[0].map).toBeUndefined();
  });

  it('shows one map while the turn still runs, the newest found', () => {
    const route = places('r1', { name: 'route', map: { kind: 'map', points: CAFES.points, route: [] } });
    const list = chat([user, places('p1'), route, places('n', { name: 'now', map: undefined, state: 'running' })], {
      live: true,
    });
    expect(kinds(list)).toEqual(['user', 'activity', 'map']);
    expect(ofKind(list, 'map').map((r) => r.id)).toEqual(['map-r1']);
  });

  it('draws where the owner is once, on the map that has more, folded or not', () => {
    const steps = [places('h', { name: 'location', map: HERE }), places('p1')];
    expect(ofKind(chat([user, ...steps, reply]), 'map').map((r) => r.id)).toEqual(['map-p1']);
    expect(ofKind(rows([user, ...steps, reply]), 'tools')[0].pieces.flatMap((p) => p.map?.id ?? [])).toEqual(['p1']);
  });

  it('draws one map for a turn whose steps are parted, and one for each turn', () => {
    const paris: MapDisplay = { kind: 'map', points: [{ lat: 48.8584, lon: 2.2945, label: 'Tour Eiffel' }] };
    const parted = [user, places('p1'), words('m', 'Now the tower.'), notice, places('p2', { map: paris }), reply];
    const next = [{ ...user, id: 'u2', turnId: 't2' }, places('p3', { turnId: 't2' })] as Block[];
    const blocks = [...parted, ...next];
    expect(ofKind(chat(blocks), 'map').map((r) => r.id)).toEqual(['map-p2', 'map-p3']);
    const drawn = ofKind(rows(blocks), 'tools').flatMap((r) => r.pieces.flatMap((p) => p.map?.id ?? []));
    expect(drawn).toEqual(['p2', 'p3']);
  });

  it('draws none for a failed call or one still running', () => {
    const blocks = [user, places('p1', { state: 'error' }), places('p2', { state: 'running' }), reply];
    expect(ofKind(chat(blocks), 'map')).toEqual([]);
    expect(ofKind(rows(blocks), 'tools')[0].pieces.flatMap((p) => p.map ?? [])).toEqual([]);
  });
});

describe('the weather a turn fetched', () => {
  const FORECAST: WeatherDisplay = {
    kind: 'weather',
    place: 'Portland, Oregon',
    imperial: true,
    at: Date.UTC(2026, 11, 20, 17, 14),
    now: { temp: 46, feels: 43, code: 63, wind: 12, day: true },
    days: [{ date: '2026-12-20', code: 63, hi: 49, lo: 42, rain: 85, sunset: '16:30' }],
  };
  const weather = (id: string, over: Record<string, unknown> = {}) =>
    tool({ id, callId: id, name: 'weather', label: 'Portland', summary: '46°F rain', weather: FORECAST, ...over });
  const reply = words('w', 'Take an umbrella.');

  it('goes under its tool row where every step is a row (code and work)', () => {
    const list = rows([user, weather('k1'), reply]);
    expect(kinds(list)).toEqual(['user', 'tools', 'assistant']);
    expect(ofKind(list, 'tools')[0].pieces[0].weathers).toEqual([{ id: 'k1', weather: FORECAST }]);
  });

  it('is a row of its own in chat, after the activity line and above the answer, never in the fold', () => {
    const list = chat([user, weather('k1'), reply]);
    expect(kinds(list)).toEqual(['user', 'activity', 'weather', 'assistant']);
    expect(ofKind(list, 'weather')[0]).toMatchObject({ id: 'weather-k1', turnId: t, weather: FORECAST });
    expect(ofKind(activity(list).steps, 'tools')[0].pieces[0].weathers).toEqual([]);
  });

  it('comes after the maps of the same turn and before its pictures', () => {
    const map = tool({
      id: 'p1',
      callId: 'p1',
      name: 'places',
      map: { kind: 'map', points: [], origin: { lat: 1, lon: 2, label: 'Here' } },
    });
    const picture = tool({
      id: 'g1',
      callId: 'g1',
      name: 'generate_image',
      shownImages: [{ path: '/a.png', mime: 'image/png' }],
    });
    expect(kinds(chat([user, picture, weather('k1'), map, reply]))).toEqual([
      'user',
      'activity',
      'map',
      'weather',
      'images',
      'assistant',
    ]);
  });

  it('draws none for a failed call or one still running', () => {
    const blocks = [user, weather('k1', { state: 'error' }), weather('k2', { state: 'running' }), reply];
    expect(ofKind(chat(blocks), 'weather')).toEqual([]);
    expect(ofKind(rows(blocks), 'tools')[0].pieces.flatMap((p) => p.weathers)).toEqual([]);
  });
});

describe('the prices a turn fetched', () => {
  const FINANCE: FinanceDisplay = {
    kind: 'company',
    at: Date.UTC(2026, 11, 23, 21),
    symbol: 'AAPL',
    name: 'Apple Inc.',
    exchange: 'NasdaqGS',
    currency: 'USD',
    price: 342.43,
    previousClose: 341.54,
    facts: {},
    years: [],
    quarters: [],
  };
  const company = (id: string, over: Record<string, unknown> = {}) =>
    tool({ id, callId: id, name: 'company', label: 'apple', finance: FINANCE, ...over });
  const reply = words('w', 'Apple is steady.');

  it('go under their tool row where every step is a row (code and work)', () => {
    const list = rows([user, company('q1'), reply]);
    expect(kinds(list)).toEqual(['user', 'tools', 'assistant']);
    expect(ofKind(list, 'tools')[0].pieces[0].finances).toEqual([{ id: 'q1', finance: FINANCE }]);
  });

  it('are a row each in chat, after the weather and above the answer, never in the fold', () => {
    const weather = tool({
      id: 'k1',
      callId: 'k1',
      name: 'weather',
      weather: { kind: 'weather', place: 'Here', imperial: true, at: 0, days: [] },
    });
    const list = chat([user, company('q1'), weather, company('q2'), reply]);
    expect(kinds(list)).toEqual(['user', 'activity', 'weather', 'finance', 'finance', 'assistant']);
    expect(ofKind(list, 'finance')[0]).toMatchObject({ id: 'finance-q1', turnId: t, toolId: 'q1', finance: FINANCE });
    expect(ofKind(activity(list).steps, 'tools')[0].pieces.flatMap((p) => p.finances)).toEqual([]);
  });

  it('have no card for a failed call or one still running', () => {
    const blocks = [user, company('q1', { state: 'error' }), company('q2', { state: 'running' }), reply];
    expect(ofKind(chat(blocks), 'finance')).toEqual([]);
    expect(ofKind(rows(blocks), 'tools')[0].pieces.flatMap((p) => p.finances)).toEqual([]);
  });
});

describe('the cards of a turn', () => {
  const TABLE: CardDisplay = { kind: 'table', columns: [{ label: 'A' }], rows: [['x']] };
  const page = (n: number): CardDisplay => ({
    kind: 'page',
    url: `https://example.org/${n}`,
    site: 'example.org',
    title: `Page ${n}`,
    words: 10,
    minutes: 1,
  });
  const line = (n: number) => ({ expression: `${n}+0`, result: `${n}` });
  const sum = (n: number): CardDisplay => ({ kind: 'calc', lines: [line(n)] });
  const MATCHES: CardDisplay = {
    kind: 'matches',
    query: 'x',
    files: [{ path: 'src/parser.ts', hits: [{ line: 1, text: 'x' }] }],
    total: 1,
  };
  const call = (id: string, name: string, card: CardDisplay, over: Record<string, unknown> = {}) =>
    tool({ id, callId: id, name, label: id, card, ...over });
  const reply = words('w', 'Here.');
  const detail = (list: TranscriptRow[]) =>
    ofKind(list, 'tools').flatMap((row) => row.pieces.flatMap((p) => (p.kind === 'call' ? [p.call.detailCard] : [])));

  it('is under its tool row where every step is a row, and a row of its own in chat, never in the fold', () => {
    const blocks = [user, call('m1', 'mcp_db_query', TABLE), reply];
    expect(ofKind(rows(blocks), 'tools')[0].pieces[0].cards).toEqual([{ id: 'm1', card: TABLE }]);
    const list = chat(blocks);
    expect(kinds(list)).toEqual(['user', 'activity', 'card', 'assistant']);
    expect(ofKind(list, 'card')[0]).toEqual({ kind: 'card', id: 'card-m1', turnId: t, toolId: 'm1', card: TABLE });
    expect(ofKind(activity(list).steps, 'tools')[0].pieces.flatMap((p) => p.cards)).toEqual([]);
  });

  it('is one card for all the pages read and one for sums in a row, where the first was', () => {
    const blocks = [
      user,
      call('f1', 'web_fetch', page(1)),
      call('c1', 'calculate', sum(1)),
      call('c2', 'calculate', sum(2)),
      call('f2', 'web_fetch', page(2)),
      reply,
    ];
    expect(ofKind(chat(blocks), 'card').map(({ toolId, card }) => [toolId, card])).toEqual([
      ['f1', { kind: 'pages', pages: [page(1), page(2)] }],
      ['c1', { kind: 'calc', lines: [line(1), line(2)] }],
    ]);
  });

  it('is one card for a turn’s pages even where something said between them parts its steps', () => {
    const blocks = [user, call('f1', 'web_fetch', page(1)), words('w1', 'One more.'), call('f2', 'web_fetch', page(2))];
    const cards = ofKind(rows([...blocks, reply]), 'tools').flatMap((row) => row.pieces.flatMap((p) => p.cards));
    expect(cards).toEqual([{ id: 'f1', card: { kind: 'pages', pages: [page(1), page(2)] } }]);
  });

  it('is in the opened tool row and not lifted out when it belongs to the work', () => {
    const blocks = [user, call('g1', 'grep', MATCHES), reply];
    expect(ofKind(chat(blocks), 'card')).toEqual([]);
    expect(ofKind(rows(blocks), 'tools')[0].pieces[0].cards).toEqual([]);
    expect(detail(rows(blocks))).toEqual([{ card: MATCHES }]);
    // A command's table is the work's too, though a table from another tool is the answer's.
    expect(detail(rows([user, call('r1', 'run_command', TABLE), reply]))).toEqual([{ card: TABLE }]);
    expect(detail(rows([user, call('m1', 'mcp_db_query', TABLE), reply]))).toEqual([undefined]);
  });

  it('comes after the turn’s finance cards', () => {
    const finance = { kind: 'company', symbol: 'AAPL' };
    const priced = tool({ id: 'q1', callId: 'q1', name: 'company', label: 'apple', finance });
    expect(kinds(chat([user, call('m1', 'mcp_db_query', TABLE), priced, reply]))).toEqual([
      'user',
      'activity',
      'finance',
      'card',
      'assistant',
    ]);
  });

  it('keeps its id, and so its place, when a later call of it ends first', () => {
    const later = call('f2', 'web_fetch', page(2));
    const fetching = tool({ id: 'f1', callId: 'f1', name: 'web_fetch', label: 'f1', state: 'running' });
    const ids = (...blocks: Block[]) => ofKind(chat([user, ...blocks, reply]), 'card').map((row) => row.toolId);
    expect(ids(fetching, later)).toEqual(['f1']);
    expect(ids(call('f1', 'web_fetch', page(1)), later)).toEqual(['f1']);
    // A running call of another tool, or a sum past another card, is not part of it.
    const other = tool({ id: 'g1', callId: 'g1', name: 'grep', label: 'g1', state: 'running' });
    expect(ids(other, later)).toEqual(['f2']);
    const adding = tool({ id: 'c1', callId: 'c1', name: 'calculate', label: 'c1', state: 'running' });
    expect(ids(adding, call('m1', 'q', TABLE), call('c2', 'calculate', sum(2)))).toEqual(['m1', 'c2']);
    expect(ids(adding, call('c2', 'calculate', sum(2)))).toEqual(['c1']);
  });

  it('says in its row where a call checked the time, or only that it did', () => {
    const verb = (label: string) => onlyCall(rows([tool({ id: 'n1', callId: 'n1', name: 'now', label })])).verb;
    expect([verb('Tokyo'), verb('')]).toEqual(['Checked the time in', 'Checked the time']);
  });

  it('gives no exact count in the row of a search that found at least so many', () => {
    const row = (summary: string, partial?: true) => {
      const card = { ...MATCHES, ...(partial ? { partial } : {}) } as CardDisplay;
      return onlyCall(rows([call('g1', 'grep', card, { summary })])).detail;
    };
    expect(row('1 match', true)).toBe('1+ matches');
    expect(row('200+ matches', true)).toBe('200+ matches');
    expect(row('text matches', true)).toBe('text matches');
    expect(row('1 match')).toBe('1 match');
  });

  it('has the output it stands in for, where the page still holds it', () => {
    const blocks = [user, call('g1', 'grep', MATCHES), reply];
    expect(detail(rows(blocks, { cardOutputs: { g1: 'src/parser.ts:1:x' } }))).toEqual([
      { card: MATCHES, output: 'src/parser.ts:1:x' },
    ]);
  });

  it('knows the files its turn changed, in a mode with a Changes pane', () => {
    const edit = tool({ id: 'e1', callId: 'e1', name: 'edit_file', label: 'src/parser.ts', summary: '+2 -1' });
    const blocks = [user, call('g1', 'grep', MATCHES), edit, reply];
    const [first] = detail(rows(blocks));
    expect(first?.changes).toMatchObject({ files: [{ path: 'src/parser.ts' }], scope: 'turn' });
    const [table] = detail(rows([user, call('r1', 'run_command', TABLE), edit, reply]));
    expect(table).toEqual({ card: TABLE });
  });

  it('draws a failed compile’s problems, and no card of the answer from a failed or running call', () => {
    const problems: CardDisplay = { kind: 'problems', items: [{ file: 'a.ts', severity: 'error', message: 'No' }] };
    expect(detail(rows([user, call('r1', 'run_command', problems, { state: 'error' }), reply]))).toEqual([
      { card: problems },
    ]);
    const failed = [call('m1', 'q', TABLE, { state: 'error' }), call('m2', 'q', TABLE, { state: 'running' })];
    expect(ofKind(chat([user, ...failed, reply]), 'card')).toEqual([]);
  });
});

describe('the images a turn made', () => {
  const PICTURE = { path: '/work/.quail/images/2026-12-18-0a1b2c3d.png', mime: 'image/png' as const };
  const OTHER = { path: '/work/.quail/images/2026-12-18-4e5f6a7b.webp', mime: 'image/webp' as const };
  const drawn = (id: string, over: Record<string, unknown> = {}) =>
    tool({
      id,
      callId: id,
      name: 'generate_image',
      label: 'a quail',
      summary: 'made 1',
      shownImages: [PICTURE],
      ...over,
    });
  const reply = words('w', 'Here it is.');

  it('goes under its tool row where every step is a row (code and work)', () => {
    const list = rows([user, drawn('g1'), reply]);
    expect(kinds(list)).toEqual(['user', 'tools', 'assistant']);
    expect(ofKind(list, 'tools')[0].pieces[0].images).toEqual([{ id: 'g1', images: [PICTURE] }]);
  });

  it('is a row of its own in chat, after the activity line and above the answer, never in the fold', () => {
    const list = chat([user, drawn('g1'), reply]);
    expect(kinds(list)).toEqual(['user', 'activity', 'images', 'assistant']);
    expect(ofKind(list, 'images')[0]).toMatchObject({ id: 'images-g1', images: [PICTURE] });
    expect(ofKind(activity(list).steps, 'tools')[0].pieces[0].images).toEqual([]);
  });

  it('shows a picture once, however many calls named it, and each call in the order found', () => {
    const list = chat([user, drawn('g1'), drawn('g2', { shownImages: [PICTURE, OTHER] }), reply]);
    expect(ofKind(list, 'images').map((r) => [r.id, r.images.map((i) => i.path)])).toEqual([
      ['images-g1', [PICTURE.path]],
      ['images-g2', [OTHER.path]],
    ]);
  });

  it('draws none for a failed call or one still running', () => {
    const blocks = [user, drawn('g1', { state: 'error' }), drawn('g2', { state: 'running' }), reply];
    expect(ofKind(chat(blocks), 'images')).toEqual([]);
    expect(ofKind(rows(blocks), 'tools')[0].pieces.flatMap((p) => p.images)).toEqual([]);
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
  const DONE: TurnStatsState['turns'] = { t1: finished(metrics()) };
  const user2 = { ...user, id: 'u2', turnId: 't2', text: 'And the lexer?' } as Block;
  const answer2 = { ...answer, id: 'b2', turnId: 't2', text: 'Looking.' } as Block;
  const pill = (row: AnswerRow | undefined) => row?.stats?.pill.map((p) => p.text).join(' · ');
  const statsLines = (list: readonly TranscriptRow[]) => ofKind(list, 'turn-stats');

  it("goes in the answer's row, with the model's short name in its card, with no line of its own", () => {
    const list = rows([user, read, answer], { stats: DONE, turnModels: { t1: 'ornith-35b' } });
    expect(pill(answerRow(list))).toBe('87 tok/s · 5.0 s');
    expect(answerRow(list)?.stats?.model).toEqual({ id: 'ornith-35b', name: 'Ornith 35B' });
    expect(statsLines(list)).toEqual([]);
  });

  it('names the model by its catalogue name when the page has the catalogue, and leaves it out when unknown', () => {
    const id = 'openrouter/qwen/qwen3-coder';
    const models = [{ id, name: 'Qwen: Qwen3 Coder 480B A35B' }];
    const named = rows([answer], { stats: DONE, turnModels: { t1: id }, models });
    expect(answerRow(named)?.stats?.model?.name).toBe('Qwen3 Coder 480B A35B');
    expect(answerRow(rows([user, answer], { stats: DONE }))?.stats?.model).toBeUndefined();
  });

  it("leaves the cache share muted on the conversation's first turn, coloured after it", () => {
    const cold = { t1: finished(metrics({ cachedTokens: 0 })), t2: finished(metrics({ cachedTokens: 0 })) };
    const list = rows([user, answer, user2, answer2], { stats: cold });
    const tone = (row?: AnswerRow) => row?.stats?.pill.find((p) => p.kind === 'cache')?.tone;
    expect(tone(answerRow(list))).toBeUndefined();
    expect(tone(answerRow(list, 'b2'))).toBe('poor');
    // The first turn is the first message's, past a notice that came before it on a turn of its own.
    const early = { ...notice, id: 'n0', turnId: 't0' } as Block;
    expect(tone(answerRow(rows([early, user, answer], { stats: cold })))).toBeUndefined();
  });

  it('gives one finished turn its stats, and none to the turn still running', () => {
    const stats = { t1: finished(metrics()), t2: { requests: [metrics()], startedAt: 7000 } };
    const list = rows([user, answer, user2, { ...answer2, streaming: true } as Block], { stats });
    expect(answerRow(list)?.stats).toBeDefined();
    expect(answerRow(list, 'b2')?.stats).toBeUndefined();
    expect(statsLines(list)).toEqual([]);
  });

  it('gives none to a turn that produced no tokens, one the page has no stats for, or one interrupted or failed', () => {
    expect(answerRow(rows([user, answer], { stats: { t1: finished(metrics({ decodeTokens: 0 })) } }))?.stats).toBe(
      undefined,
    );
    expect(answerRow(rows([user, answer], { stats: {} }))?.stats).toBeUndefined();
    for (const outcome of ['interrupted', 'error'] as const) {
      const list = rows([user, answer], { stats: { t1: { ...finished(metrics()), outcome } } });
      expect(answerRow(list)?.stats, outcome).toBeUndefined();
      expect(statsLines(list), outcome).toEqual([]);
    }
  });

  it("goes in the row of a folded turn's answer, after its activity line", () => {
    const list = chat([user, read, answer], { stats: DONE });
    expect(kinds(list)).toEqual(['user', 'activity', 'assistant']);
    expect(answerRow(list)?.stats).toBeDefined();
  });

  it("goes under the turn's last answer, not an aside before a tool call", () => {
    const aside = words('n1', 'Let me look.', ['read_file']);
    const list = rows([user, aside, read, answer], { stats: DONE });
    expect(answerRow(list, 'n1')?.stats).toBeUndefined();
    expect(answerRow(list)?.stats).toBeDefined();
  });

  it("stays in the answer's row when a notice of the finished turn arrives after it ends", () => {
    const late = { ...notice, id: 'n1' } as Block;
    const list = rows([user, answer, late], { stats: DONE });
    expect(answerRow(list)?.stats).toBeDefined();
    expect(statsLines(list)).toEqual([]);
  });

  it('has a line of its own after a turn with no answer to carry it, after its last row that is not a notice', () => {
    const late = { ...notice, id: 'n1' } as Block;
    expect(kinds(rows([user, read, late], { stats: DONE }))).toEqual(['user', 'tools', 'turn-stats', 'notice']);
    // A turn of notices alone still has its line, after the last one.
    expect(kinds(rows([late], { stats: DONE }))).toEqual(['notice', 'turn-stats']);
  });

  it('leaves the stats off a turn that ended on a decline with no answer: the card’s "Declined" closes it', () => {
    for (const said of ['no', 'feedback']) {
      const declined = { ...approval, answer: said } as Block;
      expect(kinds(rows([user, declined], { stats: DONE })), said).toEqual(['user', 'approval']);
      expect(kinds(chat([user, declined], { stats: DONE })), said).toEqual(['user', 'approval']);
    }
    const no = { ...approval, answer: 'no' } as Block;
    // A turn that answered after the decline keeps its stats, in its answer's row.
    const after = { ...answer, id: 'b-after' } as Block;
    expect(answerRow(rows([user, no, after], { stats: DONE }), 'b-after')?.stats).toBeDefined();
    // So does one that answered before it: only a line of their own goes.
    const before = rows([user, answer, no], { stats: DONE });
    expect(answerRow(before)?.stats).toBeDefined();
    expect(statsLines(before)).toEqual([]);
    // An approval that was allowed is no decline: the turn's line stays.
    expect(kinds(rows([user, { ...approval, answer: 'yes' } as Block], { stats: DONE }))).toEqual([
      'user',
      'approval',
      'turn-stats',
    ]);
  });
});

describe("the transcript's exchanges", () => {
  const at = (h: number, m: number) => new Date(2026, 11, 18, h, m).getTime();
  const said = (id: string, turnId: string, when?: number) =>
    ({ id, kind: 'user', turnId, text: `Message ${id}`, ...(when === undefined ? {} : { at: when }) }) as Block;
  const of = (block: Block, turnId: string) => ({ ...block, id: `${block.id}-${turnId}`, turnId }) as Block;
  /**
   * Each part as the page draws it: a message by its id (with its divider's time), a turn by its key and rows, and the
   * rows before the first message as `opening`; `tail` marks where the busy line or the hatch goes.
   */
  const shape = (parts: readonly TranscriptPart[]) =>
    parts.map((p) => {
      if (p.kind === 'message') {
        const when = p.divider === undefined ? undefined : new Date(p.divider);
        return when ? `${when.getHours()}:${when.getMinutes()} ${p.row.id}` : p.row.id;
      }
      const ids = [...p.rows.map((r) => r.id), ...(p.tail ? ['tail'] : [])];
      return p.kind === 'turn' ? { [p.id]: ids } : { opening: ids };
    });

  it("sets each of quail's turns apart as one run of rows, its steps, thoughts and approvals included", () => {
    const blocks = [
      said('u1', 't1', at(14, 30)),
      of(thinking, 't1'),
      of(read, 't1'),
      of(approval, 't1'),
      of(answer, 't1'),
      said('u2', 't2', at(15, 41)),
      of(answer, 't2'),
      of(notice, 't2'),
    ];
    expect(shape(transcriptParts(rows(blocks)))).toEqual([
      'u1',
      { 'turn:u1': ['c-t1', 'd-t1', 'i-t1', 'b-t1'] },
      '15:41 u2',
      { 'turn:u2': ['b-t2', 'f-t2'] },
    ]);
  });

  it('puts the time before an exchange only after more than 15 minutes, and none before a message with no time', () => {
    const blocks = [
      said('u1', 't1', at(9, 5)),
      of(answer, 't1'),
      said('u2', 't2'),
      of(answer, 't2'),
      said('u3', 't3', at(9, 20)),
      of(answer, 't3'),
      said('u4', 't4', at(9, 36)),
    ];
    // u3 is exactly 15 minutes after u1, the last message with a time: no divider. u4 is 16 after u3.
    expect(shape(transcriptParts(rows(blocks)))).toEqual([
      'u1',
      { 'turn:u1': ['b-t1'] },
      'u2',
      { 'turn:u2': ['b-t2'] },
      'u3',
      { 'turn:u3': ['b-t3'] },
      '9:36 u4',
    ]);
  });

  it("measures the gap from quail's last answer, not the owner's last message", () => {
    const late = { ...answer, at: at(10, 50) } as Block;
    const blocks = [said('u1', 't1', at(10, 0)), of(late, 't1'), said('u2', 't2', at(11, 0))];
    // An hour after u1, but ten minutes after the answer that ended its turn.
    expect(shape(transcriptParts(rows(blocks)))).toEqual(['u1', { 'turn:u1': ['b-t1'] }, 'u2']);
  });

  it('puts no turn between two messages in a row, and none around what came before the first message', () => {
    const blocks = [of(notice, 't0'), said('u1', 't1', at(8, 0)), said('u2', 't2', at(8, 20)), of(answer, 't2')];
    expect(shape(transcriptParts(rows(blocks)))).toEqual([
      { opening: ['f-t0'] },
      'u1',
      '8:20 u2',
      { 'turn:u2': ['b-t2'] },
    ]);
  });

  it("ends the newest turn with the busy line or the hatch, from the moment the owner's message is sent", () => {
    const sent = [said('u1', 't1'), of(answer, 't1'), said('u2', 't2')];
    // Before quail's first row, the turn is the tail alone, under the key its rows will have.
    expect(shape(transcriptParts(rows(sent), { tail: true }))).toEqual([
      'u1',
      { 'turn:u1': ['b-t1'] },
      'u2',
      { 'turn:u2': ['tail'] },
    ]);
    expect(shape(transcriptParts(rows([...sent, of(read, 't2')]), { tail: true })).at(-1)).toEqual({
      'turn:u2': ['d-t2', 'tail'],
    });
    // No tail, no empty turn.
    expect(shape(transcriptParts(rows(sent))).at(-1)).toBe('u2');
    // With no message yet, it goes after the opening rows, outside any turn.
    expect(shape(transcriptParts(rows([of(notice, 't0')]), { tail: true }))).toEqual([{ opening: ['f-t0', 'tail'] }]);
  });

  it("keys a turn by the message it answers, so its rows keep their place as the turn's own rows change", () => {
    // While the turn runs, its first aside is held out of the folded run; once done, it folds in and the turn's first
    // row is another. The turn keeps its key, so nothing in it is drawn afresh.
    const reading = (n: number) => tool({ id: `r${n}`, callId: `r${n}`, label: `src/v${n}.ts` });
    const blocks = [said('u1', 't1'), words('n1', 'Let me look.', ['read_file']), reading(1), reading(2), reading(3)];
    const live = transcriptParts(rows(blocks, { live: true }));
    const done = transcriptParts(rows([...blocks, answer]));
    const turnKeys = (parts: readonly TranscriptPart[]) => parts.flatMap((p) => (p.kind === 'turn' ? [p.id] : []));
    const firstRow = (parts: readonly TranscriptPart[]) =>
      parts.flatMap((p) => (p.kind === 'turn' ? [p.rows[0].id] : []));
    expect(firstRow(live)).not.toEqual(firstRow(done));
    expect(turnKeys(live)).toEqual(['turn:u1']);
    expect(turnKeys(done)).toEqual(turnKeys(live));
  });
});
