import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryCommand } from '../src/cli/memory';
import type { Config } from '../src/config';
import { runMemoryCommand } from '../src/memory/commands';
import * as store from '../src/store/db';
import {
  activeRecords,
  addRecord,
  deviceName,
  editRecord,
  recordHistory,
  supersedeRecord,
  undoLastEvent,
} from '../src/store/memory';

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

  const undo = async (...id: string[]) => (await runMemoryCommand({} as Config, ['undo', ...id])).notice?.text;
  /** The changes so far were made under another name: an older hostname of this Mac, or another device. */
  const madeUnder = (name: string) => store.getDb().prepare('UPDATE memory_events SET origin = ?').run(name);
  const texts = () => activeRecords().map((r) => r.text);

  it('offers a change that an older database holds under another hostname of this Mac', async () => {
    addRecord({ text: 'Likes green tea.', source: 'user' });
    addRecord({ text: 'Lives in Porto.', source: 'user' });
    madeUnder('Studio-2.local');
    expect(await undo()).toBe(
      'Nothing to undo under this device\'s name, Studio.local. The last change, saving "Lives in Porto.", was made under the name Studio-2.local. To undo it, type /memory undo #2.',
    );
    expect(texts()).toHaveLength(2);
    expect(await undo('#2')).toBe('Undid saving "Lives in Porto."');
    expect(await undo()).toContain('saving "Likes green tea."');
    await undo('1');
    expect(await undo('#1')).toBe('Nothing to undo for #1.');
    expect(await undo()).toBe('Nothing to undo.');
    expect(await undo('#3')).toBe('No memory #3. /memory lists them.');
    expect(texts()).toEqual([]);
  });

  it('undoes the change it named, also when a sync has brought a newer one since', async () => {
    addRecord({ text: 'Likes green tea.', source: 'user' });
    madeUnder('Studio-2.local');
    expect(await undo()).toContain('/memory undo #1.');
    addRecord({ text: 'Lives in Porto.', source: 'user' });
    madeUnder('Studio-2.local');
    expect(await undo('#1')).toBe('Undid saving "Likes green tea."');
    expect(texts()).toEqual(['Lives in Porto.']);
  });

  it('undoes nothing when the last change to the memory is another one than it named', async () => {
    const r = addRecord({ text: 'Likes tea.', source: 'user' });
    editRecord(r.uid, 'Likes green tea.');
    madeUnder('Studio-2.local');
    expect(await undo()).toContain('the edit to "Likes green tea."');
    editRecord(r.uid, 'Likes black tea.');
    expect(await undo('#1')).toBe(
      'Nothing was undone: the last change to #1 is now the edit to "Likes black tea.". To undo that one, type /memory undo #1 again.',
    );
    expect(texts()).toEqual(['Likes black tea.']);
    expect(await undo('#1')).toBe('Undid the edit to "Likes black tea."');
    // The same command sent once more doesn't go on to the change before it.
    expect(await undo('#1')).toContain(
      'Nothing was undone: the last change to #1 is now the edit to "Likes green tea."',
    );
    expect(texts()).toEqual(['Likes green tea.']);
  });

  it('brings the old memory back when the one that replaced it is named', async () => {
    const old = addRecord({ text: 'Lives in Porto.', source: 'user' });
    supersedeRecord(old.uid, { text: 'Lives in Lisbon.', source: 'auto' });
    expect(await undo('#2')).toBe('Undid the update to "Lives in Porto."');
    expect(texts()).toEqual(['Lives in Porto.']);
  });

  it('undoes the later change first when the memory that replaced this one has changed since', async () => {
    const porto = addRecord({ text: 'Lives in Porto.', source: 'user' });
    const lisbon = supersedeRecord(porto.uid, { text: 'Lives in Lisbon.', source: 'auto' });
    supersedeRecord(lisbon.uid, { text: 'Lives in Madrid.', source: 'auto' });
    expect(await undo('#1')).toBe(
      'Nothing was undone: after the update to "Lives in Porto." came the update to "Lives in Lisbon.". To undo that one first, type /memory undo #2.',
    );
    expect(texts()).toEqual(['Lives in Madrid.']);
    expect(await undo('#2')).toBe('Undid the update to "Lives in Lisbon."');
    expect(await undo('#1')).toBe('Undid the update to "Lives in Porto."');
    expect(texts()).toEqual(['Lives in Porto.']);
  });

  it('gives the command as a shell takes it: # would start a comment, and undo another change', async () => {
    addRecord({ text: 'Lives in Porto.', source: 'user' });
    madeUnder('cloud');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await memoryCommand({} as Config, { rest: ['undo'] } as never);
    expect(log.mock.calls.join('\n')).toMatch(/To undo it, run quail memory undo 1\.$/);
    log.mockRestore();
  });

  it('says so when a newer change stands under another name than the one it undid', async () => {
    addRecord({ text: 'Lives in Porto.', source: 'user' });
    madeUnder('Studio-2.local');
    const own = addRecord({ text: 'Likes green tea.', source: 'user' });
    store.getDb().exec('UPDATE memory_events SET seq = 10 WHERE seq = 1');
    expect(await undo()).toBe(
      'Undid saving "Likes green tea.". A newer change, saving "Lives in Porto.", was made under the name Studio-2.local. To undo it, type /memory undo #1.',
    );
    expect(recordHistory(own.uid).at(-1)?.op).toBe('delete');
    expect(texts()).toEqual(['Lives in Porto.']);
  });

  it('is QUAIL_DEVICE when that is set, whatever the database holds', () => {
    vi.stubEnv('QUAIL_DEVICE', 'cloud');
    expect(deviceName()).toBe('cloud');
  });
});
