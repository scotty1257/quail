import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/events';
import { runVerify } from '../src/agent/feedback';
import { DEFAULTS } from '../src/config';
import { tempDir } from './helpers';

async function drain<R>(g: AsyncGenerator<AgentEvent, R>) {
  const events: AgentEvent[] = [];
  for (;;) {
    const r = await g.next();
    if (r.done) return { events, result: r.value };
    events.push(r.value);
  }
}

const options = () => ({
  config: { ...structuredClone(DEFAULTS), apiDocs: { ...DEFAULTS.apiDocs, auto: false } },
  cwd: tempDir('verify'),
  signal: new AbortController().signal,
  sandbox: false,
});

describe('runVerify', () => {
  it('shows a failing check as a failed call and words the message that sends it back', async () => {
    const { events, result } = await drain(runVerify('echo boom; exit 3', options()));
    expect(events.map((e) => e.type)).toEqual(['tool_start', 'tool_end']);
    const end = events[1];
    expect(end.type === 'tool_end' && end.result.summary).toBe('failed (exit 3)');
    expect(result.ok).toBe(false);
    expect(result.message).toBe(
      '[automatic check] `echo boom; exit 3` failed (exit 3). Fix the problems, then finish:\n```\nboom\n```',
    );
  });

  it('passes a check that exits 0, with no message', async () => {
    const { result } = await drain(runVerify('true', options()));
    expect(result).toEqual({ ok: true, message: '' });
  });
});
