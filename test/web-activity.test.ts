import type { Message } from 'ollama';
import { describe, expect, it } from 'vitest';
import type { Block, Frame } from '../src/interaction/blocks';
import { EMPTY_TRANSCRIPT } from '../src/interaction/blocks';
import { reduce } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import {
  type Activity,
  activityIsRunning,
  activitySummary,
  currentStep,
  foldActivity,
  foldsActivity,
} from '../web/src/activity';

let n = 0;
const id = () => `b${++n}`;
const user = (text = 'What changed?', turnId = 't1'): Block => ({ id: id(), kind: 'user', turnId, text });
const thought = (streaming = false, turnId = 't1'): Extract<Block, { kind: 'thinking' }> => ({
  id: id(),
  kind: 'thinking',
  turnId,
  text: 'Let me think.',
  streaming,
});
const said = (
  text: string,
  o: { streaming?: boolean; toolCalls?: string[]; turnId?: string } = {},
): Extract<Block, { kind: 'assistant' }> => ({
  id: id(),
  kind: 'assistant',
  turnId: o.turnId ?? 't1',
  text,
  streaming: o.streaming ?? false,
  toolCalls: o.toolCalls ?? [],
});
type Tool = Extract<Block, { kind: 'tool' }>;
const tool = (name: string, label: string, o: Partial<Tool> = {}): Tool => ({
  id: id(),
  kind: 'tool',
  turnId: 't1',
  callId: id(),
  name,
  label,
  state: 'done',
  summary: '5 results',
  ...o,
});
const search = (label = 'quail census 2026', o: Partial<Tool> = {}) => tool('web_search', label, o);
const read = (label = 'https://example.org/report', o: Partial<Tool> = {}) => tool('fetch_url', label, o);
const approval = (answer?: string): Block => ({
  id: id(),
  kind: 'approval',
  turnId: 't1',
  decisionId: 'd1',
  tool: 'fetch_url',
  label: 'https://example.org/private',
  risk: 'network',
  choices: ['yes', 'no'],
  ...(answer ? { answer } : {}),
});

const kinds = (rows: (Block | Activity)[]) => rows.map((r) => r.kind);
const activities = (rows: (Block | Activity)[]) => rows.filter((r): r is Activity => r.kind === 'activity');
const only = (rows: (Block | Activity)[]): Activity => {
  const found = activities(rows);
  expect(found).toHaveLength(1);
  return found[0];
};

describe('which conversations fold a turn', () => {
  it('folds in chat and ask, and shows every step in code and work', () => {
    expect(foldsActivity('chat')).toBe(true);
    expect(foldsActivity('ask')).toBe(true);
    expect(foldsActivity('code')).toBe(false);
    expect(foldsActivity('work')).toBe(false);
  });
});

