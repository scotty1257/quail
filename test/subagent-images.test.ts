import { describe, expect, it } from 'vitest';
import type { Session } from '../src/agent/session';
import { runSubagent } from '../src/agent/subagent';

/** A child that runs the given tool results, then answers. Only what runSubagent touches is faked. */
function child(results: object[]): Session {
  return {
    model: 'm',
    brief: '',
    tools: [],
    conversation: { view: { messages: [{ role: 'assistant', content: 'done' }] } },
    async *run() {
      for (const result of results) yield { type: 'tool_end', name: 'generate_image', result };
    },
    report: async () => undefined,
  } as unknown as Session;
}

const run = (c: Session) =>
  runSubagent(c, {
    name: 'explore',
    task: 't',
    parentModel: 'm',
    signal: new AbortController().signal,
    progress: () => {},
    approve: async () => 'deny' as never,
  });

describe('a subagent that makes pictures', () => {
  it('passes them on to the task result, once each', async () => {
    const a = { path: '/p/.quail/images/a.png', mime: 'image/png' };
    const b = { path: '/p/.quail/images/b.png', mime: 'image/png' };
    const r = await run(
      child([{ output: 'x', shownImages: [a] }, { output: 'y', shownImages: [a, b] }, { output: 'z' }]),
    );
    expect(r.shownImages).toEqual([a, b]);
  });

  it('shows no pictures from a failed call, and adds none when there are none', async () => {
    const a = { path: '/p/.quail/images/a.png', mime: 'image/png' };
    const r = await run(child([{ output: 'x', isError: true, shownImages: [a] }, { output: 'y' }]));
    expect(r.shownImages).toBeUndefined();
  });
});
