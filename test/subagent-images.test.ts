import { describe, expect, it } from 'vitest';
import { LabelGuard } from '../src/agent/labels';
import type { Session } from '../src/agent/session';
import { runSubagent } from '../src/agent/subagent';
import { CUT_CALL_NOTE, INTERRUPTED_NOTE } from '../src/interaction/strip';

/** A child that runs the given tool results, then answers. Only what runSubagent touches is faked. */
function child(results: object[], replies = ['done']): Session {
  return {
    model: 'm',
    brief: '',
    tools: [],
    labels: new LabelGuard(),
    conversation: { view: { messages: replies.map((content) => ({ role: 'assistant', content })) } },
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
    notice: () => {},
    leaves: () => {},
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

describe("a subagent's last reply as its report", () => {
  it.each([CUT_CALL_NOTE, INTERRUPTED_NOTE])('is never the note that ends it: %s', async (note) => {
    expect((await run(child([], [note]))).output).toContain('finished without a report');
    expect((await run(child([], ['Two files.', note]))).output).toBe('[explore agent report]\nTwo files.');
  });

  it('is its words when it was cut off in a call after them', async () => {
    const r = await run(child([], [`Two files.\n\n${CUT_CALL_NOTE}`]));
    expect(r.output).toBe('[explore agent report]\nTwo files.');
  });
});
