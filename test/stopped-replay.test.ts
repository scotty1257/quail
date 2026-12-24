import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import { RERUN_DECLINED } from '../src/agent/rerun';
import type { AgentEvent, ApprovalAnswer, Session } from '../src/agent/session';
import { INTERRUPTED_BY_USER } from '../src/agent/toolcall';
import { type Config, DEFAULTS } from '../src/config';
import type { Block, Frame } from '../src/interaction/blocks';
import { replay } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import type { ToolResult } from '../src/tools/registry';
import { replayItems } from '../src/ui/transcript';
import { callPhase, wasStopped } from '../web/src/activity';
import { FakeOllama, held, type Reply } from './fake-ollama';
import { realTempDir, stubHome } from './helpers';

/**
 * A call that the owner stopped, turned down or never answered, live and in the reopened conversation (#465). Each is
 * made by a real session, and its row must read the same both times, in the terminal and on the page.
 */
const fake = new FakeOllama();
let project: string;

beforeAll(async () => {
  const data = realTempDir('stopped-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  vi.stubEnv('SHELL', '/bin/sh');
  await fake.start();
});
afterAll(() => {
  fake.close();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  fake.reset();
  stubHome(realTempDir('stopped-home'));
  project = realTempDir('stopped-project');
  writeFileSync(join(project, 'a.txt'), 'a\n');
});

const call = (name: string, args: Record<string, unknown>) => ({ function: { name, arguments: args } });
const READ = call('read_file', { path: 'a.txt' });
const WRITE = call('write_file', { path: 'b.txt', content: 'b' });
const ASK = call('ask_user', { question: 'Which one?', options: ['This', 'That'] });

interface Stop {
  /** What the owner answers when asked; 'stop' presses Stop while the box is open. */
  answer?: ApprovalAnswer | 'stop';
  /** Presses Stop a moment after a call of this tool starts running. */
  whileRunning?: string;
}

/** One turn on these replies: the events it sent, and the session after it. */
async function turn(script: Reply[], stop: Stop): Promise<{ events: AgentEvent[]; s: Session }> {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    autoApprove: !!stop.whileRunning,
    escalateAfter: 0,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small', agent: 'small' },
  };
  const s = await createSession({ config, mode: 'code', cwd: project, model: 'small' });
  fake.script = [...script, { content: 'done' }];
  const ac = new AbortController();
  const approve = async (): Promise<ApprovalAnswer> => {
    if (stop.answer !== 'stop') return stop.answer ?? 'no';
    ac.abort();
    return 'no';
  };
  const events: AgentEvent[] = [];
  try {
    for await (const ev of s.run('go', { signal: ac.signal, approve })) {
      events.push(ev);
      if (ev.type === 'tool_start' && ev.name === stop.whileRunning) setTimeout(() => ac.abort(), 300);
    }
  } catch (e) {
    if (!ac.signal.aborted) throw e;
  }
  return { events, s };
}

/** A row's tool, whether it failed, and what it says came of the call, less what only the output told. */
const reads = (name: string, r: Pick<ToolResult, 'isError' | 'summary'>) =>
  `${name} ${r.isError ? 'failed' : 'done'}: ${r.isError ? r.summary?.split(' · ')[0] : ''}`;

/** The rows the terminal has for these calls: live it draws each one that ends. */
const terminalLive = (events: AgentEvent[]) =>
  events.flatMap((ev) => (ev.type === 'tool_end' ? [reads(ev.name, ev.result)] : []));
const terminalReopened = (s: Pick<Session, 'conversation' | 'tools'>) =>
  replayItems(s, 80).flatMap((i) => (i.kind === 'tool' ? [reads(i.name, i.result)] : []));

/** The page's rows once the turn is over: the same, with the verb each leads with and whether it says "stopped". */
function pageRows(events: AgentEvent[]): string[] {
  const lines = [
    { controller: { kind: 'turn.started', turnId: 't1', input: 'go' } },
    ...events.map((event) => ({ event })),
    { controller: { kind: 'turn.ended', turnId: 't1', outcome: 'interrupted' } },
  ];
  type Row = Extract<Block, { kind: 'tool' }>;
  return replay(lines.map((line, i) => ({ seq: i + 1, ...line }) as Frame))
    .blocks.filter((b): b is Row => b.kind === 'tool')
    .map((b) => {
      const state = b.state === 'running' ? 'still running' : reads(b.name, { ...b, isError: b.state === 'error' });
      return `${state} (${callPhase(b)}${wasStopped(b) ? ', stopped' : ''})`;
    });
}
const eventsOf = (messages: readonly Message[], s: Session) =>
  replayFrames(messages, s.tools).flatMap((f) => ('event' in f.body ? [f.body.event] : []));

