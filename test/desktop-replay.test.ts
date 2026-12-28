import type { Message } from 'ollama';
import { describe, expect, it } from 'vitest';
import type { StoredMessage } from '../src/agent/request';
import { titleFrom } from '../src/agent/revise';
import { declinedResult } from '../src/agent/toolcall';
import type { Block, Frame } from '../src/interaction/blocks';
import { inputBlock, untypedBlock } from '../src/interaction/pipedtext';
import { NO_ANSWER, questionResult, readQuestion } from '../src/interaction/question';
import { reduce, replay } from '../src/interaction/reduce';
import { type ReplayBody, replayFrames } from '../src/interaction/replay';
import { askUserTool } from '../src/tools/ask';
import { readFileTool } from '../src/tools/fs';
import type { ToolDef } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';

const HARNESS = '[automatic check] failed\nmore';

const conversation = [
  { role: 'user', content: '<context>\nnow\n</context>\n\nfix the bug' },
  {
    role: 'assistant',
    content: 'Looking.',
    tool_calls: [{ function: { name: 'edit_file', arguments: { path: 'a.ts', old_string: 'x', new_string: 'y' } } }],
  },
  { role: 'tool', content: 'edited' },
  { role: 'user', content: HARNESS },
  { role: 'user', content: 'thanks' },
  { role: 'assistant', content: 'Done.' },
] as Message[];

/** Turns replay bodies into the frames the reducer folds, numbered in order. */
function framesOf(items: ReplayBody[]): Frame[] {
  return items.map((item, i) => ({ seq: i + 1, ...item.body }) as Frame);
}

describe('replayFrames', () => {
  it('turns a stored conversation into controller lines and events, in order', () => {
    const items = replayFrames(conversation, []);
    const kinds = items.map((item) => ('controller' in item.body ? item.body.controller.kind : item.body.event.type));
    expect(kinds).toEqual([
      'turn.started',
      'text',
      'tool_start',
      'tool_end',
      'notice',
      'turn.ended',
      'turn.started',
      'text',
      'turn.ended',
    ]);
    const end = items[3]?.body;
    if (!end || !('event' in end) || end.event.type !== 'tool_end') throw new Error('expected a tool_end');
    expect(end.event).toMatchObject({ id: 'saved-1-0-1', name: 'edit_file', result: { summary: 'earlier' } });
  });

  it('folds into the same blocks the live transcript draws', () => {
    const state = replay(framesOf(replayFrames(conversation, [])));
    const blocks: Block[] = state.blocks;
    expect(blocks.map((b) => b.kind)).toEqual(['user', 'assistant', 'tool', 'notice', 'user', 'assistant']);
    expect(blocks[0]).toMatchObject({ kind: 'user', text: 'fix the bug' });
    expect(blocks[1]).toMatchObject({ kind: 'assistant', text: 'Looking.' });
    expect(blocks[2]).toMatchObject({ kind: 'tool', name: 'edit_file', state: 'done' });
    expect(blocks[4]).toMatchObject({ kind: 'user', text: 'thanks' });
  });

  it("shows a labelled message by its label, so a briefing's prompt never reads as the owner's words", () => {
    const saved = [
      { role: 'user', content: 'Give me my briefing…\n<today>data</today>', label: "Today's briefing" },
      { role: 'assistant', content: 'Morning.' },
    ] as Message[];
    expect(replay(framesOf(replayFrames(saved, []))).blocks[0]).toMatchObject({
      kind: 'user',
      text: "Today's briefing",
    });
    expect(titleFrom(saved)).toBe("Today's briefing");
  });

  describe('says of a message that nobody typed it', () => {
    const PROMPT = 'Give me my briefing…\n<today>data</today>';
    /** Whether the message is marked in the reopened transcript. */
    const mark = (message: Partial<StoredMessage>) => {
      const saved = [
        { role: 'user', kind: 'owner', content: PROMPT, ...message },
        { role: 'assistant', content: 'Hi.' },
      ];
      const [user] = replay(framesOf(replayFrames(saved as Message[], []))).blocks;
      return user.kind === 'user' && user.untyped;
    };

    it.each<[string, Partial<StoredMessage>]>([
      ['quail today in the terminal', { typedLine: '' }],
      ["the page's briefing", { typedLine: '', label: "Today's briefing" }],
      ['a scheduled briefing', { typedLine: '', label: 'today' }],
      ['a briefing saved before quail kept what was typed', { label: "Today's briefing" }],
      ['text piped in alone', { content: 'a letter', ownWords: untypedBlock('a letter') }],
    ])('%s', (_, message) => expect(mark(message)).toBe(true));

    it.each<[string, Partial<StoredMessage>]>([
      ['typed words', { content: 'hello', ownWords: 'hello' }],
      ['words with text piped in after them', { ownWords: `sum it up${inputBlock('a letter')}` }],
      ['a command', { typedLine: '/review the diff' }],
      ['a briefing the owner edited', { ownWords: `${PROMPT}\nKeep it short`, typedLine: '\nKeep it short' }],
      // Such a message can be the owner's own, and an old conversation would have nothing to go back to.
      ['a message saved before quail kept whose words it held', {}],
    ])('but not of %s', (_, message) => expect(mark(message)).toBeUndefined());
  });

  it('gives no items for an empty conversation', () => {
    expect(replayFrames([], [])).toEqual([]);
  });
});

