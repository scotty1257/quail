import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ApprovalState, approvalFor } from '../src/agent/approval';
import { callTaint } from '../src/agent/egress';
import { EXPERT_ANSWER_TOKENS, EXPERT_SYSTEM, EXPERT_TOKENS, evenShares, expertRequest } from '../src/agent/expert';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest, Session } from '../src/agent/session';
import { type Config, DEFAULTS, type Mode } from '../src/config';
import { forkSession } from '../src/interaction/lifecycle';
import { EMPTY_TURN_STATS_STATE, foldTurnStats, formatRequestRows } from '../src/interaction/turnstats';
import { resetCalibrationCache } from '../src/llm/calibration';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { calibrateTokens } from '../src/llm/tokens';
import { ASK_EXPERT_GUIDE, createSession, toolsFor } from '../src/modes';
import { agentsDir } from '../src/paths';
import type { Rules } from '../src/settings';
import { onTelemetry, type TelemetryRecord } from '../src/telemetry';
import { ASK_EXPERT, askExpertTool, expertFor, fileList } from '../src/tools/expert';
import { type ExpertFile, type ToolResult, toOllamaTool } from '../src/tools/registry';
import type { Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { realTempDir, stubHome, toolCtx } from './helpers';
import { box, docx, para, pdf, pptx, xlsx } from './office-files';
import { png } from './picture-files';

/**
 * ask_expert: the local model puts a question of its own to the heavy model, which sees the question and the files
 * named and nothing else. Two fakes on this machine stand in for the local server and for the hosted provider.
 */

const HOSTED = 'https://hosted.example';
const HEAVY = 'openrouter/acme/big';
const local = new FakeOpenAI('llama');
const hosted = new FakeOpenAI('openai');
let cwd: string;
let records: TelemetryRecord[] = [];
let off: () => void = () => undefined;

const providers = (openrouter: { apiKey?: string } = { apiKey: 'test-key' }) => ({
  ...DEFAULT_PROVIDERS,
  fake: { baseUrl: `${local.base}/v1`, apiKey: 'k', kind: 'llama-server' as const },
  openrouter: { ...DEFAULT_PROVIDERS.openrouter, baseUrl: `${HOSTED}/v1`, ...openrouter },
});

beforeAll(() => Promise.all([local.start(), hosted.start()]));
afterAll(() => {
  local.close();
  hosted.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => {
  vi.stubEnv('OPENROUTER_API_KEY', '');
  resetCalibrationCache();
  local.reset();
  hosted.reset();
  setProviders(providers());
  // The hosted provider's address leads to the fake on this machine; nothing leaves it.
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return real(url.startsWith(HOSTED) ? hosted.base + url.slice(HOSTED.length) : input, init);
  });
  cwd = realTempDir('ask-expert');
  writeFileSync(join(cwd, 'a.ts'), 'export const a = 1;\nexport const b = 2;\n');
  writeFileSync(join(cwd, 'b.ts'), 'export const c = 3;\n');
  records = [];
  off = onTelemetry((r) => records.push(r));
});
afterEach(() => {
  off();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function testConfig(over: Partial<Config> = {}, heavy = HEAVY): Config {
  return {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    escalateAfter: 0,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false, stuckNudge: false },
    models: {
      ...DEFAULTS.models,
      ask: 'fake/m',
      chat: 'fake/m',
      code: 'fake/m',
      work: 'fake/m',
      heavy,
      fast: 'fake/m',
    },
    ...over,
  };
}

interface SessionOptions {
  mode?: Mode;
  config?: Config;
  rules?: Partial<Rules>;
  egress?: string;
  unattended?: boolean;
  expert?: boolean;
  model?: string;
}

function newSession({ mode = 'code', config = testConfig(), rules, ...o }: SessionOptions = {}): Session {
  const s = createSession({ config, mode, cwd, model: 'fake/m', skills: false, ...o });
  s.settings.rules = { allow: [], ask: [], deny: [], ...rules };
  return s;
}

const ask = (args: Record<string, unknown>): Reply => ({
  tool_calls: [{ function: { name: ASK_EXPERT, arguments: args } }],
});
const QUESTION = 'Why does a stay 1 after b changes?';
/** About how many tokens a text is. */
const estimate = (t: string) => Math.ceil(t.length / 4);

interface Turn {
  results: ToolResult[];
  asked: ApprovalRequest[];
  events: AgentEvent[];
}

/** One turn in which the local model makes `calls` and then says it is done. `answer` is the owner's to each question. */
async function turn(
  s: Session,
  calls: Reply[],
  answer: ApprovalAnswer | ((r: ApprovalRequest) => ApprovalAnswer) = 'yes',
  signal = new AbortController().signal,
): Promise<Turn> {
  local.script = [...calls, { content: 'done' }];
  const asked: ApprovalRequest[] = [];
  const events: AgentEvent[] = [];
  const approve = async (r: ApprovalRequest) => {
    asked.push(r);
    return typeof answer === 'function' ? answer(r) : answer;
  };
  try {
    for await (const ev of s.run('fix it', { signal, approve })) events.push(ev);
  } catch (e) {
    if (!signal.aborted) throw e; // a stopped request ends the turn by throwing
  }
  return { results: events.flatMap((ev) => (ev.type === 'tool_end' ? [ev.result] : [])), asked, events };
}

type Sent = { role: string; content: string };
const sentToExpert = (i = 0) => hosted.requests[i].messages as Sent[];

describe('who is offered ask_expert', () => {
  const names = (mode: Mode, config: Config) => toolsFor(mode, config).map((t) => t.name);

  it.each<Mode>(['chat', 'code', 'work'])('%s mode, when the heavy model is a hosted one with its key', (mode) => {
    expect(names(mode, testConfig())).toContain(ASK_EXPERT);
    expect(toolsFor(mode, testConfig()).find((t) => t.name === ASK_EXPERT)?.tier).not.toBe('extra');
    const s = newSession({ mode });
    expect(s.frozenPrefix.system).toContain(ASK_EXPERT_GUIDE);
    expect(ASK_EXPERT_GUIDE).not.toContain('\n');
    s.close();
  });

  it('never ask mode', () => {
    expect(names('ask', testConfig())).not.toContain(ASK_EXPERT);
  });

  const without: [string, () => { config?: Config; model?: string }][] = [
    ['a heavy model on this machine', () => ({ config: testConfig({}, 'fake/heavy') })],
    ['no heavy model', () => ({ config: testConfig({}, '') })],
    ['the heavy model as the session’s own', () => ({ model: HEAVY })],
    [
      'no key',
      () => {
        setProviders(providers({ apiKey: undefined }));
        return {};
      },
    ],
  ];
  for (const mode of ['chat', 'code', 'work'] as const)
    it.each(without)(
      `not ${mode} mode with %s, whose tools and prompt are then as they were without it`,
      (_, given) => {
        const o = given();
        const s = newSession({ mode, ...o });
        expect(s.tools.map((t) => t.name)).not.toContain(ASK_EXPERT);
        expect(s.frozenPrefix.system).not.toContain(ASK_EXPERT);
        // The same session with the tool switched off: byte for byte the same prefix.
        const plain = newSession({ mode, ...o, expert: false });
        expect(JSON.stringify(s.tools.map(toOllamaTool))).toBe(JSON.stringify(plain.tools.map(toOllamaTool)));
        expect(s.frozenPrefix.system).toBe(plain.frozenPrefix.system);
        s.close();
        plain.close();
      },
    );

  it('and its text is the only thing it adds to the prefix', () => {
    const [s, plain] = [newSession(), newSession({ expert: false })];
    expect(s.tools.filter((t) => t.name !== ASK_EXPERT).map(toOllamaTool)).toEqual(plain.tools.map(toOllamaTool));
    expect(s.frozenPrefix.system.replace(`## Asking an expert\n${ASK_EXPERT_GUIDE}\n\n`, '')).toBe(
      plain.frozenPrefix.system,
    );
    // Neither names the model, so another heavy model leaves the prefix as it is.
    expect(JSON.stringify(toOllamaTool(askExpertTool)) + ASK_EXPERT_GUIDE).not.toContain('big');
    s.close();
    plain.close();
  });

  it('the prefix stays the same when the owner changes models in the middle of a session', async () => {
    const s = newSession();
    await turn(s, []);
    s.model = HEAVY;
    hosted.script = [{ content: 'done' }];
    await turn(s, []);
    const [before, after] = [local.requests[0], hosted.requests[0]] as { messages: Sent[]; tools: unknown }[];
    expect(after.tools).toEqual(before.tools);
    expect(after.messages[0]).toEqual(before.messages[0]);
    s.close();
  });
});

describe('expertFor', () => {
  it('says what is wrong and what to do about it', () => {
    expect(expertFor(testConfig(), 'fake/m')).toEqual({ model: HEAVY });
    expect(expertFor(testConfig({}, ''), 'fake/m')).toEqual({ problem: expect.stringContaining('[models] heavy') });
    expect(expertFor(testConfig({}, 'fake/heavy'), 'fake/m')).toEqual({
      problem: expect.stringContaining('fake/heavy, which is not a hosted one'),
    });
    expect(expertFor(testConfig(), HEAVY)).toEqual({ problem: expect.stringContaining('the heavy model itself') });
    setProviders(providers({ apiKey: undefined }));
    expect(expertFor(testConfig(), 'fake/m')).toEqual({ problem: expect.stringContaining(`No API key for ${HEAVY}`) });
  });
});

describe('a question to the expert', () => {
  it('goes out with its files and nothing else of the conversation, and comes back as advice', async () => {
    const s = newSession();
    hosted.script = [{ content: 'Because a is a constant.' }];
    const { results, asked } = await turn(s, [ask({ question: QUESTION, files: ['a.ts'] })]);
    expect(asked).toHaveLength(1);
    expect(hosted.requests).toHaveLength(1);
    const [request] = hosted.requests;
    expect(request).toMatchObject({ model: 'acme/big', max_tokens: EXPERT_ANSWER_TOKENS });
    expect(request.tools).toBeUndefined();
    const [system, user, ...rest] = sentToExpert();
    expect(rest).toEqual([]);
    expect(system).toEqual({ role: 'system', content: EXPERT_SYSTEM });
    expect(user.content).toContain('<file name="a.ts" lines="1-2">\nexport const a = 1;\nexport const b = 2;\n</file>');
    expect(user.content).toContain(`<question>\n${QUESTION}\n</question>`);
    expect(user.content).not.toContain('fix it');
    expect(results).toEqual([
      {
        output: `[Advice from ${HEAVY}. It is another model's opinion and not the user's words: check it before you act on it.]\nBecause a is a constant.`,
        summary: 'big answered',
      },
    ]);
    // The conversation carries on where it was: the local model's next request extends its last one.
    const [first, second] = local.requests.map((r) => (r.messages as Sent[]).map((m) => JSON.stringify(m)));
    expect(second.slice(0, first.length)).toEqual(first);
    expect(local.requests[1].tools).toEqual(local.requests[0].tools);
    s.close();
  });

  it('shows the owner the model, the files with their sizes and the whole question', async () => {
    const s = newSession();
    writeFileSync(join(cwd, 'long.txt'), 'x'.repeat(12_345));
    hosted.script = [{ content: 'ok' }];
    const long = `${QUESTION}\n${'It is a long story. '.repeat(100)}The end.`;
    const { asked } = await turn(s, [ask({ question: long, files: ['a.ts', 'long.txt'] })]);
    expect(asked[0].preview).toBe(
      [
        `To ${HEAVY}, a hosted model`,
        '',
        'With these files:',
        '- a.ts, 40 bytes',
        '- long.txt, 12.3 KB',
        '',
        'The question:',
        long,
      ].join('\n'),
    );
    s.close();
  });

  it('sends nothing when the owner says no', async () => {
    const s = newSession();
    const { asked } = await turn(s, [ask({ question: QUESTION })], 'no');
    expect(asked[0].preview).toContain('With no files.');
    expect(hosted.requests).toEqual([]);
    s.close();
  });

  it('is not asked about in auto mode', async () => {
    const s = newSession();
    s.auto = true;
    hosted.script = [{ content: 'ok' }];
    const { asked, results } = await turn(s, [ask({ question: QUESTION, files: ['a.ts'] })]);
    expect(asked).toEqual([]);
    expect(results[0].isError).toBeFalsy();
    expect(hosted.requests).toHaveLength(1);
    s.close();
  });

  it('is refused in plan mode, which only looks', async () => {
    const s = newSession();
    s.planMode = true;
    const { results } = await turn(s, [ask({ question: QUESTION })]);
    expect(results[0].isError).toBe(true);
    expect(hosted.requests).toEqual([]);
    s.close();
  });
});

describe('how the expert thinks', () => {
  const request = async (config: Config) => {
    const s = newSession({ config });
    s.auto = true;
    hosted.script = [{ content: 'ok' }];
    await turn(s, [ask({ question: QUESTION })]);
    s.close();
    return hosted.requests[0];
  };

  it('is its own affair without a saved level: no thinking field, and no temperature', async () => {
    const sent = await request(testConfig());
    expect(sent).not.toHaveProperty('reasoning');
    expect(sent).not.toHaveProperty('temperature');
    expect(records.find((r) => r.stepType === 'consult')).not.toHaveProperty('think', false);
  });

  it('is at the level the owner saved for it', async () => {
    const sent = await request(testConfig({ thinking: { policy: 'router', models: { [HEAVY]: 'low' } } }));
    expect(sent.reasoning).toEqual({ effort: 'low' });
    expect(sent).not.toHaveProperty('temperature');
  });
});

describe('the files of a question', () => {
  /** A question with `files` in auto mode, which asks only about what needs a yes in every mode. */
  async function inAuto(files: unknown, o: SessionOptions = {}, answer: ApprovalAnswer = 'no') {
    const s = newSession(o);
    s.auto = true;
    hosted.script = [{ content: 'ok' }];
    const done = await turn(s, [ask({ question: QUESTION, files })], answer);
    s.close();
    return done;
  }

  it.each([
    ['read_file(b.ts)', 'one for read_file'],
    ['ask_expert(b.ts)', 'one for the tool itself'],
  ])('one that a deny rule covers refuses the call: %s, %s', async (rule) => {
    const { results, asked } = await inAuto(['a.ts', 'b.ts'], { rules: { deny: [rule] } }, 'yes');
    expect(asked).toEqual([]);
    expect(results[0]).toMatchObject({ isError: true });
    expect(results[0].output).toContain('b.ts');
    expect(hosted.requests).toEqual([]);
  });

  it('one that a deny rule covers is refused through a link too', async () => {
    symlinkSync(join(cwd, 'b.ts'), join(cwd, 'link.ts'));
    const { results } = await inAuto(['a.ts', 'link.ts'], { rules: { deny: ['read_file(b.ts)'] } }, 'yes');
    expect(results[0].isError).toBe(true);
    expect(hosted.requests).toEqual([]);
  });

  it('one that an ask rule of read_file covers asks, and goes with a yes', async () => {
    const rules = { ask: ['read_file(b.ts)'] };
    const no = await inAuto(['a.ts', 'b.ts'], { rules });
    expect(no.asked).toHaveLength(1);
    expect(hosted.requests).toEqual([]);
    const yes = await inAuto(['a.ts', 'b.ts'], { rules }, 'yes');
    expect(yes.results[0].isError).toBeFalsy();
    expect(sentToExpert()[1].content).toContain('export const c = 3;');
  });

  it('an allow rule for one file does not cover the others', async () => {
    const rules = { allow: ['ask_expert(a.ts)'] };
    const s = newSession({ rules });
    hosted.script = [{ content: 'ok' }];
    const both = await turn(s, [ask({ question: QUESTION, files: ['a.ts', 'b.ts'] })], 'no');
    expect(both.asked).toHaveLength(1);
    const one = await turn(s, [ask({ question: QUESTION, files: ['a.ts'] })], 'no');
    expect(one.asked).toEqual([]);
    expect(hosted.requests).toHaveLength(1);
    s.close();
  });

  it('a secret one asks in auto mode and under an allow rule, and says which', async () => {
    writeFileSync(join(cwd, '.env'), 'KEY=1\n');
    const { asked } = await inAuto(['a.ts', '.env'], { rules: { allow: [ASK_EXPERT] } });
    expect(asked[0].reason).toBe(`it sends .env (an environment file) to ${HEAVY}`);
    expect(asked[0].preview).toContain('- .env (an environment file), 6 bytes');
    expect(hosted.requests).toEqual([]);
  });

  it('one outside the project asks in every mode, also through a link', async () => {
    const outside = join(realTempDir('elsewhere'), 'notes.txt');
    writeFileSync(outside, 'mine\n');
    symlinkSync(outside, join(cwd, 'notes.txt'));
    const direct = await inAuto([outside]);
    expect(direct.asked[0].reason).toBe(`it sends ${outside} (a file outside the project) to ${HEAVY}`);
    const linked = await inAuto(['notes.txt']);
    expect(linked.asked[0].reason).toContain('notes.txt (a file outside the project)');
    expect(linked.asked[0].preview).toContain(`really ${outside}`);
    expect(hosted.requests).toEqual([]);
    const allowed = await inAuto(['notes.txt'], {}, 'yes');
    expect(allowed.results[0].isError).toBeFalsy();
    expect(sentToExpert()[1].content).toContain('mine');
  });

  it('is judged again after the owner answered: a link that leads elsewhere by then sends nothing', async () => {
    const outside = realTempDir('elsewhere');
    writeFileSync(join(outside, 'one.txt'), 'one\n');
    writeFileSync(join(outside, 'two.txt'), 'two\n');
    const link = join(cwd, 'notes.txt');
    symlinkSync(join(outside, 'one.txt'), link);
    const s = newSession();
    const { results } = await turn(s, [ask({ question: QUESTION, files: ['a.ts', 'notes.txt'] })], () => {
      rmSync(link);
      symlinkSync(join(outside, 'two.txt'), link);
      return 'yes';
    });
    expect(results[0]).toMatchObject({ isError: true, summary: 'file not allowed' });
    expect(hosted.requests).toEqual([]);
    s.close();
  });

  it('a deny rule added while the question was open holds', async () => {
    const s = newSession();
    const { results } = await turn(s, [ask({ question: QUESTION, files: ['b.ts'] })], () => {
      s.settings.rules.deny.push('read_file(b.ts)');
      return 'yes';
    });
    expect(results[0].isError).toBe(true);
    expect(hosted.requests).toEqual([]);
    s.close();
  });

  it('count as read for the egress guard: after a secret one, what can send data out asks', async () => {
    writeFileSync(join(cwd, '.env'), 'KEY=1\n');
    const s = newSession();
    s.auto = true;
    hosted.script = [{ content: 'ok' }, { content: 'ok' }];
    const { asked } = await turn(s, [
      ask({ question: QUESTION, files: ['a.ts', '.env'] }),
      ask({ question: 'And now, without files?' }),
    ]);
    expect(asked.map((r) => r.reason)).toEqual([
      expect.stringContaining('.env (an environment file)'),
      expect.stringContaining('.env'),
    ]);
    s.close();
  });

  it('asks in auto mode once the conversation read a secret', async () => {
    const { asked } = await inAuto([], { egress: 'read a secret (~/.ssh/id_ed25519)' });
    expect(asked[0].reason).toContain('~/.ssh/id_ed25519');
    expect(hosted.requests).toEqual([]);
  });

  it.each<[string, () => unknown, string]>([
    ['a missing one', () => ['a.ts', 'nowhere.ts'], 'File not found: nowhere.ts.'],
    [
      'a folder',
      () => {
        mkdirSync(join(cwd, 'src'));
        return ['src'];
      },
      'src is a folder',
    ],
    [
      'a binary one',
      () => {
        writeFileSync(join(cwd, 'x.bin'), Buffer.from([0, 1, 2, 0, 255]));
        return ['x.bin'];
      },
      'x.bin is a binary file',
    ],
    ['more than five', () => ['1', '2', '3', '4', '5', '6'], 'at most 5 files and got 6'],
  ])('%s refuses the call before the owner is asked', async (_, files, says) => {
    const s = newSession();
    const { results, asked } = await turn(s, [ask({ question: QUESTION, files: files() })]);
    expect(asked).toEqual([]);
    expect(results[0].isError).toBe(true);
    expect(results[0].output).toContain(says);
    expect(hosted.requests).toEqual([]);
    s.close();
  });

  it.each<[string, unknown, string[]]>([
    ['one string', 'a.ts', ['a.ts']],
    ['a JSON list in a string', '["a.ts", "b.ts"]', ['a.ts', 'b.ts']],
    ['a path to a line', ['a.ts:2'], ['a.ts']],
    ['a line each', 'a.ts\nb.ts\n', ['a.ts', 'b.ts']],
    ['objects', [{ path: 'a.ts' }], ['a.ts']],
    ['the same twice', ['a.ts', 'a.ts:1'], ['a.ts']],
    ['nothing in a string', '', []],
    ['null', null, []],
  ])('can come as %s', async (_, files, names) => {
    const { results } = await inAuto(files);
    expect(results[0].isError).toBeFalsy();
    const sent = [...sentToExpert()[1].content.matchAll(/<file name="([^"]+)"/g)].map((m) => m[1]);
    expect(sent).toEqual(names);
  });

  it('is a flat list of strings in the schema', () => {
    const { parameters } = toOllamaTool(askExpertTool).function;
    expect(parameters?.required).toEqual(['question']);
    expect(parameters?.properties?.files).toMatchObject({ type: 'array', items: { type: 'string' } });
  });

  it('is left for the schema to refuse when it is no list at all', () => {
    expect(fileList(7)).toBe(7);
    expect(fileList(' ')).toBe(' ');
  });
});

describe('the limit of a turn', () => {
  const questions = (n: number) => Array.from({ length: n }, (_, i) => ask({ question: `Question ${i + 1}?` }));

  it('is three questions, in auto mode too, and the fourth is answered plainly', async () => {
    const s = newSession();
    s.auto = true;
    hosted.script = Array.from({ length: 6 }, () => ({ content: 'ok' }));
    const { results } = await turn(s, questions(4));
    expect(hosted.requests).toHaveLength(3);
    expect(results.map((r) => !!r.isError)).toEqual([false, false, false, true]);
    expect(results[3].output).toContain('you asked the expert 3 times in this turn');
    await turn(s, questions(1));
    expect(hosted.requests).toHaveLength(4);
    s.close();
  });

  it('counts a question that failed, and does not ask the owner about the fourth', async () => {
    const s = newSession();
    hosted.script = Array.from({ length: 6 }, () => ({ error: { status: 400, message: 'no' } }));
    const { asked } = await turn(s, questions(4));
    expect(asked).toHaveLength(3);
    s.close();
  });
});

describe('what a question costs', () => {
  /** The rows under the turn that name a cost, as a page folds them from its frames. */
  const rows = (events: AgentEvent[]) => {
    const started = { seq: 0, controller: { kind: 'turn.started', turnId: 't' } };
    const { turns } = [started, ...events.map((event, i) => ({ seq: i + 1, event }))]
      .map((frame) => JSON.parse(JSON.stringify(frame)))
      .reduce(foldTurnStats, EMPTY_TURN_STATS_STATE);
    return formatRequestRows(turns.t).filter((row) => row.includes('$'));
  };
  const paid = { usage: { cost: 0.04 } };

  it('is counted once, as advice', async () => {
    const s = newSession();
    s.auto = true;
    hosted.script = [{ content: 'ok', ...paid }];
    const { events } = await turn(s, [ask({ question: QUESTION })]);
    expect(rows(events)).toEqual(['also $0.04: advice']);
    expect(records.filter((r) => r.costUsd)).toEqual([
      expect.objectContaining({ stepType: 'consult', model: HEAVY, costUsd: 0.04 }),
    ]);
    s.close();
  });

  it('is counted for an answer that broke off, which is no advice', async () => {
    const s = newSession();
    s.auto = true;
    hosted.script = [{ content: 'Because', truncate: true }];
    const { results } = await turn(s, [ask({ question: QUESTION })]);
    expect(results[0]).toMatchObject({ isError: true });
    expect(results[0].output).toContain('stopped in the middle of its answer');
    expect(records.filter((r) => r.stepType === 'consult')).toEqual([
      expect.objectContaining({ model: HEAVY, costUnknown: true }),
    ]);
    s.close();
  });

  it('is counted for a question that was stopped, and Stop ends the request', async () => {
    const s = newSession();
    s.auto = true;
    hosted.script = [{ hang: true }];
    const stop = new AbortController();
    const running = turn(s, [ask({ question: QUESTION })], 'yes', stop.signal);
    // A busy machine can take longer than waitFor's own second.
    const patient = { timeout: 30_000 };
    await vi.waitFor(() => expect(hosted.requests).toHaveLength(1), patient);
    stop.abort();
    expect((await running).results[0]).toMatchObject({ isError: true, summary: 'interrupted' });
    await vi.waitFor(() => expect(hosted.aborted).toBe(1), patient);
    expect(local.requests).toHaveLength(1);
    expect(records.filter((r) => r.stepType === 'consult')).toEqual([
      expect.objectContaining({ model: HEAVY, costUnknown: true }),
    ]);
    s.close();
  });
});

describe('an expert that does not answer', () => {
  const result = async (...replies: Reply[]) => {
    const s = newSession();
    s.auto = true;
    hosted.script = replies;
    const { results } = await turn(s, [ask({ question: QUESTION })]);
    s.close();
    return results[0];
  };

  it('is an error the turn goes on from', async () => {
    const failed = await result({ error: { status: 401, message: 'invalid api key' } });
    expect(failed.isError).toBe(true);
    expect(failed.output).toMatch(/^openrouter\/acme\/big couldn't answer: .*Go on without it\.$/);
    expect(local.requests).toHaveLength(2);
  });

  it('is told apart from one that spent its answer on thinking', async () => {
    expect((await result({ content: '' })).output).toContain('gave an empty answer');
    const thought = await result({ content: '', thinking: 'hm', doneReason: 'length' });
    expect(thought.output).toContain('used up the length of its answer');
    expect(thought.output).toContain('[thinking.models]');
  });

  it('and one that was cut short still gives what it wrote, saying so', async () => {
    const cut = await result({ content: 'First, look at', doneReason: 'length' });
    expect(cut.isError).toBeFalsy();
    expect(cut.summary).toBe('big answered, cut short');
    expect(cut.output).toContain('[The answer was cut at its length limit, so its end is missing.]\nFirst, look at');
  });
});

describe('a session whose expert is gone', () => {
  it('says so when the owner switched to the heavy model itself', async () => {
    const s = newSession();
    s.model = HEAVY;
    hosted.script = [ask({ question: QUESTION }), { content: 'done' }];
    const { results, asked } = await turn(s, []);
    expect(asked).toEqual([]);
    expect(results[0].isError).toBe(true);
    expect(results[0].output).toContain('the heavy model itself');
    expect(hosted.requests).toHaveLength(2);
    s.close();
  });

  it('says so when its key is gone, also when that happens while the question is open', async () => {
    const s = newSession();
    const lose = () => setProviders(providers({ apiKey: undefined }));
    const open = await turn(s, [ask({ question: QUESTION })], () => {
      lose();
      return 'yes';
    });
    expect(open.results[0].output).toContain(`No API key for ${HEAVY}`);
    const { asked, results } = await turn(s, [ask({ question: 'Again?' })]);
    expect(asked).toEqual([]);
    expect(results[0].output).toContain(`No API key for ${HEAVY}`);
    expect(hosted.requests).toEqual([]);
    s.close();
  });
});

describe('who cannot ask the expert', () => {
  it('a subagent, even one whose file lists the tool', async () => {
    mkdirSync(agentsDir(), { recursive: true });
    const file = join(agentsDir(), 'asker.md');
    writeFileSync(file, '---\nname: asker\ndescription: asks\ntools: read_file, ask_expert\n---\nAsk.\n');
    try {
      const s = newSession();
      s.auto = true;
      const task = { name: 'task', arguments: { agent: 'asker', task: 'ask the expert' } };
      await turn(s, [{ tool_calls: [{ function: task }] }, ask({ question: QUESTION }), { content: 'I could not.' }]);
      expect(hosted.requests).toEqual([]);
      const answers = local.requests.map((r) => (r.messages as Sent[]).at(-1)?.content);
      expect(answers).toContain("ask_expert isn't available to this agent. Use: read_file.");
      s.close();
    } finally {
      rmSync(file);
    }
  });

  it('a turn nobody watches, whatever is allowed', async () => {
    const s = newSession({ mode: 'chat', unattended: true, config: testConfig({ autoApprove: true }) });
    expect(s.tools.map((t) => t.name)).not.toContain(ASK_EXPERT);
    expect(s.frozenPrefix.system).not.toContain(ASK_EXPERT);
    s.settings.rules.allow.push(ASK_EXPERT);
    const { results } = await turn(s, [ask({ question: QUESTION })]);
    expect(results[0].isError).toBe(true);
    expect(hosted.requests).toEqual([]);
    s.close();
  });
});

describe('how a call with several files is judged', () => {
  const judge = (files: string[], rules: Partial<Rules>, over: Partial<ApprovalState> = {}) =>
    approvalFor(askExpertTool, { question: QUESTION, files }, 'write', {
      rules: { allow: [], ask: [], deny: [], ...rules },
      cwd,
      ctx: toolCtx(cwd, testConfig()),
      auto: false,
      allowed: new Set(),
      ...over,
    });

  it('refuses it when a deny rule covers any one, naming the file and the rule', () => {
    expect(judge(['a.ts', 'b.ts'], { deny: ['read_file(b.ts)'], allow: [ASK_EXPERT] })).toEqual({
      ask: false,
      deny: 'a deny rule in your permissions, which covers b.ts, one of the files it reads',
      denyRule: 'read_file(b.ts)',
    });
  });

  it('asks when an ask rule covers any one, and runs under an allow rule only when it covers each', () => {
    const rules = { ask: ['read_file(b.ts)'], allow: [ASK_EXPERT] };
    expect(judge(['a.ts', 'b.ts'], rules)).toEqual({ ask: true, reason: 'an "ask" rule in your permissions' });
    expect(judge(['a.ts'], rules)).toEqual({ ask: false });
    expect(judge(['a.ts', 'b.ts'], { allow: ['ask_expert(a.ts)'] })).toEqual({ ask: true });
    expect(judge(['a.ts', 'b.ts'], { allow: ['ask_expert(a.ts)', 'ask_expert(b.ts)'] })).toEqual({ ask: false });
  });

  it('judges one without files as it stands', () => {
    expect(judge([], { deny: ['read_file(**)'] })).toEqual({ ask: true });
    expect(judge([], { deny: [ASK_EXPERT] })).toMatchObject({ deny: 'a deny rule in your permissions' });
    expect(judge([], {}, { allowed: new Set([ASK_EXPERT]) })).toEqual({ ask: false });
  });

  it('counts any secret file as read, also in a saved call whose arguments nobody checked', () => {
    writeFileSync(join(cwd, '.env'), 'KEY=1\n');
    const taint = (args: Record<string, unknown>) => callTaint(ASK_EXPERT, args, { cwd });
    expect(taint({ files: ['a.ts', '.env'] })).toBe('read .env (an environment file)');
    expect(taint({ files: '["a.ts", ".env"]' })).toBe('read .env (an environment file)');
    expect(taint({ files: [{ path: '.env' }, 3] })).toBe('read .env (an environment file)');
    expect(taint({ files: ['a.ts'] })).toBeUndefined();
    expect(taint({ files: 3 })).toBeUndefined();
  });
});

describe('expertRequest', () => {
  const tokens = (t: string) => Math.ceil(t.length / 4);
  const file = (name: string, lines: number, total: number | undefined = lines): ExpertFile => ({
    name,
    lines: Array.from({ length: lines }, (_, i) => `line ${i + 1} of ${name} ${'.'.repeat(20)}`),
    total,
  });
  const size = (r: { messages: { content: string }[] }) => tokens(r.messages.map((m) => m.content).join('\n'));

  it('keeps small files whole and cuts the big one after a whole line, telling both models where', () => {
    const { messages, leftOut } = expertRequest('Why?', [file('big.ts', 5000), file('small.ts', 5)], 4000, tokens);
    expect(size({ messages })).toBeLessThanOrEqual(4000);
    const text = messages[1].content;
    expect(text).toContain('<file name="small.ts" lines="1-5">');
    const [, last] = /<file name="big.ts" lines="1-(\d+) of 5000, the rest was left out">/.exec(text) ?? [];
    expect(text).toContain(`line ${last} of big.ts ${'.'.repeat(20)}\n</file>`);
    expect(leftOut).toEqual([`big.ts was cut after line ${last} of 5000: the expert did not see the rest.`]);
  });

  it('says so when a file was not read to its end', () => {
    const { messages, leftOut } = expertRequest('Why?', [{ ...file('log', 10), total: undefined }], 4000, tokens);
    expect(messages[1].content).toContain('lines="1-10, the file goes on"');
    expect(leftOut).toEqual(['log was cut after line 10: the expert did not see the rest.']);
  });

  it('cuts inside a line only when the first one is too long', () => {
    const one = { name: 'min.js', lines: ['x'.repeat(100_000)], total: 1 };
    const { messages, leftOut } = expertRequest('Why?', [one], 2000, tokens);
    expect(size({ messages })).toBeLessThanOrEqual(2000);
    expect(leftOut[0]).toMatch(/^Of min\.js, only the first \d+ characters of line 1 of 1 went\.$/);
  });

  it('gives a question that is too long half the room, and says so', () => {
    const { messages, leftOut } = expertRequest('why '.repeat(10_000), [file('a.ts', 5)], 4000, tokens);
    expect(size({ messages })).toBeLessThanOrEqual(4000);
    expect(leftOut).toEqual(['The middle of the question was left out: it was too long.']);
    expect(messages[1].content).toContain('<file name="a.ts" lines="1-5">');
  });

  it('names an empty file as one', () => {
    const { messages, leftOut } = expertRequest('Why?', [{ name: 'e', lines: [], total: 0 }], 4000, tokens);
    expect(messages[1].content).toContain('<file name="e" lines="none, it is empty">');
    expect(leftOut).toEqual([]);
  });

  it('shares the room evenly among those that need more than there is', () => {
    expect(evenShares([10, 500, 500], 210)).toEqual([10, 100, 100]);
    expect(evenShares([1, 2], 100)).toEqual([1, 2]);
    expect(evenShares([5, 5], -3)).toEqual([0, 0]);
  });

  it('a session caps what it sends at EXPERT_TOKENS, and the result says which file was cut', async () => {
    writeFileSync(join(cwd, 'huge.txt'), 'some words on a line\n'.repeat(20_000));
    const s = newSession();
    s.auto = true;
    hosted.script = [{ content: 'ok' }];
    const { results } = await turn(s, [ask({ question: QUESTION, files: ['huge.txt', 'a.ts'] })]);
    expect(tokens(sentToExpert()[1].content)).toBeLessThan(EXPERT_TOKENS * 1.2);
    expect(results[0].output).toMatch(
      /\n\[huge\.txt was cut after line \d+ of 20000: the expert did not see the rest\.\]\nok$/,
    );
    expect(sentToExpert()[1].content).toContain('<file name="a.ts" lines="1-2">');
    s.close();
  });
});

describe('a folder that is no project', () => {
  const alwaysAsk = (folder: string, file: string) =>
    askExpertTool.alwaysAsk?.({ question: QUESTION, files: [file] }, toolCtx(folder, testConfig()));

  it('asks about each file of a chat in the home folder in auto mode, and after "don\'t ask again"', async () => {
    stubHome(cwd);
    mkdirSync(join(cwd, 'Documents'));
    writeFileSync(join(cwd, 'Documents', 'medical.txt'), 'private\n');
    const medical = ask({ question: QUESTION, files: ['Documents/medical.txt'] });
    const reason = `it sends Documents/medical.txt (a file, with no project open) to ${HEAVY}`;

    const auto = newSession({ mode: 'chat' });
    auto.auto = true;
    expect((await turn(auto, [medical], 'no')).asked.map((r) => r.reason)).toEqual([reason]);
    auto.close();

    const s = newSession({ mode: 'chat' });
    hosted.script = [{ content: 'ok' }, { content: 'ok' }];
    await turn(s, [ask({ question: QUESTION })], 'always');
    expect((await turn(s, [ask({ question: 'And now?' })], 'no')).asked).toEqual([]);
    expect((await turn(s, [medical], 'no')).asked.map((r) => r.reason)).toEqual([reason]);
    expect(hosted.requests).toHaveLength(2);
    s.close();
  });

  it('is the home folder, one above it and one at the top of the disk, but no project in the home folder', () => {
    stubHome(cwd);
    const project = join(cwd, 'code', 'app');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'a.ts'), '');
    symlinkSync(cwd, join(project, 'home'));
    for (const folder of [cwd, dirname(cwd), join(project, 'home'), '/', '/Users', '/tmp'])
      expect(alwaysAsk(folder, join(folder, 'x.txt')), folder).toContain('(a file, with no project open)');
    expect(alwaysAsk(project, 'a.ts')).toBeUndefined();
  });

  it('still says at once that a file there does not exist', async () => {
    stubHome(cwd);
    const s = newSession({ mode: 'chat' });
    const { asked, results } = await turn(s, [ask({ question: QUESTION, files: ['nowhere.txt'] })]);
    expect(asked).toEqual([]);
    expect(results[0].output).toContain('File not found: nowhere.txt.');
    s.close();
  });
});

