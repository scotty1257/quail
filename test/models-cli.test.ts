import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliArgs } from '../src/cli/args';
import { modelsCommand } from '../src/cli/models';
import { DEFAULTS } from '../src/config';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('quail models', () => {
  it("lists quail's llama-server as ready, with its port, file and roles, when Ollama isn't running", async () => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s?: unknown) => {
      out.push(String(s ?? ''));
    });
    const config = { ...structuredClone(DEFAULTS), host: 'http://127.0.0.1:9' };
    await modelsCommand(config, { rest: [], values: {} } as unknown as CliArgs);
    const text = out.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
    expect(text).toMatch(/local {2}✓ ready {2}llama-server on port 8080 · Ornith-1\.5-35B-Q4_K_M\.gguf/);
    expect(text).toMatch(/local\/ornith-35b {2}ask, chat, code, heavy, fast/);
  });
});
