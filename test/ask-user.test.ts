import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest, Session } from '../src/agent/session';
import { type Config, DEFAULTS, type Mode } from '../src/config';
import { NO_ANSWER } from '../src/interaction/question';
import { toolsFor } from '../src/modes';
import { agentsDir } from '../src/paths';
import { ASK_USER, askUserTool } from '../src/tools/ask';
import { parseArgs, toOllamaTool, traitsOf } from '../src/tools/registry';
import { FakeOllama } from './fake-ollama';

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(() => fake.close());

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

// idle() first: a request an interrupted turn left on its way must not take the next test's first scripted reply.
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-ask-config-'));
  const data = temp('quail-ask-data-');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
});

function testConfig(): Config {
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    // heavy too: the default is the real model on this Mac, and a question asked a third time turned to it for advice.
    models: {
      ...DEFAULTS.models,
      code: 'small',
      chat: 'small',
      work: 'small',
      fast: 'small',
      agent: 'small',
      heavy: 'small',
    },
  };
}

async function session(mode: Mode = 'code'): Promise<Session> {
  const { createSession } = await import('../src/modes');
  return createSession({ config: testConfig(), mode, cwd: temp('quail-ask-proj-'), model: 'small' });
}

const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

const BACKEND = {
  question: 'Which backend should the app use?',
  options: ['1. SQLite: one file, no server to run', '2. Postgres: needs a server', '3. Flat JSON files', 'Other'],
};
const CLEANED = {
  text: 'Which backend should the app use?',
  options: ['SQLite: one file, no server to run', 'Postgres: needs a server', 'Flat JSON files'],
};

/** Runs one turn, answering every approval with `answer` and recording the requests in `asked`. */
async function run(s: Session, answer: ApprovalAnswer, signal = new AbortController().signal) {
  const asked: ApprovalRequest[] = [];
  const events: AgentEvent[] = [];
  const approve = async (r: ApprovalRequest) => {
    asked.push(r);
    return answer;
  };
  for await (const e of s.run('build the app', { signal, approve })) events.push(e);
  return { asked, events };
}

const toolMessages = (s: Session) =>
  s.conversation.view.messages.filter((m) => m.role === 'tool').map((m) => m.content);
const askEnd = (events: AgentEvent[]) => events.find((e) => e.type === 'tool_end' && e.name === ASK_USER);

