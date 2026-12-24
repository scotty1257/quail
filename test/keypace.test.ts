import { describe, expect, it } from 'vitest';
import { readKeyPace } from '../src/ui/keypace';

/** The Mac's settings as `defaults read -g` prints them, with these lines among them. */
const settings = (...lines: string[]) =>
  [
    '{',
    '    AppleInterfaceStyle = Dark;',
    ...lines.map((l) => `    ${l}`),
    '    NSNavRecentPlaces =     (',
    '    );',
    '}',
  ].join('\n');

/** The pace read on a Mac with these settings, never this one's. */
const paceOf = (text: string | Error, more: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}) =>
  readKeyPace({
    platform: 'darwin',
    env: {},
    read: async () => {
      if (text instanceof Error) throw text;
      return text;
    },
    ...more,
  });

describe('readKeyPace', () => {
  it("reads the keyboard settings, in macOS's units of 15 ms", async () => {
    expect(await paceOf(settings('InitialKeyRepeat = 15;', 'KeyRepeat = 2;'))).toEqual({ first: 225, every: 30 });
    expect(await paceOf(settings('InitialKeyRepeat = 120;', 'KeyRepeat = "1.5";'))).toEqual({
      first: 1800,
      every: 22.5,
    });
  });

  it('knows how a Mac repeats whose settings were never changed, which has none', async () => {
    expect(await paceOf(settings())).toEqual({ first: 500, every: 84 });
    expect(await paceOf(settings('KeyRepeat = 6;'))).toEqual({ first: 500, every: 90 });
  });

  it.each([
    ['they can’t be read', new Error('no such command')],
    ['what was read is not the settings', ''],
    ['one is not a number', settings('InitialKeyRepeat = 25;', 'KeyRepeat = fast;')],
    ['the repeat is off or slower than the settings go', settings('InitialKeyRepeat = 25;', 'KeyRepeat = 300000;')],
  ])('says nothing when %s', async (_why, text) => {
    expect(await paceOf(text)).toBeUndefined();
  });

  it('does not ask on another system, or over SSH, where the keyboard is on another machine', async () => {
    const read = () => Promise.reject(new Error('read'));
    let asked = 0;
    const counting = () => {
      asked++;
      return read();
    };
    expect(await readKeyPace({ platform: 'linux', env: {}, read: counting })).toBeUndefined();
    expect(
      await readKeyPace({ platform: 'darwin', env: { SSH_CONNECTION: '10.0.0.2 50000 10.0.0.1 22' }, read: counting }),
    ).toBeUndefined();
    expect(asked).toBe(0);
  });
});
