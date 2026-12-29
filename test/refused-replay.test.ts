import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withDigests } from '../src/agent/compaction';
import { Conversation } from '../src/agent/conversation';
import { canonicalMessage, type StoredMessage } from '../src/agent/request';
import type { AgentEvent, ApprovalAnswer, Session } from '../src/agent/session';
import { isCompacted } from '../src/agent/storedcall';
import { CUT_COMMAND, declinedResult, INTERRUPTED_BEFORE_RUN, unusableEditResult } from '../src/agent/toolcall';
import { needsAnswer, notOffered, unattendedRefusal } from '../src/agent/unattended';
import { type Config, DEFAULTS } from '../src/config';
import { readQuestion } from '../src/interaction/question';
import { replayFrames } from '../src/interaction/replay';
import { readFileTool } from '../src/tools/fs';
import { todosTool } from '../src/tools/personal';
import { parseArgs, type ToolDef, type ToolResult, unreadableArguments } from '../src/tools/registry';
import { fetchUrlTool } from '../src/tools/web';
import { replayItems } from '../src/ui/transcript';
import { FakeOllama, type Reply } from './fake-ollama';
import { realTempDir, stubHome } from './helpers';
import { isRunInSandbox } from './own-sandbox';

/**
 * A call quail refused, live and in the reopened conversation (#465). Each refusal is made by a real session, so the
 * words a reopened row is recognised by can't drift from the words the session saves.
 */
const fake = new FakeOllama();

beforeAll(async () => {
  const data = realTempDir('refused-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  vi.stubEnv('SHELL', '/bin/sh');
  await fake.start();
});
afterAll(() => {
  fake.close();
  vi.unstubAllEnvs();
});

let project: string;
beforeEach(() => {
  fake.reset();
  const home = realTempDir('refused-home');
  project = join(home, 'proj');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'a.txt'), `${'a line long enough for the same-output guard to count it\n'.repeat(3)}`);
  stubHome(home);
});

async function session(over: Partial<Config> = {}, mode: Session['mode'] = 'code'): Promise<Session> {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    autoApprove: true,
    escalateAfter: 0,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small', agent: 'small' },
    ...over,
  };
  return createSession({ config, mode, cwd: project, model: 'small' });
}

const call = (name: string, args: Record<string, unknown>): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

/** How each call of one turn ended live. */
async function turn(s: Session, script: Reply[], answer: ApprovalAnswer = 'yes'): Promise<ToolResult[]> {
  fake.script = [...script, { content: 'done' }];
  const events: AgentEvent[] = [];
  for await (const ev of s.run('go', { signal: new AbortController().signal, approve: async () => answer }))
    events.push(ev);
  return events.flatMap((ev) => (ev.type === 'tool_end' ? [ev.result] : []));
}

/** How each call ends when the conversation is reopened, in quail web and the desktop app. */
const reopened = (messages: readonly Message[], tools: ToolDef[]): ToolResult[] =>
  replayFrames(messages, tools).flatMap((f) =>
    'event' in f.body && f.body.event.type === 'tool_end' ? [f.body.event.result] : [],
  );

/** The same in the terminal. */
const reopenedInTerminal = (s: Pick<Session, 'conversation' | 'tools'>): ToolResult[] =>
  replayItems(s, 80).flatMap((i) => (i.kind === 'tool' ? [i.result] : []));

/** What the model is told when it leaves out what `tool` needs. */
function parseError(tool: ToolDef): string {
  const parsed = parseArgs(tool, { offset: 3 });
  return parsed.ok ? '' : parsed.error;
}

/** What the model is told about a question quail can't ask. */
function questionError(args: Record<string, unknown>): string {
  const read = readQuestion(args);
  return 'error' in read ? read.error : '';
}

const PLAN = '1. Change a.txt\n2. Check it';

