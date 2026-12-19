import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Checks, type Config, DEFAULTS } from '../src/config';
import { onTelemetry, type TelemetryRecord } from '../src/telemetry';
import { FakeOllama } from './fake-ollama';

const fake = new FakeOllama();

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => fake.reset());

async function session(checks: Partial<Checks> = {}) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false, ...checks },
    // These tests are about the handover; a consult (the default) is test/consult.test.ts's.
    escalation: 'handover',
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
  const s = createSession({ config, mode: 'code', cwd: mkdtempSync(join(tmpdir(), 'quail-proj-')), model: 'small' });
  s.auto = true;
  return s;
}

async function run(s: Awaited<ReturnType<typeof session>>, input: string) {
  for await (const _ of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' }));
}

const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const failingTest = call('run_command', { command: 'echo "AssertionError: expected 2, got 3"; exit 1' });
/** Edit lru.py, fail, edit it again, fail again: the loop the nudge is for. */
const loop = () => [
  call('write_file', { path: 'lru.py', content: 'x = 1\n' }),
  failingTest,
  call('write_file', { path: './lru.py', content: 'x = 2\n' }),
  failingTest,
  { content: 'giving up' },
];
const toolResults = (s: Awaited<ReturnType<typeof session>>) =>
  s.conversation.view.messages.filter((m) => m.role === 'tool').map((m) => m.content);

describe('stuck nudge (checks.stuckNudge)', () => {
  it('appends the note to the second failed run after edits to the same file, once', async () => {
    const s = await session({ stuckNudge: true });
    const records: TelemetryRecord[] = [];
    const off = onTelemetry((r) => r.session === s.id && records.push(r));
    fake.script = [...loop().slice(0, -1), call('write_file', { path: 'lru.py', content: 'x = 3\n' }), failingTest];
    fake.script.push({ content: 'giving up' });
    await run(s, 'fix lru.py');
    off();
    const results = toolResults(s);
    const nudged = results.filter((r) => r.includes('[quail] The command failed again'));
    expect(nudged).toHaveLength(1);
    expect(results[3]).toContain('AssertionError: expected 2, got 3');
    expect(results[3]).toMatch(
      /AssertionError[\s\S]*\n\n\[quail\] The command failed again after you edited lru\.py\.\nBefore editing again: find what failed in the output above \(the error or failing check\), re-read lru\.py,/,
    );
    expect(results[1]).not.toContain('[quail]');
    const flagged = records.flatMap((r) => r.tools ?? []).filter((t) => t.stuckNudge);
    expect(flagged).toEqual([{ tool: 'run_command', ok: false, kind: 'command_failed', stuckNudge: true }]);
  });

  it('keeps the system prompt and tool schemas byte-identical across steps', async () => {
    const s = await session({ stuckNudge: true });
    fake.script = loop();
    await run(s, 'fix lru.py');
    expect(fake.requests.length).toBeGreaterThan(3);
    expect(toolResults(s).filter((r) => r.includes('[quail] The command failed again'))).toHaveLength(1);
    const first = fake.requests[0];
    for (const r of fake.requests) {
      expect(JSON.stringify(r.tools)).toBe(JSON.stringify(first.tools));
      expect(r.messages[0]).toEqual(first.messages[0]);
    }
  });

  it('is off by default and leaves tool results as they were', async () => {
    const offSession = await session();
    fake.script = loop();
    await run(offSession, 'fix lru.py');
    const offResults = toolResults(offSession);
    expect(offResults.some((r) => r.includes('[quail]'))).toBe(false);
    expect(offResults[3]).toMatch(/AssertionError: expected 2, got 3\n\[exit 1\]$/);
  });
});