describe('a call that did not finish reads the same once its conversation is reopened', () => {
  const quiet = 'echo one; while true; do true; done';
  const loud = 'while true; do echo hello; done';
  const command = (line: string) => call('run_command', { command: line, timeout_sec: 5 });

  it.each<[string, Reply['tool_calls'], Stop, string[]]>([
    ['the owner said no, with a call after it', [WRITE, READ], { answer: 'no' }, ['write_file failed: declined']],
    [
      'the owner said no with words, and the turn went on',
      [WRITE, READ],
      { answer: { feedback: 'Not that.' } },
      ['write_file failed: declined', 'read_file done: '],
    ],
    ['Stop came while the approval waited', [WRITE, READ], { answer: 'stop' }, ['write_file failed: declined']],
    ['Stop came while a question waited', [ASK, READ], { answer: 'stop' }, ['ask_user failed: interrupted']],
    ['nobody answered the question', [ASK, READ], { answer: 'no' }, ['ask_user done: ', 'read_file done: ']],
    [
      'Stop cut off a command',
      [command(quiet), READ],
      { whileRunning: 'run_command' },
      ['run_command failed: interrupted'],
    ],
    [
      'Stop cut off a command with a long output',
      [command(loud), READ, READ],
      { whileRunning: 'run_command' },
      ['run_command failed: interrupted'],
    ],
  ])('when %s', async (_when, tool_calls, stop, rows) => {
    const { events, s } = await turn([{ tool_calls }], stop);
    expect(terminalLive(events)).toEqual(rows);
    expect(terminalReopened(s)).toEqual(rows);
    // Live, the page's card says what the owner answered; a reopened conversation has no card, so it has the row.
    const reopened = pageRows(eventsOf(s.conversation.view.messages, s)).filter((r) => !r.startsWith('ask_user done'));
    expect(reopened).toEqual(pageRows(events));
  });

  it('when Stop cut off a subagent, whose request ends the turn by throwing', async () => {
    const { until, release } = held();
    const { events, s } = await turn(
      [{ tool_calls: [READ, call('task', { agent: 'explore', task: 'Look.' }), READ] }, { content: 'x', until }],
      { whileRunning: 'task' },
    );
    release();
    const rows = ['read_file done: ', 'task failed: interrupted'];
    expect(terminalLive(events)).toEqual(rows);
    expect(terminalReopened(s)).toEqual(rows);
    const page = ['read_file done:  (done)', 'task failed: interrupted (unrun, stopped)'];
    expect(pageRows(events)).toEqual(page);
    expect(pageRows(eventsOf(s.conversation.view.messages, s))).toEqual(page);
  });

  it('when quail quit in the middle of a step: the call it was at, and none it never came to', async () => {
    const { s } = await turn([], {});
    const saved: Message[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [READ, command('echo one'), WRITE] },
      { role: 'tool', content: '1 | a', tool_name: 'read_file' },
    ];
    const conversation = Conversation.load({ messages: saved });
    const rows = ['read_file done: ', 'run_command failed: interrupted'];
    expect(terminalReopened({ conversation, tools: s.tools })).toEqual(rows);
    expect(terminalLive(eventsOf(conversation.view.messages, s))).toEqual(rows);
  });

  it("when a call's own answer is quail's words for one that was interrupted: those after it ran", async () => {
    const { s } = await turn([], {});
    const step = [READ, command('echo one'), WRITE];
    const messages = (...results: string[]): Message[] => [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: step },
      ...results.map((content, k) => ({ role: 'tool', content, tool_name: step[k].function.name })),
    ];
    const rows = (...results: string[]) =>
      terminalReopened({ conversation: Conversation.load({ messages: messages(...results) }), tools: s.tools });
    expect(rows(INTERRUPTED_BY_USER, 'one\n[exit 0]', 'Wrote b.txt')).toEqual([
      'read_file failed: interrupted',
      'run_command done: ',
      'write_file done: ',
    ]);
    expect(rows(INTERRUPTED_BY_USER, 'one\n[exit 0]')).toHaveLength(3);
    expect(rows(INTERRUPTED_BY_USER)).toHaveLength(1);
  });

  it('when the owner said no to a rerun outside the sandbox, or to a plan: nothing after it started', async () => {
    const { s } = await turn([], {});
    const after = (first: ReturnType<typeof call>, content: string): Message[] => [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [first, READ] },
      { role: 'tool', content, tool_name: first.function.name },
    ];
    const rows = (first: ReturnType<typeof call>, content: string) =>
      terminalReopened({ conversation: Conversation.load({ messages: after(first, content) }), tools: s.tools });
    const blocked = `Operation not permitted\n[exit 1]${RERUN_DECLINED}`;
    expect(rows(command('echo one'), blocked)).toEqual(['run_command done: ']);
    expect(rows(command('echo one'), `${blocked} The user said: Read it.`)).toHaveLength(2);
    const plan = call('exit_plan', { plan: '1. Do it' });
    expect(rows(plan, 'The user rejected the plan. Wait for their instructions.')).toHaveLength(1);
    // A call that ended by itself: the one after it had its turn, and was stopped.
    expect(rows(command('echo one'), 'one\n[exit 0]')).toEqual(['run_command done: ', 'read_file failed: interrupted']);
  });

  it('leaves a command that ran to its end as it was, though it printed the words', async () => {
    const { s } = await turn([{ tool_calls: [command("echo '[interrupted]'"), READ] }], { answer: 'yes' });
    expect(terminalReopened(s)).toEqual(['run_command done: ', 'read_file done: ']);
  });
});