describe('ask_user in a turn', () => {
  it('puts the cleaned question to the user and tells the model which option they chose', async () => {
    const s = await session();
    fake.script = [call('ask_user', BACKEND), { content: 'Using SQLite.' }];
    const { asked, events } = await run(s, { pick: 1 });
    expect(asked).toHaveLength(1);
    expect(asked[0].question).toEqual(CLEANED);
    expect(asked[0].risk).toBe('safe');
    expect(asked[0].tool.name).toBe('ask_user');
    expect(asked[0].label).toBe(CLEANED.text);
    expect(asked[0].reason).toBeUndefined();
    expect(asked[0].rule).toBeUndefined();
    expect(toolMessages(s)).toEqual(['The user chose: SQLite: one file, no server to run']);
    // The turn went on: the model's next step read the answer.
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1].messages.at(-1)).toMatchObject({
      role: 'tool',
      content: 'The user chose: SQLite: one file, no server to run',
    });
    expect(askEnd(events)).toMatchObject({
      label: CLEANED.text,
      risk: 'safe',
      result: { output: 'The user chose: SQLite: one file, no server to run', summary: CLEANED.options[0] },
    });
    expect(askEnd(events)).not.toHaveProperty('result.isError');
  });

  it("tells the model the user's own words", async () => {
    const s = await session();
    fake.script = [call('ask_user', BACKEND), { content: 'ok' }];
    await run(s, { feedback: 'Use DuckDB' });
    expect(toolMessages(s)).toEqual(['The user answered in their own words: Use DuckDB']);
    expect(fake.requests).toHaveLength(2);
  });

  it('still asks in auto mode', async () => {
    const s = await session();
    s.auto = true;
    fake.script = [call('ask_user', BACKEND), { content: 'ok' }];
    const { asked } = await run(s, { pick: 2 });
    expect(asked.map((r) => r.tool.name)).toEqual(['ask_user']);
    expect(toolMessages(s)).toEqual(['The user chose: Postgres: needs a server']);
  });

  it('asks before the permission rules: a deny rule on the tool does not answer for the user', async () => {
    const s = await session();
    s.settings.rules.deny.push('ask_user');
    fake.script = [call('ask_user', BACKEND), { content: 'ok' }];
    const { asked } = await run(s, { pick: 1 });
    expect(asked).toHaveLength(1);
  });

  it('goes on with the model’s own choice when the question is skipped', async () => {
    const s = await session();
    fake.script = [call('ask_user', BACKEND), { content: 'I chose SQLite.' }];
    const { events } = await run(s, 'no');
    expect(toolMessages(s)).toEqual([NO_ANSWER]);
    // A declined approval stops the turn; a skipped question does not.
    expect(fake.requests).toHaveLength(2);
    expect(askEnd(events)).toMatchObject({ result: { output: NO_ANSWER, summary: 'no answer' } });
  });

  it('gives no answer for an approver that knows nothing of questions', async () => {
    for (const answer of ['yes', 'always', 'project', { pick: 9 }, { pick: 1.5 }, { feedback: ' ' }] as const) {
      const s = await session();
      fake.reset();
      fake.script = [call('ask_user', BACKEND), { content: 'ok' }];
      await run(s, answer);
      expect(toolMessages(s), JSON.stringify(answer)).toEqual([NO_ANSWER]);
      // 'always' and 'project' grant nothing: the question is asked again next time.
      expect(s.allowed.size).toBe(0);
      expect(s.auto).toBe(false);
    }
  });

  it('refuses the call as interrupted, and stops the turn, when it is stopped while the question waits', async () => {
    const s = await session();
    fake.script = [call('ask_user', BACKEND), { content: 'must not be reached' }];
    const stop = new AbortController();
    const events: AgentEvent[] = [];
    // The hub settles a waiting decision 'no' on Stop; the terminal's box does the same on Esc.
    const approve = async (): Promise<ApprovalAnswer> => {
      stop.abort();
      return 'no';
    };
    for await (const e of s.run('build the app', { signal: stop.signal, approve })) events.push(e);
    expect(toolMessages(s)).toEqual(['Interrupted before it ran.']);
    expect(toolMessages(s).join('\n')).not.toContain(NO_ANSWER);
    expect(fake.requests).toHaveLength(1);
    expect(askEnd(events)).toMatchObject({ result: { isError: true, summary: 'interrupted' } });
  });

  it('does not act on a pick that arrives with the interrupt', async () => {
    const s = await session();
    fake.script = [call('ask_user', BACKEND), { content: 'must not be reached' }];
    const stop = new AbortController();
    const approve = async (): Promise<ApprovalAnswer> => {
      stop.abort();
      return { pick: 1 };
    };
    for await (const _ of s.run('build the app', { signal: stop.signal, approve })) void _;
    expect(toolMessages(s)).toEqual(['Interrupted before it ran.']);
    expect(fake.requests).toHaveLength(1);
  });

  it('answers a call with one option with an error, and never asks the user', async () => {
    const s = await session();
    fake.script = [call('ask_user', { question: 'Use SQLite?', options: ['SQLite'] }), { content: 'ok' }];
    const { asked, events } = await run(s, { pick: 1 });
    expect(asked).toEqual([]);
    expect(toolMessages(s)).toHaveLength(1);
    expect(toolMessages(s)[0]).toContain('Give 2 to 4 options');
    expect(askEnd(events)).toMatchObject({ result: { isError: true } });
    expect(fake.requests).toHaveLength(2);
  });

  it('reads options a local model sent as one string', async () => {
    const s = await session();
    fake.script = [
      call('ask_user', { question: 'Which font?', options: '- Inter\n- Georgia\n- Something else' }),
      { content: 'ok' },
    ];
    const { asked } = await run(s, { pick: 2 });
    expect(asked[0].question).toEqual({ text: 'Which font?', options: ['Inter', 'Georgia'] });
    expect(toolMessages(s)).toEqual(['The user chose: Georgia']);
  });

  it('strips control characters from a question before any surface is given it', async () => {
    const s = await session();
    fake.script = [
      call('ask_user', { question: 'Which \u001b[31mcolour\u0007?', options: ['Red\u001b]0;title\u0007', 'Blue'] }),
      { content: 'ok' },
    ];
    const { asked, events } = await run(s, 'no');
    expect(asked[0].question).toEqual({ text: 'Which colour?', options: ['Red', 'Blue'] });
    expect(asked[0].label).toBe('Which colour?');
    expect(askEnd(events)).toMatchObject({ label: 'Which colour?' });
  });

  it('is not refused in plan mode', async () => {
    const s = await session();
    s.planMode = true;
    fake.script = [call('ask_user', BACKEND), { content: 'Still looking.' }];
    const { asked } = await run(s, { pick: 3 });
    expect(asked.map((r) => r.tool.name)).toEqual(['ask_user']);
    expect(toolMessages(s)).toEqual(['The user chose: Flat JSON files']);
    expect(s.planMode).toBe(true);
  });

  it('stops the same question asked a third time with nothing changed in between', async () => {
    const s = await session();
    fake.script = [call('ask_user', BACKEND), call('ask_user', BACKEND), call('ask_user', BACKEND), { content: 'ok' }];
    const { asked } = await run(s, 'no');
    expect(asked).toHaveLength(2);
    expect(toolMessages(s)[2]).toMatch(/already made this exact call/);
  });

  it('works in work and chat mode too', async () => {
    for (const mode of ['work', 'chat'] as const) {
      const s = await session(mode);
      fake.reset();
      fake.script = [call('ask_user', BACKEND), { content: 'ok' }];
      const { asked } = await run(s, { pick: 1 });
      expect(
        asked.map((r) => r.tool.name),
        mode,
      ).toEqual(['ask_user']);
      expect(toolMessages(s), mode).toEqual(['The user chose: SQLite: one file, no server to run']);
    }
  });
});

