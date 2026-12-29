import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type RecorderContext, RequestRecorder } from '../src/agent/recorder';
import { unwrapCall } from '../src/agent/request';
import { TurnSpending } from '../src/agent/spending';
import { backendFor, type Stats } from '../src/llm/client';
import { onTelemetry, SessionPerf, setTelemetry, type TelemetryRecord } from '../src/telemetry';
import { readFileTool } from '../src/tools/fs';

/** A host no test server listens on: the recorder only uses it to pick a backend. */
const HOST = 'http://127.0.0.1:9';

let records: TelemetryRecord[] = [];
let off: () => void;
beforeAll(() => {
  setTelemetry(false); // keep records in memory: the sink below sees them either way
  off = onTelemetry((r) => records.push(r));
});
afterAll(() => off());
beforeEach(() => {
  records = [];
  vi.restoreAllMocks();
});

function stats(promptTokens: number, cachedTokens = 0): Stats {
  return {
    promptTokens,
    evalTokens: 5,
    tokensPerSec: 10,
    seconds: 1,
    recoveredCalls: 0,
    metrics: {
      backend: 'ollama',
      promptTokens,
      cachedTokens,
      cachedEstimated: false,
      evaluatedTokens: promptTokens - cachedTokens,
      prefillMs: 10,
      decodeTokens: 5,
      decodeMs: 50,
      reasoningTokens: 0,
      loadMs: 0,
      reloaded: false,
      wallMs: 100,
      ttftMs: 20,
    },
  };
}

function recorder(over: Partial<RecorderContext> = {}) {
  const ctx: RecorderContext = {
    id: 's1',
    turns: 1,
    model: 'small',
    mode: 'code',
    host: HOST,
    ephemeral: false,
    nextStep: 'user',
    think: false,
    perf: new SessionPerf(),
    spending: new TurnSpending(),
    lineage: 1,
    ...over,
  };
  return { ctx, rec: new RequestRecorder(() => ctx) };
}

const sys: Message = { role: 'system', content: 'you are quail' };
const user = (content: string): Message => ({ role: 'user', content });
const reply: Message = { role: 'assistant', content: 'ok' };
const tools = new Map([[readFileTool.name, readFileTool]]);