describe('a reopened call that never ran: declined, or interrupted', () => {
  const run = { function: { name: 'run_command', arguments: { command: 'npm test -- --run context-bar' } } };
  /** A turn whose one call has `result` saved after it, or none when `result` is undefined. */
  const turn = (result?: Message, call = run): Message[] => [
    { role: 'user', content: 'run the tests' },
    { role: 'assistant', content: '', tool_calls: [call] },
    ...(result ? [result] : []),
    { role: 'assistant', content: 'Understood.' },
  ];
  const saved = (content: string, name = 'run_command'): Message => ({ role: 'tool', content, tool_name: name });
  const ends = (messages: Message[]) =>
    replayFrames(messages, []).flatMap((f) =>
      'event' in f.body && f.body.event.type === 'tool_end' ? [f.body.event.result] : [],
    );
  const tool = (messages: Message[]) =>
    replay(framesOf(replayFrames(messages, []))).blocks.find((b) => b.kind === 'tool');
  const DECLINED = { output: 'declined', isError: true, summary: 'declined' };

  it('ends as a live declined call ends, not as one that ran', () => {
    const messages = turn(saved(declinedResult('run_command')));
    expect(ends(messages)).toEqual([DECLINED]);
    expect(tool(messages)).toMatchObject({ kind: 'tool', name: 'run_command', state: 'error', summary: 'declined' });
  });

  it('ends the same when the owner declined with a note', () => {
    expect(ends(turn(saved(declinedResult('run_command', 'use vitest directly'))))).toEqual([DECLINED]);
  });

  it('knows a declined call that was made under another harness’s name', () => {
    const bash = { function: { name: 'bash', arguments: { command: 'rm -rf build' } } };
    const messages = turn(saved(`(ran as run_command)\n${declinedResult('run_command')}`, 'bash'), bash);
    expect(ends(messages)).toEqual([DECLINED]);
  });

  it('ends as a live interrupted call ends when it was stopped before it ran', () => {
    const messages = turn(saved('Interrupted before it ran.'));
    expect(ends(messages)).toEqual([{ output: 'Interrupted before it ran.', isError: true, summary: 'interrupted' }]);
    expect(tool(messages)).toMatchObject({ kind: 'tool', state: 'error', summary: 'interrupted' });
  });

  it('ends as interrupted when the session gave it a result because it was cut off mid-call', () => {
    expect(ends(turn(saved('Interrupted by the user.')))).toEqual([
      { output: 'Interrupted by the user.', isError: true, summary: 'interrupted' },
    ]);
    // Made under another harness's name, its result says first which quail tool it was.
    const bash = { function: { name: 'bash', arguments: { command: 'rm -rf build' } } };
    expect(ends(turn(saved('(ran as run_command)\nInterrupted before it ran.', 'bash'), bash))).toEqual([
      { output: 'Interrupted before it ran.', isError: true, summary: 'interrupted' },
    ]);
  });

  it("keeps a call that ran and printed the word as one that ran: only the session's own result counts", () => {
    expect(ends(turn(saved('exit 130\nInterrupted by the user.')))).toEqual([{ output: '', summary: 'earlier' }]);
  });

  it('keeps "earlier" for a call that ran, and for one whose result is missing or is not its own', () => {
    expect(ends(turn(saved('exit 0\n12 passed')))).toEqual([{ output: '', summary: 'earlier' }]);
    expect(tool(turn(saved('exit 0')))).toMatchObject({ state: 'done', summary: 'earlier' });
    expect(ends(turn())).toEqual([{ output: '', summary: 'earlier' }]);
    // A result saved under another tool's name answers some other call: it is not taken for this one.
    expect(ends(turn(saved(declinedResult('edit_file'), 'edit_file')))).toEqual([{ output: '', summary: 'earlier' }]);
  });

  it('numbers the turn as before, so /retry and a revision still name the right message', () => {
    const numbers = (messages: Message[]) =>
      replayFrames(messages, [], 3).flatMap((f) =>
        'controller' in f.body && f.body.controller.kind === 'turn.ended' ? [f.body.controller.turn] : [],
      );
    expect(numbers(turn(saved(declinedResult('run_command'))))).toEqual(numbers(turn(saved('exit 0'))));
    expect(numbers(turn(saved(declinedResult('run_command'))))).toEqual([4]);
  });

  it("carries each stored message's time, and none for a message saved without one", () => {
    const timed = [
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: 'Old answer.' },
      { role: 'user', content: 'new question', at: 1000 },
      { role: 'assistant', content: 'Looking.', tool_calls: [{ function: { name: 'now', arguments: {} } }], at: 2000 },
      { role: 'tool', content: 'noon' },
      { role: 'assistant', content: 'New answer.', at: 3000 },
    ] as Message[];
    const items = replayFrames(timed, []);
    const times = items.map((item) => [
      'controller' in item.body ? item.body.controller.kind : item.body.event.type,
      item.at,
    ]);
    expect(times).toEqual([
      ['turn.started', undefined],
      ['text', undefined],
      ['turn.ended', undefined],
      ['turn.started', 1000],
      ['text', 2000],
      ['tool_start', undefined],
      ['tool_end', undefined],
      ['text', 3000],
      ['turn.ended', undefined],
    ]);
    const frames = items.map(
      (item, i) => ({ seq: i + 1, ...(item.at === undefined ? {} : { at: item.at }), ...item.body }) as Frame,
    );
    const blocks = replay(frames).blocks.filter((b) => b.kind === 'user' || b.kind === 'assistant');
    expect(blocks.map((b) => [b.text, b.at])).toEqual([
      ['old question', undefined],
      ['Old answer.', undefined],
      ['new question', 1000],
      ['Looking.', 2000],
      ['New answer.', 3000],
    ]);
  });

  it('keeps the reducer applying frames in sequence', () => {
    const frames = framesOf(replayFrames(conversation, []));
    const last = frames.reduce(reduce, replay([]));
    expect(last.lastSeq).toBe(frames.length);
    expect(last.gapDetected).toBe(false);
  });

  it('uses the tool a call_tool wrapper runs, with its risk', () => {
    const readTool = { name: 'read_file', risk: 'safe', label: (a: { path: string }) => a.path } as unknown as ToolDef;
    const messages = [
      { role: 'user', content: 'look' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { function: { name: 'call_tool', arguments: { name: 'read_file', arguments: { path: 'b.ts' } } } },
        ],
      },
    ] as Message[];
    const tool = replayFrames(messages, [readTool]).find(
      (i) => 'event' in i.body && i.body.event.type === 'tool_start',
    );
    expect(tool?.body).toEqual({
      event: { type: 'tool_start', id: 'saved-1-0-1', name: 'read_file', label: 'b.ts', risk: 'safe' },
    });
  });
});

