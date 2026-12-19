import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONSULT_SYSTEM, consultMessages } from '../src/agent/consult';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { onTelemetry, type TelemetryRecord } from '../src/telemetry';
import { FakeOpenAI } from './fake-openai';

/**
 * A stuck turn asks the heavy model for advice and carries on with the small model, instead of handing the turn over.
 * The consult sends the conversation to the heavy model, so it passes the handover's checks: the heavy model may be
 * hosted, and a conversation that read a secret is not sent out unasked.
 */

const tokens = (t: string) => Math.ceil(t.length / 4);

describe('consultMessages', () => {
  const history: Message[] = [
    { role: 'user', content: 'old task', kind: 'owner' } as Message,
    { role: 'assistant', content: 'old answer' },
    {
      role: 'user',
      content: '<context>\nCurrent time: noon\n</context>\n\nmake the tests pass',
      kind: 'owner',
    } as Message,
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ function: { name: 'run_command', arguments: { command: 'npm test' } } }],
    },
    { role: 'tool', content: 'FAIL test/app.test.js', tool_name: 'run_command' },
  ];

  it('asks with a fixed system line, the task, the last steps, the reason and the ask', () => {
    const [system, user] = consultMessages(history, 'kept getting the same output', 4000, tokens);
    expect(system).toEqual({ role: 'system', content: CONSULT_SYSTEM });
    expect(CONSULT_SYSTEM).toBe('You are advising a smaller model that is stuck on this task.');
    expect(user.role).toBe('user');
    expect(user.content).toContain('<task>\nmake the tests pass\n</task>');
    expect(user.content).not.toContain('old task');
    expect(user.content).not.toContain('Current time');
    expect(user.content).toContain('Assistant called run_command {"command":"npm test"}');
    expect(user.content).toContain('Output of run_command:\nFAIL test/app.test.js');
    expect(user.content).toContain('The smaller model kept getting the same output.');
    expect(
      user.content.endsWith(
        [
          'Say in one line what is going wrong.',
          'Then give at most 5 concrete next steps, each naming a file, a command or a line to read.',
        ].join('\n'),
      ),
    ).toBe(true);
  });

  it('fits the request in the budget', () => {
    const long: Message[] = [
      ...history,
      ...Array.from({ length: 40 }, (_, i) => ({ role: 'tool', content: `line ${i} `.repeat(300), tool_name: 'grep' })),
    ];
    const messages = consultMessages(long, 'commands kept failing', 2000, tokens);
    expect(tokens(messages.map((m) => m.content).join('\n'))).toBeLessThanOrEqual(2000);
    expect(messages[1].content).toContain('make the tests pass');
  });
});

const HOSTED = 'https://hosted.example';
const fake = new FakeOpenAI('llama');
let records: TelemetryRecord[] = [];
let off: () => void = () => undefined;

beforeAll(async () => {
  await fake.start();
});
afterAll(() => {
  fake.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => {
  fake.reset();
  setProviders({
    ...DEFAULT_PROVIDERS,
    fake: { baseUrl: `${fake.base}/v1`, apiKey: 'k' },
    hosted: { baseUrl: `${HOSTED}/v1`, apiKey: 'test-key' },
  });
  // The hosted provider's address goes to the fake server on this machine; nothing leaves it.
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return real(url.startsWith(HOSTED) ? fake.base + url.slice(HOSTED.length) : input, init);
  });
  records = [];
  off = onTelemetry((r) => records.push(r));
});
afterEach(() => {
  off();
  vi.unstubAllGlobals();
});

const FAILURE = 'FAIL test/app.test.js\n  ● renders › TypeError: total is undefined\n      at sum (src/App.js:10:15)';
const command = (c: string) => ({ name: 'run_command', arguments: { command: c } });
/** Four runs of a command that prints the same failure: the fourth is stopped, a loop that escalates at once. */
const loop = (from = 1, count = 4) => Array.from({ length: count }, (_, i) => command(`cat log.txt; : ${from + i}`));
const ADVICE = 'The test reads total before it is set.\n1. Read src/App.js line 10.';

interface TurnOptions {
  heavy?: string;
  escalation?: 'consult' | 'handover';
  egress?: string;
  askNetworkAfterSecrets?: boolean;
}

