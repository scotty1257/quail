import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyEnv } from '../electron/engine-core';
import { type EngineChild, EngineSupervisor } from '../electron/engineproc';
import {
  checkKey,
  engineEnvWith,
  envForRemove,
  keySaved,
  keyStatuses,
  parseKeyStore,
  type SafeStorageLike,
  StoredKeys,
} from '../electron/keys';
import { asMainToEngine, DESKTOP_KEY_NAMES, type MainToEngine } from '../electron/messages';
import { DEFAULT_PROVIDERS } from '../src/llm/providers';

/** Stands in for Electron's safeStorage: "encrypts" by reversing and tagging, and refuses what it didn't make. */
function fakeSafe(o: { available?: boolean } = {}): SafeStorageLike {
  return {
    isEncryptionAvailable: () => o.available ?? true,
    encryptString: (text) => Buffer.from(`enc:${[...text].reverse().join('')}`),
    decryptString: (buf) => {
      const s = buf.toString();
      if (!s.startsWith('enc:')) throw new Error('Error while decrypting the ciphertext provided to safeStorage');
      return [...s.slice(4)].reverse().join('');
    },
  };
}

const enc = (text: string) => fakeSafe().encryptString(text).toString('base64');

function tempFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'quail-keys-')), 'keys.json');
}

describe('DESKTOP_KEY_NAMES', () => {
  it("holds every default provider's key variable", () => {
    for (const p of Object.values(DEFAULT_PROVIDERS)) if (p.apiKeyEnv) expect(DESKTOP_KEY_NAMES).toContain(p.apiKeyEnv);
  });

  it('holds every key variable web search reads', () => {
    const source = readFileSync(join(__dirname, '..', 'src', 'tools', 'web.ts'), 'utf8');
    const read = new Set([...source.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]));
    expect(read.size).toBeGreaterThan(0);
    for (const name of read) expect(DESKTOP_KEY_NAMES).toContain(name);
  });

  it('names only environment variables, once each', () => {
    for (const name of DESKTOP_KEY_NAMES) expect(name).toMatch(/^[A-Z][A-Z0-9_]*$/);
    expect(new Set(DESKTOP_KEY_NAMES).size).toBe(DESKTOP_KEY_NAMES.length);
  });
});

