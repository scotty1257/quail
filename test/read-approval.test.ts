import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { FakeOllama } from './fake-ollama';

const fake = new FakeOllama();
const dir = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `quail-${name}-`)));

beforeAll(async () => {
  const data = dir('read-approval-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(() => {
  fake.close();
  vi.unstubAllEnvs();
});

let project: string;
beforeEach(() => {
  fake.reset();
  const home = dir('read-approval-home');
  project = join(home, 'proj');
  mkdirSync(join(project, 'secrets'), { recursive: true });
  writeFileSync(join(project, 'secrets', 'x'), 'TOKEN=abc\n');
  writeFileSync(join(project, 'a.txt'), 'TOKEN here\n');
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(home, '.config', 'quail'));
});

/** The tool result the model got for one grep call, and the approvals asked for it. */
async function grepOnce(args: Record<string, unknown>) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    permissions: { allow: [], deny: [], ask: ['read_file(secrets/**)'] },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
  const s = await createSession({ config, mode: 'code', cwd: project, model: 'small' });
  fake.script = [{ tool_calls: [{ function: { name: 'grep', arguments: args } }] }, { content: 'done' }];
  const asked: ApprovalRequest[] = [];
  const approve = async (r: ApprovalRequest) => {
    asked.push(r);
    return 'yes' as const;
  };
  for await (const _ of s.run('search', { signal: new AbortController().signal, approve })) {
  }
  return { result: fake.requests[1].messages.at(-1)!.content, asked };
}

describe('an ask rule on a folder a search reads', () => {
  it('asks, and once approved shows what is inside that folder', async () => {
    const { result, asked } = await grepOnce({ pattern: 'TOKEN', path: 'secrets' });
    expect(asked).toHaveLength(1);
    expect(result).toContain('TOKEN=abc');
    expect(result).not.toMatch(/left out/);
  });

  it('leaves the folder out of a wider search nobody was asked about', async () => {
    const { result, asked } = await grepOnce({ pattern: 'TOKEN' });
    expect(asked).toHaveLength(0);
    expect(result).toContain('a.txt');
    expect(result).not.toContain('TOKEN=abc');
    expect(result).toMatch(/use read_file on a file to be asked about it/i);
  });
});