/** Runs a code-mode turn on fake/small; the fake server answers with `replies` in order, whichever model asks. */
async function turn(replies: Record<string, unknown>[], o: TurnOptions = {}) {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-consult-'));
  writeFileSync(join(cwd, 'log.txt'), `${FAILURE}\n`);
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    escalateAfter: 3,
    ...(o.escalation ? { escalation: o.escalation } : {}),
    permissions: { ...DEFAULTS.permissions, askNetworkAfterSecrets: o.askNetworkAfterSecrets ?? true },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false, stuckNudge: false },
    models: {
      ...DEFAULTS.models,
      code: 'fake/small',
      chat: 'fake/small',
      heavy: o.heavy ?? 'fake/heavy',
      fast: 'fake/small',
    },
  };
  const s = createSession({ config, mode: 'code', cwd, model: 'fake/small', egress: o.egress });
  s.auto = true;
  fake.script = replies;
  const evs: AgentEvent[] = [];
  for await (const e of s.run('make the tests pass', {
    signal: new AbortController().signal,
    approve: async () => 'yes',
  }))
    evs.push(e);
  return { s, evs };
}

const calls = (cs: { name: string; arguments: Record<string, unknown> }[]) =>
  cs.map((c) => ({ tool_calls: [{ function: c }] }));
const models = () => fake.requests.map((r) => r.model);
const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const escalations = (evs: AgentEvent[]) => evs.filter((e) => e.type === 'escalated');
type Sent = { role: string; content: string };
const sent = (i: number) => fake.requests[i].messages as Sent[];

