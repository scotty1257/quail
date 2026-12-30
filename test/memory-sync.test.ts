import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { remoteLogin, remoteLogout, remoteStatus } from '../src/cli/remote';
import { type Config, DEFAULTS, loadConfig } from '../src/config';
import { saveKey, storedKey } from '../src/config/credentials';
import { afterCapture } from '../src/memory/capture';
import { runMemoryCommand } from '../src/memory/commands';
import { nextEpisodeTime, recentEpisodes, storeEpisode } from '../src/memory/episodes';
import { storedProfile, storeProfile } from '../src/memory/profile';
import { backgroundSync, REMOTE_KEY, syncMemory, syncNotice } from '../src/memory/sync';
import * as store from '../src/store/db';
import {
  activeRecords,
  addRecord,
  deviceName,
  editRecord,
  forgetRecord,
  MAX_SYNCED_TEXT,
  recordByUid,
  recordHistory,
  undoLastEvent,
  unsyncedEvents,
} from '../src/store/memory';
import { handleApi } from '../src/web/api';
import { issueDeviceToken, revokeDevice, startSession } from '../src/web/passkeys';

/** The test server answers to its own address, as the real one answers to web.origin. */
const origin = () => `http://127.0.0.1:${port}`;

let serverDb: string;
let server: Server | undefined;
let port = 0;
/** When set, the next request is handled and then its reply is lost (the connection drops). */
let dropNextReply = false;

/** Runs `fn` against the cloud's database; everything else in the test is the Mac's. */
const onServer = <T>(fn: () => T): T => store.withDatabase(serverDb, fn);

async function startServer(): Promise<void> {
  const listening = createServer(async (req, res) => {
    if (dropNextReply) {
      dropNextReply = false;
      await handleApi(req, { writeHead: () => ({ end: () => req.socket.destroy() }) } as never, {
        origin: origin(),
        inDb: onServer,
      });
      return;
    }
    if (await handleApi(req, res, { origin: origin(), inDb: onServer })) return;
    res.writeHead(404).end();
  });
  server = listening;
  await new Promise<void>((ok) => listening.listen(port, '127.0.0.1', ok));
  port = (listening.address() as AddressInfo).port;
}

async function stopServer(): Promise<void> {
  await new Promise<void>((ok) => (server ? server.close(() => ok()) : ok()));
  server = undefined;
}

let config: Config;

beforeEach(async () => {
  const mac = mkdtempSync(join(tmpdir(), 'quail-sync-mac-'));
  vi.stubEnv('QUAIL_DATA_DIR', mac);
  vi.stubEnv('QUAIL_DB', join(mac, 'mac.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-sync-config-')));
  store.closeDb();
  serverDb = join(mkdtempSync(join(tmpdir(), 'quail-sync-cloud-')), 'cloud.db');
  port = 0;
  await startServer();
  saveKey(
    REMOTE_KEY,
    onServer(() => issueDeviceToken('mac')),
  );
  config = { ...structuredClone(DEFAULTS), memory: { capture: 'off', remote: `http://127.0.0.1:${port}` } };
});

afterEach(async () => {
  await stopServer();
  store.closeDb();
});

const texts = (records: { text: string }[]) => records.map((r) => r.text).sort();

describe('a long memory', () => {
  it('syncs when it is longer than the old 4000-character cap', async () => {
    // The memory tool and /memory edit put no limit on a memory's length, and journals already hold such memories.
    addRecord({ text: `Packing list: ${'socks, '.repeat(700)}`, source: 'tool' });
    addRecord({ text: 'Lives in Leeds.', source: 'user' });
    const result = await syncMemory(config);

    expect(result).toEqual({ pushed: 2, pulled: 0 });
    expect(texts(onServer(() => activeRecords()))).toContain('Lives in Leeds.');
    expect(unsyncedEvents()).toHaveLength(0);
  });

  it('one the cloud refuses is skipped and reported, not called an outage, and the rest syncs', async () => {
    addRecord({ text: 'Lives in Leeds.', source: 'user' });
    addRecord({ text: 'x'.repeat(MAX_SYNCED_TEXT + 1), source: 'import' });
    addRecord({ text: 'Likes tea', source: 'user' });
    const result = await syncMemory(config);

    expect(result).toEqual({ pushed: 2, pulled: 0, refused: 1 });
    expect(texts(onServer(() => activeRecords()))).toEqual(['Likes tea', 'Lives in Leeds.']);
    expect(unsyncedEvents()).toHaveLength(1);
    expect(syncNotice(result, 'https://quail.fly')).toMatch(/refused/);

    // Later changes keep syncing around it.
    addRecord({ text: 'Has a cat', source: 'user' });
    expect(await syncMemory(config)).toEqual({ pushed: 1, pulled: 0, refused: 1 });
  });

  it('a refused request that is not a push is not reported as unreachable', async () => {
    await stopServer();
    const refuser = createServer((_req, res) => res.writeHead(400).end('{}'));
    await new Promise<void>((ok) => refuser.listen(0, '127.0.0.1', ok));
    const remote = `http://127.0.0.1:${(refuser.address() as AddressInfo).port}`;
    try {
      expect(await syncMemory({ ...config, memory: { capture: 'off', remote } })).toEqual({ refused: true });
    } finally {
      await new Promise<void>((ok) => refuser.close(() => ok()));
    }
  });
});

