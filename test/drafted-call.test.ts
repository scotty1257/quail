import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DraftedCalls } from '../src/agent/draftcall';
import type { AgentEvent } from '../src/agent/events';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import type { ToolDef } from '../src/tools/registry';
import { FakeOpenAI } from './fake-openai';

/*
 * While the model writes a tool call's arguments nothing else arrives for minutes, and the page looked hung. The
 * engine says which call is being written: once when its name is known, and once more when a file tool's path is.
 */

const tool = (name: string) =>
  ({
    name,
    label: (a: { path?: string }) => a.path ?? '',
    traits: { writesPath: name === 'write_file' },
  }) as unknown as ToolDef;
const TOOLS = new Map(['write_file', 'run_command'].map((n) => [n, tool(n)]));

/** What a call streamed in `pieces` says, the arguments growing by one piece each time. */
function told(name: string, pieces: string[]) {
  const drafts = new DraftedCalls(TOOLS);
  let args = '';
  return ['', ...pieces].flatMap((piece) => {
    args += piece;
    return drafts.next({ index: 0, name, args }) ?? [];
  });
}

describe('the call a reply is writing', () => {
  it('is said once by name, then once with its file, however long the file is', () => {
    const lines = Array.from({ length: 50 }, () => 'line\\n');
    expect(told('write_file', ['{"pa', 'th": "test/due', '.test.js", "content": "', ...lines])).toEqual([
      { type: 'tool_draft', name: 'write_file' },
      { type: 'tool_draft', name: 'write_file', label: 'test/due.test.js' },
    ]);
  });

  it('is said by name alone for a tool that writes no file, and not at all with nothing drafted', () => {
    expect(told('run_command', ['{"command": "npm', ' test"}'])).toEqual([{ type: 'tool_draft', name: 'run_command' }]);
    expect(new DraftedCalls(TOOLS).next(undefined)).toBeUndefined();
  });

  it('says each call of a reply that writes several', () => {
    const drafts = new DraftedCalls(TOOLS);
    const args = '{"command": "ls"}';
    expect(drafts.next({ index: 0, name: 'run_command', args })).toBeDefined();
    expect(drafts.next({ index: 0, name: 'run_command', args })).toBeUndefined();
    expect(drafts.next({ index: 1, name: 'run_command', args })).toBeDefined();
  });
});

describe('calls whose arguments arrive interleaved', () => {
  it('are each said once by name and once by file', () => {
    const drafts = new DraftedCalls(TOOLS);
    const pieces = ['{', '{"path": "a.js", ', '{"path": "a.js", "content": "x', '{"path": "a.js", "content": "xy'];
    const events = pieces.flatMap((args) =>
      [0, 1].flatMap((index) => drafts.next({ index, name: 'write_file', args }) ?? []),
    );
    expect(events.map((e) => ('label' in e ? e.label : undefined))).toEqual([undefined, undefined, 'a.js', 'a.js']);
  });
});

describe('a turn whose model writes a file', () => {
  const llama = new FakeOpenAI('llama');
  beforeAll(async () => {
    await llama.start();
  });
  afterAll(() => {
    llama.close();
    setProviders(DEFAULT_PROVIDERS);
  });

  it('names the file before the call starts', async () => {
    const { createSession } = await import('../src/modes');
    const config: Config = {
      ...structuredClone(DEFAULTS),
      grounding: 'off',
      checkpoints: false,
      escalateAfter: 0,
      models: { ...DEFAULTS.models, code: 'fake/m', chat: 'fake/m', heavy: '', fast: 'fake/m' },
    };
    config.providers = { ...config.providers, fake: { kind: 'llama-server', baseUrl: `${llama.base}/v1` } };
    setProviders(config.providers);
    const cwd = mkdtempSync(join(tmpdir(), 'quail-draft-'));
    const session = await createSession({ config, mode: 'code', cwd, model: 'fake/m' });
    const args = { path: 'due.test.js', content: 'line\n'.repeat(40) };
    llama.script = [
      { content: 'A test first.', tool_calls: [{ function: { name: 'write_file', arguments: args } }], argChunk: 8 },
      { content: 'Done.' },
    ];
    const events: AgentEvent[] = [];
    const run = session.run('write a test', { signal: new AbortController().signal, approve: async () => 'yes' });
    for await (const event of run) events.push(event);
    const types = events.map((e) => e.type);
    const drafts = events.filter((e) => e.type === 'tool_draft');
    expect(drafts.at(-1)).toEqual({ type: 'tool_draft', name: 'write_file', label: 'due.test.js' });
    expect(drafts.length).toBeLessThanOrEqual(2);
    expect(types.indexOf('tool_draft')).toBeLessThan(types.indexOf('tool_start'));
  });
});