describe('checkKey', () => {
  it('accepts a listed name with a value', () => {
    expect(checkKey('OPENROUTER_API_KEY', 'sk-or-123')).toBeUndefined();
    expect(checkKey('BRAVE_API_KEY')).toBeUndefined();
  });

  it('refuses a name outside the list, or not a string', () => {
    for (const name of ['PATH', 'DYLD_INSERT_LIBRARIES', 'openrouter_api_key', '', 42, undefined, null])
      expect(checkKey(name)).toMatch(/isn't a key Quail keeps/);
  });

  it('refuses an empty value, one over 4 KB, one with a line break, and one that is not a string', () => {
    expect(checkKey('BRAVE_API_KEY', '')).toMatch(/empty/);
    expect(checkKey('BRAVE_API_KEY', '   ')).toMatch(/empty/);
    expect(checkKey('BRAVE_API_KEY', 'x'.repeat(4097))).toMatch(/4 KB/);
    expect(checkKey('BRAVE_API_KEY', 'é'.repeat(2049))).toMatch(/4 KB/);
    expect(checkKey('BRAVE_API_KEY', 'x'.repeat(4096))).toBeUndefined();
    expect(checkKey('BRAVE_API_KEY', 'abc\ndef')).toMatch(/line break/);
    expect(checkKey('BRAVE_API_KEY', 'abc\r')).toMatch(/line break/);
    expect(checkKey('BRAVE_API_KEY', 7)).toMatch(/text/);
  });
});

describe('parseKeyStore', () => {
  it('reads a missing file as no keys', () => {
    expect(parseKeyStore(undefined)).toEqual({ ok: true, entries: {} });
  });

  it('reads an object of strings', () => {
    expect(parseKeyStore('{"BRAVE_API_KEY":"YWJj"}')).toEqual({ ok: true, entries: { BRAVE_API_KEY: 'YWJj' } });
  });

  it('refuses a file that is not an object of strings', () => {
    for (const text of ['', 'not json', '[]', 'null', '"x"', '{"BRAVE_API_KEY":7}', '{"BRAVE_API_KEY":null}']) {
      const store = parseKeyStore(text);
      expect(store.ok, text).toBe(false);
    }
  });
});

describe('engineEnvWith', () => {
  it('puts the stored keys over the shell’s, so a stored key wins', () => {
    const shell = { PATH: '/bin', BRAVE_API_KEY: 'from-shell', NVIDIA_API_KEY: 'shell-nv' };
    expect(engineEnvWith(shell, { BRAVE_API_KEY: 'stored' })).toEqual({
      PATH: '/bin',
      BRAVE_API_KEY: 'stored',
      NVIDIA_API_KEY: 'shell-nv',
    });
    expect(shell.BRAVE_API_KEY).toBe('from-shell');
  });

  it('never adds a name outside the list', () => {
    expect(engineEnvWith({ PATH: '/bin' }, { PATH: '/evil', BRAVE_API_KEY: 'k' })).toEqual({
      PATH: '/bin',
      BRAVE_API_KEY: 'k',
    });
  });
});

describe('keyStatuses', () => {
  it('lists every key with where its value comes from, and never a value', () => {
    const list = keyStatuses({ NVIDIA_API_KEY: 'shell-nv', BRAVE_API_KEY: 'shell-b' }, { BRAVE_API_KEY: 'stored' }, [
      'FIRECRAWL_API_KEY',
    ]);
    expect(list.map((k) => k.name)).toEqual([...DESKTOP_KEY_NAMES]);
    const source = Object.fromEntries(list.map((k) => [k.name, k.source]));
    expect(source.BRAVE_API_KEY).toBe('keychain');
    expect(source.NVIDIA_API_KEY).toBe('shell');
    expect(source.FIRECRAWL_API_KEY).toBe('unreadable');
    expect(source.OPENROUTER_API_KEY).toBe('none');
    expect(JSON.stringify(list)).not.toMatch(/shell-nv|shell-b|stored/);
  });

  it('counts an empty shell value as not set', () => {
    const list = keyStatuses({ BRAVE_API_KEY: '' }, {}, []);
    expect(list.find((k) => k.name === 'BRAVE_API_KEY')?.source).toBe('none');
  });
});

describe('envForRemove', () => {
  it("falls back to the shell's value, or deletes the variable", () => {
    expect(envForRemove('BRAVE_API_KEY', { BRAVE_API_KEY: 'shell' })).toEqual({ BRAVE_API_KEY: 'shell' });
    expect(envForRemove('BRAVE_API_KEY', {})).toEqual({ BRAVE_API_KEY: null });
  });
});

describe('StoredKeys', () => {
  it('stores a key encrypted, in a file only the owner can read, and hands the engine the value', () => {
    const file = tempFile();
    const keys = new StoredKeys({ file: () => file, safe: () => fakeSafe() });
    keys.load();
    expect(keys.set('BRAVE_API_KEY', 'secret-brave')).toEqual({ ok: true, vars: { BRAVE_API_KEY: 'secret-brave' } });
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('secret-brave');
    expect(JSON.parse(text)).toEqual({ BRAVE_API_KEY: enc('secret-brave') });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // Written by rename: no temp file is left beside it.
    expect(readdirSync(join(file, '..'))).toEqual(['keys.json']);
    expect(keys.values()).toEqual({ BRAVE_API_KEY: 'secret-brave' });

    const again = new StoredKeys({ file: () => file, safe: () => fakeSafe() });
    again.load();
    expect(again.values()).toEqual({ BRAVE_API_KEY: 'secret-brave' });
    expect(again.statuses({}).find((k) => k.name === 'BRAVE_API_KEY')?.source).toBe('keychain');
  });

  it('keeps the other entries when one is set or removed', () => {
    const file = tempFile();
    writeFileSync(file, JSON.stringify({ NVIDIA_API_KEY: enc('nv') }));
    const keys = new StoredKeys({ file: () => file, safe: () => fakeSafe() });
    keys.load();
    keys.set('BRAVE_API_KEY', 'b');
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8'))).sort()).toEqual(['BRAVE_API_KEY', 'NVIDIA_API_KEY']);
    expect(keys.remove('BRAVE_API_KEY', { BRAVE_API_KEY: 'shell-b' })).toEqual({
      ok: true,
      vars: { BRAVE_API_KEY: 'shell-b' },
    });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ NVIDIA_API_KEY: enc('nv') });
    expect(keys.values()).toEqual({ NVIDIA_API_KEY: 'nv' });
  });

  it('removes a key that has no entry without writing, and still restores the shell’s value', () => {
    const file = tempFile();
    const keys = new StoredKeys({ file: () => file, safe: () => fakeSafe() });
    keys.load();
    expect(keys.remove('BRAVE_API_KEY', {})).toEqual({ ok: true, vars: { BRAVE_API_KEY: null } });
  });

  it('refuses a name or value outside the rules, and writes nothing', () => {
    const file = tempFile();
    const keys = new StoredKeys({ file: () => file, safe: () => fakeSafe() });
    keys.load();
    for (const [name, value] of [
      ['PATH', '/evil'],
      ['BRAVE_API_KEY', ''],
      ['BRAVE_API_KEY', 'a\nb'],
    ] as const) {
      const r = keys.set(name, value);
      expect(r.ok).toBe(false);
    }
    expect(keys.remove('PATH', {}).ok).toBe(false);
    expect(() => statSync(file)).toThrow();
  });

  it('refuses Set when encryption is unavailable', () => {
    const file = tempFile();
    const keys = new StoredKeys({ file: () => file, safe: () => fakeSafe({ available: false }) });
    keys.load();
    const r = keys.set('BRAVE_API_KEY', 'k');
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/Keychain/) });
    expect(() => statSync(file)).toThrow();
  });

  it('skips an entry that will not decrypt and shows it as unreadable until it is set again', () => {
    const file = tempFile();
    writeFileSync(
      file,
      JSON.stringify({ BRAVE_API_KEY: Buffer.from('garbage').toString('base64'), NVIDIA_API_KEY: enc('nv') }),
    );
    const keys = new StoredKeys({ file: () => file, safe: () => fakeSafe() });
    keys.load();
    expect(keys.values()).toEqual({ NVIDIA_API_KEY: 'nv' });
    const source = (name: string) => keys.statuses({ BRAVE_API_KEY: 'shell' }).find((k) => k.name === name)?.source;
    expect(source('BRAVE_API_KEY')).toBe('unreadable');
    keys.set('BRAVE_API_KEY', 'fresh');
    expect(source('BRAVE_API_KEY')).toBe('keychain');
  });

  it('skips a stored value that breaks the rules, as one that will not decrypt', () => {
    const file = tempFile();
    writeFileSync(file, JSON.stringify({ BRAVE_API_KEY: enc('a\nb') }));
    const keys = new StoredKeys({ file: () => file, safe: () => fakeSafe() });
    keys.load();
    expect(keys.values()).toEqual({});
    expect(keys.statuses({}).find((k) => k.name === 'BRAVE_API_KEY')?.source).toBe('unreadable');
  });

  it('ignores an entry for a name outside the list, and keeps it in the file', () => {
    const file = tempFile();
    writeFileSync(file, JSON.stringify({ PATH: enc('/evil') }));
    const keys = new StoredKeys({ file: () => file, safe: () => fakeSafe() });
    keys.load();
    expect(keys.values()).toEqual({});
    keys.set('BRAVE_API_KEY', 'b');
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8'))).sort()).toEqual(['BRAVE_API_KEY', 'PATH']);
  });

  it('never overwrites an unreadable keys.json: Set and Remove refuse', () => {
    const file = tempFile();
    writeFileSync(file, '{ not json');
    const keys = new StoredKeys({ file: () => file, safe: () => fakeSafe() });
    keys.load();
    expect(keys.values()).toEqual({});
    const set = keys.set('BRAVE_API_KEY', 'k');
    expect(set).toEqual({ ok: false, error: expect.stringMatching(/keys\.json/) });
    expect(keys.remove('BRAVE_API_KEY', {}).ok).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('{ not json');
  });

  it('reads the file again before a write, so a fixed keys.json is not lost', () => {
    const file = tempFile();
    const keys = new StoredKeys({ file: () => file, safe: () => fakeSafe() });
    keys.load();
    writeFileSync(file, JSON.stringify({ NVIDIA_API_KEY: enc('nv') }));
    keys.set('BRAVE_API_KEY', 'b');
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8'))).sort()).toEqual(['BRAVE_API_KEY', 'NVIDIA_API_KEY']);
  });

  it('reads nothing from the Keychain when there is no keys.json', () => {
    const file = tempFile();
    let asked = 0;
    const safe = fakeSafe();
    const keys = new StoredKeys({
      file: () => file,
      safe: () => ({
        ...safe,
        decryptString: (b) => {
          asked++;
          return safe.decryptString(b);
        },
      }),
    });
    keys.load();
    expect(asked).toBe(0);
  });
});

