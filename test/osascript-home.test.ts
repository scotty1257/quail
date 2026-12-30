import { EventEmitter } from 'node:events';
import { symlinkSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appleProblem, listReminders } from '../src/apple';
import { showNotification } from '../src/schedule/notify';
import { pasteClipboardImage } from '../src/ui/clipboard';
import { osascriptBin } from '../src/util/osascript';
import { notify } from '../src/voice';
import { tempDir } from './helpers';

/**
 * A quail with another home folder and none of the tests' scripts named, as a test starts one that gives it an
 * environment of its own. It must not reach the apps and the screen of whoever is logged in. Nothing is run here,
 * whatever the code asks for.
 */
const started = vi.hoisted(() => [] as string[]);
vi.mock('node:child_process', async (original) => {
  const fake = (bin: string, ...rest: unknown[]) => {
    started.push(bin);
    const done = rest.at(-1);
    if (typeof done === 'function') done(null, { stdout: '', stderr: '' });
    return Object.assign(new EventEmitter(), { status: 0, unref: () => {} });
  };
  return { ...(await original<object>()), execFile: fake, execFileSync: fake, spawn: fake, spawnSync: fake };
});

let platform: PropertyDescriptor | undefined;
beforeEach(() => {
  started.length = 0;
  vi.stubEnv('QUAIL_OSASCRIPT_BIN', '');
  platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
});
afterEach(() => {
  if (platform) Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
});

const useAll = async () => {
  notify('quail', '', 'done');
  showNotification('quail', 'done');
  pasteClipboardImage(join(tempDir('osascript-home'), 'pastes'));
  return listReminders().then(
    () => undefined,
    (e: Error) => appleProblem('Reminders', e),
  );
};

it('asks no app and shows nothing from a quail with another home folder', async () => {
  expect(osascriptBin()).toBeUndefined();
  expect(await useAll()).toMatch(/^Reminders error: HOME is .*, which is not your home folder, so /);
  expect(started).toEqual([]);
});

it('knows the owner’s home by another spelling', () => {
  const { homedir } = userInfo();
  const link = join(tempDir('osascript-link'), 'home');
  symlinkSync(homedir, link);
  for (const same of [homedir, `${homedir}/`, link, `${link}/`]) {
    vi.stubEnv('HOME', same);
    expect(osascriptBin(), same).toBe('/usr/bin/osascript');
  }
  for (const other of [`${homedir}/Documents`, `${homedir}2`, join(link, 'gone')]) {
    vi.stubEnv('HOME', other);
    expect(osascriptBin(), other).toBeUndefined();
  }
});

it('asks macOS’s own osascript, by its full path, with the owner’s', async () => {
  vi.stubEnv('HOME', userInfo().homedir);
  vi.stubEnv('PATH', '/tmp/planted');
  expect(await useAll()).toBeUndefined();
  expect(started).toEqual(Array(4).fill('/usr/bin/osascript'));
});
