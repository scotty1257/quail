import { describe, expect, it, vi } from 'vitest';
import { missingTools, nodeStripsTypes, unpulledModels } from '../src/eval/preflight';
import { SUITES } from '../src/eval/suites';
import type { Task } from '../src/eval/task';

const task = (id: string, files: Record<string, string>): Task => ({
  id,
  suite: 'code',
  prompt: '',
  files,
  check: () => true,
});
const js = task('js', { 'a.js': '' });
const ts = task('ts', { 'src/a.ts': '' });
const py = task('py', { 'a.py': '' });
const all = { hasPython: () => true, stripsTypes: () => true };

describe('missingTools', () => {
  it('is empty when the tasks need nothing missing', () => {
    expect(missingTools([js, ts, py], all)).toEqual([]);
    expect(missingTools([js], { hasPython: () => false, stripsTypes: () => false })).toEqual([]);
  });

  it('names python3 when Python tasks are selected and it is not on PATH', () => {
    const [msg] = missingTools([js, py], { ...all, hasPython: () => false });
    expect(msg).toContain('python3');
    expect(msg).toMatch(/install it, or run --suite live/);
  });

  it("names the Node version when TypeScript tasks are selected and Node can't strip types", () => {
    const [msg] = missingTools([ts], { ...all, stripsTypes: () => false });
    expect(msg).toMatch(/Node 22\.18 or 23\.6/);
    expect(msg).toMatch(/run --suite live/);
  });

  it('reports both for the v06 suite on a bare machine', () => {
    expect(missingTools(SUITES.v06, { hasPython: () => false, stripsTypes: () => false })).toHaveLength(2);
  });
});

describe('nodeStripsTypes', () => {
  it('trusts process.features.typescript when Node reports it', () => {
    expect(nodeStripsTypes('v22.10.0', 'strip')).toBe(true);
    expect(nodeStripsTypes('v26.0.0', false)).toBe(false);
  });

  it('falls back to the version: 22.18+ on 22, 23.6+ after', () => {
    expect(nodeStripsTypes('v22.17.0', undefined)).toBe(false);
    expect(nodeStripsTypes('v22.18.0', undefined)).toBe(true);
    expect(nodeStripsTypes('v23.5.0', undefined)).toBe(false);
    expect(nodeStripsTypes('v23.6.0', undefined)).toBe(true);
    expect(nodeStripsTypes('v24.0.0', undefined)).toBe(true);
  });
});

describe('unpulledModels', () => {
  const remote = (m: string) => m.includes('/');

  it("doesn't ask Ollama when every model runs elsewhere", async () => {
    const installed = vi.fn(async () => [] as string[]);
    expect(await unpulledModels(['local/ornith-35b-gguf', 'openrouter/x/y'], remote, installed)).toEqual([]);
    expect(installed).not.toHaveBeenCalled();
  });

  it('names the Ollama models that are not pulled', async () => {
    expect(await unpulledModels(['local/m', 'qwen3.5:4b', 'small'], remote, async () => ['small'])).toEqual([
      'qwen3.5:4b',
    ]);
  });
});
