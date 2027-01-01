import type { Message } from 'ollama';
import { describe, expect, it } from 'vitest';
import type { Block, Frame } from '../src/interaction/blocks';
import { EMPTY_TRANSCRIPT } from '../src/interaction/blocks';
import { reduce } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import {
  type Activity,
  activityPhase,
  activitySummary,
  asideIds,
  currentStep,
  echoesPlan,
  foldActivity,
  foldRun,
  foldsActivity,
  isNarration,
  type RunStep,
  thoughtWords,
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
  it('folds in chat, ask and code, and shows every step in work', () => {
    expect(foldsActivity('chat')).toBe(true);
    expect(foldsActivity('ask')).toBe(true);
    expect(foldsActivity('code')).toBe(true);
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

  it('never folds an approval that waits: the card stays a row of its own after the line', () => {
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
    expect(kinds(rows)).toEqual(['user', 'activity', 'assistant']);
    // The card the owner allowed is one of the steps, in its place among them.
    expect(only(rows).steps).toEqual(blocks.slice(1, 5));
  });

  it('leaves notices, the plan, compaction and escalation as their own rows', () => {
    const notice: Block = { id: id(), kind: 'notice', turnId: 't1', text: 'Remembered 1 thing.', ends: false };
    const compaction: Block = { id: id(), kind: 'compaction', turnId: 't1', state: 'done' };
    const rows = foldActivity([user(), search('a'), notice, compaction, said('Done.')]);
    expect(kinds(rows)).toEqual(['user', 'activity', 'notice', 'compaction', 'assistant']);
  });

  describe('a call of the plan tool, which the plan list already shows', () => {
    const planList = (turnId = 't1'): Block => ({
      id: id(),
      kind: 'plan',
      turnId,
      steps: [{ text: 'Count the coveys', status: 'in_progress' }],
    });
    const planCall = (o: Partial<Tool> = {}) => tool('plan', '4 steps', { summary: '0/4 done', ...o });

    it('is no step, so a turn whose only calls were plan gets no line at all', () => {
      // Its line read "Used plan" and opened to an empty list.
      const call = planCall();
      expect(echoesPlan(call, [call, planList()])).toBe(true);
      expect(kinds(foldActivity([user(), call, planList(), said('Done.')]))).toEqual(['user', 'plan', 'assistant']);
      // Live, the reply that called it is a block of its own with no words: it is no step either.
      const reply = said('', { toolCalls: ['plan'] });
      const rows = foldActivity([user(), reply, planCall(), planList(), said('Done.')]);
      expect(kinds(rows)).toEqual(['user', 'plan', 'assistant']);
      expect(rows.at(-1)).toMatchObject({ text: 'Done.' });
    });

    it('is left out of a mixed turn: neither counted in its summary nor listed when it is opened', () => {
      const blocks = [
        user(),
        thought(),
        planCall(),
        planList(),
        search('a'),
        planCall({ label: '→ 1' }),
        said('Done.'),
      ];
      const line = only(foldActivity(blocks));
      expect(line.steps.map((s) => s.kind)).toEqual(['thinking', 'tool']);
      expect(activitySummary(line.steps)).toEqual({ text: 'Searched the web' });
    });

    it('stays when it failed, since the list shows nothing of a failure', () => {
      const failed = planCall({ state: 'error', summary: 'no step 9' });
      expect(echoesPlan(failed, [failed, planList()])).toBe(false);
      expect(only(foldActivity([user(), failed, planList(), said('Done.')])).steps).toEqual([failed]);
    });

    it('stays in a turn with no plan list: an MCP server may have a tool named plan', () => {
      const mcp = planCall({ label: 'trip to Skye', summary: '3 days' });
      expect(echoesPlan(mcp, [mcp, planList('t0')])).toBe(false);
      expect(only(foldActivity([user(), mcp, said('Done.')])).steps).toEqual([mcp]);
      expect(echoesPlan(search('a'), [planList()])).toBe(false);
    });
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
    expect(kinds(foldActivity(finished, true))).toEqual(['user', 'activity']);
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

  it('says how long the turn thought when it only thought, or "Thought for a moment" when that is not known', () => {
    expect(activitySummary([thought()])).toEqual({ text: 'Thought for a moment' });
    expect(
      activitySummary([
        { ...thought(), ms: 2600 },
        { ...thought(), ms: 1500 },
      ]),
    ).toEqual({
      text: 'Thought for 4 s',
    });
    expect(activitySummary([{ ...thought(), ms: 400 }])).toEqual({ text: 'Thought for a moment' });
    // The thoughts around tool calls are not worth a word of their own.
    expect(activitySummary([thought(), search('a'), thought()])).toEqual({ text: 'Searched the web' });
  });

  it('says a thought’s length in whole seconds, a moment under one, and minutes past sixty', () => {
    expect(thoughtWords(undefined)).toBeUndefined();
    expect(thoughtWords(0)).toBe('Thought for a moment');
    expect(thoughtWords(999)).toBe('Thought for a moment');
    expect(thoughtWords(1000)).toBe('Thought for 1 s');
    expect(thoughtWords(4400)).toBe('Thought for 4 s');
    expect(thoughtWords(59_400)).toBe('Thought for 59 s');
    expect(thoughtWords(59_600)).toBe('Thought for 1 min');
    expect(thoughtWords(125_000)).toBe('Thought for 2 min 5 s');
  });

  it("words quail's code tools by what they did: searched, read, listed, edited, wrote, ran", () => {
    const steps = [tool('grep', '"notchCell" in .'), tool('read_file', 'notes.md'), tool('run_command', 'npm test')];
    expect(activitySummary(steps)).toEqual({ text: 'Searched once, read 1 file, ran 1 command' });
    expect(
      activitySummary([
        tool('grep', 'a'),
        tool('grep', 'b'),
        tool('read_file', 'a.ts'),
        // The same file read twice is one file read; edits count the files they changed.
        tool('read_file', 'a.ts'),
        tool('read_file', 'b.ts'),
        tool('list_dir', 'src'),
        tool('edit_file', 'a.ts (2 edits)'),
        tool('edit_file', 'a.ts'),
        tool('write_file', 'c.ts'),
        tool('run_command', 'npm test'),
        tool('run_command', 'npm run check'),
      ]),
    ).toEqual({ text: 'Searched twice, read 2 files, listed 1 folder, edited 1 file, wrote 1 file, ran 2 commands' });
    expect(activitySummary([tool('grep', 'a'), tool('grep', 'b'), tool('grep', 'c')])).toEqual({
      text: 'Searched 3 times',
    });
  });

  it('counts the quotes and companies a turn looked up', () => {
    const steps = [tool('quote', 'gold'), tool('quote', 'NVDA, AMD'), tool('company', 'apple')];
    expect(activitySummary(steps)).toEqual({ text: 'Looked up 2 quotes, looked up 1 company' });
    expect(currentStep([tool('quote', 'gold', { state: 'running' })])).toBe('Looking up gold…');
  });

  it('names another tool, with how many times it ran', () => {
    expect(activitySummary([tool('calculate', '2 + 2')])).toEqual({ text: 'Used calculate' });
    expect(activitySummary([tool('now', 'Tokyo')])).toEqual({ text: 'Used now' });
    expect(currentStep([tool('graph', 'sin(x)', { state: 'running' })])).toBe('Drawing a graph of sin(x)…');
    // The model can call a tool that doesn't exist, by any name.
    expect(activitySummary([tool('open_\u202egpj.exe', '')])).toEqual({ text: 'Used open_gpj.exe' });
    expect(activitySummary([search('a'), tool('memory', 'save'), tool('memory', 'save')])).toEqual({
      text: 'Searched the web, used memory 2 times',
    });
  });

  it('counts the other tools when there are more than two kinds, so the line stays one line', () => {
    const steps = [tool('calculate', '1'), tool('now', ''), tool('memory', 'save'), tool('memory', 'save')];
    expect(activitySummary(steps)).toEqual({ text: 'Used 3 tools' });
    expect(activitySummary([search('a'), ...steps])).toEqual({ text: 'Searched the web, used 3 other tools' });
  });

  it('says when a step failed, apart from one the owner declined or stopped, and counts only what was done', () => {
    const failed = read('https://example.org/down', { state: 'error', summary: 'HTTP 503' });
    expect(activitySummary([search('a'), failed])).toEqual({ text: 'Searched the web', failed: '1 step failed' });
    const declined = read('https://example.org/private', { state: 'error', summary: 'declined' });
    const stopped = search('b', { state: 'error', summary: 'interrupted' });
    expect(activitySummary([read('x'), failed, { ...failed, id: 'again' }, declined, stopped])).toEqual({
      text: 'Read 1 page',
      failed: '2 steps failed',
      unrun: '1 step declined, 1 step stopped',
    });
  });

  it('has only the trouble to say when no step was done: a page that was never read is not "read"', () => {
    const declined = read('https://example.org/private', { state: 'error', summary: 'declined' });
    expect(activitySummary([thought(), declined])).toEqual({ text: '', unrun: '1 step declined' });
  });

  it('counts a step that did its job but left a failed check as done, not as failed', () => {
    // A code-mode turn folds once the conversation is switched to chat or ask.
    const edit = tool('edit_file', 'src/a.ts', { state: 'warning', summary: 'done · 1 error' });
    expect(activitySummary([edit])).toEqual({ text: 'Edited 1 file' });
    expect(activitySummary([search('a'), edit, { ...edit, id: 'again', label: 'src/b.ts' }])).toEqual({
      text: 'Searched the web, edited 2 files',
    });
  });

  it('counts a step still marked running after its turn ended as stopped', () => {
    expect(activitySummary([search('a'), search('b', { state: 'running', summary: undefined })])).toEqual({
      text: 'Searched the web',
      unrun: '1 step stopped',
    });
  });
});

describe('the step the line names while the turn runs', () => {
  it('names the search or the page being read', () => {
    expect(currentStep([thought(), search('quail census 2026', { state: 'running' })])).toBe(
      'Searching the web for quail census 2026…',
    );
    expect(currentStep([search('a'), read('https://example.org/report', { state: 'running' })])).toBe(
      'Reading https://example.org/report…',
    );
  });

  it('names another tool with what it was given, or alone when it was given nothing', () => {
    expect(currentStep([tool('calculate', '2 + 2', { state: 'running' })])).toBe('Calculating 2 + 2…');
    expect(currentStep([tool('now', '', { state: 'running' })])).toBe('Checking the time…');
    expect(currentStep([tool('now', 'Tokyo', { state: 'running' })])).toBe('Checking the time in Tokyo…');
  });

  it('says quail is thinking while a thought streams and between steps, when the model is deciding what next', () => {
    expect(currentStep([thought(true)])).toBe('Thinking…');
    expect(currentStep([search('a')])).toBe('Thinking…');
    expect(currentStep([search('a'), said('', { toolCalls: ['fetch_url'] })])).toBe('Thinking…');
  });

  it('names the first of several tools running at once', () => {
    expect(currentStep([search('a', { state: 'running' }), search('b', { state: 'running' })])).toBe(
      'Searching the web for a…',
    );
  });
});

describe('whether the line is running, waiting or done', () => {
  const line = (blocks: Block[], live = true) => only(foldActivity(blocks, live));

  it('runs while a turn is live and nothing of it follows its steps yet', () => {
    const blocks = [user(), thought(), search('a')];
    expect(activityPhase(line(blocks), true)).toBe('running');
    expect(activityPhase(line(blocks, false), false)).toBe('done');
  });

  it('reads as a summary as soon as the answer starts to arrive', () => {
    const blocks = [user(), thought(), search('a'), said('The count', { streaming: true })];
    expect(activityPhase(line(blocks), true)).toBe('done');
  });

  it('waits while an approval of its turn has no answer, and runs again once it has one', () => {
    const asking = [user(), read('https://example.org/private', { state: 'running' }), approval()];
    expect(activityPhase(line(asking), true)).toBe('waiting');
    const allowed = [...asking.slice(0, 2), approval('yes')];
    expect(activityPhase(line(allowed), true)).toBe('running');
  });

  it("is done for an earlier turn's line, whatever state its steps and approvals were left in", () => {
    const blocks = [
      user('one', 't1'),
      search('a', { state: 'running' }),
      approval(),
      user('two', 't2'),
      { ...thought(true), turnId: 't2' },
    ];
    const [first, second] = activities(foldActivity(blocks, true));
    expect(activityPhase(first, true)).toBe('done');
    expect(activityPhase(second, true)).toBe('running');
  });
});

const PLAN = [
  'Here is the full plan for the week.',
  '',
  '1. Monday: census.',
  '2. Tuesday: hedgerows.',
  '3. Wednesday: report.',
].join('\n');
const MARKER = '[Interrupted by the user — stop here unless asked to continue.]';

describe('words said before a tool call: a short aside folds, an answer does not', () => {
  it('takes one short paragraph for an aside', () => {
    expect(isNarration('Let me look.')).toBe(true);
    expect(isNarration('  I will check the report and the council page before I answer.\n')).toBe(true);
    expect(isNarration('x'.repeat(240))).toBe(true);
  });

  it('takes anything longer or with structure for an answer', () => {
    expect(isNarration('x'.repeat(241))).toBe(false);
    expect(isNarration('First paragraph.\n\nSecond paragraph.')).toBe(false);
    expect(isNarration('## What changed')).toBe(false);
    expect(isNarration('Steps:\n- one\n- two')).toBe(false);
    expect(isNarration('Steps:\n1. one\n2. two')).toBe(false);
    expect(isNarration('Run `npm test`:\n```sh\nnpm test\n```')).toBe(false);
    expect(isNarration('| a | b |\n| - | - |')).toBe(false);
    expect(isNarration('')).toBe(false);
  });

  it('keeps an answer that also called a tool as a row of its own, in order', () => {
    const blocks = [user(), said(PLAN, { toolCalls: ['notes'] }), tool('notes', 'add'), said('Noted.')];
    const rows = foldActivity(blocks);
    expect(kinds(rows)).toEqual(['user', 'assistant', 'activity', 'assistant']);
    expect(rows[1]).toBe(blocks[1]);
    expect(only(rows).steps).toEqual([blocks[2]]);
    // While the turn runs too: the answer never disappears when its tool call starts.
    expect(kinds(foldActivity(blocks.slice(0, 3), true))).toEqual(['user', 'assistant', 'activity']);
  });

  it('keeps the answer when the reply after its tool call was empty', () => {
    const notice: Block = { id: id(), kind: 'notice', turnId: 't1', text: 'small sent an empty reply.', ends: true };
    const answer = said('The answer is 42, and here is why: it is the product of six and seven.', {
      toolCalls: ['now'],
    });
    const rows = foldActivity([user(), answer, tool('now', ''), notice]);
    expect(kinds(rows)).toEqual(['user', 'assistant', 'activity', 'notice']);
    expect(rows[1]).toBe(answer);
  });

  it('shows the last aside of a turn that ended with no other words: what quail had found is not hidden', () => {
    const aside = said('I found the first half: coveys are up 12%. Let me check the rest.', { toolCalls: ['now'] });
    const blocks = [user(), thought(), said('Let me look.', { toolCalls: ['web_search'] }), search('a'), aside];
    const stopped = [...blocks, tool('now', '', { state: 'error', summary: 'interrupted' })];
    const rows = foldActivity(stopped);
    expect(kinds(rows)).toEqual(['user', 'activity', 'assistant']);
    expect(rows[2]).toBe(aside);
    // The earlier aside stays a step, and the line keeps the steps either side of the words it gave up.
    expect(only(rows).steps.map((x) => x.kind)).toEqual(['thinking', 'assistant', 'tool', 'tool']);
  });

  it('keeps that aside folded while the turn still runs, since the answer may be on its way', () => {
    const aside = said('Let me check the rest.', { toolCalls: ['now'] });
    const blocks = [user(), aside, tool('now', '', { state: 'running' })];
    expect(kinds(foldActivity(blocks, true))).toEqual(['user', 'activity']);
    expect(kinds(foldActivity(blocks, false))).toEqual(['user', 'assistant', 'activity']);
    // Only the newest turn can be running.
    const later = [...blocks, user('next', 't2')];
    expect(kinds(foldActivity(later, true))).toEqual(['user', 'assistant', 'activity', 'user']);
  });

  it("does not count the engine's interruption marker as words, in a conversation reopened from its save", () => {
    const aside = said('I found the first half. Let me check the rest.');
    const rows = foldActivity([user(), aside, tool('now', '', { summary: 'earlier' }), said(MARKER)]);
    expect(kinds(rows)).toEqual(['user', 'assistant', 'activity', 'assistant']);
    expect(rows[1]).toBe(aside);
  });

  it('still folds an aside when the answer follows', () => {
    const rows = foldActivity([user(), said('Let me look.', { toolCalls: ['web_search'] }), search('a'), said('Yes.')]);
    expect(kinds(rows)).toEqual(['user', 'activity', 'assistant']);
  });
});

describe('which replies are asides (code and work draw them with Copy only)', () => {
  it('names the short replies that led to a tool, and never the answer', () => {
    const first = said('Let me read the parser first.', { toolCalls: ['read_file'] });
    const second = said('Now the tests.', { toolCalls: ['run_command'] });
    const answer = said('Fixed: the loop stopped one token short.');
    const blocks = [user(), first, tool('read_file', 'src/parser.ts'), second, tool('run_command', 'npm test'), answer];
    expect([...asideIds(blocks)]).toEqual([first.id, second.id]);
  });

  it('leaves out a reply with no words, which has no row at all', () => {
    const silent = said('', { toolCalls: ['read_file'] });
    expect([...asideIds([user(), silent, tool('read_file', 'a.ts'), said('Done.')])]).toEqual([]);
  });

  it('leaves out a long reply that came with a tool call: that is an answer', () => {
    const plan = said('Here is the plan.\n\n1. Read the parser.\n2. Fix the loop.', { toolCalls: ['notes'] });
    expect([...asideIds([user(), plan, tool('notes', 'add'), said('Saved.')])]).toEqual([]);
  });

  it('leaves out the last aside of a finished turn that said nothing else, and takes it back while the turn runs', () => {
    const only = said('Let me look.', { toolCalls: ['read_file'] });
    const blocks = [user(), only, tool('read_file', 'a.ts')];
    expect([...asideIds(blocks)]).toEqual([]);
    expect([...asideIds(blocks, true)]).toEqual([only.id]);
  });
});

describe('a run of tool calls in code and work', () => {
  /** A call by its label, an aside by its words in quotes. */
  const named = (s: RunStep) => (s.kind === 'tool' ? s.label : `"${s.text}"`);
  const pieces = (run: RunStep[], holdNewestAside = false) =>
    foldRun(run, holdNewestAside).map((p) => (p.kind === 'fold' ? p.steps.map(named) : named(p.step)));
  const aside = (text: string) => said(text, { toolCalls: ['read_file'] });

  it('folds three or more that finished into one line, in the place of the first', () => {
    const run = [tool('grep', 'g'), tool('read_file', 'r'), tool('run_command', 'c')];
    expect(pieces(run)).toEqual([['g', 'r', 'c']]);
  });

  it('leaves a run of one or two as rows', () => {
    expect(pieces([tool('grep', 'g')])).toEqual(['g']);
    expect(pieces([tool('grep', 'g'), tool('read_file', 'r')])).toEqual(['g', 'r']);
  });

  it('keeps a failed call, one that left a failed check and one still running on rows of their own', () => {
    const run = [
      tool('grep', 'g'),
      tool('run_command', 'failed', { state: 'error', summary: 'exit 1' }),
      tool('read_file', 'r'),
      tool('edit_file', 'warned', { state: 'warning', summary: 'done · 1 error' }),
      tool('run_command', 'running', { state: 'running', summary: undefined }),
    ];
    expect(pieces(run)).toEqual([['g', 'r'], 'failed', 'warned', 'running']);
    // A call kept on its row before the first that folds stays before the line.
    expect(pieces([tool('grep', 'x', { state: 'error' }), tool('grep', 'g'), tool('read_file', 'r')])).toEqual([
      'x',
      ['g', 'r'],
    ]);
  });

  it('folds nothing when fewer than two calls of the run finished cleanly: a line for one call is just a row', () => {
    const run = [tool('grep', 'g'), tool('grep', 'x', { state: 'error' }), tool('grep', 'y', { state: 'error' })];
    expect(pieces(run)).toEqual(['g', 'x', 'y']);
  });

  it('folds the asides said between the calls into the line with them, in their order', () => {
    const run = [
      aside('Let me look.'),
      tool('read_file', 'a'),
      tool('read_file', 'b'),
      aside('Now the views.'),
      tool('read_file', 'c'),
    ];
    expect(pieces(run)).toEqual([['"Let me look."', 'a', 'b', '"Now the views."', 'c']]);
  });

  it('counts only the calls toward a fold: two calls and their asides stay rows', () => {
    const run = [aside('Let me look.'), tool('read_file', 'a'), aside('And the other.'), tool('read_file', 'b')];
    expect(pieces(run)).toEqual(['"Let me look."', 'a', '"And the other."', 'b']);
  });

  it('keeps a failed call out of the line while the asides around it fold', () => {
    const run = [
      aside('First the tests.'),
      tool('run_command', 'npm test', { state: 'error', summary: 'exit 1' }),
      aside('Then the parser.'),
      tool('read_file', 'a'),
      tool('read_file', 'b'),
    ];
    expect(pieces(run)).toEqual([['"First the tests."', '"Then the parser."', 'a', 'b'], 'npm test']);
  });

  it('holds the newest aside out of the line when asked, after the line and before its calls that do not fold', () => {
    const run = [
      aside('Let me look.'),
      tool('read_file', 'a'),
      tool('read_file', 'b'),
      aside('Now the views.'),
      tool('read_file', 'c'),
      tool('read_file', 'd', { state: 'running', summary: undefined }),
    ];
    expect(pieces(run, true)).toEqual([['"Let me look."', 'a', 'b', 'c'], '"Now the views."', 'd']);
    expect(pieces(run)).toEqual([['"Let me look."', 'a', 'b', '"Now the views."', 'c'], 'd']);
  });
});
