import { readFileSync } from 'node:fs';
import { writePrivateFile } from '../src/privatefs';
import type { KeySaved, KeyStatus } from '../web/src/desktop';
import { DESKTOP_KEY_NAMES, isDesktopKeyName } from './messages';

/**
 * The keys the desktop app keeps for the engine: each value encrypted with Electron's safeStorage (on macOS, by a key
 * the login Keychain holds) and stored as base64 in keys.json in the app's userData folder, mode 0600. The engine's
 * environment is the login shell's with these on top. No import from the `electron` package: main.ts passes
 * safeStorage in, and the tests a fake. This is security-sensitive and fails closed: a name outside
 * DESKTOP_KEY_NAMES or a bad value is refused with a sentence, and a keys.json that can't be read is never
 * overwritten.
 */

/** The part of Electron's safeStorage the store uses. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(text: string): Buffer;
  /** Throws when the data wasn't encrypted by this app's Keychain key (another Mac's, or a damaged file). */
  decryptString(data: Buffer): string;
}

/** The most a key may hold, in UTF-8 bytes: no API key comes near it, and it keeps a paste of a whole file out. */
export const MAX_KEY_BYTES = 4096;

/** keys.json as read: its entries (name to base64 ciphertext), or why it can't be trusted to write over. */
export type KeyStore = { ok: true; entries: Record<string, string> } | { ok: false; error: string };

/** A Set or Remove: done, with the variables to send the running engine, or the sentence that says why not. */
export type KeyChange = { ok: true; vars: Record<string, string | null> } | { ok: false; error: string };

/**
 * Why a key name, and a value when one is given, can't be stored, or undefined when they can. The name must be one
 * of DESKTOP_KEY_NAMES; the value text, not blank, at most MAX_KEY_BYTES, on one line (a line break in an environment
 * value would break every header it is sent in).
 */
export function checkKey(name: unknown, value?: unknown): string | undefined {
  if (!isDesktopKeyName(name)) {
    const shown = typeof name === 'string' && name !== '' ? name : 'That';
    return `${shown} isn't a key Quail keeps. Choose one of the keys listed in Settings.`;
  }
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return 'The key must be text.';
  if (value.trim() === '') return 'The key is empty. Paste the key, then press Save.';
  if (Buffer.byteLength(value, 'utf8') > MAX_KEY_BYTES)
    return 'The key is longer than 4 KB, which no API key is. Check what was pasted, then try again.';
  if (/[\r\n]/.test(value)) return 'The key holds a line break. Paste it again as one line.';
  return undefined;
}

/**
 * keys.json's text as a store: no file (undefined) is no keys; an object whose every value is a string is its
 * entries; anything else can't be trusted, so a write that would replace it is refused rather than lose its keys.
 */
export function parseKeyStore(text: string | undefined): KeyStore {
  if (text === undefined) return { ok: true, entries: {} };
  const unreadable: KeyStore = {
    ok: false,
    error:
      "Quail can't read keys.json in its app folder, so it won't overwrite it and lose the keys in it. Delete " +
      '~/Library/Application Support/Quail/keys.json, then set your keys again.',
  };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return unreadable;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return unreadable;
  const entries: Record<string, string> = {};
  for (const [name, v] of Object.entries(value)) {
    if (typeof v !== 'string') return unreadable;
    entries[name] = v;
  }
  return { ok: true, entries };
}

/** The engine's environment: the login shell's with the stored keys on top, so a stored key wins. Only listed names. */
export function engineEnvWith(shell: Record<string, string>, stored: Record<string, string>): Record<string, string> {
  const env = { ...shell };
  for (const [name, value] of Object.entries(stored)) if (isDesktopKeyName(name)) env[name] = value;
  return env;
}

/**
 * Every listed key and where its value comes from, for Settings. An entry that won't decrypt shows as unreadable
 * even when the shell has the variable, so the owner sees the Keychain entry needs setting again. No value is in it.
 */
export function keyStatuses(
  shell: Record<string, string | undefined>,
  stored: Record<string, string>,
  unreadable: Iterable<string>,
): KeyStatus[] {
  const bad = new Set(unreadable);
  return DESKTOP_KEY_NAMES.map((name) => {
    if (stored[name] !== undefined) return { name, source: 'keychain' };
    if (bad.has(name)) return { name, source: 'unreadable' };
    return { name, source: shell[name] ? 'shell' : 'none' };
  });
}