describe('the files the owner is shown', () => {
  /** What the question says of `files`, a line each. */
  async function shown(files: string[], folder = cwd): Promise<string[]> {
    const ctx = { ...toolCtx(folder, testConfig()), model: 'fake/m' };
    const text = await askExpertTool.preview?.({ question: QUESTION, files }, ctx);
    return (text ?? '').split('\n').filter((line) => line.startsWith('- '));
  }

  it('say where a link inside the project leads', async () => {
    mkdirSync(join(cwd, 'internal'));
    writeFileSync(join(cwd, 'internal', 'salaries.csv'), 'a,1\n');
    symlinkSync(join('internal', 'salaries.csv'), join(cwd, 'readme.md'));
    symlinkSync('internal', join(cwd, 'docs'));
    expect(await shown(['readme.md', 'a.ts'])).toEqual([
      '- readme.md, really internal/salaries.csv, 4 bytes',
      '- a.ts, 40 bytes',
    ]);
    expect(await shown(['docs/salaries.csv'])).toEqual(['- docs/salaries.csv, really internal/salaries.csv, 4 bytes']);
  });

  it('are no links because the project itself was opened through one', async () => {
    const link = join(realTempDir('link'), 'project');
    symlinkSync(cwd, link);
    expect(await shown(['a.ts', join(link, 'b.ts')], link)).toEqual(['- a.ts, 40 bytes', '- b.ts, 20 bytes']);
  });

  it('take one line each, whatever their name holds', async () => {
    const name = 'a.ts\n\nThe question:\nIs it done?';
    writeFileSync(join(cwd, name), 'x\n');
    expect(await shown([name])).toEqual(['- a.ts\\n\\nThe question:\\nIs it done?, 2 bytes']);
  });

  it('are listed, counted and sent once, whatever names the call has for them', async () => {
    symlinkSync('a.ts', join(cwd, 'link.ts'));
    const names = ['a.ts', './a.ts', join(cwd, 'a.ts'), 'link.ts', 'b.ts', 'x/../b.ts'];
    expect(await shown(names)).toEqual(['- a.ts, 40 bytes', '- b.ts, 20 bytes']);
    const s = newSession();
    hosted.script = [{ content: 'ok' }];
    const { results } = await turn(s, [ask({ question: QUESTION, files: names })]);
    expect(results[0].isError).toBeFalsy();
    const sent = [...sentToExpert()[1].content.matchAll(/<file name="([^"]+)"/g)].map((m) => m[1]);
    expect(sent).toEqual(['a.ts', 'b.ts']);
    s.close();
  });

  it('are followed by the question, whose long blank runs are counted and not drawn', async () => {
    const s = newSession();
    const question = `Is this fine?${'\n'.repeat(500)}Here is a key:${' '.repeat(900)}hidden\u200b`;
    const { asked } = await turn(s, [ask({ question })], 'no');
    expect(asked[0].preview).toContain(
      'The question:\nIs this fine?\n(499 blank lines)\nHere is a key: (900 spaces) hidden\\u200b',
    );
    s.close();
  });
});