describe('a reopened call made under another name, or with its arguments named or shaped another way', () => {
  /** The row of a call reopened with `result` saved after it, or with none. */
  function row(name: string, args: Record<string, unknown>, result?: string) {
    const messages: Message[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] },
      ...(result === undefined ? [] : [{ role: 'tool', content: result, tool_name: name } as Message]),
    ];
    return replayFrames(messages, [readFileTool, runCommandTool]).flatMap((f) =>
      'event' in f.body && f.body.event.type === 'tool_end' ? [f.body.event] : [],
    )[0];
  }
  const npmTest = { name: 'run_command', label: 'npm test', risk: 'exec' };
  const readA = { name: 'read_file', label: 'a.ts', risk: 'safe' };

  it('shows as it did live: the tool it ran, its label and its risk', () => {
    expect(row('bash', { cmd: 'npm test' }, '(ran as run_command)\nok')).toMatchObject(npmTest);
    expect(row('Bash', { command: ['npm', 'test'] }, '(ran as run_command)\nok')).toMatchObject(npmTest);
    expect(row('read_file', { file_path: 'a.ts:12' }, '1 | a')).toMatchObject(readA);
    expect(row('read_file', { arguments: { path: 'a.ts' } }, '1 | a')).toMatchObject(readA);
    const wrapped = { name: 'functions.cat', arguments: { file_path: 'a.ts' } };
    expect(row('call_tool', wrapped, '(ran as read_file)\n1 | a')).toMatchObject(readA);
  });

  it('shows under its own name when its output only begins like the note of another tool (#490)', () => {
    const note = '(ran as run_command)\nok';
    expect(row('notes_get', { command: 'npm test' }, note)).toMatchObject({ name: 'notes_get', label: '' });
    expect(row('read_file', { path: 'a.ts' }, note)).toMatchObject(readA);
    expect(row('run_command', { command: 'npm test' }, '(ran as read_file)\nok')).toMatchObject(npmTest);
    const wrapped = { name: 'notes_get', arguments: { path: 'a.ts' } };
    expect(row('call_tool', wrapped, '(ran as read_file)\n1 | a')).toMatchObject({ name: 'notes_get' });
    // `bash` never stands for read_file, so these are not quail's words either.
    expect(row('bash', { cmd: 'npm test' }, '(ran as read_file)\nok').name).not.toBe('read_file');
  });

  it('shows the same when it was interrupted, or has no result', () => {
    expect(row('bash', { cmd: 'npm test' }, 'Interrupted by the user.')).toMatchObject(npmTest);
    expect(row('bash', { cmd: 'npm test' })).toMatchObject(npmTest);
  });

  it("keeps the name of a tool that isn't here now, and the call when its arguments say nothing", () => {
    const gone = { label: '', risk: 'exec' };
    expect(row('open_file', { path: 'a.ts' }, 'an MCP server answered')).toMatchObject({ ...gone, name: 'open_file' });
    expect(row('fly_away', { to: 'b' }, 'gone')).toMatchObject({ ...gone, name: 'fly_away' });
    expect(row('read_file', {}, 'Invalid arguments')).toMatchObject({ ...readA, label: '' });
  });
});

