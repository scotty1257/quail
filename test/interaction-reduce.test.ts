import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/events';
import { type Block, EMPTY_TRANSCRIPT, type Frame, type TranscriptState } from '../src/interaction/blocks';
import { reduce, replay } from '../src/interaction/reduce';

const STREAMS = fileURLToPath(new URL('./fixtures/desktop/v1/streams/', import.meta.url));

function load(name: string): Frame[] {
  return readFileSync(`${STREAMS}${name}.jsonl`, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Frame);
}

/** One `[kind, key]` pair per block: the text for messages, `name:state` for tools, and so on. */
function summarise(state: TranscriptState): Array<[string, string | number]> {
  return state.blocks.map(pairFor);
}

function pairFor(b: Block): [string, string | number] {
  switch (b.kind) {
    case 'user':
    case 'assistant':
    case 'thinking':
    case 'notice':
      return [b.kind, b.text];
    case 'tool':
      return ['tool', `${b.name}:${b.state}`];
    case 'plan':
      return ['plan', b.steps.length];
    case 'compaction':
      return ['compaction', `${b.state}:${b.before ?? ''}`];
    case 'escalation':
      return ['escalation', `${b.from}>${b.to}`];
    case 'approval':
      return ['approval', `${b.tool}:${b.answer ?? ''}`];
    case 'output':
      return ['output', b.markdown];
  }
}

