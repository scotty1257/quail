import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, normalizeHost } from '../src/config';

beforeEach(() => {
  vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-host-')));
  vi.stubEnv('OLLAMA_HOST', '');
});
afterEach(() => vi.unstubAllEnvs());

describe('normalizeHost', () => {
  it('turns the forms Ollama accepts into a URL quail can call', () => {
    expect(normalizeHost('127.0.0.1:11434')).toBe('http://127.0.0.1:11434');
    expect(normalizeHost('0.0.0.0')).toBe('http://127.0.0.1:11434');
    expect(normalizeHost('0.0.0.0:8080')).toBe('http://127.0.0.1:8080');
    expect(normalizeHost('http://0.0.0.0:11434/')).toBe('http://127.0.0.1:11434');
    expect(normalizeHost('https://ollama.example.com/')).toBe('https://ollama.example.com');
    expect(normalizeHost(' http://10.0.0.9:11434 ')).toBe('http://10.0.0.9:11434');
  });

  it('brackets a bare IPv6 address instead of reading its last group as a port', () => {
    expect(normalizeHost('::1')).toBe('http://[::1]:11434');
    expect(normalizeHost('fe80::1')).toBe('http://[fe80::1]:11434');
    expect(normalizeHost('[::1]:8080')).toBe('http://[::1]:8080');
    expect(normalizeHost('[::1]')).toBe('http://[::1]:11434');
    expect(normalizeHost('::')).toBe('http://[::1]:11434');
  });
});

describe('loadConfig host', () => {
  it('reads OLLAMA_HOST when it runs, not when the module was imported', () => {
    expect(loadConfig().host).toBe('http://127.0.0.1:11434');
    vi.stubEnv('OLLAMA_HOST', '0.0.0.0:11434');
    expect(loadConfig().host).toBe('http://127.0.0.1:11434');
    vi.stubEnv('OLLAMA_HOST', 'gpu-box:11434');
    expect(loadConfig().host).toBe('http://gpu-box:11434');
  });

  it('normalises a host set in config.toml, which wins over OLLAMA_HOST', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-host-'));
    vi.stubEnv('QUAIL_CONFIG_DIR', dir);
    vi.stubEnv('OLLAMA_HOST', 'gpu-box:11434');
    writeFileSync(join(dir, 'config.toml'), 'host = "localhost:11434/"\n');
    expect(loadConfig().host).toBe('http://localhost:11434');
  });
});