describe('RequestRecorder', () => {
  it('returns the previous request when the new one extends it, and names the message where one breaks', () => {
    vi.spyOn(backendFor(HOST, 'small').backend, 'templateHash').mockResolvedValue(undefined);
    const { rec } = recorder();
    const first = [sys, user('a')];
    expect(rec.record(first, [], stats(100), reply, tools, 0)).toBeUndefined();
    const extended = rec.record([...first, reply, user('b')], [], stats(120, 100), reply, tools, 1);
    expect(extended?.promptTokens).toBe(100);
    expect(records[1].prefixBreak).toBeUndefined();
    rec.record([sys, user('changed'), reply, user('b')], [], stats(120), reply, tools, 2);
    expect(records[2].prefixBreak).toBe(1);
  });

  it('compares and counts the reasoning that went along with a reply as well', () => {
    vi.spyOn(backendFor(HOST, 'small').backend, 'templateHash').mockResolvedValue(undefined);
    const { rec } = recorder();
    const own = new Map([[2, [{ type: 'reasoning.text', text: 'hm', signature: 's'.repeat(8000) }]]]);
    const send = (msgs: Message[], carried?: typeof own) =>
      rec.record(msgs, [], stats(100), reply, tools, 0, undefined, undefined, undefined, undefined, carried);
    const first = [sys, user('a'), reply, user('b')];
    send(first, own);
    expect(send([...first, reply, user('c')], own)).toBeDefined();
    expect(send([...first, reply, user('c')])).toBeUndefined();
    expect(records.map((r) => r.prefixBreak)).toEqual([undefined, undefined, 2]);
    expect(records[1].requestHash).not.toBe(records[2].requestHash);
    expect(records[1].ownPromptTokens! - records[2].ownPromptTokens!).toBeGreaterThan(1000);
  });

  it('does not call a rewritten history (a new lineage) a prefix break', () => {
    vi.spyOn(backendFor(HOST, 'small').backend, 'templateHash').mockResolvedValue(undefined);
    const { ctx, rec } = recorder();
    rec.record([sys, user('a')], [], stats(100), reply, tools, 0);
    ctx.lineage = 2;
    expect(rec.unseen([sys, user('b')]).fresh).toHaveLength(2);
    expect(rec.record([sys, user('b')], [], stats(100), reply, tools, 1)).toBeUndefined();
    expect(records[1].prefixBreak).toBeUndefined();
  });

  it('reads a missing cache figure as a full re-read only when the prefill time shows one', () => {
    vi.spyOn(backendFor(HOST, 'small').backend, 'templateHash').mockResolvedValue(undefined);
    /** What a request sent after one it extends is recorded as, when the server said nothing about its cache. */
    const second = (prefillMs: number, ttftMs: number) => {
      const { ctx, rec } = recorder();
      const silent = (promptTokens: number): Stats => {
        const s = stats(promptTokens);
        return { ...s, metrics: { ...s.metrics, cachedEstimated: true, prefillMs, ttftMs } };
      };
      rec.record([sys, user('a')], [], silent(2000), reply, tools, 0);
      rec.record([sys, user('a'), reply, user('b')], [], silent(2100), reply, tools, 1);
      return ctx.perf.fullReprocesses;
    };
    // A hosted API: its prefill time is only the time to the first token, so nothing was measured.
    expect(second(400, 400)).toBe(0);
    // An Ollama that doesn't count: the prefill it timed was as slow as reading everything.
    expect(second(400, 450)).toBe(1);
  });

  it('counts only the messages after the last request as unseen, and the tools before the first one', () => {
    vi.spyOn(backendFor(HOST, 'small').backend, 'templateHash').mockResolvedValue(undefined);
    const { rec } = recorder();
    expect(rec.unseen([sys, user('a')])).toEqual({ fresh: [sys, user('a')], first: true });
    rec.record([sys, user('a')], [], stats(100), reply, tools, 0);
    expect(rec.unseen([sys, user('a'), reply, user('b')])).toEqual({ fresh: [reply, user('b')], first: false });
  });

  it('looks up the chat-template hash once per model and puts it on later records', async () => {
    const lookup = vi.spyOn(backendFor(HOST, 'small').backend, 'templateHash').mockResolvedValue('abc123');
    const { rec } = recorder();
    rec.record([sys, user('a')], [], stats(100), reply, tools, 0);
    await Promise.resolve();
    rec.record([sys, user('a'), reply, user('b')], [], stats(120), reply, tools, 1);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(records[0].templateHash).toBeUndefined();
    expect(records[1].templateHash).toBe('abc123');
  });

  it('survives a failed chat-template lookup: no unhandled rejection, and the records go on without a hash', async () => {
    vi.spyOn(backendFor(HOST, 'small').backend, 'templateHash').mockRejectedValue(new Error('server went away'));
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { rec } = recorder();
      rec.record([sys, user('a')], [], stats(100), reply, tools, 0);
      await new Promise((r) => setTimeout(r, 10));
      rec.record([sys, user('a'), reply, user('b')], [], stats(120), reply, tools, 1);
      expect(unhandled).not.toHaveBeenCalled();
      expect(records[1].templateHash).toBeUndefined();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('counts tool calls that name no tool or fail their schema as parse failures', () => {
    vi.spyOn(backendFor(HOST, 'small').backend, 'templateHash').mockResolvedValue(undefined);
    const { rec } = recorder();
    const calls: Message = {
      role: 'assistant',
      content: '',
      tool_calls: [
        { function: { name: 'read_file', arguments: { path: 'a.txt' } } },
        { function: { name: 'read_file', arguments: {} } },
        { function: { name: 'no_such_tool', arguments: {} } },
        { function: { name: 'call_tool', arguments: { name: 'read_file', arguments: { path: 'b' } } } },
      ],
    };
    rec.record([sys, user('a')], [], stats(100), calls, tools, 0);
    expect(records[0].parseFailures).toBe(2);
  });

  it('records a watchdog trip with no server metrics, and treats the next request as a fresh start', () => {
    vi.spyOn(backendFor(HOST, 'small').backend, 'templateHash').mockResolvedValue(undefined);
    const { rec, ctx } = recorder({ nextStep: 'tool' });
    rec.record([sys, user('a')], [], stats(100), reply, tools, 0);
    rec.trip(1, true, 'timeout', 3000);
    expect(records[1]).toMatchObject({ watchdog: 'timeout', wallMs: 3000, promptTokens: 0, stepType: 'tool' });
    expect(ctx.perf.watchdogTrips).toBe(1);
    rec.record([sys, user('other')], [], stats(100), reply, tools, 2);
    expect(records[2].prefixBreak).toBeUndefined();
  });
});

describe('unwrapCall', () => {
  it('unwraps call_tool into the call it stands for, and leaves other calls alone', () => {
    expect(unwrapCall('read_file', { path: 'a' })).toEqual({ name: 'read_file', args: { path: 'a' } });
    expect(unwrapCall('call_tool', '{"name":"grep","arguments":{"pattern":"x"}}')).toEqual({
      name: 'grep',
      args: { pattern: 'x' },
    });
  });

  it('gives a call_tool without a name the empty name, so it takes the unknown-tool path', () => {
    expect(unwrapCall('call_tool', {})).toEqual({ name: '', args: {} });
  });
});
