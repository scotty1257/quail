import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { routeThinking } from '../src/agent/think';
import { type Checks, type Config, DEFAULTS } from '../src/config';
import { onTelemetry, type TelemetryRecord } from '../src/telemetry';
import { statsByModel } from '../src/telemetry/perf';
import { FakeOllama } from './fake-ollama';
import { isRunInSandbox } from './own-sandbox';

const fake = new FakeOllama();

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => fake.reset());

async function session(
  mode: 'code' | 'chat',
  checks: Partial<Checks> = {},
  cwd = mkdtempSync(join(tmpdir(), 'quail-proj-')),
) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false, ...checks },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
  const s = createSession({ config, mode, cwd, model: 'small' });
  s.auto = true;
  return s;
}

async function run(s: Awaited<ReturnType<typeof session>>, input: string) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}

const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const harness = (s: Awaited<ReturnType<typeof session>>, tag: string) =>
  s.conversation.view.messages.filter((m) => m.role === 'user' && m.content.startsWith(tag));
const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
/** The notice event whose text starts with `start`. */
const noticeStarting = (evs: AgentEvent[], start: string) =>
  evs.find((e) => e.type === 'notice' && e.text.startsWith(start));

// Whole turns in code mode, some followed by a check command: over 5 s on a busy Mac.
describe('finish gate (checks.finishGate)', { timeout: 20_000 }, () => {
  it('sends an editing turn back once to check its work, then lets it finish', async () => {
    const s = await session('code', { finishGate: true });
    fake.script = [
      call('write_file', { path: 'x.txt', content: 'x' }),
      { content: 'done' },
      { content: 'checked: x.txt:1 has it. done' },
    ];
    const evs = await run(s, 'make x.txt');
    expect(harness(s, '[finish check]')).toHaveLength(1);
    expect(fake.requests).toHaveLength(3);
    expect(fake.requests[2].messages.at(-1)!.content).toMatch(/^\[finish check\] Before you finish/);
    expect(notices(evs).some((n) => /^Finish check/.test(n))).toBe(true);
    // A step quail takes on its own, not a problem: the clients draw it as information.
    expect(noticeStarting(evs, 'Finish check')).toMatchObject({ tone: 'info' });
    expect(s.conversation.view.messages.at(-1)!.content).toBe('checked: x.txt:1 has it. done');
  });

  it('fires at most once a turn, even when the check leads to more edits', async () => {
    const s = await session('code', { finishGate: true });
    fake.script = [
      call('write_file', { path: 'x.txt', content: 'x' }),
      { content: 'done' },
      call('write_file', { path: 'x.txt', content: 'y' }),
      { content: 'fixed, done' },
    ];
    await run(s, 'make x.txt');
    expect(harness(s, '[finish check]')).toHaveLength(1);
    expect(s.conversation.view.messages.at(-1)!.content).toBe('fixed, done');
  });

  it('fires again on the next turn that edits', async () => {
    const s = await session('code', { finishGate: true });
    fake.script = [call('write_file', { path: 'x.txt', content: 'x' }), { content: 'done' }, { content: 'ok' }];
    await run(s, 'make x.txt');
    fake.script = [call('write_file', { path: 'y.txt', content: 'y' }), { content: 'done' }, { content: 'ok' }];
    await run(s, 'make y.txt');
    expect(harness(s, '[finish check]')).toHaveLength(2);
  });

  it('leaves a read-only turn alone', async () => {
    const s = await session('code', { finishGate: true });
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    fake.script = [call('read_file', { path: 'a.txt' }), { content: 'It says hello.' }];
    await run(s, 'what is in a.txt?');
    expect(harness(s, '[finish check]')).toHaveLength(0);
    expect(fake.requests).toHaveLength(2);
  });

  it('is off by default', async () => {
    const s = await session('code');
    fake.script = [call('write_file', { path: 'x.txt', content: 'x' }), { content: 'done' }];
    await run(s, 'make x.txt');
    expect(harness(s, '[finish check]')).toHaveLength(0);
    expect(fake.requests).toHaveLength(2);
  });

  it.skipIf(isRunInSandbox)('runs after verify passes, so verify checks the fixes the gate leads to', async () => {
    const s = await session('code', { finishGate: true, verify: 'test -f ok.txt', maxRounds: 3 });
    fake.script = [
      call('write_file', { path: 'x.txt', content: 'x' }),
      { content: 'done' }, // verify fails: no ok.txt
      call('write_file', { path: 'ok.txt', content: 'k' }),
      { content: 'done again' }, // verify passes, then the finish check
      call('write_file', { path: 'x.txt', content: 'better' }),
      { content: 'checked, done' }, // verify runs again on the fix and passes
    ];
    const evs = await run(s, 'go');
    const tags = s.conversation.view.messages
      .filter((m) => m.role === 'user')
      .map((m) => m.content.match(/^\[([^\]]+)\]/)?.[1])
      .filter(Boolean);
    expect(tags).toEqual(['automatic check', 'finish check']);
    // Each is stored with its kind, so no count reads the tags.
    const kinds = s.conversation.view.messages.filter((m) => m.role === 'user').map((m) => m.kind);
    expect(kinds).toEqual(['owner', 'harness', 'harness']);
    const checks = evs.filter((e) => e.type === 'tool_end' && e.name === 'check');
    expect(checks).toHaveLength(3);
    expect(s.conversation.view.messages.at(-1)!.content).toBe('checked, done');
  });

  it('only applies in code mode', async () => {
    const s = await session('chat', { finishGate: true });
    fake.script = [{ content: 'hi there' }];
    await run(s, 'hello');
    expect(harness(s, '[finish check]')).toHaveLength(0);
  });

  it('keeps the system prompt and tools byte-identical with the gate on or off', async () => {
    const off = await session('code');
    fake.script = [{ content: 'ok' }];
    await run(off, 'hi');
    const offReq = fake.requests[0];
    fake.reset();
    const on = await session('code', { finishGate: true }, off.cwd);
    fake.script = [{ content: 'ok' }];
    await run(on, 'hi');
    const onReq = fake.requests[0];
    expect(JSON.stringify(onReq.tools)).toBe(JSON.stringify(offReq.tools));
    expect(onReq.messages[0].role).toBe('system');
    expect(onReq.messages[0].content).toBe(offReq.messages[0].content);
  });
});

