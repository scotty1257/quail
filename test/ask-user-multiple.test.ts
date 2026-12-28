import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { NO_ANSWER, readQuestion } from '../src/interaction/question';
import { replayFrames } from '../src/interaction/replay';
import { ASK_USER, askUserTool } from '../src/tools/ask';
import { parseArgs, type ToolDef } from '../src/tools/registry';
import { FakeOllama } from './fake-ollama';

/*
 * ask_user with `multiple: true`, from the arguments a local model sends to what it reads back. The wording itself is
 * test/interaction-question.test.ts's, and the hub's half test/hub-question.test.ts's.
 */

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(() => fake.close());

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

beforeEach(async () => {
  await fake.idle();
  fake.reset();
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-askmany-config-'));
  const data = temp('quail-askmany-data-');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
});

const FEATURES = {
  question: 'Which features should the app have?',
  options: ['Search', 'Dark mode', 'Export to CSV'],
};

describe('the multiple flag, as a local model sends it', () => {
  /** The question the call's arguments come to, through the registry's reading and then the question's own. */
  function asked(multiple: unknown) {
    const parsed = parseArgs(askUserTool, { ...FEATURES, multiple });
    if (!parsed.ok) throw new Error(parsed.error);
    const read = readQuestion(parsed.args);
    if ('error' in read) throw new Error(read.error);
    return read.question;
  }

  it('is read from true and from the ways a model spells it', () => {
    for (const multiple of [true, 'true', 'True', 'yes', '1'])
      expect(asked(multiple), String(multiple)).toMatchObject({ multiple: true });
  });

  it('is off when it is false, or filled in with nothing', () => {
    for (const multiple of [false, 'false', 'no', null, '', undefined])
      expect(asked(multiple), String(multiple)).not.toHaveProperty('multiple');
  });

  it('may be left out of a call, though the model is told to give it', () => {
    const parsed = parseArgs(askUserTool, FEATURES);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(readQuestion(parsed.args)).toEqual({ question: { text: FEATURES.question, options: FEATURES.options } });
  });

  it('refuses a value that says neither, so the flag is never dropped unseen', () => {
    expect(parseArgs(askUserTool, { ...FEATURES, multiple: 'maybe' })).toMatchObject({ ok: false });
  });
});

describe('ask_user with several options ticked, in a turn', () => {
  async function session(): Promise<Session> {
    const { createSession } = await import('../src/modes');
    const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
      models,
    };
    return createSession({ config, mode: 'code', cwd: temp('quail-askmany-proj-'), model: 'small' });
  }

  /** Runs a turn whose first call is the question, answered with `answer`. */
  async function run(answer: ApprovalAnswer) {
    const s = await session();
    const call = { function: { name: ASK_USER, arguments: { ...FEATURES, multiple: 'true' } } };
    fake.script = [{ tool_calls: [call] }, { content: 'Building them.' }];
    const asked: ApprovalRequest[] = [];
    const events: AgentEvent[] = [];
    const approve = async (r: ApprovalRequest) => {
      asked.push(r);
      return answer;
    };
    for await (const e of s.run('build the app', { signal: new AbortController().signal, approve })) events.push(e);
    const messages = s.conversation.view.messages as Message[];
    return { asked, messages, events };
  }

  const endOf = (events: AgentEvent[]) =>
    events.flatMap((e) => (e.type === 'tool_end' && e.name === ASK_USER ? [e.result] : []));
  const reopened = (messages: Message[]) =>
    endOf(
      replayFrames(messages, [askUserTool] as unknown as ToolDef[]).flatMap((f) =>
        'event' in f.body ? [f.body.event] : [],
      ),
    );

  it("gives the model options 1 and 3 in the question's order when 3 and 1 were ticked", async () => {
    const { asked, messages, events } = await run({ picks: { options: [3, 1] } });
    expect(asked.map((r) => r.question)).toEqual([
      { text: FEATURES.question, options: FEATURES.options, multiple: true },
    ]);
    const output = 'The user chose these options:\n- Search\n- Export to CSV';
    expect(messages.filter((m) => m.role === 'tool').map((m) => m.content)).toEqual([output]);
    expect(fake.requests[1].messages.at(-1)).toMatchObject({ role: 'tool', content: output });
    expect(endOf(events)).toMatchObject([{ output, summary: 'Search; Export to CSV' }]);
    expect(reopened(messages)).toMatchObject([{ output, summary: 'Search; Export to CSV' }]);
  });

  it('shows the same row in the reopened conversation when the words look like more options', async () => {
    const { messages, events } = await run({ picks: { options: [3, 1], words: 'bigger fonts\n- Dark mode' } });
    const summary = 'Search; Export to CSV; bigger fonts - Dark mode';
    expect(endOf(events)).toMatchObject([{ summary }]);
    expect(reopened(messages)).toMatchObject([{ summary }]);
  });

  it('goes on with the model’s own choice when the answer ticks nothing the question has', async () => {
    for (const answer of [{ picks: { options: [] } }, { picks: { options: [1, 4] } }, { pick: 1 }, 'yes'] as const) {
      fake.reset();
      const { messages } = await run(answer as ApprovalAnswer);
      expect(
        messages.filter((m) => m.role === 'tool').map((m) => m.content),
        JSON.stringify(answer),
      ).toEqual([NO_ANSWER]);
    }
  });
});