describe('folding a turn into one activity line', () => {
  it('leaves a turn with no tools and no thought as it is', () => {
    const blocks = [user(), said('A covey is a small flock.')];
    expect(foldActivity(blocks)).toEqual(blocks);
  });

  it('folds a thought before the answer, and nothing else', () => {
    const blocks = [user(), thought(), said('A covey is a small flock.')];
    const rows = foldActivity(blocks);
    expect(kinds(rows)).toEqual(['user', 'activity', 'assistant']);
    expect(only(rows).steps).toEqual([blocks[1]]);
  });

  it('folds several searches, the thoughts between them and the words before a tool call into one line', () => {
    const blocks = [
      user(),
      thought(),
      said('', { toolCalls: ['web_search'] }),
      search('quail census 2026'),
      thought(),
      said('Let me look at the report.', { toolCalls: ['web_search', 'fetch_url'] }),
      search('bobwhite covey count'),
      read(),
      thought(),
      said('The count found **12% more coveys**.'),
    ];
    const rows = foldActivity(blocks);
    expect(kinds(rows)).toEqual(['user', 'activity', 'assistant']);
    // Every step, in the order it happened, so opening the line shows the turn as it was drawn before.
    expect(only(rows).steps).toEqual(blocks.slice(1, 9));
    expect(rows.at(-1)).toBe(blocks.at(-1));
  });

  it('keeps one line per turn, each placed where its turn began', () => {
    const blocks = [
      user('one', 't1'),
      search('a'),
      said('First answer.'),
      user('two', 't2'),
      { ...search('b'), turnId: 't2' },
      said('Second answer.', { turnId: 't2' }),
    ];
    const rows = foldActivity(blocks);
    expect(kinds(rows)).toEqual(['user', 'activity', 'assistant', 'user', 'activity', 'assistant']);
    const [first, second] = activities(rows);
    expect(first.steps).toEqual([blocks[1]]);
    expect(second.steps).toEqual([blocks[4]]);
    expect(first.id).not.toBe(second.id);
  });

  it('keeps the line the same one as the turn grows, so an opened line stays open', () => {
    const start = [user(), thought(true)];
    const before = only(foldActivity(start));
    const after = only(foldActivity([...start, search('a', { state: 'running' })]));
    expect(after.id).toBe(before.id);
  });

  it('never folds an approval: the card stays a row of its own after the line', () => {
    const blocks = [
      user(),
      search('a'),
      said('', { toolCalls: ['fetch_url'] }),
      read('https://example.org/private', { state: 'running', summary: undefined }),
      approval(),
    ];
    const rows = foldActivity(blocks);
    expect(kinds(rows)).toEqual(['user', 'activity', 'approval']);
    expect(only(rows).steps.map((s) => s.kind)).toEqual(['tool', 'assistant', 'tool']);
  });

  it('keeps one line for a turn with an approval in the middle, with the steps either side of it', () => {
    const blocks = [
      user(),
      search('a'),
      read('https://example.org/private'),
      approval('yes'),
      search('b'),
      said('Here it is.'),
    ];
    const rows = foldActivity(blocks);
    expect(kinds(rows)).toEqual(['user', 'activity', 'approval', 'assistant']);
    expect(only(rows).steps).toEqual([blocks[1], blocks[2], blocks[4]]);
  });

  it('leaves notices, the plan, compaction and escalation as their own rows', () => {
    const notice: Block = { id: id(), kind: 'notice', turnId: 't1', text: 'Remembered 1 thing.', ends: false };
    const compaction: Block = { id: id(), kind: 'compaction', turnId: 't1', state: 'done' };
    const rows = foldActivity([user(), search('a'), notice, compaction, said('Done.')]);
    expect(kinds(rows)).toEqual(['user', 'activity', 'notice', 'compaction', 'assistant']);
  });

  it('shows words that no tool call follows: an interrupted turn keeps what quail had said', () => {
    const blocks = [user(), thought(), search('a'), said('The count found')];
    const rows = foldActivity(blocks);
    expect(kinds(rows)).toEqual(['user', 'activity', 'assistant']);
  });

  it('folds an interrupted turn that never reached an answer into its line alone', () => {
    const rows = foldActivity([user(), thought(), search('a', { state: 'running', summary: undefined })]);
    expect(kinds(rows)).toEqual(['user', 'activity']);
  });

  it('folds a turn that ran before any message (no owner message above it)', () => {
    const rows = foldActivity([search('a'), said('Hello.')]);
    expect(kinds(rows)).toEqual(['activity', 'assistant']);
  });

  it('shows words while they stream, then folds them once they turn out to lead to a tool call', () => {
    const streaming = [user(), said('Let me look.', { streaming: true })];
    expect(kinds(foldActivity(streaming))).toEqual(['user', 'assistant']);
    const finished = [streaming[0], said('Let me look.', { toolCalls: ['web_search'] })];
    expect(kinds(foldActivity(finished))).toEqual(['user', 'activity']);
  });

  it('folds a resumed conversation the same way, though its replay has no thoughts and no tool-call lists', () => {
    const stored = [
      { role: 'user', content: 'What changed in the census?' },
      {
        role: 'assistant',
        content: 'Let me look.',
        tool_calls: [
          { function: { name: 'web_search', arguments: { query: 'quail census 2026' } } },
          { function: { name: 'fetch_url', arguments: { url: 'https://example.org/report' } } },
        ],
      },
      { role: 'tool', content: '5 results', tool_name: 'web_search' },
      { role: 'tool', content: 'The report', tool_name: 'fetch_url' },
      { role: 'assistant', content: 'The count found 12% more coveys.' },
      { role: 'user', content: 'Thanks.' },
      { role: 'assistant', content: 'Any time.' },
    ] as Message[];
    const frames = replayFrames(stored, []).map((item, i) => ({ seq: i + 1, ...item.body }) as Frame);
    const { blocks } = frames.reduce(reduce, EMPTY_TRANSCRIPT);
    const rows = foldActivity(blocks);
    expect(kinds(rows)).toEqual(['user', 'activity', 'assistant', 'user', 'assistant']);
    const line = only(rows);
    expect(line.steps.map((s) => (s.kind === 'tool' ? s.name : s.kind))).toEqual([
      'assistant',
      'web_search',
      'fetch_url',
    ]);
    expect(activitySummary(line.steps)).toEqual({ text: 'Searched the web, read 1 page' });
    expect(rows[2]).toMatchObject({ kind: 'assistant', text: 'The count found 12% more coveys.' });
  });
});