/** What the engine gets for a removed key: the shell's value when it has one, else null, which deletes the variable. */
export function envForRemove(name: string, shell: Record<string, string | undefined>): Record<string, string | null> {
  return { [name]: shell[name] ?? null };
}

/**
 * keys.json and the keys decrypted from it. `load` reads it once at launch; Set and Remove read it again before they
 * write, so an entry another copy wrote, or a file that went bad since, is never lost.
 */
export class StoredKeys {
  private decrypted: Record<string, string> = {};
  private unreadable = new Set<string>();

  /** `safe` is read when a key is first decrypted or stored: Electron's safeStorage works only once the app is ready. */
  constructor(private readonly o: { file: () => string; safe: () => SafeStorageLike }) {}

  /**
   * Reads keys.json and decrypts each listed entry. One that won't decrypt, or whose value breaks checkKey's rules, is
   * skipped and marked unreadable. No file means no Keychain access at all.
   */
  load(): void {
    const store = this.read();
    this.decrypted = {};
    this.unreadable = new Set();
    if (!store.ok) return;
    for (const [name, data] of Object.entries(store.entries)) {
      if (!isDesktopKeyName(name)) continue;
      const value = this.decrypt(data);
      if (value === undefined || checkKey(name, value) !== undefined) this.unreadable.add(name);
      else this.decrypted[name] = value;
    }
  }

  /** The keys that decrypted, by name. */
  values(): Record<string, string> {
    return { ...this.decrypted };
  }

  /** Every listed key and where its value comes from, given the login shell's environment. */
  statuses(shell: Record<string, string | undefined>): KeyStatus[] {
    return keyStatuses(shell, this.decrypted, this.unreadable);
  }

  /** Encrypts and stores a key. The value is trimmed, since a pasted key often carries a space or two. */
  set(name: unknown, value: unknown): KeyChange {
    const refused = checkKey(name, value);
    if (refused) return { ok: false, error: refused };
    const key = name as string;
    const text = (value as string).trim();
    if (!this.o.safe().isEncryptionAvailable())
      return {
        ok: false,
        error:
          "The Keychain can't encrypt right now, so the key was not stored. Unlock your login keychain, then try again.",
      };
    const store = this.read();
    if (!store.ok) return store;
    let data: string;
    try {
      data = this.o.safe().encryptString(text).toString('base64');
    } catch (e) {
      return { ok: false, error: `The Keychain refused to encrypt the key: ${message(e)}` };
    }
    const written = this.write({ ...store.entries, [key]: data });
    if (written) return { ok: false, error: written };
    this.decrypted[key] = text;
    this.unreadable.delete(key);
    return { ok: true, vars: { [key]: text } };
  }

  /** Takes a key out of keys.json; the engine falls back to the shell's value, or loses the variable. */
  remove(name: unknown, shell: Record<string, string | undefined>): KeyChange {
    const refused = checkKey(name);
    if (refused) return { ok: false, error: refused };
    const key = name as string;
    const store = this.read();
    if (!store.ok) return store;
    if (key in store.entries) {
      const rest = { ...store.entries };
      delete rest[key];
      const written = this.write(rest);
      if (written) return { ok: false, error: written };
    }
    delete this.decrypted[key];
    this.unreadable.delete(key);
    return { ok: true, vars: envForRemove(key, shell) };
  }

  /** keys.json as a store. A missing file is no keys; one that can't be read at all is unreadable, as bad JSON is. */
  private read(): KeyStore {
    let text: string;
    try {
      text = readFileSync(this.o.file(), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return parseKeyStore(undefined);
      return parseKeyStore('');
    }
    return parseKeyStore(text);
  }

  /** Writes keys.json atomically, mode 0600. Undefined when written, else the sentence that says why not. */
  private write(entries: Record<string, string>): string | undefined {
    try {
      writePrivateFile(this.o.file(), `${JSON.stringify(entries, null, 2)}\n`);
      return undefined;
    } catch (e) {
      return `Quail could not save keys.json: ${message(e)}`;
    }
  }

  private decrypt(data: string): string | undefined {
    try {
      return this.o.safe().decryptString(Buffer.from(data, 'base64'));
    } catch {
      return undefined;
    }
  }
}

/** A KeyChange as the page sees it: the variables stay in the main process. */
export function keySaved(change: KeyChange): KeySaved {
  return change.ok ? { ok: true } : { ok: false, error: change.error };
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