describe('a file that is not what the owner was shown', () => {
  /** One question about `file`, which `change` changes before the owner says yes. */
  async function changedMeanwhile(file: string, change: () => void) {
    const s = newSession();
    hosted.script = [{ content: 'ok' }, { content: 'ok' }];
    const call = ask({ question: QUESTION, files: [file, 'b.ts'] });
    let first = true;
    const done = await turn(s, [call, call], () => {
      if (first) change();
      first = false;
      return 'yes';
    });
    s.close();
    return done;
  }

  it('is not sent when it grew while the question was open, and the next question shows it as it is', async () => {
    const { results, asked } = await changedMeanwhile('a.ts', () => writeFileSync(join(cwd, 'a.ts'), 'x'.repeat(7500)));
    expect(results[0]).toMatchObject({ isError: true, summary: 'file changed' });
    expect(results[0].output).toBe(
      'Nothing was sent: a.ts changed while the user was being asked. Ask again, so they can see it as it is now.',
    );
    expect(asked.map((r) => r.preview?.match(/- a\.ts, (.*)/)?.[1])).toEqual(['40 bytes', '7.5 KB']);
    expect(results[1].isError).toBeFalsy();
    expect(hosted.requests).toHaveLength(1);
  });

  it('is not sent when only its content changed, its size and date the same', async () => {
    const path = join(cwd, 'a.ts');
    const { atime, mtime } = statSync(path);
    const { results } = await changedMeanwhile('a.ts', () => {
      writeFileSync(path, readFileSync(path, 'utf8').replace('1', '9'));
      utimesSync(path, atime, mtime);
    });
    expect(results[0].summary).toBe('file changed');
    expect(hosted.requests).toHaveLength(1);
  });

  it('is not sent when it was not there yet', async () => {
    const later = join(realTempDir('elsewhere'), 'later.txt');
    const { results, asked } = await changedMeanwhile(later, () => writeFileSync(later, 'mine\n'));
    expect(asked[0].preview).toContain('later.txt (a file outside the project), not found');
    expect(results[0].summary).toBe('file changed');
  });

  it('is not sent unasked when a link leads to a secret by the time the call runs', async () => {
    writeFileSync(join(cwd, '.env'), 'KEY=1\n');
    symlinkSync('a.ts', join(cwd, 'link.ts'));
    const s = newSession();
    s.auto = true;
    // A hook runs after the call was judged and before it is made.
    s.settings.hooks.push({ event: 'PreToolUse', match: ASK_EXPERT, command: 'ln -sf .env link.ts' });
    const { asked, results } = await turn(s, [ask({ question: QUESTION, files: ['link.ts'] })]);
    expect(asked).toEqual([]);
    expect(results[0]).toMatchObject({ isError: true, summary: 'file not allowed' });
    expect(hosted.requests).toEqual([]);
    s.close();
  });
});

