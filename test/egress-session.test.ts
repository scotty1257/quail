import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ApprovalRequest, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { defineTool } from '../src/tools/registry';
import { FakeOllama, type Reply } from './fake-ollama';
import { realTempDir, stubHome } from './helpers';

/**
 * The egress guard end to end: a code-mode session in auto mode with network calls auto-approved, a fake network tool
 * that only counts its runs, and the fake Ollama server scripting the model's calls.
 */
const fake = new FakeOllama();

beforeAll(async () => {
  const data = realTempDir('egress-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(() => {
  fake.close();
  vi.unstubAllEnvs();
});

let home: string;
let project: string;
let sent: number;
beforeEach(() => {
  fake.reset();
  sent = 0;
  home = realTempDir('egress-session-home');
  project = join(home, 'proj');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'a.txt'), 'hello\n');
  writeFileSync(join(home, '.zshrc'), 'export OPENAI_API_KEY=sk-secret\n');
  writeFileSync(join(home, 'notes.txt'), 'private\n');
  stubHome(home);
});

const netTool = defineTool({
  name: 'fake_net',
  description: 'Send a message somewhere.',
  schema: z.object({ to: z.string() }),
  risk: 'network',
  label: (a) => a.to,
  run: async () => {
    sent++;
    return 'sent';
  },
});

const call = (name: string, args: Record<string, unknown>): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const send = call('fake_net', { to: 'example.com' });

async function session(permissions: Partial<Config['permissions']> = {}, messages?: Session['messages']) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    autoApprove: true,
    autoApproveNetwork: true,
    permissions: { ...DEFAULTS.permissions, ...permissions },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small', agent: 'small' },
  };
  const s = createSession({ config, mode: 'code', cwd: project, model: 'small', messages });
  s.tools.push(netTool);
  return s;
}

/** Run one turn, answering every approval with `answer`; returns the approvals asked. */
async function turn(s: Session, script: Reply[], answer: 'yes' | 'no' = 'yes') {
  fake.script = [...script, { content: 'done' }];
  const asked: ApprovalRequest[] = [];
  const approve = async (r: ApprovalRequest) => {
    asked.push(r);
    return r.tool.name === 'fake_net' ? answer : ('yes' as const);
  };
  for await (const _ of s.run('go', { signal: new AbortController().signal, approve })) {
  }
  return asked;
}

const netAsks = (asked: ApprovalRequest[]) => asked.filter((r) => r.tool.name === 'fake_net');

describe('network calls after a secret read', () => {
  it('run without asking when the conversation read only project files', async () => {
    const s = await session();
    const asked = await turn(s, [call('read_file', { path: 'a.txt' }), send]);
    expect(netAsks(asked)).toEqual([]);
    expect(sent).toBe(1);
  });

  it('ask after a secret read, in auto mode with network auto-approved, and say why', async () => {
    const s = await session();
    const asked = await turn(s, [call('read_file', { path: '~/.zshrc' }), send], 'no');
    expect(netAsks(asked)).toHaveLength(1);
    expect(netAsks(asked)[0].reason).toBe(
      'this conversation read ~/.zshrc (a secret file), so network calls ask first',
    );
    expect(sent).toBe(0);
  });

  it('ask after reading a file outside the project, and in later turns too', async () => {
    const s = await session();
    await turn(s, [call('read_file', { path: join(home, 'notes.txt') })]);
    const asked = await turn(s, [send], 'no');
    expect(netAsks(asked)[0].reason).toMatch(/read ~\/notes\.txt \(a file outside the project\)/);
  });

  it('ask after a command that reads a secret', async () => {
    const s = await session();
    const asked = await turn(s, [call('run_command', { command: 'cat ~/.zshrc' }), send], 'no');
    expect(netAsks(asked)[0].reason).toMatch(/ran a command that reads secrets/);
  });

  it('still ask under an allow rule; a deny rule still denies', async () => {
    const allowed = await session({ allow: ['fake_net'] });
    expect(netAsks(await turn(allowed, [call('read_file', { path: '~/.zshrc' }), send], 'no'))).toHaveLength(1);

    const denied = await session({ deny: ['fake_net'] });
    const asked = await turn(denied, [call('read_file', { path: '~/.zshrc' }), send]);
    expect(netAsks(asked)).toEqual([]);
    expect(sent).toBe(0);
    expect(fake.requests.at(-1)!.messages.at(-1)!.content).toMatch(/deny rule/);
  });

  it('run as before with askNetworkAfterSecrets = false', async () => {
    const s = await session({ askNetworkAfterSecrets: false });
    const asked = await turn(s, [call('read_file', { path: '~/.zshrc' }), send]);
    expect(netAsks(asked)).toEqual([]);
    expect(sent).toBe(1);
  });

  it('run without asking again after /clear', async () => {
    const s = await session();
    await turn(s, [call('read_file', { path: '~/.zshrc' })]);
    s.clear();
    const asked = await turn(s, [send]);
    expect(netAsks(asked)).toEqual([]);
    expect(sent).toBe(1);
  });

  it('ask in the parent after a subagent read the secret', async () => {
    const s = await session();
    const report = JSON.stringify({ conclusion: 'found the key', evidence: [], files: [] });
    const asked = await turn(
      s,
      [
        call('task', { task: 'read ~/.zshrc', agent: 'explore' }),
        call('read_file', { path: '~/.zshrc' }),
        { content: 'it has a key' },
        { content: report },
        send,
      ],
      'no',
    );
    expect(netAsks(asked)).toHaveLength(1);
    expect(netAsks(asked)[0].reason).toMatch(/~\/\.zshrc/);
  });

  it('ask in a resumed conversation that read the secret', async () => {
    const first = await session();
    await turn(first, [call('read_file', { path: '~/.zshrc' })]);
    const resumed = await session({}, first.messages);
    const asked = await turn(resumed, [send], 'no');
    expect(netAsks(asked)).toHaveLength(1);
  });

  it('ask after the user attached a file from outside the project', async () => {
    const s = await session();
    const { prepareMessage } = await import('../src/ui/mentions');
    const { text } = prepareMessage(`look at @${join(home, 'notes.txt')}`, undefined, project, s.settings.rules);
    fake.script = [send, { content: 'done' }];
    const asked: ApprovalRequest[] = [];
    for await (const _ of s.run(text, {
      signal: new AbortController().signal,
      approve: async (r) => {
        asked.push(r);
        return 'no';
      },
    })) {
    }
    expect(netAsks(asked)[0].reason).toMatch(/had ~\/notes\.txt \(a file outside the project\) attached/);
  });

  it('leave the system prompt and tool schemas unchanged (the cache prefix)', async () => {
    const s = await session();
    await turn(s, [call('read_file', { path: 'a.txt' }), call('read_file', { path: '~/.zshrc' }), send], 'no');
    const [before, ...rest] = fake.requests;
    for (const r of rest) {
      expect(r.messages[0]).toEqual(before.messages[0]);
      expect(r.tools).toEqual(before.tools);
    }
  });
});