describe('continue after an announced step (checks.continueOnAnnounce)', { timeout: 20_000 }, () => {
  it('sends a reply that announces a step it did not take back to do it', async () => {
    const s = await session('code', { continueOnAnnounce: true });
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    fake.script = [
      { content: 'Let me read a.txt first.' },
      call('read_file', { path: 'a.txt' }),
      { content: 'It says hello.' },
    ];
    const evs = await run(s, 'what is in a.txt?');
    expect(harness(s, '[continue]')).toHaveLength(1);
    expect(fake.requests[1].messages.at(-1)!.content).toMatch(/^\[continue\] You said what you would do next/);
    expect(notices(evs).some((n) => /^Continue/.test(n))).toBe(true);
    expect(noticeStarting(evs, 'Continue')).toMatchObject({ tone: 'info' });
    expect(s.conversation.view.messages.at(-1)!.content).toBe('It says hello.');
  });

  it('fires at most twice a turn', async () => {
    const s = await session('code', { continueOnAnnounce: true });
    fake.script = [{ content: 'Let me look.' }, { content: 'Let me look.' }, { content: 'Let me look.' }];
    await run(s, 'go');
    expect(harness(s, '[continue]')).toHaveLength(2);
    expect(fake.requests).toHaveLength(3);
  });

  it('leaves a real summary alone', async () => {
    const s = await session('code', { continueOnAnnounce: true });
    fake.script = [{ content: "Fixed the parser. I'll leave the tests as they are." }];
    await run(s, 'go');
    expect(harness(s, '[continue]')).toHaveLength(0);
    expect(fake.requests).toHaveLength(1);
  });

  it('leaves plan mode alone', async () => {
    const s = await session('code', { continueOnAnnounce: true });
    s.planMode = true;
    fake.script = [{ content: 'Let me look at the parser first.' }];
    await run(s, 'plan a fix');
    expect(harness(s, '[continue]')).toHaveLength(0);
    expect(fake.requests).toHaveLength(1);
  });

  it('is off by default', async () => {
    const s = await session('code');
    fake.script = [{ content: 'Let me look.' }];
    await run(s, 'go');
    expect(harness(s, '[continue]')).toHaveLength(0);
    expect(fake.requests).toHaveLength(1);
  });

  it('only applies in code mode', async () => {
    const s = await session('chat', { continueOnAnnounce: true });
    fake.script = [{ content: 'Let me think about that.' }];
    await run(s, 'hello');
    expect(harness(s, '[continue]')).toHaveLength(0);
  });

  it('nudges before the finish gate, which then fires once the model really finishes', async () => {
    const s = await session('code', { continueOnAnnounce: true, finishGate: true });
    fake.script = [
      call('write_file', { path: 'x.txt', content: 'x' }),
      { content: 'Now I will run the tests.' },
      { content: 'done' },
      { content: 'checked, done' },
    ];
    await run(s, 'go');
    const tags = s.conversation.view.messages
      .filter((m) => m.role === 'user')
      .map((m) => m.content.match(/^\[([^\]]+)\]/)?.[1])
      .filter(Boolean);
    expect(tags).toEqual(['continue', 'finish check']);
    const kinds = s.conversation.view.messages.filter((m) => m.role === 'user').map((m) => m.kind);
    expect(kinds).toEqual(['owner', 'harness', 'harness']);
    expect(s.conversation.view.messages.at(-1)!.content).toBe('checked, done');
  });

  it('keeps the system prompt and tools byte-identical with the nudge on or off', async () => {
    const off = await session('code');
    fake.script = [{ content: 'ok' }];
    await run(off, 'hi');
    const offReq = fake.requests[0];
    fake.reset();
    const on = await session('code', { continueOnAnnounce: true, finishGate: true }, off.cwd);
    fake.script = [{ content: 'ok' }];
    await run(on, 'hi');
    expect(JSON.stringify(fake.requests[0].tools)).toBe(JSON.stringify(offReq.tools));
    expect(fake.requests[0].messages[0].content).toBe(offReq.messages[0].content);
  });
});