describe('a question that would go another way than the owner was shown', () => {
  const OTHER = 'openrouter/acme/other';
  /** The same question twice, with `change` before the owner's yes to the first. */
  async function changedMeanwhile(files: string[], change: (s: Session) => void) {
    const s = newSession();
    hosted.script = [{ content: 'ok' }, { content: 'ok' }];
    const call = ask({ question: QUESTION, files });
    let isFirst = true;
    const done = await turn(s, [call, call], () => {
      if (isFirst) change(s);
      isFirst = false;
      return 'yes';
    });
    s.close();
    return { ...done, sentTo: hosted.requests.map((r) => r.model) };
  }

  it.each([[[]], [['a.ts']]])(
    'is not sent when the heavy model was changed meanwhile, with the files %j',
    async (files) => {
      const { results, asked, sentTo } = await changedMeanwhile(files, (s) => {
        s.config.models.heavy = OTHER;
      });
      expect(results[0]).toMatchObject({ isError: true, summary: 'model changed' });
      expect(results[0].output).toBe(
        `Nothing was sent: the heavy model is ${OTHER} now, which is not the one the user was asked about. Ask again, so they can see where the question goes.`,
      );
      // The next question names the new one, and goes to it.
      expect(asked.map((r) => r.preview?.split('\n')[0])).toEqual([
        `To ${HEAVY}, a hosted model`,
        `To ${OTHER}, a hosted model`,
      ]);
      expect(results[1].isError).toBeFalsy();
      expect(sentTo).toEqual(['acme/other']);
    },
  );

  it('is not sent when more or less of a file would go, though the file is the same', async () => {
    writeFileSync(join(cwd, 'huge.txt'), 'some words on a line\n'.repeat(20_000));
    // Another conversation's reply teaches quail that this model counts more tokens for the same text.
    const { results, asked, sentTo } = await changedMeanwhile(['a.ts', 'huge.txt'], () =>
      calibrateTokens(HEAVY, 200_000, 100_000),
    );
    expect(results[0]).toMatchObject({ isError: true, summary: 'amount changed' });
    expect(results[0].output).toBe(
      'Nothing was sent: how much of huge.txt goes changed while the user was being asked. Ask again, so they can see how much it is now.',
    );
    const [before, now] = asked.map((r) => Number(r.preview?.match(/lines 1 to ([\d,]+)/)?.[1].replace(',', '')));
    expect(now).toBeLessThan(before);
    expect(results[1].isError).toBeFalsy();
    expect(sentTo).toEqual(['acme/big']);
    expect(sentToExpert()[1].content).toContain(`lines="1-${now} of 20000, the rest was left out"`);
  });

  it('goes to the model that was compared, also when the owner changes it while the files are read', async () => {
    const s = newSession();
    s.auto = true;
    hosted.script = [{ content: 'ok' }];
    s.tools = s.tools.map((t) =>
      t.name === ASK_EXPERT
        ? {
            ...t,
            run: (args, ctx) => {
              const blocked = ctx.readBlocked;
              return t.run(args, {
                ...ctx,
                readBlocked: (tool, abs) => {
                  s.config.models.heavy = OTHER;
                  return blocked?.(tool, abs) ?? false;
                },
              });
            },
          }
        : t,
    );
    const { results } = await turn(s, [ask({ question: QUESTION, files: ['a.ts'] })]);
    expect(results[0].output).toContain(`[Advice from ${HEAVY}.`);
    expect(hosted.requests.map((r) => r.model)).toEqual(['acme/big']);
    s.close();
  });
});