describe('a stuck turn consults the heavy model', () => {
  it("adds the heavy model's advice and the turn stays on the small model", async () => {
    const { s, evs } = await turn([...calls(loop()), { content: ADVICE }, { content: 'done' }]);
    expect(models()).toEqual(['small', 'small', 'small', 'small', 'heavy', 'small']);
    expect(escalations(evs)).toEqual([]);
    expect(s.model).toBe('fake/small');
    expect(notices(evs)).toContain('Asked fake/heavy for advice (kept getting the same output).');
    // The consult is its own request: the fixed system line, no tools, none of the conversation's prefix.
    const consult = fake.requests[4];
    expect(sent(4)[0]).toEqual({ role: 'system', content: CONSULT_SYSTEM });
    expect(sent(4)[1].content).toContain('<task>\nmake the tests pass\n</task>');
    expect(consult.tools).toBeUndefined();
    // The advice rides as a harness message; the small model's next request extends its last one.
    const advice = s.conversation.view.messages.find((m) => m.content.startsWith('[advice from fake/heavy]'));
    expect(advice).toMatchObject({ role: 'user', kind: 'harness', content: `[advice from fake/heavy]\n${ADVICE}` });
    const before = sent(3).map((m) => JSON.stringify(m));
    expect(
      sent(5)
        .slice(0, before.length)
        .map((m) => JSON.stringify(m)),
    ).toEqual(before);
    expect(fake.requests[5].tools).toEqual(fake.requests[3].tools);
    expect(sent(5).at(-1)?.content).toBe(`[advice from fake/heavy]\n${ADVICE}`);
    // Telemetry records the consult under its own step type, on the heavy model.
    expect(records.find((r) => r.stepType === 'consult')).toMatchObject({ model: 'fake/heavy' });
    s.close();
  }, 20_000);

  it('consults at most once a turn: a second escalation hands over', async () => {
    const { s, evs } = await turn([...calls(loop()), { content: ADVICE }, ...calls(loop(5, 2)), { content: 'done' }]);
    expect(models()).toEqual(['small', 'small', 'small', 'small', 'heavy', 'small', 'small', 'heavy']);
    expect(notices(evs).filter((n) => n.startsWith('Asked'))).toHaveLength(1);
    expect(escalations(evs)).toEqual([
      { type: 'escalated', from: 'fake/small', to: 'fake/heavy', reason: 'kept getting the same output' },
    ]);
    s.close();
  }, 20_000);

  it('escalation = "handover" hands the turn over as before', async () => {
    const { s, evs } = await turn([...calls(loop()), { content: 'done' }], { escalation: 'handover' });
    expect(escalations(evs)).toEqual([
      { type: 'escalated', from: 'fake/small', to: 'fake/heavy', reason: 'kept getting the same output' },
    ]);
    expect(models()).toEqual(['small', 'small', 'small', 'small', 'heavy']);
    expect(records.some((r) => r.stepType === 'consult')).toBe(false);
    s.close();
  }, 20_000);

  it('a consult that fails says why, and the turn carries on', async () => {
    const failed = { error: { status: 401, message: 'invalid api key' } };
    const { s, evs } = await turn([...calls(loop()), failed, { content: 'done' }]);
    expect(notices(evs).some((n) => /^Couldn't get advice from fake\/heavy: .*invalid api key/.test(n))).toBe(true);
    expect(notices(evs)).not.toContain('fake/heavy gave no advice, so the turn carries on as it was.');
    expect(s.conversation.view.messages.some((m) => m.content.startsWith('[advice from'))).toBe(false);
    s.close();
  }, 20_000);

  it('a consult that gets no answer says so and the turn carries on', async () => {
    const { s, evs } = await turn([...calls(loop()), { content: '' }, { content: 'done' }]);
    expect(models()).toEqual(['small', 'small', 'small', 'small', 'heavy', 'small']);
    expect(notices(evs)).toContain('fake/heavy gave no advice, so the turn carries on as it was.');
    expect(s.conversation.view.messages.some((m) => m.content.startsWith('[advice from'))).toBe(false);
    s.close();
  }, 20_000);
});

describe('a consult passes the handover checks', () => {
  const TAINT = 'read a secret (~/.ssh/id_ed25519)';
  const refusal =
    "Didn't send this conversation to hosted/big: it read a secret (~/.ssh/id_ed25519), and hosted/big runs at hosted. Set [permissions] askNetworkAfterSecrets = false to allow it, or /clear to start fresh.";

  it('refuses a hosted heavy model after a secret was read', async () => {
    const { s, evs } = await turn([...calls(loop()), { content: 'done' }], { heavy: 'hosted/big', egress: TAINT });
    expect(models()).toEqual(['small', 'small', 'small', 'small', 'small']);
    expect(notices(evs)).toContain(refusal);
    expect(notices(evs).some((n) => n.startsWith('Asked'))).toBe(false);
    s.close();
  }, 20_000);

  it('a handover refuses the same way', async () => {
    const { s, evs } = await turn([...calls(loop()), { content: 'done' }], {
      heavy: 'hosted/big',
      egress: TAINT,
      escalation: 'handover',
    });
    expect(models()).toEqual(['small', 'small', 'small', 'small', 'small']);
    expect(escalations(evs)).toEqual([]);
    expect(notices(evs)).toContain(refusal);
    s.close();
  }, 20_000);

  it('askNetworkAfterSecrets = false lets the consult go', async () => {
    const { s, evs } = await turn([...calls(loop()), { content: ADVICE }, { content: 'done' }], {
      heavy: 'hosted/big',
      egress: TAINT,
      askNetworkAfterSecrets: false,
    });
    expect(models()).toEqual(['small', 'small', 'small', 'small', 'big', 'small']);
    expect(notices(evs)).toContain('Asked hosted/big for advice (kept getting the same output).');
    s.close();
  }, 20_000);

  it('a local heavy model may be consulted after a secret was read', async () => {
    const { s, evs } = await turn([...calls(loop()), { content: ADVICE }, { content: 'done' }], { egress: TAINT });
    expect(models()).toEqual(['small', 'small', 'small', 'small', 'heavy', 'small']);
    expect(notices(evs)).toContain('Asked fake/heavy for advice (kept getting the same output).');
    s.close();
  }, 20_000);

  it('never consults without an API key for a hosted heavy model', async () => {
    setProviders({
      ...DEFAULT_PROVIDERS,
      fake: { baseUrl: `${fake.base}/v1`, apiKey: 'k' },
      hosted: { baseUrl: `${HOSTED}/v1` },
    });
    const { s, evs } = await turn([...calls(loop()), { content: 'done' }], { heavy: 'hosted/big' });
    expect(models()).toEqual(['small', 'small', 'small', 'small', 'small']);
    expect(notices(evs).some((n) => n.startsWith('Asked'))).toBe(false);
    s.close();
  }, 20_000);
});
