import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asDroppedPaths, pathsToMention } from '../electron/droppaths';
import { IPC } from '../electron/ipc';
import { type DesktopBridge, MAX_MENTIONED_FILES } from '../web/src/desktop';
import { realTempDir, tempDir } from './helpers';

/** A new file at `path`, with the folders it is in. */
function file(...path: string[]): string {
  const p = join(...path);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, 'x');
  return p;
}

describe('the path a dropped file is mentioned by', () => {
  let home = '';
  let folder = '';
  beforeEach(() => {
    home = realTempDir('drop-home');
    folder = join(home, 'work');
    mkdirSync(folder);
  });
  const path = (dropped: string, o: { folder?: string; home?: string } = {}) =>
    pathsToMention([dropped], { folder, home, ...o })[0];

  it('is relative in the conversation’s folder, ~/… in the home folder and whole anywhere else', () => {
    const outside = file(realTempDir('drop-outside'), 'c.txt');
    expect(path(file(folder, 'docs', 'a b.txt'))).toBe('docs/a b.txt');
    expect(path(file(home, 'Documents', 'b.txt'))).toBe('~/Documents/b.txt');
    expect(path(outside)).toBe(outside);
  });

  it('is no relative one without a conversation, or in a folder whose name only begins the same', () => {
    const inside = file(folder, 'a.txt');
    for (const none of [undefined, '', 'work', '~/work']) expect(path(inside, { folder: none })).toBe('~/work/a.txt');
    expect(path(file(home, 'work-2', 'a.txt'))).toBe('~/work-2/a.txt');
  });

  it('compares real paths, so a folder known by another name is the same one', () => {
    const inside = file(folder, 'a.txt');
    const link = join(realTempDir('drop-link'), 'project');
    symlinkSync(folder, link);
    expect(path(inside, { folder: link })).toBe('a.txt');
    expect(path(join(link, 'a.txt'))).toBe('a.txt');
    // macOS temp folders are in /var, a link to /private/var.
    const spelled = tempDir('drop-spelled');
    expect(realpathSync(spelled)).toContain(relative(tmpdir(), spelled));
    expect(path(file(realpathSync(spelled), 'b.txt'), { folder: spelled })).toBe('b.txt');
    expect(path(inside, { folder: undefined, home: link })).toBe('~/a.txt');
  });

  it('names a link by where it stands, as typing its name would', () => {
    const outside = file(realTempDir('drop-target'), 'real.txt');
    symlinkSync(outside, join(folder, 'link.txt'));
    expect(path(join(folder, 'link.txt'))).toBe('link.txt');
  });

  it('is not taken for the home folder when a name in the conversation’s folder begins with ~', () => {
    expect(path(file(folder, '~', 'a.txt'))).toBe('./~/a.txt');
    expect(path(file(folder, '~notes.txt'))).toBe('./~notes.txt');
  });

  it('is none for a file that has none, and for one quail can’t follow', () => {
    const a = file(folder, 'a.txt');
    expect(pathsToMention(['', a, '/.vol/1/2'], { folder, home })).toEqual([undefined, 'a.txt', undefined]);
  });
});

describe('the paths a page asks about', () => {
  it('are a short list of whole paths, or of none for a file a script made', () => {
    expect(asDroppedPaths(['/a/b', ''])).toEqual(['/a/b', '']);
    const most = Array.from({ length: MAX_MENTIONED_FILES }, (_, i) => `/f${i}`);
    expect(asDroppedPaths(most)).toEqual(most);
  });

  it('are refused whole when any of them is anything else', () => {
    const tooMany = Array.from({ length: MAX_MENTIONED_FILES + 1 }, (_, i) => `/f${i}`);
    const odd = [undefined, null, '/a', {}, { 0: '/a', length: 1 }, ['a'], ['../a'], ['~/a'], ['/a', 7], ['/a\0b']];
    for (const value of [...odd, tooMany, ['/a', ['/b']], [`/${'a'.repeat(5000)}`]])
      expect(asDroppedPaths(value), JSON.stringify(value)?.slice(0, 40)).toBeUndefined();
  });
});

describe('the bridge a page has', () => {
  const invoke = vi.fn(async () => ['notes.md']);
  const onDisk = new Map<unknown, string>();
  /** As Electron's: '' for a File from a script, and a throw for what is no File. */
  const getPathForFile = (f: unknown) => {
    if (!(f instanceof File)) throw new TypeError('getPathForFile expected to receive a File object');
    return onDisk.get(f) ?? '';
  };

  async function bridge(): Promise<DesktopBridge> {
    let exposed: DesktopBridge | undefined;
    vi.doMock('electron', () => ({
      contextBridge: { exposeInMainWorld: (_name: string, api: DesktopBridge) => (exposed = api) },
      ipcRenderer: { invoke, send: () => {}, on: () => {} },
      webUtils: { getPathForFile },
    }));
    await import('../electron/preload');
    return exposed as DesktopBridge;
  }
  beforeEach(() => {
    vi.resetModules();
    invoke.mockClear();
  });
  afterEach(() => vi.doUnmock('electron'));

  it('asks about the files it is handed by the paths the system has for them', async () => {
    const { droppedPaths } = await bridge();
    const file = new File(['x'], 'notes.md');
    onDisk.set(file, '/Users/me/work/notes.md');
    expect(await droppedPaths?.([file], '/Users/me/work')).toEqual(['notes.md']);
    expect(invoke).toHaveBeenCalledWith(IPC.droppedPaths, ['/Users/me/work/notes.md'], '/Users/me/work');
  });

  it('takes no path from the page, whatever it is handed', async () => {
    const { droppedPaths } = await bridge();
    const made = new File(['x'], '/etc/passwd');
    const odd = ['/etc/passwd', { name: 'passwd', path: '/etc/passwd' }, null, 7, new Blob(['x'])];
    await droppedPaths?.([made, ...odd] as File[], '/etc');
    expect(invoke).toHaveBeenCalledWith(IPC.droppedPaths, ['', '', '', '', '', ''], '/etc');
    for (const list of ['/etc/passwd', undefined, { 0: made, length: 1 }]) await droppedPaths?.(list as never, '/etc');
    expect(invoke.mock.calls.slice(1)).toEqual(Array(3).fill([IPC.droppedPaths, [], '/etc']));
  });

  it('asks the app to give a folder an egg, and to take it off', async () => {
    const { setFolderEgg } = await bridge();
    const egg = { shell: 'sky', marks: 'navy', pattern: 'bands', seed: 7 } as const;
    await setFolderEgg?.('/Users/me/work', egg);
    await setFolderEgg?.('/Users/me/work', null);
    expect(invoke.mock.calls).toEqual([
      [IPC.setFolderEgg, '/Users/me/work', egg],
      [IPC.setFolderEgg, '/Users/me/work', null],
    ]);
  });

  it('asks the app to pin a folder, and to unpin it', async () => {
    const { pinFolder } = await bridge();
    await pinFolder?.('/Users/me/work', true);
    await pinFolder?.('/Users/me/work', false);
    expect(invoke.mock.calls).toEqual([
      [IPC.pinFolder, '/Users/me/work', true],
      [IPC.pinFolder, '/Users/me/work', false],
    ]);
  });
});
