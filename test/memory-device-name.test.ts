import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config';
import { runMemoryCommand } from '../src/memory/commands';
import * as store from '../src/store/db';
import { addRecord, deviceName, recordHistory, undoLastEvent } from '../src/store/memory';

const host = vi.hoisted(() => ({ name: '' }));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  hostname: () => host.name,
}));

let path: string;
beforeEach(() => {
  vi.stubEnv('QUAIL_DEVICE', '');
  host.name = 'Studio.local';
  path = join(mkdtempSync(join(tmpdir(), 'quail-device-')), 'quail.db');
  store.closeDb();
  store.getDb(path);
});
afterEach(() => {
  store.closeDb();
  vi.unstubAllEnvs();
});

/** Another network gives the Mac another name, and quail is started again. */
const changeNetwork = () => {
  store.closeDb();
  host.name = 'dhcp-10-0-0-7.example.lan';
  store.getDb(path);
};

describe('the device name in the memory journal', () => {
  it('stays the same on another network, so undo still finds what was remembered here', () => {
    const r = addRecord({ text: 'Likes green tea.', source: 'user' });
    changeNetwork();
    expect(undoLastEvent(deviceName())?.uid).toBe(recordHistory(r.uid)[0].uid);
    expect(store.allMemories()).toEqual([]);
    expect(recordHistory(r.uid).map((e) => e.origin)).toEqual(['Studio.local', 'Studio.local']);
  });

  it('offers a change that an older database holds under another hostname of this Mac', async () => {
    const undo = async (...name: string[]) => (await runMemoryCommand({} as Config, ['undo', ...name])).notice?.text;
    addRecord({ text: 'Likes green tea.', source: 'user' });
    addRecord({ text: 'Lives in Porto.', source: 'user' });
    store.getDb().exec("UPDATE memory_events SET origin = 'Studio-2.local'");
    expect(await undo()).toBe(
      'Nothing to undo under this device\'s name, Studio.local. The last change, saving "Lives in Porto.", was made under the name Studio-2.local. To undo it, type /memory undo Studio-2.local.',
    );
    expect(store.allMemories()).toHaveLength(2);
    expect(await undo('Studio-2.local')).toBe('Undid saving "Lives in Porto."');
    expect(await undo()).toContain('saving "Likes green tea."');
    await undo('Studio-2.local');
    expect(await undo('Studio-2.local')).toBe('Nothing to undo under the name Studio-2.local.');
    expect(await undo()).toBe('Nothing to undo.');
    expect(store.allMemories()).toEqual([]);
  });

  it('is QUAIL_DEVICE when that is set, whatever the database holds', () => {
    vi.stubEnv('QUAIL_DEVICE', 'cloud');
    expect(deviceName()).toBe('cloud');
  });
});