describe('telemetry for the finish nudges', () => {
  it('labels the steps they cause, so stats can tell them from verify failures', async () => {
    const records: TelemetryRecord[] = [];
    const off = onTelemetry((r) => records.push(r));
    try {
      const s = await session('code', { continueOnAnnounce: true, finishGate: true });
      fake.script = [
        call('write_file', { path: 'x.txt', content: 'x' }),
        { content: 'Now I will run the tests.' },
        { content: 'done' },
        { content: 'checked, done' },
      ];
      await run(s, 'go');
    } finally {
      off();
    }
    expect(records.map((r) => r.stepType)).toEqual(['user', 'tool', 'continue', 'finish_check']);
    expect(() => statsByModel(records)).not.toThrow();
    expect(statsByModel(records)[0].requests).toBe(4);
  });

  it('keeps thinking on for those steps, like the other steps that follow a harness message', () => {
    for (const step of ['finish_check', 'continue'] as const)
      expect(routeThinking({ enabled: true, step, policy: 'router', toggleUnsafe: false })).toBe(true);
  });
});

describe('try it (checks.tryIt)', () => {
  const tags = (s: Awaited<ReturnType<typeof session>>) =>
    s.conversation.view.messages
      .filter((m) => m.role === 'user')
      .map((m) => m.content.match(/^\[([^\]]+)\]/)?.[1])
      .filter(Boolean);

  it('sends a turn that edited UI files back once to run and use what it built', async () => {
    const s = await session('code', { tryIt: true });
    fake.script = [
      call('write_file', { path: 'index.html', content: '<h1>hi</h1>' }),
      { content: 'done' },
      { content: 'opened it, the heading shows. done' },
    ];
    const evs = await run(s, 'make a page');
    expect(harness(s, '[try it]')).toHaveLength(1);
    expect(fake.requests).toHaveLength(3);
    expect(fake.requests[2].messages.at(-1)!.content).toMatch(/^\[try it\] You changed UI files/);
    expect(fake.requests[2].messages.at(-1)!.content).toContain('screen');
    expect(notices(evs)).toContain('Try it: asked the model to run what it built and use it');
    expect(noticeStarting(evs, 'Try it')).toMatchObject({ tone: 'info' });
    expect(s.conversation.view.messages.at(-1)!.content).toBe('opened it, the heading shows. done');
  });

  it('counts an absolute path to a UI file in a project that sits under a tests folder', async () => {
    const cwd = join(mkdtempSync(join(tmpdir(), 'quail-')), 'tests', 'app');
    mkdirSync(join(cwd, 'src'), { recursive: true });
    const s = await session('code', { tryIt: true }, cwd);
    fake.script = [
      call('write_file', { path: join(cwd, 'src', 'App.tsx'), content: 'x' }),
      { content: 'done' },
      { content: 'tried it, done' },
    ];
    await run(s, 'build the app');
    expect(harness(s, '[try it]')).toHaveLength(1);
  });

  it('is off by default', async () => {
    const s = await session('code');
    fake.script = [call('write_file', { path: 'index.html', content: 'x' }), { content: 'done' }];
    await run(s, 'make a page');
    expect(harness(s, '[try it]')).toHaveLength(0);
    expect(fake.requests).toHaveLength(2);
  });

  it('leaves a turn that edited only non-UI files alone', async () => {
    const s = await session('code', { tryIt: true });
    fake.script = [call('write_file', { path: 'lib.ts', content: 'export {}' }), { content: 'done' }];
    await run(s, 'add lib');
    expect(harness(s, '[try it]')).toHaveLength(0);
    expect(fake.requests).toHaveLength(2);
  });

  it('leaves a turn that edited only a UI test file alone', async () => {
    const s = await session('code', { tryIt: true });
    fake.script = [call('write_file', { path: 'App.test.tsx', content: 'x' }), { content: 'done' }];
    await run(s, 'add a test');
    expect(harness(s, '[try it]')).toHaveLength(0);
  });

  it('only applies in code mode', async () => {
    const s = await session('chat', { tryIt: true });
    fake.script = [{ content: 'hi there' }];
    await run(s, 'hello');
    expect(harness(s, '[try it]')).toHaveLength(0);
  });

  it('leaves plan mode alone', async () => {
    const s = await session('code', { tryIt: true });
    s.planMode = true;
    fake.script = [call('write_file', { path: 'index.html', content: 'x' }), { content: 'Here is the plan.' }];
    await run(s, 'plan a page');
    expect(harness(s, '[try it]')).toHaveLength(0);
  });

  it('comes after the finish gate when both are on', async () => {
    const s = await session('code', { tryIt: true, finishGate: true });
    fake.script = [
      call('write_file', { path: 'App.tsx', content: 'x' }),
      { content: 'done' },
      { content: 'checked, done' },
      { content: 'tried it, done' },
    ];
    const evs = await run(s, 'build the app');
    expect(tags(s)).toEqual(['finish check', 'try it']);
    const ns = notices(evs);
    expect(ns.findIndex((n) => n.startsWith('Finish check'))).toBeLessThan(ns.findIndex((n) => n.startsWith('Try it')));
    expect(s.conversation.view.messages.at(-1)!.content).toBe('tried it, done');
  });

  it('fires once a turn, even when the model edits UI again after it', async () => {
    const s = await session('code', { tryIt: true });
    fake.script = [
      call('write_file', { path: 'index.html', content: 'x' }),
      { content: 'done' },
      call('write_file', { path: 'style.css', content: 'h1{}' }),
      { content: 'fixed the layout, done' },
    ];
    await run(s, 'make a page');
    expect(harness(s, '[try it]')).toHaveLength(1);
    expect(s.conversation.view.messages.at(-1)!.content).toBe('fixed the layout, done');
  });

  it('labels its step for telemetry and keeps thinking on for it', async () => {
    const records: TelemetryRecord[] = [];
    const off = onTelemetry((r) => records.push(r));
    try {
      const s = await session('code', { tryIt: true });
      fake.script = [call('write_file', { path: 'index.html', content: 'x' }), { content: 'done' }, { content: 'ok' }];
      await run(s, 'go');
    } finally {
      off();
    }
    expect(records.map((r) => r.stepType)).toEqual(['user', 'tool', 'try_it']);
    expect(routeThinking({ enabled: true, step: 'try_it', policy: 'router', toggleUnsafe: false })).toBe(true);
  });

  it('keeps the system prompt and tools byte-identical with it on or off', async () => {
    const off = await session('code');
    fake.script = [{ content: 'ok' }];
    await run(off, 'hi');
    const offReq = fake.requests[0];
    fake.reset();
    const on = await session('code', { tryIt: true }, off.cwd);
    fake.script = [{ content: 'ok' }];
    await run(on, 'hi');
    expect(JSON.stringify(fake.requests[0].tools)).toBe(JSON.stringify(offReq.tools));
    expect(fake.requests[0].messages[0].content).toBe(offReq.messages[0].content);
  });
});
