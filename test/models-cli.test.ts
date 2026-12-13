import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliArgs } from '../src/cli/args';
import { modelsCommand } from '../src/cli/models';
import { DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';

afterEach(() => {
  vi.restoreAllMocks();
  setProviders(DEFAULT_PROVIDERS);
});

describe('quail models', () => {
  it("lists quail's llama-server as ready, with its port, folder, models and roles, when nothing runs", async () => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s?: unknown) => {
      out.push(String(s ?? ''));
    });
    const models = mkdtempSync(join(tmpdir(), 'quail-models-'));
    mkdirSync(join(models, 'ornith-35b-gguf'));
    writeFileSync(join(models, 'ornith-35b-gguf', 'Ornith-1.5-35B-Q4_K_M.gguf'), 'x');
    writeFileSync(join(models, 'Other-9B.gguf'), 'x');
    // Port 9: nothing listens there, so the folder is scanned (and no server on this machine is asked).
    const config = { ...structuredClone(DEFAULTS), host: 'http://127.0.0.1:9' };
    config.local = { ...config.local, port: 9, models };
    config.providers = { ...config.providers, local: localProvider(9) };
    setProviders(config.providers);
    await modelsCommand(config, { rest: [], values: {} } as unknown as CliArgs);
    const text = out.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
    expect(text).toContain(`local  ✓ ready  llama-server on port 9 · ${models}`);
    expect(text).toMatch(/local\/ornith-35b-gguf {2}ask, chat, code, work, heavy, fast/);
    expect(text).toMatch(/local\/Other-9B\n/);
  });
});