describe('one memory, synced', () => {
  it('a fact saved on the Mac appears on the server and the reverse', async () => {
    addRecord({ text: 'Likes tea', source: 'user' });
    expect(await syncMemory(config)).toMatchObject({ pushed: 1 });
    expect(texts(onServer(() => activeRecords()))).toEqual(['Likes tea']);

    onServer(() => addRecord({ text: 'Lives in Leeds', source: 'user' }));
    expect(await syncMemory(config)).toMatchObject({ pushed: 0, pulled: 1 });
    expect(texts(activeRecords())).toEqual(['Likes tea', 'Lives in Leeds']);
  });

  it('offline changes queue and arrive later, once', async () => {
    await stopServer();
    for (const text of ['One', 'Two', 'Three']) addRecord({ text, source: 'user' });
    expect(await syncMemory(config)).toEqual({ offline: true });
    expect(unsyncedEvents()).toHaveLength(3);

    await startServer();
    expect(await syncMemory(config)).toMatchObject({ pushed: 3 });
    expect(await syncMemory(config)).toMatchObject({ pushed: 0 });
    expect(texts(onServer(() => activeRecords()))).toEqual(['One', 'Three', 'Two']);
    expect(texts(activeRecords())).toEqual(['One', 'Three', 'Two']);
  });

  it('a push interrupted after the server accepted is safe to repeat', async () => {
    const r = addRecord({ text: 'Has a cat called Pip', source: 'user' });
    dropNextReply = true;
    expect(await syncMemory(config)).toEqual({ offline: true });
    expect(onServer(() => recordHistory(r.uid))).toHaveLength(1);
    expect(unsyncedEvents()).toHaveLength(1);

    await syncMemory(config);
    expect(onServer(() => recordHistory(r.uid))).toHaveLength(1);
    expect(unsyncedEvents()).toEqual([]);
    expect(texts(onServer(() => activeRecords()))).toEqual(['Has a cat called Pip']);
  });

  it('both sides edited the same memory', async () => {
    const r = addRecord({ text: 'Works at Acme', source: 'user' });
    await syncMemory(config);
    onServer(() => editRecord(r.uid, 'Works at Globex'));
    editRecord(r.uid, 'Works at Initech');
    await syncMemory(config);

    // The Mac's edit reached the server after the web's, so it is the later one in the server's order.
    expect(onServer(() => recordByUid(r.uid))?.text).toBe('Works at Initech');
    expect(recordByUid(r.uid)?.text).toBe('Works at Initech');
    for (const history of [onServer(() => recordHistory(r.uid)), recordHistory(r.uid)]) {
      expect(history.map((e) => e.record.text)).toContain('Works at Globex');
    }
  });

  it('a forget on one side forgets on the other, and undo restores on both', async () => {
    const r = addRecord({ text: 'Allergic to peanuts', source: 'user' });
    await syncMemory(config);
    forgetRecord(r.uid);
    await syncMemory(config);
    expect(onServer(() => recordByUid(r.uid))?.status).toBe('deleted');

    undoLastEvent(deviceName());
    await syncMemory(config);
    expect(recordByUid(r.uid)?.status).toBe('active');
    expect(onServer(() => recordByUid(r.uid))?.status).toBe('active');
  });

  it('a revoked device token is refused and sync reports sign-in is needed', async () => {
    addRecord({ text: 'Prefers mornings', source: 'user' });
    onServer(() => revokeDevice('mac'));
    expect(await syncMemory(config)).toEqual({ signedOut: true });
    expect(unsyncedEvents()).toHaveLength(1);
  });

  it('pulls the episodes and the profile the server made', async () => {
    onServer(() => {
      storeEpisode({
        sessionId: 's1',
        title: 'Planning the trip',
        summary: 'Booked Lisbon.',
        topics: [],
        mode: 'chat',
        cwd: '/data',
        at: 5,
      });
      storeProfile({ sections: { identity: 'A developer.' } as never, builtAt: 7, fromEvents: 0 });
    });
    await syncMemory(config);
    expect(recentEpisodes().map((e) => e.title)).toEqual(['Planning the trip']);
    expect(storedProfile()?.sections.identity).toBe('A developer.');
  });

  describe('a conversation summarised on both sides', () => {
    const episode = (summary: string, at: number) => ({
      sessionId: 'web-session',
      title: 'Trip',
      summary,
      topics: ['trip'],
      mode: 'chat',
      cwd: '/work',
      at,
    });

    it("does not write the Mac's older copy of a summary over the cloud's newer one", async () => {
      onServer(() => storeEpisode(episode('Thinking about a trip.', 1000)));
      await syncMemory(config);
      onServer(() => storeEpisode(episode('Booked Lisbon for May.', 2000)));
      await syncMemory(config);

      expect(onServer(() => recentEpisodes())[0].summary).toBe('Booked Lisbon for May.');
      expect(recentEpisodes()[0].summary).toBe('Booked Lisbon for May.');
    });

    it('goes along with what the conversation had read, which a copy without it does not undo', async () => {
      const label = JSON.stringify({ writers: ['mail:ana@example.com'], holds: { mail: [] } });
      storeEpisode({ ...episode('Ana sent the code.', 1000), label });
      await syncMemory(config);
      expect(onServer(() => recentEpisodes())[0].label).toBe(label);
      // A server from before labels has kept it without, and sends it back.
      onServer(() => store.getDb().exec('UPDATE episodes SET label = NULL'));
      store.getDb().exec('UPDATE memory_sync SET episodes_pulled = 0');
      await syncMemory(config);
      expect(recentEpisodes()[0].label).toBe(label);
    });

    it('keeps the newer summary when an older one arrives for the same conversation', () => {
      storeEpisode(episode('Newer.', 2000));
      storeEpisode(episode('Older.', 1000));
      expect(recentEpisodes()).toHaveLength(1);
      expect(recentEpisodes()[0].summary).toBe('Newer.');
      storeEpisode(episode('Newest.', 3000));
      expect(recentEpisodes()[0].summary).toBe('Newest.');
    });

    it("still sends a newer summary from the Mac, even when the Mac's clock runs behind the cloud's", async () => {
      onServer(() => storeEpisode(episode('Cloud, on a fast clock.', 9_000_000)));
      await syncMemory(config);
      // The Mac summarises the same conversation later, but its clock reads earlier than the cloud's.
      storeEpisode({ ...episode('Mac, continued later.', 0), at: nextEpisodeTime('web-session', 5000) });
      await syncMemory(config);

      expect(onServer(() => recentEpisodes())[0].summary).toBe('Mac, continued later.');
      expect(recentEpisodes()[0].summary).toBe('Mac, continued later.');
    });
  });

  it('changes nothing when memory.remote is unset', async () => {
    addRecord({ text: 'Local only', source: 'user' });
    expect(await syncMemory({ ...config, memory: { capture: 'off', remote: '' } })).toEqual({ local: true });
    expect(onServer(() => activeRecords())).toEqual([]);
  });
});

