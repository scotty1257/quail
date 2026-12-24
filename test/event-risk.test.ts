import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { runCommandTool } from '../src/tools/shell';
import { replayItems } from '../src/ui/transcript';
import { FakeOllama } from './fake-ollama';
import { tempDir } from './helpers';

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => fake.reset());

async function session() {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    telemetry: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: 'small', fast: 'small' },
  };
  return createSession({ config, mode: 'code', cwd: tempDir('risk'), model: 'small' });
}

describe('risk on tool events', () => {
  it('carries the risk the session decided on tool_start and tool_end', async () => {
    const s = await session();
    writeFileSync(join(s.cwd, 'a.txt'), 'hello');
    fake.script = [
      { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] },
      { content: 'done' },
    ];
    const events: AgentEvent[] = [];
    for await (const ev of s.run('read it', { signal: new AbortController().signal, approve: async () => 'yes' }))
      events.push(ev);
    const tool = events.filter((e) => e.type === 'tool_start' || e.type === 'tool_end');
    expect(tool.map((e) => [e.type, 'risk' in e ? e.risk : undefined])).toEqual([
      ['tool_start', 'safe'],
      ['tool_end', 'safe'],
    ]);
  });

  it('decides a replayed run_command from its command, as the session did', () => {
    const messages = [
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { function: { name: 'run_command', arguments: { command: 'ls' } } },
          { function: { name: 'run_command', arguments: { command: 'rm -rf build' } } },
        ],
      },
      { role: 'tool', content: 'a.txt\n[exit 0]', tool_name: 'run_command' },
      { role: 'tool', content: '(no output)\n[exit 0]', tool_name: 'run_command' },
    ] as Message[];
    const items = replayItems(
      { conversation: Conversation.load({ messages }), tools: [runCommandTool] as Session['tools'] },
      80,
    );
    expect(items.map((i) => (i.kind === 'tool' ? i.risk : undefined))).toEqual(['safe', 'exec']);
  });
});
