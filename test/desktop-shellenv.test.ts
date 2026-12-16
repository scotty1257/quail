import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENV_MARKER, fallbackEnv, loginShellEnv, parseShellEnv, shellEnvScript } from '../electron/shellenv';

const block = (env: object) => `${ENV_MARKER}${JSON.stringify(env)}${ENV_MARKER}`;

afterEach(() => vi.useRealTimers());

describe('shellEnvScript', () => {
  it('runs the given binary as node and prints the marked environment', () => {
    const script = shellEnvScript('/Apps/Quail.app/Contents/MacOS/Quail');
    expect(script).toContain('ELECTRON_RUN_AS_NODE=1');
    expect(script).toContain(ENV_MARKER);
    expect(script).toContain('/Apps/Quail.app/Contents/MacOS/Quail');
  });

  it("quotes an exec path with spaces and quotes so the shell can't split it", () => {
    expect(shellEnvScript("/My Apps/it's/Quail")).toContain(`'/My Apps/it'\\''s/Quail'`);
  });
});

describe('parseShellEnv', () => {
  it('ignores a banner and echo output around the block', () => {
    const out = `Welcome back\nloading nvm\n${block({ PATH: '/bin', KEY: 'v' })}\nbye\n`;
    expect(parseShellEnv(out)).toEqual({ PATH: '/bin', KEY: 'v' });
  });

  it('keeps values containing newlines and =', () => {
    const env = { MULTI: 'a\nb=c\n', TOKEN: 'x==' };
    expect(parseShellEnv(`noise\n${block(env)}`)).toEqual(env);
  });

  it('drops ELECTRON_RUN_AS_NODE', () => {
    expect(parseShellEnv(block({ A: '1', ELECTRON_RUN_AS_NODE: '1' }))).toEqual({ A: '1' });
  });

  it('is undefined without markers, with one marker, or with broken JSON', () => {
    expect(parseShellEnv('just a banner')).toBeUndefined();
    expect(parseShellEnv(`${ENV_MARKER}{"A":"1"}`)).toBeUndefined();
    expect(parseShellEnv(`${ENV_MARKER}{nope${ENV_MARKER}`)).toBeUndefined();
    expect(parseShellEnv(block(['a']))).toBeUndefined();
  });
});

describe('fallbackEnv', () => {
  it('puts the tool folders first without duplicating those already on PATH', () => {
    const env = fallbackEnv({ PATH: '/usr/bin:/opt/homebrew/bin' }, '/Users/me');
    expect(env.PATH).toBe('/usr/local/bin:/Users/me/.local/bin:/usr/bin:/opt/homebrew/bin');
  });

  it('defaults LANG, keeps an existing one, and marks itself', () => {
    expect(fallbackEnv({}, '/h').LANG).toBe('en_US.UTF-8');
    expect(fallbackEnv({ LANG: 'de_DE.UTF-8' }, '/h').LANG).toBe('de_DE.UTF-8');
    expect(fallbackEnv({}, '/h').QUAIL_DESKTOP_ENV).toBe('fallback');
  });

  it('drops undefined values', () => {
    expect(fallbackEnv({ A: undefined, B: 'b' }, '/h')).not.toHaveProperty('A');
  });
});

describe('loginShellEnv', () => {
  const base = { execPath: '/q', home: '/h', base: { PATH: '/usr/bin' } };

  it('uses the shell environment and runs zsh -ilc by default', async () => {
    const run = vi.fn(async () => `banner\n${block({ PATH: '/x', KEY: 'secret' })}`);
    const r = await loginShellEnv({ ...base, run });
    expect(r).toEqual({ env: { PATH: '/x', KEY: 'secret', LANG: 'en_US.UTF-8' }, source: 'shell' });
    expect(run).toHaveBeenCalledWith('/bin/zsh', ['-ilc', shellEnvScript('/q')], 5000);
  });

  it('falls back when the shell fails', async () => {
    const r = await loginShellEnv({ ...base, run: async () => Promise.reject(new Error('boom')) });
    expect(r.source).toBe('fallback');
    expect(r.env.QUAIL_DESKTOP_ENV).toBe('fallback');
  });

  it('falls back on output without a block', async () => {
    expect((await loginShellEnv({ ...base, run: async () => 'hello' })).source).toBe('fallback');
  });

  it('falls back after the timeout when the shell never answers', async () => {
    vi.useFakeTimers();
    const pending = loginShellEnv({ ...base, timeoutMs: 5000, run: () => new Promise<string>(() => {}) });
    await vi.advanceTimersByTimeAsync(5000);
    expect((await pending).source).toBe('fallback');
  });
});

describe('loginShellEnv with a real shell process', () => {
  const fakeShell = (body: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'q-shell-'));
    const shell = join(dir, 'shell');
    writeFileSync(shell, `#!/bin/sh\n${body}\n`);
    chmodSync(shell, 0o755);
    return { shell, dir };
  };

  it('uses the environment the shell printed even when a background program keeps its stdout open', async () => {
    const { shell, dir } = fakeShell(`sleep 8 &\nprintf '%s' '${block({ PATH: '/bin', KEY: 'k' })}'`);
    const started = Date.now();
    const got = await loginShellEnv({ shell, execPath: process.execPath, home: dir, base: {}, timeoutMs: 2000 });
    expect(got.source).toBe('shell');
    expect(got.env.KEY).toBe('k');
    expect(Date.now() - started).toBeLessThan(1500);
  }, 15_000);

  it('still falls back after the timeout, and kills a shell that really hangs', async () => {
    const { shell, dir } = fakeShell('sleep 30');
    const started = Date.now();
    const got = await loginShellEnv({ shell, execPath: process.execPath, home: dir, base: {}, timeoutMs: 400 });
    expect(got.source).toBe('fallback');
    expect(Date.now() - started).toBeLessThan(3000);
  }, 15_000);

  it('kills a shell that printed its environment and then hangs', async () => {
    const { shell, dir } = fakeShell(
      `echo $$ > "$0.pid"\nprintf '%s' '${block({ PATH: '/bin', KEY: 'k' })}'\nsleep 30`,
    );
    const got = await loginShellEnv({ shell, execPath: process.execPath, home: dir, base: {}, timeoutMs: 400 });
    expect(got.source).toBe('shell');
    await new Promise((r) => setTimeout(r, 900));
    const pid = Number(readFileSync(`${shell}.pid`, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 15_000);
});