describe('quail remote login', () => {
  it('a device link gives the Mac a token once the owner approves it in the browser', async () => {
    saveKey(REMOTE_KEY, undefined);
    const browser = onServer(() => startSession('phone', Date.now()));
    const printed: string[] = [];
    const approve = async (line: string) => {
      printed.push(line);
      const code = /\/approve#([\w-]+)/.exec(line)?.[1];
      if (!code) return;
      const headers = { cookie: `__Host-quail=${browser}`, origin: origin(), 'content-type': 'application/json' };
      const pending = await fetch(`${origin()}/api/device/pending?code=${code}`, { headers });
      expect(await pending.json()).toMatchObject({ device: 'studio mac' });
      const ok = await fetch(`${origin()}/api/device/approve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ code }),
      });
      expect(ok.status).toBe(200);
    };
    const device = await remoteLogin(origin(), 'studio mac', { print: (l) => void approve(l), pollMs: 20 });
    expect(device).toBe('studio mac');
    expect(printed.join('\n')).toMatch(/Check that the page shows [A-F0-9]{6}/);
    const token = storedKey(REMOTE_KEY);
    expect(token).toBeTruthy();
    expect(loadConfig().memory.remote).toBe(origin());
    // The token works for sync, and the link can't hand it out twice.
    addRecord({ text: 'Synced after login', source: 'user' });
    expect(await syncMemory(loadConfig())).toMatchObject({ pushed: 1 });
  });

  it('an unapproved link times out without a token', async () => {
    saveKey(REMOTE_KEY, undefined);
    await expect(remoteLogin(origin(), 'mac', { print: () => {}, pollMs: 5, timeoutMs: 60 })).rejects.toThrow(
      /not approved/,
    );
    expect(storedKey(REMOTE_KEY)).toBeUndefined();
  });

  it('status says where memory syncs and how it went; logout forgets the token', async () => {
    addRecord({ text: 'Waiting to sync', source: 'user' });
    expect(await remoteStatus(config)).toMatch(/Memory syncs with http:\/\/127\.0\.0\.1:\d+\. Sent 1, received 0\./);
    remoteLogout();
    expect(storedKey(REMOTE_KEY)).toBeUndefined();
    expect(await remoteStatus(config)).toMatch(/quail remote login/);
    expect(await remoteStatus({ ...config, memory: { capture: 'off', remote: '' } })).toMatch(/stays on this Mac/);
  });
});

describe('the memory routes refuse', () => {
  it('a request with no token, and a cookie POST from another site', async () => {
    expect((await fetch(`${origin()}/api/memory/events?after=0`)).status).toBe(401);
    const cross = await fetch(`${origin()}/api/memory/events`, {
      method: 'POST',
      headers: { cookie: '__Host-quail=abcdefghijklmnopqrstuvwxyz', 'content-type': 'application/json' },
      body: JSON.stringify({ events: [] }),
    });
    expect(cross.status).toBe(403);
  });

  it('a push in the wrong shape, whole', async () => {
    const token = onServer(() => issueDeviceToken('mac2'));
    const res = await fetch(`${origin()}/api/memory/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ events: [{ uid: 'x', memoryUid: 'y', op: 'add' }] }),
    });
    expect(res.status).toBe(400);
    expect(onServer(() => activeRecords())).toEqual([]);
  });
});

