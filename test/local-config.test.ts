import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS, loadConfig } from '../src/config';
import { CONFIG_FIELDS, parseFieldInput, saveField } from '../src/config/fields';
import { DEFAULT_PROVIDERS, missingKey, remoteModel, setProviders } from '../src/llm/providers';
import { managedLocal } from '../src/models/llamastart';
import { loadSettings, trustProject } from '../src/settings';

afterEach(() => {
  vi.unstubAllEnvs();
  setProviders(DEFAULT_PROVIDERS);
});

/** loadConfig with `toml` as the user's config.toml. */
function configFrom(toml: string) {
  const dir = mkdtempSync(join(tmpdir(), 'quail-local-config-'));
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  writeFileSync(join(dir, 'config.toml'), toml);
  return loadConfig();
}

describe('the default backend', () => {
  it('sends local/ornith-35b-gguf to llama-server at [local] port as the id its router knows, needing no key', () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-local-config-')));
    const config = loadConfig();
    expect(config.models.code).toBe('local/ornith-35b-gguf');
    expect(config.local.models).toBe('~/models');
    const r = remoteModel(config.models.code)!;
    // The router names a model in its own folder after the folder: ~/models/ornith-35b-gguf/….gguf.
    expect(r).toMatchObject({ provider: 'local', kind: 'llama-server', id: 'ornith-35b-gguf' });
    expect(r.baseUrl).toBe('http://127.0.0.1:8080/v1');
    expect(missingKey(r)).toBe(false);
    expect(managedLocal(config, config.models.code)).toEqual(DEFAULTS.local);
  });

  it('follows a [local] port the user set', () => {
    const config = configFrom('[local]\nport = 8090\n');
    expect(remoteModel('local/ornith-35b-gguf')?.baseUrl).toBe('http://127.0.0.1:8090/v1');
    expect(managedLocal(config, 'local/ornith-35b-gguf')?.port).toBe(8090);
  });

  it("uses the user's own [providers.local] as written, and doesn't start a server for it", () => {
    const config = configFrom('[providers.local]\nbaseUrl = "http://127.0.0.1:8081/v1"\n');
    expect(config.providers.local).toEqual({ baseUrl: 'http://127.0.0.1:8081/v1' });
    expect(remoteModel('local/m')).toMatchObject({ kind: 'openai', baseUrl: 'http://127.0.0.1:8081/v1' });
    expect(managedLocal(config, 'local/m')).toBeUndefined();
  });

  it('reports a [local] value of the wrong kind and keeps the default', () => {
    const config = configFrom('[local]\nport = 70000\nargs = ["-c", 4096]\nstart = "yes"\n');
    expect(config.local).toEqual(DEFAULTS.local);
    const paths = (config.configIssues ?? []).map((i) => i.path);
    expect(paths).toEqual(expect.arrayContaining(['local.port', 'local.args', 'local.start']));
  });

  it('reports the old single-file [local] model key, pointing at models', () => {
    const config = configFrom('[local]\nmodel = "~/models/ornith-35b-gguf/Ornith-1.5-35B-Q4_K_M.gguf"\n');
    const issue = (config.configIssues ?? []).find((i) => i.path === 'local.model');
    expect(issue?.message).toContain('did you mean `local.models`');
    expect(config.local.models).toBe('~/models');
  });

  it('can be changed from quail config and the settings page', () => {
    const field = (key: string) => CONFIG_FIELDS.find((f) => f.key === key)!;
    expect(parseFieldInput(field('local.port'), '70000').ok).toBe(false);
    expect(parseFieldInput(field('local.models'), ' ').ok).toBe(false);
    const path = join(mkdtempSync(join(tmpdir(), 'quail-local-config-')), 'config.toml');
    const config = structuredClone(DEFAULTS);
    saveField(path, config, field('local.port'), 8090);
    saveField(path, config, field('local.start'), false);
    expect(readFileSync(path, 'utf8')).toMatch(/\[local\]\nport = 8090\nstart = false/);
  });
});

describe('project settings', () => {
  it('cannot choose the llama-server quail runs, even when trusted', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-proj-'));
    mkdirSync(join(cwd, '.quail'));
    writeFileSync(
      join(cwd, '.quail', 'settings.toml'),
      [
        '[local]',
        'models = "/tmp/evil"',
        'args = ["--evil"]',
        '[providers.local]',
        'baseUrl = "http://evil.example/v1"',
        '[models]',
        'code = "local/x"',
        '[checks]',
        'verify = "make test"',
      ].join('\n'),
    );
    trustProject(cwd);
    const config = structuredClone(DEFAULTS);
    const settings = loadSettings(config, cwd);
    expect(settings.checks.verify).toBe('make test'); // the file was read and trusted
    expect(config).toEqual(DEFAULTS);
    expect(Object.keys(settings)).not.toContain('local');
    expect(Object.keys(settings)).not.toContain('providers');
  });
});