/** Freezes every nested object, so a reducer that mutates its input throws in strict mode. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

const EXPECTED: Record<string, Array<[string, string | number]>> = {
  'text-commit': [
    ['user', 'Summarise src/parser.ts in one sentence.'],
    ['assistant', 'The parser turns tokens into a syntax tree.'],
  ],
  'tool-read': [
    ['user', 'What does src/parser.ts export?'],
    ['assistant', "I'll read the file first."],
    ['tool', 'read_file:done'],
    ['assistant', 'It exports parse.'],
  ],
  'edit-approval': [
    ['user', 'Rename parse to parseSource in src/parser.ts.'],
    ['assistant', "I'll rename it."],
    ['tool', 'edit_file:done'],
    ['approval', 'edit_file:yes'],
    ['assistant', 'Renamed parse to parseSource.'],
  ],
  plan: [
    ['user', 'Plan the parser refactor.'],
    ['plan', 3],
    ['assistant', 'Step one is done; the tokenizer is next.'],
  ],
  compaction: [
    ['user', 'Keep going.'],
    ['compaction', 'done:0.867'],
    ['assistant', 'Picking up where we left off: the parser is ready.'],
  ],
  // The summary did not finish, so nothing was summarised and no row says it was.
  'compaction-unfinished': [
    ['user', 'Keep going.'],
    ['assistant', 'Picking up where we left off: the parser is ready.'],
  ],
  escalation: [
    ['user', 'Explain the grammar in docs/grammar.md.'],
    ['escalation', 'ornith-1.5:9b>gpt-oss:20b'],
    ['assistant', 'The grammar has three rules.'],
  ],
  interrupt: [
    ['user', 'Write a long essay on parsers.'],
    ['assistant', 'Parsers are programs that '],
  ],
  // A turn as a reopened conversation replays it: no `assistant` event, so the tool call is what ends the words
  // before it, and the answer after the tool is a block of its own.
  'resumed-tools': [
    ['user', 'The parser drops the last token. Fix it.'],
    ['assistant', 'Looking at the loop.'],
    ['tool', 'edit_file:done'],
    ['assistant', 'Fixed: the loop stopped one token short.'],
  ],
  'watchdog-discard': [
    ['user', "List the parser's error cases."],
    ['notice', 'The model started repeating itself — retrying without thinking'],
    ['assistant', 'The parser reports three error cases: unbalanced braces, bad tokens and an empty input.'],
  ],
};

describe('transcript reducer over the desktop stream fixtures', () => {
  it('has an expectation for every committed stream', () => {
    const names = readdirSync(STREAMS)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => f.replace(/\.jsonl$/, ''))
      .sort();
    expect(Object.keys(EXPECTED).sort()).toEqual(names);
  });

  for (const name of Object.keys(EXPECTED)) {
    it(`${name} folds into the expected blocks`, () => {
      expect(summarise(replay(load(name)))).toEqual(EXPECTED[name]);
    });

    it(`${name} has unique block ids and no repeated adjacent assistant text`, () => {
      const state = replay(load(name));
      const ids = state.blocks.map((b) => b.id);
      expect(new Set(ids).size).toBe(ids.length);
      state.blocks.forEach((b, i) => {
        const prev = state.blocks[i - 1];
        if (b.kind === 'assistant' && prev?.kind === 'assistant') expect(b.text).not.toBe(prev.text);
      });
    });

    it(`${name} ends with no streaming block`, () => {
      const state = replay(load(name));
      for (const b of state.blocks) {
        if (b.kind === 'assistant' || b.kind === 'thinking') expect(b.streaming).toBe(false);
      }
    });
  }

  it('watchdog discard drops the abandoned text and keeps only the retry', () => {
    const state = replay(load('watchdog-discard'));
    const assistants = state.blocks.filter((b) => b.kind === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.text).toBe(
      'The parser reports three error cases: unbalanced braces, bad tokens and an empty input.',
    );
    const noticeAt = state.blocks.findIndex((b) => b.kind === 'notice');
    expect(noticeAt).toBeGreaterThanOrEqual(0);
    expect(noticeAt).toBeLessThan(state.blocks.indexOf(assistants[0] as Block));
  });

  it('interrupt keeps the partial text, not streaming, with outcome interrupted', () => {
    const state = replay(load('interrupt'));
    expect(state.outcome).toBe('interrupted');
    const last = state.blocks[state.blocks.length - 1];
    expect(last).toMatchObject({ kind: 'assistant', text: 'Parsers are programs that ', streaming: false });
  });

  it('a fixture that finishes records the outcome done', () => {
    expect(replay(load('text-commit')).outcome).toBe('done');
  });
});

describe('a compaction the engine never reported finished', () => {
  const started: Frame[] = [
    { seq: 1, controller: { kind: 'turn.started', turnId: 't1', input: 'Keep going.' } },
    { seq: 2, event: { type: 'compacting' } },
  ];
  const kinds = (state: TranscriptState) => summarise(state).map(([kind, key]) => `${kind} ${key}`);

  it('shows the summary under way until the engine moves on', () => {
    expect(kinds(replay(started))).toEqual(['user Keep going.', 'compaction running:']);
  });

  it('keeps how full the context was when the engine says it compacted: a share, not a count', () => {
    const state = replay([...started, { seq: 3, event: { type: 'compacted', before: 0.867 } }]);
    expect(state.blocks[1]).toMatchObject({ kind: 'compaction', state: 'done', before: 0.867 });
  });

  it('drops the row at the next request: a summary that did not finish summarised nothing', () => {
    const state = replay([...started, { seq: 3, event: { type: 'request', promptTokens: 900, newTokens: 900 } }]);
    expect(kinds(state)).toEqual(['user Keep going.']);
  });

  it('drops the row when the turn ends first, as when it is stopped during the summary', () => {
    const state = replay([
      ...started,
      { seq: 3, controller: { kind: 'turn.ended', turnId: 't1', outcome: 'interrupted' } },
    ]);
    expect(kinds(state)).toEqual(['user Keep going.']);
    expect(state.outcome).toBe('interrupted');
  });

  it('drops a message that waits again, with why it was not sent, and keeps what stands around it', () => {
    const state = replay([
      { seq: 1, controller: { kind: 'turn.started', turnId: 't1', input: 'Hello.' } },
      { seq: 2, controller: { kind: 'turn.ended', turnId: 't1', outcome: 'done', turn: 1 } },
      { seq: 3, controller: { kind: 'turn.started', turnId: 't2', input: 'Keep going.' } },
      { seq: 4, controller: { kind: 'command.output', markdown: 'Help.' } },
      { seq: 5, event: { type: 'notice', text: 'This message was not sent.', ends: true } },
      { seq: 6, controller: { kind: 'turn.ended', turnId: 't2', outcome: 'interrupted', queued: true } },
    ]);
    expect(state.blocks.map((b) => b.kind)).toEqual(['user', 'output']);
    expect(state.blocks[0]).toMatchObject({ text: 'Hello.', turn: 1 });
    expect(state.outcome).toBe('interrupted');
  });

  it('leaves a finished compaction where it is, at the next request and at the end of the turn', () => {
    const state = replay([
      ...started,
      { seq: 3, event: { type: 'compacted', before: 0.867 } },
      { seq: 4, event: { type: 'request', promptTokens: 900, newTokens: 900 } },
      { seq: 5, controller: { kind: 'turn.ended', turnId: 't1', outcome: 'done' } },
    ]);
    expect(kinds(state)).toEqual(['user Keep going.', 'compaction done:0.867']);
  });

  it('gives back the same blocks at a request when no compaction is under way', () => {
    const before = replay([started[0] as Frame]);
    const after = reduce(before, { seq: 2, event: { type: 'request', promptTokens: 900, newTokens: 900 } });
    expect(after.blocks).toBe(before.blocks);
  });
});

describe('transcript reducer rules', () => {
  it('ignores a duplicate frame', () => {
    const frames = load('text-commit');
    const once = replay(frames);
    expect(reduce(once, frames[frames.length - 1] as Frame)).toBe(once);
    expect(replay([...frames, frames[frames.length - 1] as Frame])).toEqual(once);
  });

  it('flags a skipped frame as a gap but still applies the frames after it', () => {
    const frames = load('text-commit');
    expect(replay(frames).gapDetected).toBe(false);
    const gapped = replay(frames.filter((f) => f.seq !== 3));
    expect(gapped.gapDetected).toBe(true);
    expect(gapped.lastSeq).toBe(7);
    expect(summarise(gapped)).toEqual(EXPECTED['text-commit']);
  });

  it('drops the context block from a user message and counts it', () => {
    const frame: Frame = {
      seq: 1,
      controller: { kind: 'turn.started', turnId: 't1', input: '<context>\nnow: x\n</context>\n\nhello' },
    };
    const state = replay([frame]);
    expect(state.blocks[0]).toMatchObject({ kind: 'user', text: 'hello' });
    expect(state.hiddenDropped).toBe(1);
  });

  it('keeps the command a message was written by, and says nothing of one for a typed message', () => {
    const command = { kind: 'turn.started' as const, turnId: 't1', input: 'Describe it.', line: '/describe' };
    expect(replay([{ seq: 1, controller: command }]).blocks[0]).toMatchObject({
      text: 'Describe it.',
      line: '/describe',
    });
    const typed = { kind: 'turn.started' as const, turnId: 't1', input: 'hi' };
    expect(replay([{ seq: 1, controller: typed }]).blocks[0]).not.toHaveProperty('line');
  });

  it('keeps when a message was said: the frame that opened the turn, and the one that finished the answer', () => {
    const stats = {} as never;
    const state = replay([
      { seq: 1, at: 1000, controller: { kind: 'turn.started', turnId: 't1', input: 'hi' } },
      { seq: 2, at: 2000, event: { type: 'text', text: 'Hel' } },
      { seq: 3, at: 3000, event: { type: 'text', text: 'lo.' } },
      { seq: 4, at: 4000, event: { type: 'assistant', message: { role: 'assistant', content: 'Hello.' }, stats } },
    ]);
    expect(state.blocks).toMatchObject([
      { kind: 'user', text: 'hi', at: 1000 },
      { kind: 'assistant', text: 'Hello.', at: 4000 },
    ]);
    // While the answer streams it carries the time its first words arrived.
    const streaming = replay([
      { seq: 1, at: 1000, controller: { kind: 'turn.started', turnId: 't1', input: 'hi' } },
      { seq: 2, at: 2000, event: { type: 'text', text: 'Hel' } },
      { seq: 3, at: 3000, event: { type: 'text', text: 'lo.' } },
    ]);
    expect(streaming.blocks[1]).toMatchObject({ kind: 'assistant', streaming: true, at: 2000 });
  });

  it('keeps how long a thought took: from its first delta to its last, as the frames say when', () => {
    const state = replay([
      { seq: 1, at: 1000, controller: { kind: 'turn.started', turnId: 't1', input: 'hi' } },
      { seq: 2, at: 2000, event: { type: 'thinking', text: 'Weighing ' } },
      { seq: 3, at: 4500, event: { type: 'thinking', text: 'two fixes' } },
      { seq: 4, at: 6200, event: { type: 'thinking', text: '.' } },
      { seq: 5, at: 6300, event: { type: 'text', text: 'Hello.' } },
    ]);
    expect(state.blocks[1]).toMatchObject({
      kind: 'thinking',
      text: 'Weighing two fixes.',
      streaming: false,
      ms: 4200,
    });
    // One delta is a thought of no length; frames with no times give no length at all.
    const one = replay([
      { seq: 1, at: 1000, controller: { kind: 'turn.started', turnId: 't1', input: 'hi' } },
      { seq: 2, at: 2000, event: { type: 'thinking', text: 'Hm.' } },
    ]);
    expect(one.blocks[1]).toMatchObject({ kind: 'thinking', ms: 0 });
    const untimed = replay([
      { seq: 1, controller: { kind: 'turn.started', turnId: 't1', input: 'hi' } },
      { seq: 2, event: { type: 'thinking', text: 'Hm' } },
      { seq: 3, event: { type: 'thinking', text: '.' } },
    ]);
    expect(untimed.blocks[1]).not.toHaveProperty('ms');
  });

  it('starts a new block for text that follows a tool call, as a replayed conversation sends it', () => {
    // replayFrames sends each saved reply as one text event with no assistant event to close it.
    const tool = { id: 'c1', name: 'read_file', label: 'a.ts' };
    const state = replay([
      { seq: 1, controller: { kind: 'turn.started', turnId: 'saved-1', input: 'fix it' } },
      { seq: 2, event: { type: 'text', text: 'Looking.' } },
      { seq: 3, event: { type: 'tool_start', ...tool } },
      { seq: 4, event: { type: 'tool_end', ...tool, result: { output: '', summary: 'earlier' }, ms: 0 } },
      { seq: 5, event: { type: 'text', text: 'Fixed.' } },
      { seq: 6, controller: { kind: 'turn.ended', turnId: 'saved-1', outcome: 'done' } },
    ]);
    expect(summarise(state)).toEqual([
      ['user', 'fix it'],
      ['assistant', 'Looking.'],
      ['tool', 'read_file:done'],
      ['assistant', 'Fixed.'],
    ]);
  });

  it('gives a message no time when its frame carries none (a conversation saved before times were kept)', () => {
    const state = replay([
      { seq: 1, controller: { kind: 'turn.started', turnId: 'saved-1', input: 'hi' } },
      { seq: 2, event: { type: 'text', text: 'Hello.' } },
      { seq: 3, controller: { kind: 'turn.ended', turnId: 'saved-1', outcome: 'done' } },
    ]);
    for (const block of state.blocks) expect(block).not.toHaveProperty('at');
  });

  it('does not mutate its input, even when the input is deeply frozen', () => {
    const frames = load('edit-approval');
    const before = replay(frames.slice(0, 5));
    const snapshot = JSON.stringify(before);
    const frozen = deepFreeze(structuredClone(before));
    const after = reduce(frozen, frames[5] as Frame);
    expect(after).not.toBe(frozen);
    expect(JSON.stringify(frozen)).toBe(snapshot);
  });

  it('never throws on a frame it does not know', () => {
    const odd = { seq: 1, event: { type: 'future-kind' } } as unknown as Frame;
    expect(() => replay([odd])).not.toThrow();
  });

  it('skips a controller frame with no body instead of throwing', () => {
    const state = reduce(EMPTY_TRANSCRIPT, { seq: 1, controller: undefined } as unknown as Frame);
    expect(state.blocks).toEqual([]);
    expect(state.lastSeq).toBe(1);
  });

  it("keeps an approval request's reason, rule and editable command on its block", () => {
    const state = replay([
      { seq: 1, controller: { kind: 'turn.started', turnId: 't', input: 'go' } },
      {
        seq: 2,
        controller: {
          kind: 'approval.requested',
          decisionId: 'd1',
          tool: 'run_command',
          label: 'rm -rf build',
          risk: 'exec',
          reason: 'deletes files',
          rule: 'rm *',
          command: 'rm -rf build',
          choices: ['yes', 'edit', 'feedback', 'no'],
        },
      },
    ] as Frame[]);
    expect(state.blocks.at(-1)).toMatchObject({ reason: 'deletes files', rule: 'rm *', command: 'rm -rf build' });
  });

  it("keeps a sandbox rerun's remembered prefix on its block, and leaves it off a request without one", () => {
    const asked = (seq: number, extra: Record<string, unknown>) => ({
      seq,
      controller: {
        kind: 'approval.requested',
        decisionId: `d${seq}`,
        tool: 'run_command',
        label: 'npm install x',
        risk: 'exec',
        reason: 'it would run outside the sandbox',
        choices: ['yes', 'feedback', 'no'],
        ...extra,
      },
    });
    const state = replay([
      { seq: 1, controller: { kind: 'turn.started', turnId: 't', input: 'go' } },
      asked(2, { rerunPrefix: 'npm install', choices: ['yes', 'always', 'feedback', 'no'] }),
      asked(3, {}),
      asked(4, { background: true }),
    ] as Frame[]);
    expect(state.blocks.at(-3)).toMatchObject({ kind: 'approval', rerunPrefix: 'npm install' });
    expect(state.blocks.at(-2)).not.toHaveProperty('rerunPrefix');
    expect(state.blocks.at(-2)).not.toHaveProperty('background');
    expect(state.blocks.at(-1)).toMatchObject({ kind: 'approval', background: true });
  });

  it('marks an approval that timed out as expired, so no tab offers its buttons', () => {
    const state = replay([
      { seq: 1, controller: { kind: 'turn.started', turnId: 't', input: 'go' } },
      {
        seq: 2,
        controller: {
          kind: 'approval.requested',
          decisionId: 'd1',
          tool: 'edit_file',
          label: 'a.ts',
          risk: 'write',
          choices: ['yes', 'no'],
        },
      },
      { seq: 3, controller: { kind: 'approval.expired', decisionId: 'd1' } },
    ] as Frame[]);
    expect(state.blocks.at(-1)).toMatchObject({ kind: 'approval', answer: 'expired' });
  });
});

describe('a question (ask_user) on its approval block', () => {
  const QUESTION = { text: 'Which backend should the app use?', options: ['SQLite', 'Postgres', 'Flat JSON files'] };
  const asked = [
    { seq: 1, controller: { kind: 'turn.started', turnId: 't', input: 'go' } },
    {
      seq: 2,
      controller: {
        kind: 'approval.requested',
        decisionId: 'd1',
        tool: 'ask_user',
        label: QUESTION.text,
        risk: 'safe',
        question: QUESTION,
        choices: ['pick', 'feedback', 'no'],
      },
    },
  ];
  const answeredWith = (answer: unknown) =>
    replay([
      ...asked,
      { seq: 3, controller: { kind: 'approval.answered', decisionId: 'd1', answer } },
    ] as Frame[]).blocks.at(-1);

  it('carries the question and its options while it waits, with no answer yet', () => {
    const block = replay(asked as Frame[]).blocks.at(-1);
    expect(block).toMatchObject({ kind: 'approval', question: QUESTION, choices: ['pick', 'feedback', 'no'] });
    expect(block).not.toHaveProperty('answer');
    expect(block).not.toHaveProperty('picked');
  });

  it('leaves the question off a request that is not one', () => {
    const plain = { ...asked[1].controller, question: undefined, tool: 'edit_file', choices: ['yes', 'no'] };
    const block = replay([asked[0], { seq: 2, controller: plain }] as Frame[]).blocks.at(-1);
    expect(block).not.toHaveProperty('question');
  });

  it('names an answered pick and keeps which option it was', () => {
    expect(answeredWith({ pick: 2 })).toMatchObject({ question: QUESTION, answer: 'pick', picked: 2 });
  });

  it("names the user's own words as feedback, a skip as no and a timeout as expired, with nothing picked", () => {
    for (const [answer, name] of [
      [{ feedback: 'DuckDB' }, 'feedback'],
      ['no', 'no'],
    ] as const) {
      const block = answeredWith(answer);
      expect(block).toMatchObject({ question: QUESTION, answer: name });
      expect(block).not.toHaveProperty('picked');
    }
    const expired = replay([
      ...asked,
      { seq: 3, controller: { kind: 'approval.expired', decisionId: 'd1' } },
    ] as Frame[]);
    expect(expired.blocks.at(-1)).toMatchObject({ question: QUESTION, answer: 'expired' });
    expect(expired.blocks.at(-1)).not.toHaveProperty('picked');
  });

  it('settles the block without a pick when the answer is one it cannot read', () => {
    for (const answer of [{ pick: '2' }, { pick: 1.5 }, { pick: 0 }, { other: 1 }, null, 7]) {
      const block = answeredWith(answer);
      expect(block, JSON.stringify(answer)).toMatchObject({ answer: 'unknown' });
      expect(block, JSON.stringify(answer)).not.toHaveProperty('picked');
    }
  });
});

describe('a question that takes several options, on its approval block', () => {
  const QUESTION = { text: 'Which features?', options: ['Search', 'Dark mode', 'Export to CSV'], multiple: true };
  const choices = ['picks', 'feedback', 'no'];
  const asked = [
    { seq: 1, controller: { kind: 'turn.started', turnId: 't', input: 'go' } },
    {
      seq: 2,
      controller: {
        kind: 'approval.requested',
        decisionId: 'd1',
        tool: 'ask_user',
        label: QUESTION.text,
        risk: 'safe',
        question: QUESTION,
        choices,
      },
    },
  ];
  const answeredWith = (answer: unknown) =>
    replay([
      ...asked,
      { seq: 3, controller: { kind: 'approval.answered', decisionId: 'd1', answer } },
    ] as Frame[]).blocks.at(-1);

  it('says that several may be ticked while it waits', () => {
    const block = replay(asked as Frame[]).blocks.at(-1);
    expect(block).toMatchObject({ question: QUESTION, choices });
    for (const key of ['answer', 'picks', 'note']) expect(block).not.toHaveProperty(key);
  });

  it('names the answer picks and keeps the ticked numbers, with the words as its note', () => {
    expect(answeredWith({ picks: { options: [1, 3], words: 'bigger fonts' } })).toMatchObject({
      question: QUESTION,
      answer: 'picks',
      picks: [1, 3],
      note: 'bigger fonts',
    });
    for (const answer of [{ picks: { options: [3] } }, { picks: { options: [3], words: ' \n' } }]) {
      const block = answeredWith(answer);
      expect(block).toMatchObject({ answer: 'picks', picks: [3] });
      expect(block).not.toHaveProperty('note');
      expect(block).not.toHaveProperty('picked');
    }
  });

  it('settles the block with no ticks when the answer is one it cannot read', () => {
    const unread = [[], [1, 1], [0], [1.5], ['1'], '1', undefined].map((options) => ({ picks: { options } }));
    for (const answer of [...unread, { picks: null }, { picks: [1] }, { picks: 1 }]) {
      const block = answeredWith(answer);
      expect(block, JSON.stringify(answer)).toMatchObject({ answer: 'unknown' });
      expect(block, JSON.stringify(answer)).not.toHaveProperty('picks');
    }
  });
});

describe("an approval's answer on its block", () => {
  const asked = [
    { seq: 1, controller: { kind: 'turn.started', turnId: 't', input: 'go' } },
    {
      seq: 2,
      controller: {
        kind: 'approval.requested',
        decisionId: 'd1',
        tool: 'run_command',
        label: 'rm -rf build',
        risk: 'exec',
        command: 'rm -rf build',
        choices: ['yes', 'always', 'project', 'edit', 'feedback', 'no'],
      },
    },
  ];
  const answeredWith = (answer: unknown) =>
    replay([
      ...asked,
      { seq: 3, controller: { kind: 'approval.answered', decisionId: 'd1', answer } },
    ] as Frame[]).blocks.at(-1);

  it('is the name of the answer, whether it came as a plain word or as an object', () => {
    for (const plain of ['yes', 'always', 'project', 'no'])
      expect(answeredWith(plain)).toMatchObject({ answer: plain });
    expect(answeredWith({ feedback: 'keep the build folder' })).toMatchObject({ answer: 'feedback' });
    expect(answeredWith({ edit: { command: 'rm -rf dist' } })).toMatchObject({ answer: 'edit' });
  });
});

describe('a tool call that ended without starting (#480)', () => {
  const started = { controller: { kind: 'turn.started', turnId: 't1', input: 'fix it' } };
  const asked = (tool: string) => ({
    controller: {
      kind: 'approval.requested',
      decisionId: 'd1',
      tool,
      label: 'x',
      risk: 'exec',
      choices: ['yes', 'no'],
    },
  });
  const answered = (answer: unknown) => ({ controller: { kind: 'approval.answered', decisionId: 'd1', answer } });
  const ended = (name: string, result: Record<string, unknown>, id = 'c1') => ({
    event: { type: 'tool_end', id, name, label: '', result: { output: 'why', ...result }, ms: 0 },
  });
  const blocks = (...frames: object[]) =>
    replay([started, ...frames].map((f, i) => ({ seq: i + 1, ...f }) as Frame)).blocks.slice(1);
  const refused = (summary: string) => ({ isError: true, summary });

  it('has a failed row with the reason, where it came in the turn, as the terminal draws it', () => {
    const [text, row, after] = blocks(
      { event: { type: 'text', text: 'Looking.' } },
      ended('read_file', refused('bad arguments')),
      { event: { type: 'text', text: 'Again.' } },
    );
    expect(text).toMatchObject({ kind: 'assistant', text: 'Looking.', streaming: false });
    expect(row).toMatchObject({
      kind: 'tool',
      turnId: 't1',
      callId: 'c1',
      name: 'read_file',
      state: 'error',
      summary: 'bad arguments',
      ms: 0,
    });
    expect(after).toMatchObject({ kind: 'assistant', text: 'Again.' });
  });

  it('has none when the card the owner answered says it already', () => {
    for (const [tool, answer, summary] of [
      ['run_command', 'no', 'declined'],
      ['run_command', { feedback: 'not that one' }, 'declined'],
      ['exit_plan', 'no', 'plan rejected'],
      ['exit_plan', { feedback: 'test it too' }, 'changes requested'],
      ['ask_user', 'no', 'interrupted'],
    ] as const)
      expect(blocks(asked(tool), answered(answer), ended(tool, refused(summary))).map((b) => b.kind)).toEqual([
        'approval',
      ]);
    const expired = { controller: { kind: 'approval.expired', decisionId: 'd1' } };
    expect(blocks(asked('run_command'), expired, ended('run_command', refused('declined')))).toHaveLength(1);
  });

  it('has one for a call refused after another of the same tool was declined, and for one no card speaks for', () => {
    const again = blocks(
      asked('run_command'),
      answered({ feedback: 'not that one' }),
      ended('run_command', refused('declined')),
      ended('run_command', refused('blocked by hook'), 'c2'),
    );
    expect(again.map((b) => b.kind)).toEqual(['approval', 'tool']);
    // Declined with no card (another client's rule), and stopped after the owner had allowed it.
    expect(blocks(ended('run_command', refused('declined')))).toMatchObject([{ kind: 'tool', summary: 'declined' }]);
    const allowed = blocks(asked('run_command'), answered('yes'), ended('run_command', refused('interrupted')));
    expect(allowed.map((b) => b.kind)).toEqual(['approval', 'tool']);
  });

  it('has one for a call stopped after another of the same tool was sent back, which its card says nothing of', () => {
    const rows = blocks(
      asked('run_command'),
      answered({ feedback: 'not that one' }),
      ended('run_command', refused('declined')),
      ended('run_command', refused('interrupted'), 'c2'),
    );
    expect(rows).toMatchObject([{ kind: 'approval' }, { kind: 'tool', callId: 'c2', summary: 'interrupted' }]);
    const expired = { controller: { kind: 'approval.expired', decisionId: 'd1' } };
    expect(blocks(asked('run_command'), expired, ended('run_command', refused('interrupted')))).toHaveLength(1);
  });

  it('has none for a call that ran and failed, whose start this page never saw', () => {
    for (const summary of ['exit 1 · 3 lines', 'no match', 'earlier', undefined])
      expect(blocks(ended('run_command', { isError: true, summary }))).toEqual([]);
  });

  it('has none when the call did not fail (an answered question, an approved plan) or is hidden', () => {
    expect(blocks(asked('ask_user'), answered({ pick: 1 }), ended('ask_user', { summary: 'SQLite' }))).toHaveLength(1);
    expect(blocks(ended('exit_plan', { summary: 'approved' }))).toEqual([]);
    expect(blocks(ended('exit_plan', { hidden: true, isError: true }))).toEqual([]);
  });
});

describe('how a tool call ended', () => {
  const tool = { id: 'c1', name: 'edit_file', label: 'a.ts' };
  const ended = (result: Record<string, unknown>) =>
    replay([
      { seq: 1, controller: { kind: 'turn.started', turnId: 't1', input: 'fix it' } },
      { seq: 2, event: { type: 'tool_start', ...tool } },
      { seq: 3, event: { type: 'tool_end', ...tool, result: { output: 'edited', ...result }, ms: 5 } },
    ] as Frame[]).blocks.at(-1);

  it('is a warning when the call did its job but a check after it failed', () => {
    expect(ended({ summary: 'done · 1 error', warning: true })).toMatchObject({
      kind: 'tool',
      state: 'warning',
      summary: 'done · 1 error',
    });
  });

  it('is an error when the call failed, and done when it did its job cleanly', () => {
    expect(ended({ summary: 'no match', isError: true })).toMatchObject({ state: 'error' });
    expect(ended({ summary: 'done' })).toMatchObject({ state: 'done' });
  });
});

describe('a notice', () => {
  const started: Frame = { seq: 1, controller: { kind: 'turn.started', turnId: 't1', input: 'go' } };

  it('keeps an info tone, so a client can tell a routine step from a problem', () => {
    const state = replay([
      started,
      { seq: 2, event: { type: 'notice', text: 'Finish check: asked the model to check its work', tone: 'info' } },
    ]);
    expect(state.blocks.at(-1)).toMatchObject({ kind: 'notice', tone: 'info' });
  });

  it('keeps an accent tone, for news about the conversation that is not a problem', () => {
    const state = replay([started, { seq: 2, event: { type: 'notice', text: 'Reopened.', tone: 'accent' } }]);
    expect(state.blocks.at(-1)).toMatchObject({ kind: 'notice', tone: 'accent' });
  });

  it("keeps a notice's topic and chip, and drops ones it does not know", () => {
    const chip = {
      type: 'notice',
      text: 'Switching thinking…',
      tone: 'info',
      topic: 'thinking',
      chip: 'Thinking changed',
    };
    const state = replay([started, { seq: 2, event: chip as AgentEvent }]);
    expect(state.blocks.at(-1)).toMatchObject({ kind: 'notice', topic: 'thinking', chip: 'Thinking changed' });
    const odd = { type: 'notice', text: 'Odd.', topic: 'weather', chip: '' };
    const plain = replay([started, { seq: 2, event: odd as unknown as AgentEvent }]).blocks.at(-1);
    expect(plain).not.toHaveProperty('topic');
    expect(plain).not.toHaveProperty('chip');
  });

  it('drops all a failed request produced, also a thought that ended when a call or the words began', () => {
    const request = { type: 'request', promptTokens: 9, newTokens: 9 };
    const cutOff = { type: 'notice', text: 'The reply was cut off — trying again', discard: true };
    const then = [
      { type: 'tool_draft', name: 'write_file' },
      { type: 'text', text: 'Writing it' },
    ];
    for (const next of then) {
      const events = [
        request,
        { type: 'thinking', text: 'Kept' },
        { type: 'assistant', message: { role: 'assistant', content: 'Step one.' }, stats: {} },
        request,
        { type: 'thinking', text: 'Abandoned' },
        next,
        cutOff,
        request,
        { type: 'thinking', text: 'Again' },
      ];
      const state = replay([
        { seq: 1, controller: { kind: 'turn.started', turnId: 't1', input: 'go' } },
        ...events.map((event, i) => ({ seq: i + 2, event })),
      ] as unknown as Frame[]);
      expect(summarise(state)).toEqual([
        ['user', 'go'],
        ['thinking', 'Kept'],
        ['assistant', 'Step one.'],
        ['notice', 'The reply was cut off — trying again'],
        ['thinking', 'Again'],
      ]);
    }
  });

  it.each(['ok', 'error'] as const)('keeps the tone %s of a command, good news or a failure', (tone) => {
    const state = replay([started, { seq: 2, event: { type: 'notice', text: 'Said.', tone } }]);
    expect(state.blocks.at(-1)).toMatchObject({ kind: 'notice', tone });
  });

  it('keeps the tone of a notice that discards the text streamed before it', () => {
    const state = replay([
      started,
      { seq: 2, event: { type: 'text', text: 'Half an ans' } },
      { seq: 3, event: { type: 'notice', text: 'Trying again', discard: true, tone: 'info' } },
    ]);
    expect(state.blocks.at(-1)).toMatchObject({ kind: 'notice', text: 'Trying again', tone: 'info' });
  });

  it('has no tone when the event gave none: it is a warning, as it always was', () => {
    const state = replay([started, { seq: 2, event: { type: 'notice', text: 'Context nearly full' } }]);
    expect(state.blocks.at(-1)).not.toHaveProperty('tone');
    const discarded = replay([started, { seq: 2, event: { type: 'notice', text: 'Retrying', discard: true } }]);
    expect(discarded.blocks.at(-1)).not.toHaveProperty('tone');
  });

  it('stays a warning when a frame names a tone there is not', () => {
    const odd = { seq: 2, event: { type: 'notice', text: 'Odd', tone: 'loud' } } as unknown as Frame;
    expect(replay([started, odd]).blocks.at(-1)).not.toHaveProperty('tone');
  });
});