describe('ask_user, the tool', () => {
  const names = (mode: Mode) => toolsFor(mode, testConfig()).map((t) => t.name);

  it('is declared directly in code, work and chat mode, and not in ask mode', () => {
    for (const mode of ['code', 'work', 'chat'] as const) {
      const tool = toolsFor(mode, testConfig()).find((t) => t.name === ASK_USER);
      expect(tool, mode).toBeDefined();
      expect(tool?.tier, mode).not.toBe('extra');
    }
    expect(names('ask')).not.toContain(ASK_USER);
  });

  it('is safe, and shown in plan mode', () => {
    expect(askUserTool.name).toBe('ask_user');
    expect(askUserTool.risk).toBe('safe');
    expect(traitsOf(askUserTool).planMode).toBe('shown');
  });

  it('tells the model a flat schema: a question, a flag to settle first, and an array of strings', () => {
    const { parameters } = toOllamaTool(askUserTool).function;
    expect(parameters).toEqual({
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The question, in one sentence' },
        multiple: {
          type: 'boolean',
          default: false,
          description:
            'true when several options can apply together (features, sections, formats), false when only one can',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: '2 to 4 options, one short line each, the one you recommend first',
        },
      },
      required: ['question', 'multiple', 'options'],
    });
    // The order is the point: a model that writes the options first bundles several into one.
    expect(Object.keys(parameters?.properties ?? {})).toEqual(['question', 'multiple', 'options']);
  });

  it('accepts options as an array, as one string and as numbers', () => {
    const parsed = (options: unknown) => parseArgs(askUserTool, { question: 'Which?', options });
    expect(parsed(['A', 'B'])).toMatchObject({ ok: true, args: { options: ['A', 'B'] } });
    expect(parsed('A\nB')).toMatchObject({ ok: true, args: { options: ['A', 'B'] } });
    expect(parsed('["A", "B"]')).toMatchObject({ ok: true, args: { options: ['A', 'B'] } });
    expect(parsed([2, 3])).toMatchObject({ ok: true, args: { options: ['2', '3'] } });
    expect(parsed({ a: 1 })).toMatchObject({ ok: false });
    expect(parseArgs(askUserTool, { options: ['A', 'B'] })).toMatchObject({ ok: false });
  });

  it('answers that nobody was asked when it is run without a session', async () => {
    const result = await askUserTool.run({ question: 'Which?', options: ['A', 'B'] } as never, {} as never);
    expect(result).toMatchObject({ output: NO_ANSWER });
  });

  it('is never given to a subagent, even one whose tools list names it', async () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(
      join(agentsDir(), 'helper.md'),
      '---\ndescription: Helps\ntools: read_file, ask_user\n---\nHelp out.\n',
    );
    const s = await session();
    fake.responder = (r) =>
      r.messages.at(-1)!.content.startsWith('[report]')
        ? { content: '{"conclusion":"could not ask","evidence":[],"files":[]}' }
        : undefined;
    fake.script = [
      call('task', { task: 'pick a backend', agent: 'helper' }),
      call('ask_user', BACKEND),
      { content: 'could not' },
      { content: 'done' },
    ];
    const { asked } = await run(s, { pick: 1 });
    expect(asked).toEqual([]);
    expect(fake.requests[1].messages[1].content).toMatch(/Tools you may use here: read_file\./);
    expect(fake.requests[2].messages.at(-1)!.content).toMatch(/ask_user isn't available to this agent/);
  });
});

describe('the ask_user line in the system prompt', () => {
  const LINE =
    "- ask_user: when a choice is the user's preference and the project does not answer it (which library, which style, which of several designs), ask with ask_user: one question, 2 to 4 options, your recommendation first. Otherwise decide yourself and say what you chose. One question at a time.";

  it('is in code, work and chat mode’s prompt, as fixed text', async () => {
    for (const mode of ['code', 'work', 'chat'] as const) {
      const first = (await session(mode)).system().content;
      expect(first, mode).toContain(LINE);
      // Two builds in two folders: the line is the same bytes, so it can stay in the cached prefix.
      const second = (await session(mode)).system().content;
      expect(
        second.split('\n').find((l) => l.includes('ask_user')),
        mode,
      ).toBe(LINE);
      expect(
        first.split('\n').filter((l) => l.includes('ask_user')),
        mode,
      ).toEqual([LINE]);
    }
  });

  it('builds the same code prompt twice', async () => {
    expect((await session('code')).system().content).toBe((await session('code')).system().content);
  });

  it('is not in ask mode’s prompt', async () => {
    expect((await session('ask')).system().content).not.toContain('ask_user');
  });

  it('is in the prose prompt a hosted model gets too', async () => {
    const { codePrompt } = await import('../src/modes');
    expect(codePrompt(await session('code'), 'prose')).toContain(LINE);
  });
});