describe('keySaved', () => {
  it('tells the page the outcome and never the variables', () => {
    expect(keySaved({ ok: true, vars: { BRAVE_API_KEY: 'secret' } })).toEqual({ ok: true });
    expect(keySaved({ ok: false, error: 'No.' })).toEqual({ ok: false, error: 'No.' });
  });
});

describe("the engine's env message", () => {
  it('reads listed names with string or null values', () => {
    expect(asMainToEngine({ type: 'env', vars: { BRAVE_API_KEY: 'k', NVIDIA_API_KEY: null } })).toEqual({
      type: 'env',
      vars: { BRAVE_API_KEY: 'k', NVIDIA_API_KEY: null },
    });
  });

  it('refuses the whole message when any name or value is wrong', () => {
    for (const vars of [
      undefined,
      null,
      [],
      'BRAVE_API_KEY=k',
      { PATH: '/evil' },
      { BRAVE_API_KEY: 'k', NODE_OPTIONS: '--require /tmp/x' },
      { brave_api_key: 'k' },
      { BRAVE_API_KEY: 7 },
      { BRAVE_API_KEY: undefined },
      { BRAVE_API_KEY: { toString: () => 'k' } },
    ])
      expect(asMainToEngine({ type: 'env', vars }), JSON.stringify(vars)).toBeUndefined();
  });

  it('applies a value and deletes a null', () => {
    const env: Record<string, string | undefined> = { BRAVE_API_KEY: 'old', NVIDIA_API_KEY: 'nv', PATH: '/bin' };
    applyEnv(env, { BRAVE_API_KEY: 'new', NVIDIA_API_KEY: null });
    expect(env).toEqual({ BRAVE_API_KEY: 'new', PATH: '/bin' });
  });
});

