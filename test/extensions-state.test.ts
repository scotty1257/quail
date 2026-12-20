import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mcpItemId, readExtensionState, setItemEnabled, setPluginEnabled, skillItemId } from '../src/extensions/state';
import { extensionsStatePath } from '../src/paths';

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

beforeEach(() => {
  vi.stubEnv('HOME', temp('quail-ext-home-'));
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-ext-config-'));
});
afterEach(() => vi.unstubAllEnvs());

const writeState = (text: string) => {
  mkdirSync(join(extensionsStatePath(), '..'), { recursive: true });
  writeFileSync(extensionsStatePath(), text);
};

describe('extensionsStatePath', () => {
  it('is read when called, under the config folder', () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', '/somewhere/quail');
    expect(extensionsStatePath()).toBe('/somewhere/quail/extensions.json');
  });
});

describe('item ids', () => {
  it('names skills by origin and name, servers by name', () => {
    expect(skillItemId('plugin:sp@dir', 'tdd')).toBe('skill:plugin:sp@dir/tdd');
    expect(mcpItemId('sp-db')).toBe('mcp:sp-db');
  });
});

describe('readExtensionState', () => {
  it('reads a missing file as the defaults, not broken', () => {
    expect(readExtensionState()).toEqual({ version: 1, plugins: [], disabled: [] });
  });

  it('reads a valid file and tolerates unknown fields', () => {
    writeState(JSON.stringify({ version: 1, plugins: ['a@m'], disabled: ['mcp:x'], extra: true }));
    expect(readExtensionState()).toEqual({ version: 1, plugins: ['a@m'], disabled: ['mcp:x'] });
  });

  it.each([
    ['corrupt JSON', '{ nope'],
    ['the wrong shape', JSON.stringify({ version: 1, plugins: 'a' })],
    ['an unknown version', JSON.stringify({ version: 2, plugins: [], disabled: [] })],
    ['an oversized file', JSON.stringify({ version: 1, plugins: ['x'.repeat(70_000)], disabled: [] })],
  ])('reads %s as the defaults with a broken reason', (_, text) => {
    writeState(text);
    const state = readExtensionState();
    expect(state.plugins).toEqual([]);
    expect(state.disabled).toEqual([]);
    expect(state.broken).toBeTruthy();
  });
});

describe('writes', () => {
  it('turns a plugin on and off, sorted and without duplicates', () => {
    setPluginEnabled('b@m', true);
    setPluginEnabled('a@m', true);
    setPluginEnabled('a@m', true);
    expect(readExtensionState().plugins).toEqual(['a@m', 'b@m']);
    setPluginEnabled('a@m', false);
    expect(readExtensionState()).toEqual({ version: 1, plugins: ['b@m'], disabled: [] });
  });

  it('records a disabled item and removes it when turned back on', () => {
    setItemEnabled('skill:claude/foo', false);
    setItemEnabled('mcp:x', false);
    setItemEnabled('skill:claude/foo', false);
    expect(readExtensionState().disabled).toEqual(['mcp:x', 'skill:claude/foo']);
    setItemEnabled('skill:claude/foo', true);
    expect(readExtensionState().disabled).toEqual(['mcp:x']);
  });

  it('removes duplicates already in the file on the next write', () => {
    writeState(JSON.stringify({ version: 1, plugins: ['b@m', 'a@m', 'b@m'], disabled: [] }));
    setItemEnabled('mcp:y', false);
    expect(readExtensionState()).toEqual({ version: 1, plugins: ['a@m', 'b@m'], disabled: ['mcp:y'] });
  });

  it('refuses to write over a broken file and leaves it unchanged', () => {
    writeState('{ nope');
    expect(() => setPluginEnabled('a@m', true)).toThrow(/extensions\.json/);
    expect(() => setItemEnabled('mcp:x', false)).toThrow(/extensions\.json/);
    expect(readFileSync(extensionsStatePath(), 'utf8')).toBe('{ nope');
  });
});