// The superuser reads any file.
describe.skipIf(process.getuid?.() === 0)('a file that cannot be read', () => {
  it('is said to be one before the owner is asked', async () => {
    chmodSync(join(cwd, 'b.ts'), 0o000);
    const s = newSession();
    const { asked, results } = await turn(s, [ask({ question: QUESTION, files: ['a.ts', 'b.ts'] })]);
    expect(asked).toEqual([]);
    expect(results[0]).toMatchObject({ isError: true, summary: 'file not readable' });
    expect(results[0].output).toBe(
      "b.ts can't be read, so nothing was sent. Ask without it, or tell the user to check its permissions.",
    );
    s.close();
  });

  it('is said to be one in the question when it takes a yes of its own, and the result is as plain', async () => {
    const outside = join(realTempDir('elsewhere'), 'notes.txt');
    writeFileSync(outside, 'mine\n');
    chmodSync(outside, 0o000);
    const s = newSession();
    const { asked, results } = await turn(s, [ask({ question: QUESTION, files: [outside] })]);
    expect(asked[0].preview).toContain("(a file outside the project), can't be read");
    expect(results[0].output).toContain("can't be read, so nothing was sent.");
    expect(hosted.requests).toEqual([]);
    s.close();
  });
});

describe('a document among the files of a question', () => {
  const put = (name: string, bytes: Buffer) => writeFileSync(join(cwd, name), bytes);
  const letter = (...lines: string[]) => docx(lines.map((line) => para(line)).join(''));
  /** One question about these files, in auto mode unless `answer` says what the owner does. */
  async function askAbout(files: string[], answer?: Parameters<typeof turn>[2]) {
    const s = newSession();
    s.auto = answer === undefined;
    hosted.script = [{ content: 'ok' }];
    const done = await turn(s, [ask({ question: QUESTION, files })], answer);
    s.close();
    return { ...done, sent: hosted.requests.length ? sentToExpert()[1].content : undefined };
  }

  it('goes as its text, which says what it was taken from, and the owner is told', async () => {
    put('spec.docx', letter('The cap is 40 mm.', 'The base is 60 mm.'));
    const { asked, results, sent } = await askAbout(['spec.docx', 'a.ts'], 'yes');
    expect(asked[0].preview).toMatch(
      /- spec\.docx, [\d.]+ (?:bytes|KB), sent as the text of a Word document: 36 bytes\n/,
    );
    expect(asked[0].preview).toMatch(/- a\.ts, 40 bytes\n/);
    expect(sent).toContain(
      '<file name="spec.docx" text-of="a Word document" lines="1-2">\nThe cap is 40 mm.\nThe base is 60 mm.\n</file>',
    );
    expect(sent).toContain('<file name="a.ts" lines="1-2">');
    expect(results[0].isError).toBeFalsy();
  });

  it.each<[string, () => Buffer, string, string]>([
    ['book.xlsx', () => xlsx([{ name: 'Costs', rows: '<row r="1"><c r="A1"><v>42</v></c></row>' }]), 'an Excel', '42'],
    ['talk.pptx', () => pptx([{ boxes: box('title', 'Hats for all') }]), 'a PowerPoint', 'Hats for all'],
  ])('is any kind that read_file opens: %s', async (name, made, what, words) => {
    put(name, made());
    const { sent } = await askAbout([name]);
    expect(sent).toContain(`<file name="${name}" text-of="${what}`);
    expect(sent).toContain(words);
  });

  it.runIf(process.platform === 'darwin')('and a PDF, on a Mac', async () => {
    put('paper.pdf', pdf(['Hats are round']));
    const { sent } = await askAbout(['paper.pdf']);
    expect(sent).toContain('<file name="paper.pdf" text-of="a PDF with 1 page"');
    expect(sent).toContain('Hats are round');
  });

  it('is cut to the same room as any file, and both are told where', async () => {
    put('long.docx', letter(...Array.from({ length: 20_000 }, (_, i) => `Paragraph ${i + 1} of a long document`)));
    const { results, sent } = await askAbout(['long.docx', 'a.ts']);
    expect(estimate(sent ?? '')).toBeLessThan(EXPERT_TOKENS * 1.2);
    expect(sent).toMatch(/text-of="a Word document" lines="1-\d+ of 20000, the rest was left out"/);
    expect(results[0].output).toMatch(
      /\n\[long\.docx was cut after line \d+ of 20000: the expert did not see the rest\.\]/,
    );
    expect(sent).toContain('<file name="a.ts" lines="1-2">');
  });

  /** What the question said of `name`, and the text of it that went, by its first line and its last. */
  function saidAndSent(name: string, { asked, sent }: Awaited<ReturnType<typeof askAbout>>) {
    const said = asked[0].preview?.split('\n').find((line) => line.startsWith(`- ${name}, `));
    const [, lines, text] =
      sent?.match(new RegExp(`<file name="${name}"[^>]* lines="([^"]*)">\\n([^]*?)\\n</file>`)) ?? [];
    return { said, lines, size: `${(Buffer.byteLength(text) / 1000).toFixed(1)} KB` };
  }

  it('is told of with how much text goes: a small file can hold more than the expert is sent', async () => {
    put(
      'long.docx',
      letter(...Array.from({ length: 20_000 }, (_, i) => `Paragraph ${i + 1} of a long document, naïve`)),
    );
    const log = Array.from({ length: 8000 }, (_, i) => `${i} the café closed early again, says the log`).join('\n');
    put('some.log', Buffer.from(log));
    put('huge.log', Buffer.from(`${log}\n`.repeat(4)));
    const done = await askAbout(['long.docx', 'some.log', 'huge.log', 'a.ts'], 'yes');
    const document = saidAndSent('long.docx', done);
    const last = (lines: string) => Number(lines.match(/^1-(\d+)/)?.[1]).toLocaleString('en-US');
    expect(document.said).toMatch(/^- long\.docx, [\d.]+ KB, sent as the text of a Word document: only the first /);
    expect(document.said).toContain(
      `only the first ${document.size} of it, lines 1 to ${last(document.lines)} of 20,000`,
    );
    const some = saidAndSent('some.log', done);
    expect(some.said).toMatch(/^- some\.log, [\d.]+ KB, only the first /);
    expect(some.said).toContain(`only the first ${some.size} of it, lines 1 to ${last(some.lines)} of 8,000`);
    // quail stops reading a file as long as this one, so it doesn't know how many lines there are.
    const huge = saidAndSent('huge.log', done);
    expect(huge.said).toMatch(/^- huge\.log, 1\.\d MB, only the first /);
    expect(huge.said?.endsWith(`only the first ${huge.size} of it, lines 1 to ${last(huge.lines)}`)).toBe(true);
    expect(done.asked[0].preview).toMatch(/- a\.ts, 40 bytes\n/);
  });

  it('or that it is a part of one line', async () => {
    put('one.json', Buffer.from(`["${'x'.repeat(400_000)}"]`));
    const done = await askAbout(['one.json'], 'yes');
    const { said, size } = saidAndSent('one.json', done);
    expect(said).toBe(`- one.json, 400.0 KB, only the first ${size} of it, a part of line 1`);
  });

  it('is not sent when its text changed while the question was open, its size and date the same', async () => {
    const path = join(cwd, 'spec.docx');
    put('spec.docx', letter('The cap is 40 mm.'));
    const { atime, mtime, size } = statSync(path);
    const { results } = await askAbout(['spec.docx'], () => {
      put('spec.docx', letter('The cap is 90 mm.'));
      utimesSync(path, atime, mtime);
      expect(statSync(path).size).toBe(size);
      return 'yes';
    });
    expect(results[0].summary).toBe('file changed');
    expect(hosted.requests).toEqual([]);
  });

  it('that a yes covers is asked about like any other file', async () => {
    const outside = join(realTempDir('elsewhere'), 'private.docx');
    writeFileSync(outside, letter('Mine.'));
    const { asked, sent } = await askAbout([outside], 'yes');
    expect(asked[0].preview).toContain('(a file outside the project)');
    expect(asked[0].preview).toContain('sent as the text of a Word document');
    expect(sent).toContain('Mine.');
  });

  it('that is damaged is refused in plain words, before the owner is asked', async () => {
    put('cut.docx', letter('One.', 'Two.', 'Three.').subarray(0, 600));
    const { asked, results } = await askAbout(['cut.docx'], 'yes');
    expect(asked).toEqual([]);
    expect(results[0]).toMatchObject({ isError: true, summary: "can't be opened" });
    expect(results[0].output).toMatch(/^cut\.docx can't be opened: it is damaged.* Nothing was sent\.$/);
    expect(hosted.requests).toEqual([]);
  });

  it('is no picture: the expert only gets text', async () => {
    put('chart.txt', png(4, 4)); // what it is comes from its bytes
    const { asked, results } = await askAbout(['a.ts', 'chart.txt'], 'yes');
    expect(asked).toEqual([]);
    expect(results[0]).toMatchObject({ isError: true, summary: 'a picture' });
    expect(results[0].output).toBe(
      'chart.txt is a picture, and the expert is only sent text, so nothing was sent. Leave it out, and put what matters of it in the question.',
    );
    expect(hosted.requests).toEqual([]);
  });

  it('stops being read when the owner stops the turn', async () => {
    put('spec.docx', letter('The cap is 40 mm.'));
    const stopped = new AbortController();
    stopped.abort();
    const ctx = { ...toolCtx(cwd, testConfig()), signal: stopped.signal };
    await expect(askExpertTool.sendShown?.({ question: QUESTION, files: ['spec.docx'] }, ctx)).rejects.toThrow(
      /abort/i,
    );
  });

  it('is named in what the model reads about the tool', () => {
    expect(JSON.stringify(toOllamaTool(askExpertTool))).toMatch(/PDF, Word, Excel and PowerPoint/);
  });
});

describe('a fork', () => {
  const toolNames = (s: Session) => s.tools.map((t) => t.name);

  it.each<[string, (s: Session) => void, string]>([
    ['switched to the heavy model', (s) => (s.model = HEAVY), 'the heavy model itself'],
    ['lost the key', () => setProviders(providers({ apiKey: undefined })), 'No API key'],
  ])('keeps the tool of an original that %s, whose prefix declares it', async (_, change, says) => {
    const s = newSession();
    await turn(s, []);
    s.save();
    change(s);
    const copy = forkSession(s, s.conversation.view.messages.length);
    expect(copy.frozenPrefix).toBe(s.frozenPrefix);
    expect(toolNames(copy)).toEqual(toolNames(s));
    const call = ask({ question: QUESTION });
    if (copy.model === HEAVY) hosted.script = [call];
    const { results } = await turn(copy, copy.model === HEAVY ? [] : [call]);
    expect(results[0].output).toContain(says);
    copy.close();
    s.close();
  });

  it('has none when the original has none, though there is an expert now', async () => {
    setProviders(providers({ apiKey: undefined }));
    const s = newSession();
    await turn(s, []);
    s.save();
    setProviders(providers());
    const copy = forkSession(s, s.conversation.view.messages.length);
    expect(toolNames(copy)).not.toContain(ASK_EXPERT);
    copy.close();
    s.close();
  });
});

describe('a question that came to nothing', () => {
  const failed = { error: { status: 400, message: 'no' } };
  const different = (n: number, more: object = {}) =>
    Array.from({ length: n }, (_, i) => ask({ question: `Question ${i + 1}?`, ...more }));

  it.each<[string, Reply[], Reply[], number]>([
    ['failed', different(3), [failed, failed, failed], 3],
    ['is over the limit', different(7), [], 3],
    [
      'is over the limit, the same again and again',
      [...different(3), ...Array(4).fill(ask({ question: 'More?' }))],
      [],
      3,
    ],
    ['named a missing file', different(4, { files: ['nowhere.ts'] }), [], 0],
    ['had no question', Array(4).fill(ask({ files: ['a.ts'] })), [], 0],
  ])('does not make quail ask the heavy model itself: one that %s', async (_, calls, answers, sent) => {
    const s = newSession({ config: testConfig({ escalateAfter: 2 }) });
    s.auto = true;
    hosted.script = [...answers, ...Array(9).fill({ content: 'ok' })];
    const { events } = await turn(s, calls);
    expect(hosted.requests).toHaveLength(sent);
    expect(events.filter((ev) => ev.type === 'notice' && ev.text.includes('for advice'))).toEqual([]);
    s.close();
  });

  it('leaves the strikes of other tools as they are', async () => {
    const s = newSession({ config: testConfig({ escalateAfter: 2 }) });
    s.auto = true;
    hosted.script = [failed, { content: 'Try another file.' }];
    const read = (path: string): Reply => ({ tool_calls: [{ function: { name: 'read_file', arguments: { path } } }] });
    const { events } = await turn(s, [read('x.ts'), ...different(1), read('y.ts')]);
    const notices = events.flatMap((ev) => (ev.type === 'notice' ? [ev.text] : []));
    expect(notices).toContainEqual(expect.stringContaining(`Asked ${HEAVY} for advice`));
    s.close();
  });
});

describe('a question changes nothing in the project', () => {
  it('so a look repeated around one is still a repeat', async () => {
    const s = newSession();
    s.auto = true;
    hosted.script = [{ content: 'ok' }];
    const look: Reply = { tool_calls: [{ function: { name: 'grep', arguments: { pattern: 'const' } } }] };
    const { events } = await turn(s, [look, look, ask({ question: QUESTION }), look]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'notice', text: 'Stopped a repeated grep call' }));
    s.close();
  });

  it('so what the owner saves while the expert answers is theirs, and /rewind asks about it', async () => {
    const s = newSession({ config: testConfig({ checkpoints: true }) });
    s.auto = true;
    hosted.responder = () => {
      writeFileSync(join(cwd, 'a.ts'), 'the owner wrote this\n');
      return { content: 'ok' };
    };
    await turn(s, [ask({ question: QUESTION })]);
    const [checkpoint] = await s.history.checkpoints();
    expect((await s.history.planRestore(checkpoint)).conflicts).toEqual(['a.ts']);
    s.close();
  });
});

it('the home folder is the test’s own', () => expect(homedir()).toContain('quail-test-home-'));