describe('a reopened edit: whether it changed its file', () => {
  type Call = { function: { name: string; arguments: Record<string, unknown> } };
  const edit: Call = {
    function: { name: 'edit_file', arguments: { path: 'src/a.ts', old_string: 'x', new_string: 'y' } },
  };
  const write: Call = { function: { name: 'write_file', arguments: { path: 'src/b.ts', content: 'b\n' } } };
  /** A turn of calls, each followed by its saved result, in order, as the session writes them. */
  const turn = (...pairs: [Call, string][]): Message[] => [
    { role: 'user', content: 'fix it' },
    { role: 'assistant', content: '', tool_calls: pairs.map(([call]) => call) },
    ...pairs.map(([call, content]) => ({ role: 'tool', content, tool_name: call.function.name }) as Message),
    { role: 'assistant', content: 'Done.' },
  ];
  const ends = (messages: Message[]) =>
    replayFrames(messages, []).flatMap((f) =>
      'event' in f.body && f.body.event.type === 'tool_end' ? [f.body.event.result] : [],
    );

  it('ends as "earlier" when the saved result says the file was edited, created, written or appended to', () => {
    const changed = turn(
      [edit, 'Edited src/a.ts.\n\n   3 | y'],
      [write, 'Created src/b.ts (2 lines).'],
      [write, 'Wrote src/b.ts (2 lines).'],
      [write, 'Appended 3 lines to src/b.ts (now 5 lines).'],
    );
    expect(ends(changed)).toEqual([
      { output: '', summary: 'earlier' },
      { output: '', summary: 'earlier' },
      { output: '', summary: 'earlier' },
      { output: '', summary: 'earlier' },
    ]);
    // The owner changed the call before approving it: the result says so first.
    const ownersEdit = '[The user edited this call before running it: {"new_string":"z"}]\nEdited src/a.ts.';
    expect(ends(turn([edit, ownersEdit]))).toEqual([{ output: '', summary: 'earlier' }]);
  });

  it('ends as a live failed edit ends when the saved result says it changed nothing', () => {
    const failed = turn(
      [edit, 'File not found: src/a.ts. Use write_file to create it.'],
      [edit, 'No match for old_string in src/a.ts.'],
      [write, "Couldn't write src/b.ts: EACCES"],
    );
    expect(ends(failed)).toEqual(Array(3).fill({ output: '', isError: true, summary: 'earlier' }));
    // Called by another harness's name, it is known by the tool its result says quail ran.
    const bash: Call = { function: { name: 'Edit', arguments: { path: 'src/a.ts' } } };
    expect(ends(turn([bash, '(ran as edit_file)\nFile not found: src/a.ts.']))).toEqual([
      { output: '', isError: true, summary: 'earlier' },
    ]);
    const blocks = replay(framesOf(replayFrames(failed, []))).blocks;
    expect(blocks.filter((b) => b.kind === 'tool').map((b) => b.kind === 'tool' && b.state)).toEqual([
      'error',
      'error',
      'error',
    ]);
  });

  it('says "already applied" for an edit sent again, as it said live, so it is not counted as a change', () => {
    const again = turn([edit, "This change is already in src/a.ts (line 3). Don't send it again; continue."]);
    expect(ends(again)).toEqual([{ output: '', summary: 'already applied' }]);
    const since = turn([
      edit,
      'Nothing changed: line 3 of src/a.ts now reads "v = 100". To change it, copy old_string.',
    ]);
    expect(ends(since)).toEqual([{ output: '', summary: 'already applied' }]);
  });

  it('says the same for a write of what the file already held, which did not fail', () => {
    const same = turn([edit, 'src/a.ts already has exactly this content, so nothing changed.']);
    expect(ends(same)).toEqual([{ output: '', summary: 'already applied' }]);
  });

  it("leaves every other tool's call as it was", () => {
    const run: Call = { function: { name: 'run_command', arguments: { command: 'npm test' } } };
    expect(ends(turn([run, 'exit 1\n1 failed']))).toEqual([{ output: '', summary: 'earlier' }]);
  });
});