describe('when sync runs', () => {
  it('/memory sync syncs now and says how it went', async () => {
    addRecord({ text: 'Plays the cello', source: 'user' });
    expect(await runMemoryCommand(config, ['sync'])).toMatchObject({
      notice: { tone: 'ok', text: expect.stringMatching(/Sent 1, received 0/) },
    });
    expect(await runMemoryCommand({ ...config, memory: { capture: 'off', remote: '' } }, ['sync'])).toMatchObject({
      notice: { tone: 'info', text: expect.stringMatching(/stays on this Mac/) },
    });
  });

  it('after a capture the Mac syncs instead of building its own profile', async () => {
    for (const text of ['A', 'B', 'C', 'D', 'E', 'F']) addRecord({ text, source: 'user' });
    onServer(() => storeProfile({ sections: { identity: 'From the cloud.' } as never, builtAt: 1, fromEvents: 0 }));
    // No model answers at this host: a local rebuild would fail, and the profile would stay empty.
    await afterCapture({ ...config, host: 'http://127.0.0.1:1' });
    expect(onServer(() => activeRecords())).toHaveLength(6);
    expect(storedProfile()?.sections.identity).toBe('From the cloud.');
  });

  it('runs in the background at start and resolves to the notice, if any', async () => {
    addRecord({ text: 'Started', source: 'user' });
    expect(await backgroundSync(config)).toBeUndefined();
    await stopServer();
    expect(await backgroundSync(config)).toMatch(/could not be reached/);
  });

  it('is quiet when sync worked and says one sentence when it did not', () => {
    const remote = 'https://quail.example';
    expect(syncNotice({ pushed: 2, pulled: 1 }, remote)).toBeUndefined();
    expect(syncNotice({ local: true }, remote)).toBeUndefined();
    expect(syncNotice({ offline: true }, remote)).toBe(
      'Memory sync: https://quail.example could not be reached. Changes wait here for the next sync.',
    );
    expect(syncNotice({ signedOut: true }, remote)).toBe(
      'Memory sync: this Mac is signed out of https://quail.example. Run quail remote login https://quail.example.',
    );
  });
});

describe('a device token only syncs memory', () => {
  it('cannot approve another device or list what is waiting', async () => {
    const token = onServer(() => issueDeviceToken('mac3'));
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    expect((await fetch(`${origin()}/api/device/pending?code=x`, { headers })).status).toBe(401);
    const approve = await fetch(`${origin()}/api/device/approve`, { method: 'POST', headers, body: '{"code":"x"}' });
    expect(approve.status).toBe(401);
  });
});
