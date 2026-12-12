import { describe, expect, it } from 'vitest';
import { stepFailure } from '../src/agent/turn';
import { TurnState } from '../src/agent/turnstate';
import { DEFAULTS } from '../src/config';
import { BackendError } from '../src/llm/backend';

/** The rules for a failed model request, called directly now that they live outside Session. */
const live = new AbortController().signal;
const state = () => new TurnState(new Map());
const config = { ...structuredClone(DEFAULTS), startOllama: false };

describe('stepFailure', () => {
  it('redoes a cut-off reply and a rejected tool call once each', () => {
    const s = state();
    expect(stepFailure(new BackendError('cut', 'truncated'), s, live, config, 'small')).toBe('cut_off');
    expect(stepFailure(new BackendError('xml', 'bad_tool_call'), s, live, config, 'small')).toBe('bad_tool_call');
    s.badToolCallRetried = true;
    expect(() => stepFailure(new BackendError('xml', 'bad_tool_call'), s, live, config, 'small')).toThrow(/twice/);
  });

  it("waits out a hosted provider's 429 or 5xx once, but not a 400 or a local model's error", () => {
    const s = state();
    expect(stepFailure(new BackendError('busy', 'rate_limit', 429), s, live, config, 'openrouter/x')).toBe(
      'hosted_busy',
    );
    expect(stepFailure(new BackendError('down', 'server', 503), s, live, config, 'openrouter/x')).toBe('hosted_busy');
    expect(() => stepFailure(new BackendError('bad', 'bad_request', 400), s, live, config, 'openrouter/x')).toThrow();
    expect(() => stepFailure(new BackendError('down', 'server', 503), s, live, config, 'small')).toThrow();
    s.hostedRetried = true;
    expect(() => stepFailure(new BackendError('busy', 'rate_limit', 429), s, live, config, 'openrouter/x')).toThrow();
  });

  it('retries nothing once the user cancelled', () => {
    const cancelled = AbortSignal.abort();
    expect(() => stepFailure(new BackendError('cut', 'truncated'), state(), cancelled, config, 'small')).toThrow();
  });
});