describe('a reopened call that quail refused', () => {
  it.each<[string, Reply, { over?: Partial<Config>; set?: (s: Session) => void; answer?: ApprovalAnswer }, string]>([
    ['its arguments are wrong', call('read_file', { offset: 3 }), {}, 'bad arguments'],
    [
      'its command can be read in two ways',
      { content: String.raw`<tool_call>{"name":"run_command","arguments":{"command":"echo it\'s"}}</tool_call>` },
      {},
      'bad arguments',
    ],
    ['the tool does not exist', call('launch_rocket', {}), {}, 'unknown tool'],
    [
      'a question has too few options',
      call('ask_user', { question: 'Which one?', options: ['This'] }),
      {},
      'bad arguments',
    ],
    [
      'this agent has no such tool',
      call('grep', { pattern: 'a' }),
      { set: (s) => (s.allowedTools = new Set(['read_file'])) },
      'not available here',
    ],
    [
      'plan mode is on',
      call('write_file', { path: 'b.txt', content: 'b' }),
      { set: (s) => (s.planMode = true) },
      'plan mode: read-only',
    ],
    [
      'a rule denies it',
      call('run_command', { command: 'ls' }),
      { over: { permissions: { ...DEFAULTS.permissions, deny: ['run_command(ls*)'] } } },
      'blocked by permissions',
    ],
    [
      'a hook blocks it',
      call('read_file', { path: 'a.txt' }),
      { over: { hooks: [{ event: 'PreToolUse', command: 'echo "not that file" >&2; exit 2' }] } },
      'blocked by hook',
    ],
    [
      'the text of its command stops in the middle',
      { content: '<function=run_command>\n<parameter=command>\necho "a\n</parameter>\n</function>' },
      {},
      'command cut short',
    ],
    [
      'the owner changed it to a call that can’t run',
      call('run_command', { command: 'echo b > b.txt' }),
      { over: { autoApprove: false }, answer: { edit: { command: 5 } } },
      "can't run as you changed it",
    ],
    [
      'the plan was rejected',
      call('exit_plan', { plan: PLAN }),
      { set: (s) => (s.planMode = true), answer: 'no' },
      'plan rejected',
    ],
    [
      'the plan was sent back',
      call('exit_plan', { plan: PLAN }),
      { set: (s) => (s.planMode = true), answer: { feedback: 'Test it too' } },
      'changes requested',
    ],
  ])('ends failed with its reason, as it ended live, when %s', async (_why, reply, o, summary) => {
    const s = await session(o.over);
    o.set?.(s);
    const [live] = await turn(s, [reply], o.answer);
    expect(live).toMatchObject({ isError: true, summary });

    const [again] = reopened(s.conversation.view.messages, s.tools);
    expect(again).toMatchObject({ isError: true, summary });
    // What the model was told, which says why; live, the row of an unknown tool says no more than its summary.
    const saved = s.conversation.view.messages.find((m) => m.role === 'tool');
    expect(again.output).toBe(saved?.content);
    expect(reopenedInTerminal(s)[0]).toEqual(again);
  });

  it('ends failed when web search was turned off after the model was given it', async () => {
    const s = await session({ grounding: 'auto', web: { ...DEFAULTS.web, provider: 'duckduckgo' } }, 'chat');
    await turn(s, []);
    s.grounding = 'off';
    const [live] = await turn(s, [call('web_search', { query: 'quail' })]);
    expect(live).toMatchObject({ isError: true, summary: 'web search is off' });
    expect(reopened(s.conversation.view.messages, s.tools)).toEqual([live]);
    expect(reopenedInTerminal(s)).toEqual([live]);
  });

  it('ends failed when quail stopped it as a repeat, which live was a notice and no row', async () => {
    const s = await session();
    const again = call('read_file', { path: 'a.txt' });
    await turn(s, Array(8).fill(again));
    const summaries = reopened(s.conversation.view.messages, s.tools).map((r) => [r.isError, r.summary]);
    expect(summaries[0]).toEqual([undefined, 'earlier']);
    expect(summaries.at(-1)).toEqual([true, 'repeated call']);
  });

  it.skipIf(isRunInSandbox)('ends failed when quail stopped it for the same output again', async () => {
    const s = await session();
    const reads = ['cat a.txt', 'cat ./a.txt', 'cat < a.txt', 'cat a.txt | cat'];
    await turn(
      s,
      reads.map((command) => call('run_command', { command })),
    );
    const last = reopened(s.conversation.view.messages, s.tools).at(-1);
    expect(last).toMatchObject({ isError: true, summary: 'same output again' });
  });

  it('ends failed when the reply was cut off in it, also once compaction took the words', async () => {
    const s = await session();
    const cut: Reply = { ...call('write_file', { path: 'big.txt', content: 'x' }), doneReason: 'length' };
    const [live] = await turn(s, [cut]);
    expect(live).toMatchObject({ isError: true, summary: 'cut off at the token limit' });
    const { messages } = s.conversation.view;
    expect(reopened(messages, s.tools)[0]).toEqual(live);
    const at = messages.findIndex((m) => m.role === 'tool');
    const compacted = withDigests(messages, [at], new Map([[at, 'Cut off.']]), 'to save space', (t) =>
      t.startsWith('[earlier') ? 0 : 1,
    ).messages;
    expect(reopened(compacted, s.tools)[0]).toEqual({ output: '', isError: true, summary: 'earlier' });
  });

  it('ends an edit compaction took the words of as it ended live (#480)', async () => {
    const s = await session();
    const live = await turn(s, [
      call('edit_file', { path: 'a.txt', old_string: 'the same-output', new_string: 'any', replace_all: true }),
      call('edit_file', { path: 'a.txt', old_string: 'not in it', new_string: 'x' }),
      call('write_file', { content: 'no path' }),
      call('write_file', { path: 'b.txt', content: 'b' }),
    ]);
    const failed = [undefined, true, true, undefined];
    expect(live.map((r) => r.isError)).toEqual(failed);

    const { messages } = s.conversation.view;
    const results = messages.flatMap((m, i) => (m.role === 'tool' ? [i] : []));
    const compacted = withDigests(messages, results, new Map([[results[0], 'Edited it.']]), 'to save space', (t) =>
      t.startsWith('[earlier') ? 0 : 1,
    ).messages;
    expect(compacted.filter((m) => m.role === 'tool').every((m) => isCompacted(m.content))).toBe(true);
    const ends = failed.map((isError) => ({ output: '', ...(isError ? { isError } : {}), summary: 'earlier' }));
    expect(reopened(compacted, s.tools)).toEqual(ends);
    expect(reopenedInTerminal({ conversation: Conversation.load({ messages: compacted }), tools: s.tools })).toEqual(
      ends,
    );
    // One saved before quail kept that: more edits succeed than fail, so it counts as done.
    const older = compacted.map(({ role, content, tool_calls, tool_name }) => ({
      role,
      content,
      tool_calls,
      tool_name,
    }));
    expect(reopened(older as Message[], s.tools).map((r) => r.isError)).toEqual(Array(4).fill(undefined));
    // A repeat quail stopped is refused too, though live it was only a notice.
    const repeated = await session();
    await turn(repeated, Array(8).fill(call('write_file', { path: 'b.txt', content: 'b' })));
    const last = repeated.conversation.view.messages.findLast((m) => m.role === 'tool') as StoredMessage;
    expect([last.content.split('.')[0], last.failed]).toEqual(['You already made this exact call several times', true]);
    // Kept for the transcript only: the model's side of the conversation is the same bytes.
    expect(messages.map((m) => canonicalMessage(m)).some((m) => 'failed' in m)).toBe(false);
  });

  const saved = (content: string, name = 'read_file'): Message[] => [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: {} } }] },
    { role: 'tool', content, tool_name: name },
  ];

  it('knows arguments quail could not read, and a refusal under the name another harness gives the tool', () => {
    for (const raw of ['{"path": "a.txt"', '["a.txt"]', '{"path": "a\nb"']) {
      const why = unreadableArguments(readFileTool as unknown as ToolDef, raw);
      const end = { output: why, isError: true, summary: 'bad arguments' };
      expect(reopened(saved(why), [])).toEqual([end]);
      expect(reopened(saved(`(ran as read_file)\n${why}`, 'Read'), [])).toEqual([end]);
    }
  });

  it('leaves a call that ran as it was, though its output holds the words further down', () => {
    const printed = 'exit 1\nInvalid arguments for read_file — nothing was run.\n';
    expect(reopened(saved(printed, 'run_command'), [])).toEqual([{ output: '', summary: 'earlier' }]);
  });

  /** One of each refusal as quail words it, with the tool that got it (the tests above make them in a session). */
  const unattended = (tool: unknown, args: Record<string, unknown>, label: string) =>
    unattendedRefusal(tool as ToolDef, args, { risk: 'safe', label, openable: undefined }) ?? '';
  const REFUSED: [tool: string, said: string][] = [
    ['read_file', parseError(readFileTool as unknown as ToolDef)],
    ['read_file', unreadableArguments(readFileTool as unknown as ToolDef, '{"path": "a.txt"')],
    ['ask_user', questionError({ question: 'Which?', options: ['This'] })],
    ['launch', 'Unknown tool "launch". Available: read_file, grep.'],
    ['grep', "grep isn't available to this agent. Use: read_file, list_dir."],
    [
      'run_command',
      'Plan mode is read-only: run_command ls\nls was not run. Investigate with read-only tools, then call exit_plan with your plan.',
    ],
    [
      'run_command',
      "Blocked: run_command ls is not allowed by the deny rule run_command(ls*). Don't retry it; find another way or ask the user.",
    ],
    ['run_command', 'A hook blocked this run_command call: not that\none'],
    ['exit_plan', 'The user rejected the plan. Wait for their instructions.'],
    [
      'exit_plan',
      'The user wants changes to the plan: Test it.\nTwice.\nKeep investigating if needed, then call exit_plan again with the revised plan.',
    ],
    ['run_command', declinedResult('run_command', 'not\nthat one')],
    ['run_command', CUT_COMMAND],
    [
      'run_command',
      unusableEditResult('run_command', { command: 'a\nb', x: 1 }, 'run_command has no argument named x'),
    ],
    [
      'run_command',
      unusableEditResult('run_command', { command: 'rm a' }, 'a PreToolUse hook blocked it: no\nrm', true),
    ],
    ['run_command', INTERRUPTED_BEFORE_RUN],
    ['todos', unattended(todosTool, { action: 'add' }, 'add "a\nb"')],
    ['fetch_url', unattended(fetchUrlTool, { url: 'https://a.example' }, 'https://a.example\nb')],
    ['bash', notOffered('bash')?.history ?? ''],
    ['ask_user', notOffered('ask_user')?.history ?? ''],
    ['read_file', needsAnswer('read_file', 'a\nb', { ask: true, reason: 'it can hold\nsecrets' })],
  ];

  it('knows each refusal, and none in a command that printed the same words', () => {
    for (const [tool, said] of REFUSED) {
      expect(reopened(saved(said, tool), [])[0], said).toMatchObject({ isError: true });
      // It ends as the command did, never with the refusal's reason.
      for (const [ending, end] of [
        ['[exit 0]', { summary: 'earlier' }],
        ['and more\n[exit 1]', { isError: true, summary: 'exit 1 · earlier' }],
        ['[timed out after 5s]', { isError: true, summary: 'timed out after 5s · earlier' }],
      ] as const)
        expect(reopened(saved(`${said}\n${ending}`, 'run_command'), []), said).toEqual([{ output: '', ...end }]);
      // `cat` of a saved conversation prints the reminder behind the refusal; quail's own comes after it.
      const reminder = '\n\n<reminder>\nPLAN MODE\n</reminder>';
      for (const after of ['', reminder])
        expect(reopened(saved(`${said}${reminder}\nand more\n[exit 0]${after}`, 'run_command'), []), said).toEqual([
          { output: '', summary: 'earlier' },
        ]);
    }
  });

  it('knows none that names another tool than the one that ran (a log an MCP tool read)', () => {
    const named = REFUSED.filter(([tool, said]) => said.includes(tool));
    expect(named.length).toBeGreaterThan(6);
    for (const [tool, said] of named)
      if (tool !== 'launch')
        expect(reopened(saved(said, 'logs_show'), []), said).toEqual([{ output: '', summary: 'earlier' }]);
  });

  it('knows a refusal of a tool the model spelled another way', () => {
    const why = "srv_look isn't available to this agent. Use: read_file.";
    for (const name of ['srv_look', 'SRV_Look', 'srv.look', 'functions.srv_look'])
      expect(reopened(saved(why, name), []), name).toEqual([
        { output: why, isError: true, summary: 'not available here' },
      ]);
  });

  it('knows a refusal and an answer with a reminder written after them, and shows neither with it', async () => {
    const s = await session();
    s.planMode = true;
    const refused = (n: number) => call('write_file', { path: `b${n}.txt`, content: 'b' });
    const question = call('ask_user', { question: 'Which one?', options: ['This', 'That'] });
    const live = await turn(s, [refused(1), refused(2), refused(3), refused(4), question, question, refused(5)], {
      feedback: 'The other one',
    });
    const { messages } = s.conversation.view;
    expect(messages.filter((m) => m.role === 'tool' && m.content.includes('<reminder>'))).not.toEqual([]);
    const again = reopened(messages, s.tools);
    expect(again.map((r) => r.summary)).toEqual(live.map((r) => r.summary));
    for (const r of again) expect(r.output).not.toContain('<reminder>');
    // The same behind an answer, wherever the reminder came.
    const answered = messages.findIndex((m) => m.role === 'tool' && m.content.startsWith('The user answered'));
    const reminded = messages.with(answered, {
      ...messages[answered],
      content: `${messages[answered].content}\n\n<reminder>\nPLAN MODE\n</reminder>`,
    });
    expect(reopened(reminded, s.tools)).toEqual(again);
  });
});