/** The least of a utility process the supervisor needs, recording what it was posted. */
class EnvChild implements EngineChild<string> {
  posted: MainToEngine[] = [];
  private messageFns: ((data: unknown) => void)[] = [];
  postMessage(msg: MainToEngine) {
    this.posted.push(msg);
  }
  onMessage(fn: (data: unknown) => void) {
    this.messageFns.push(fn);
  }
  onExit() {}
  onStderr() {}
  kill() {}
  ready() {
    for (const fn of this.messageFns) fn({ type: 'ready', version: '1', notify: { on: true, afterSeconds: 20 } });
  }
}

describe('EngineSupervisor.setEnv', () => {
  function supervise() {
    const children: EnvChild[] = [];
    const supervisor = new EngineSupervisor<string>({
      fork: () => {
        const child = new EnvChild();
        children.push(child);
        return child;
      },
    });
    return { supervisor, last: () => children[children.length - 1] };
  }

  it('posts the change to a ready engine at once', () => {
    const s = supervise();
    s.supervisor.start();
    s.last().ready();
    s.supervisor.setEnv({ BRAVE_API_KEY: 'k' });
    expect(s.last().posted).toEqual([{ type: 'env', vars: { BRAVE_API_KEY: 'k' } }]);
  });

  it('holds changes made while the engine starts and posts them, merged, when it is ready', () => {
    const s = supervise();
    s.supervisor.start();
    s.supervisor.setEnv({ BRAVE_API_KEY: 'k' });
    s.supervisor.setEnv({ BRAVE_API_KEY: null, NVIDIA_API_KEY: 'nv' });
    expect(s.last().posted).toEqual([]);
    s.last().ready();
    expect(s.last().posted).toEqual([{ type: 'env', vars: { BRAVE_API_KEY: null, NVIDIA_API_KEY: 'nv' } }]);
    s.last().ready();
    expect(s.last().posted).toHaveLength(1);
  });
});
