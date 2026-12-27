import { afterEach, describe, expect, it } from 'vitest';
import { HOSTED_RETRIES, hostedRetryDelay, stepFailure } from '../src/agent/turn';
import { TurnState } from '../src/agent/turnstate';
import { DEFAULTS } from '../src/config';
import { BackendError } from '../src/llm/backend';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';

/** The rules for a failed model request, called directly now that they live outside Session. */
const live = new AbortController().signal;
const state = () => new TurnState(new Map());
afterEach(() => setProviders(DEFAULT_PROVIDERS));
const config = { ...structuredClone(DEFAULTS), startOllama: false };

describe('stepFailure', () => {
  it('redoes a cut-off reply and a rejected tool call once each', () => {
    const s = state();
    expect(stepFailure(new BackendError('cut', 'truncated'), s, live, config, 'small')).toBe('cut_off');
    expect(stepFailure(new BackendError('xml', 'bad_tool_call'), s, live, config, 'small')).toBe('bad_tool_call');
    s.badToolCallRetried = true;
    expect(() => stepFailure(new BackendError('xml', 'bad_tool_call'), s, live, config, 'small')).toThrow(/twice/);
  });

  it("waits out a hosted provider's 429, 5xx or dropped connection a few times, but not a 400 or a local model's error", () => {
    const s = state();
    expect(stepFailure(new BackendError('busy', 'rate_limit', 429), s, live, config, 'openrouter/x')).toBe(
      'hosted_busy',
    );
    expect(stepFailure(new BackendError('down', 'server', 503), s, live, config, 'openrouter/x')).toBe('hosted_busy');
    expect(() => stepFailure(new BackendError('bad', 'bad_request', 400), s, live, config, 'openrouter/x')).toThrow();
    expect(() => stepFailure(new BackendError('down', 'server', 503), s, live, config, 'small')).toThrow();
    expect(stepFailure(new BackendError("can't reach", 'unavailable'), s, live, config, 'openrouter/x')).toBe(
      'hosted_busy',
    );
    s.hostedRetries = HOSTED_RETRIES;
    expect(() => stepFailure(new BackendError('busy', 'rate_limit', 429), s, live, config, 'openrouter/x')).toThrow();
  });

  it('does not ask the [local] router again, which was waited for already, but any other server', () => {
    setProviders({ ...DEFAULT_PROVIDERS, local: localProvider(1) });
    const full = new BackendError('local 500: model limit reached, try again later', 'server', 500);
    const own = { ...config, local: { ...config.local, start: false } };
    expect(() => stepFailure(full, state(), live, own, 'local/magpie')).toThrow(/model limit reached/);
    const other = new BackendError('local 503: busy', 'server', 503);
    expect(stepFailure(other, state(), live, own, 'local/magpie')).toBe('hosted_busy');
    expect(stepFailure(full, state(), live, own, 'openrouter/x')).toBe('hosted_busy');
  });

  it('doubles the wait before each try, or waits as long as the provider asked', () => {
    expect([0, 1, 2, 3].map((n) => hostedRetryDelay(2000, n))).toEqual([2000, 4000, 8000, 16000]);
    expect([0, 3].map((n) => hostedRetryDelay(2000, n, 60_000))).toEqual([60_000, 60_000]);
    // One that says "now" or "in a second" every time still gets the 30 s it would get without saying so.
    for (const asked of [0, 1000])
      expect([0, 1, 2, 3].map((n) => hostedRetryDelay(2000, n, asked))).toEqual([2000, 4000, 8000, 16000]);
  });

  it('waits up to two minutes when the provider asks for that, and not for longer', () => {
    const asked = (retryAfterMs: number) => new BackendError('busy', 'rate_limit', 429, undefined, { retryAfterMs });
    expect(stepFailure(asked(120_000), state(), live, config, 'openrouter/x')).toBe('hosted_busy');
    expect(() => stepFailure(asked(121_000), state(), live, config, 'openrouter/x')).toThrow('busy');
  });

  it('retries nothing once the user cancelled', () => {
    const cancelled = AbortSignal.abort();
    expect(() => stepFailure(new BackendError('cut', 'truncated'), state(), cancelled, config, 'small')).toThrow();
  });

  it('gives the turn back from a heavy model it was handed to, once nothing else helps', () => {
    const s = state();
    s.handedOverFrom = 'small';
    const heavy = 'openrouter/x';
    expect(stepFailure(new BackendError('no credit', 'bad_request', 402), s, live, config, heavy)).toBe('hand_back');
    // The usual tries come first.
    expect(stepFailure(new BackendError('busy', 'rate_limit', 429), s, live, config, heavy)).toBe('hosted_busy');
    s.hostedRetries = HOSTED_RETRIES;
    expect(stepFailure(new BackendError('busy', 'rate_limit', 429), s, live, config, heavy)).toBe('hand_back');
    expect(stepFailure(new BackendError('xml', 'bad_tool_call'), s, live, config, heavy)).toBe('bad_tool_call');
    s.badToolCallRetried = true;
    expect(stepFailure(new BackendError('xml', 'bad_tool_call'), s, live, config, heavy)).toBe('hand_back');
    // Not a request that failed: a fault in quail itself, or Esc.
    expect(() => stepFailure(new TypeError('undefined'), s, live, config, heavy)).toThrow(TypeError);
    const stopped = AbortSignal.abort();
    expect(() => stepFailure(new BackendError('no', 'bad_request', 402), s, stopped, config, heavy)).toThrow();
  });
});