describe('a reopened question: the answer the user gave', () => {
  type Call = NonNullable<Message['tool_calls']>[number];
  const ARGS = {
    question: 'Which backend should the app use?',
    options: ['1. SQLite: one file, no server to run', '2. Postgres: needs a server', 'Other'],
  };
  const QUESTION = {
    text: 'Which backend should the app use?',
    options: ['SQLite: one file, no server to run', 'Postgres: needs a server'],
  };
  const ask: Call = { function: { name: 'ask_user', arguments: ARGS } };
  const tools = [askUserTool] as unknown as ToolDef[];
  /** A turn whose one call has `content` saved as its result, or none when `content` is undefined. */
  const turn = (content?: string, call = ask): Message[] => [
    { role: 'user', content: 'build the app' },
    { role: 'assistant', content: '', tool_calls: [call] },
    ...(content === undefined ? [] : [{ role: 'tool', content, tool_name: call.function.name } as Message]),
    { role: 'assistant', content: 'Using it.' },
  ];
  const ends = (messages: Message[]) =>
    replayFrames(messages, tools).flatMap((f) =>
      'event' in f.body && f.body.event.type === 'tool_end' ? [f.body.event] : [],
    );
  const EARLIER = { output: '', summary: 'earlier' };

  it('ends with the option the user chose, as it ended live', () => {
    const live = questionResult(QUESTION, { pick: 1 });
    const [end] = ends(turn(live.output));
    expect(end).toMatchObject({ name: 'ask_user', label: QUESTION.text, risk: 'safe' });
    expect(end.result).toEqual({
      output: 'The user chose: SQLite: one file, no server to run',
      summary: 'SQLite: one file, no server to run',
    });
    expect(end.result).toEqual(live);
  });

  it('ends with the words the user typed, on one line, and with "no answer" when nobody picked', () => {
    const typed = questionResult(QUESTION, { feedback: 'Use DuckDB,\nit reads Parquet' });
    expect(ends(turn(typed.output))[0].result).toEqual(typed);
    expect(typed.summary).toBe('Use DuckDB, it reads Parquet');
    expect(ends(turn(NO_ANSWER))[0].result).toEqual({ output: NO_ANSWER, summary: 'no answer' });
  });

  it('ends with every option the user ticked and their words, as it ended live', () => {
    const many: Call = { function: { name: 'ask_user', arguments: { ...ARGS, multiple: true } } };
    const live = questionResult(
      { ...QUESTION, multiple: true },
      { picks: { options: [2, 1], words: 'and keep it small:\n- no ORM' } },
    );
    expect(live.summary).toBe(
      'SQLite: one file, no server to run; Postgres: needs a server; and keep it small: - no ORM',
    );
    const [end] = ends(turn(live.output, many));
    expect(end).toMatchObject({ name: 'ask_user', label: QUESTION.text, risk: 'safe' });
    expect(end.result).toEqual(live);
  });

  it('folds into a tool block that says the answer, for the page of a reopened conversation', () => {
    const blocks = replay(framesOf(replayFrames(turn('The user chose: Postgres: needs a server'), tools))).blocks;
    expect(blocks.find((b) => b.kind === 'tool')).toMatchObject({
      name: 'ask_user',
      label: QUESTION.text,
      state: 'done',
      summary: 'Postgres: needs a server',
    });
  });

  it('labels the call with the question as it was shown, never with what the model sent raw', () => {
    const raw = { question: '  Which\u001b[31m backend\n\tshould the app\u0007 use?\u202E ', options: ARGS.options };
    const [end] = ends(
      turn('The user chose: Postgres: needs a server', { function: { name: 'ask_user', arguments: raw } }),
    );
    expect(end.label).toBe(QUESTION.text);
    const shown = readQuestion(raw);
    expect('question' in shown && shown.question.text).toBe(end.label);
    // Arguments no question can be read from still give one safe line, or none.
    const bad = { question: 'Which\u0007 one?\nReally', options: ['only one'] };
    expect(ends(turn('ask_user needs options', { function: { name: 'ask_user', arguments: bad } }))[0].label).toBe(
      'Which one? Really',
    );
    expect(ends(turn(undefined, { function: { name: 'ask_user', arguments: { options: 7 } as never } }))[0].label).toBe(
      '',
    );
  });

  it('knows a question asked through call_tool, and one whose tool the model spelled another way', () => {
    const wrapped: Call = { function: { name: 'call_tool', arguments: { name: 'ask_user', arguments: ARGS } } };
    const [end] = ends(turn('The user chose: Postgres: needs a server', wrapped));
    expect(end).toMatchObject({ name: 'ask_user', label: QUESTION.text });
    expect(end.result).toEqual({
      output: 'The user chose: Postgres: needs a server',
      summary: 'Postgres: needs a server',
    });
    const other: Call = { function: { name: 'functions.Ask_User', arguments: ARGS } };
    expect(ends(turn('The user chose: Postgres: needs a server', other))[0].result).toEqual({
      output: 'The user chose: Postgres: needs a server',
      summary: 'Postgres: needs a server',
    });
  });

  it('ends a question that was refused, interrupted or never answered as any such call', () => {
    const refused = readQuestion({ ...ARGS, options: ['SQLite'] });
    const error = 'error' in refused ? refused.error : '';
    expect(ends(turn(error))[0].result).toEqual({ output: error, isError: true, summary: 'bad arguments' });
    expect(ends(turn('Interrupted before it ran.'))[0].result).toEqual({
      output: 'Interrupted before it ran.',
      isError: true,
      summary: 'interrupted',
    });
    expect(ends(turn())[0].result).toEqual(EARLIER);
  });

  it("does not read an answer out of another tool's output", () => {
    const run: Call = { function: { name: 'run_command', arguments: { command: 'cat answer.txt' } } };
    expect(ends(turn('The user chose: Postgres', run))[0].result).toEqual(EARLIER);
    expect(ends(turn(NO_ANSWER, run))[0].result).toEqual(EARLIER);
  });
});