describe("the line's summary, once the answer has arrived", () => {
  it('counts the searches and the pages read', () => {
    expect(activitySummary([search('a'), search('b'), search('c'), read('x'), read('y')])).toEqual({
      text: 'Searched the web 3 times, read 2 pages',
    });
    expect(activitySummary([search('a')])).toEqual({ text: 'Searched the web' });
    expect(activitySummary([read('x')])).toEqual({ text: 'Read 1 page' });
  });

  it('says "Thought for a moment" when the turn only thought', () => {
    expect(activitySummary([thought()])).toEqual({ text: 'Thought for a moment' });
    // The thoughts around tool calls are not worth a word of their own.
    expect(activitySummary([thought(), search('a'), thought()])).toEqual({ text: 'Searched the web' });
  });

  it('names another tool, with how many times it ran', () => {
    expect(activitySummary([tool('calculate', '2 + 2')])).toEqual({ text: 'Used calculate' });
    expect(activitySummary([search('a'), tool('memory', 'save'), tool('memory', 'save')])).toEqual({
      text: 'Searched the web, used memory 2 times',
    });
  });

  it('counts the other tools when there are more than two kinds, so the line stays one line', () => {
    const steps = [tool('calculate', '1'), tool('now', ''), tool('memory', 'save'), tool('memory', 'save')];
    expect(activitySummary(steps)).toEqual({ text: 'Used 3 tools' });
    expect(activitySummary([search('a'), ...steps])).toEqual({ text: 'Searched the web, used 3 other tools' });
  });

  it('says when a step failed, was declined or was stopped, and counts only what was done as done', () => {
    const failed = read('https://example.org/down', { state: 'error', summary: 'HTTP 503' });
    expect(activitySummary([search('a'), failed])).toEqual({ text: 'Searched the web', trouble: '1 step failed' });
    const declined = read('https://example.org/private', { state: 'error', summary: 'declined' });
    const stopped = search('b', { state: 'error', summary: 'interrupted' });
    expect(activitySummary([read('x'), failed, { ...failed, id: 'again' }, declined, stopped])).toEqual({
      text: 'Read 1 page',
      trouble: '2 steps failed, 1 step declined, 1 step stopped',
    });
  });

  it('has only the trouble to say when no step was done: a page that was never read is not "read"', () => {
    const declined = read('https://example.org/private', { state: 'error', summary: 'declined' });
    expect(activitySummary([thought(), declined])).toEqual({ text: '', trouble: '1 step declined' });
  });

  it('counts a step still marked running after its turn ended as stopped', () => {
    expect(activitySummary([search('a'), search('b', { state: 'running', summary: undefined })])).toEqual({
      text: 'Searched the web',
      trouble: '1 step stopped',
    });
  });
});

describe('the step the line names while the turn runs', () => {
  it('names the search or the page being read', () => {
    expect(currentStep([thought(), search('quail census 2026', { state: 'running' })])).toBe(
      'Searching the web: quail census 2026',
    );
    expect(currentStep([search('a'), read('https://example.org/report', { state: 'running' })])).toBe(
      'Reading https://example.org/report',
    );
  });

  it('names another tool with what it was given, or alone when it was given nothing', () => {
    expect(currentStep([tool('calculate', '2 + 2', { state: 'running' })])).toBe('Using calculate: 2 + 2');
    expect(currentStep([tool('now', '', { state: 'running' })])).toBe('Using now');
  });

  it('says quail is thinking while a thought streams and between steps, when the model is deciding what next', () => {
    expect(currentStep([thought(true)])).toBe('Thinking…');
    expect(currentStep([search('a')])).toBe('Thinking…');
    expect(currentStep([search('a'), said('', { toolCalls: ['fetch_url'] })])).toBe('Thinking…');
  });

  it('names the first of several tools running at once', () => {
    expect(currentStep([search('a', { state: 'running' }), search('b', { state: 'running' })])).toBe(
      'Searching the web: a',
    );
  });
});

describe('whether the line is running', () => {
  const line = (blocks: Block[]) => only(foldActivity(blocks));

  it('runs while a turn is live and nothing of it follows its steps yet', () => {
    const blocks = [user(), thought(), search('a')];
    expect(activityIsRunning(line(blocks), true)).toBe(true);
    expect(activityIsRunning(line(blocks), false)).toBe(false);
  });

  it('reads as a summary as soon as the answer starts to arrive', () => {
    const blocks = [user(), thought(), search('a'), said('The count', { streaming: true })];
    expect(activityIsRunning(line(blocks), true)).toBe(false);
  });

  it('still runs while a step waits for an approval, which is drawn after it', () => {
    const blocks = [user(), read('https://example.org/private', { state: 'running' }), approval()];
    expect(activityIsRunning(line(blocks), true)).toBe(true);
  });

  it("never runs for an earlier turn's line, whatever state its steps were left in", () => {
    const blocks = [
      user('one', 't1'),
      search('a', { state: 'running' }),
      user('two', 't2'),
      { ...thought(true), turnId: 't2' },
    ];
    const [first, second] = activities(foldActivity(blocks));
    expect(activityIsRunning(first, true)).toBe(false);
    expect(activityIsRunning(second, true)).toBe(true);
  });
});
