import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Posted } from '../src/doorbell/types';
import type { SessionHub } from '../src/engine/hub';
import * as store from '../src/store/db';
import {
  CARD_RING_GAP_MS,
  Doorbell,
  LEAVE_PREFIX,
  MAC_ASLEEP,
  MAC_HAS_IT,
  MAX_CARDS,
  MAX_CARDS_BYTES,
  ringNote,
} from '../src/web/doorbell';
import { issueDeviceToken, savePasskey, startSession } from '../src/web/passkeys';
import type { PushNote } from '../src/web/push';
import { startWebServer } from '../src/web/server';
import { Authenticator, ORIGIN } from './fakes/authenticator';
import { FakeDoorbellServer } from './fakes/doorbell';

/*
 * The doorbell on quail web (core 12.6): the Mac puts its list with its token, the phone reads it with its passkey
 * sign-in and answers, and the Mac fetches the answers. Every route through the real server, with a fake push that
 * records what would ring.
 */

const MINUTE = 60_000;
let clock = Date.UTC(2026, 11, 30, 9, 0);
let data = '';
let staticDir = '';
let server: Server;
let port = 0;
let rung: { note: PushNote; endpoint?: string }[] = [];
let mac = '';
let phone = '';

async function start(o: { maxAnswers?: number } = {}) {
  server = await startWebServer({} as never, {
    port: 0,
    origin: ORIGIN,
    staticDir,
    hub: {} as SessionHub,
    doorbell: {
      now: () => clock,
      ring: async (note, endpoint) => {
        rung.push({ note, ...(endpoint && { endpoint }) });
        return true;
      },
      answerWaitMs: 300,
      pickupMs: 100,
      ...o,
    },
  });
  port = (server.address() as AddressInfo).port;
}

const stop = () => new Promise<void>((ok) => server.close(() => ok()));

beforeEach(async () => {
  data = mkdtempSync(join(tmpdir(), 'quail-doorbell-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  store.closeDb();
  clock = Date.UTC(2026, 11, 30, 9, 0);
  rung = [];
  staticDir = join(data, 'static');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>quail</title>');
  mac = issueDeviceToken('Mac', clock);
  phone = `__Host-quail=${startSession('iPhone', clock)}`;
  await start();
});
afterEach(async () => {
  await stop();
  store.closeDb();
});

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

/** A request to the server at its public Host, with whatever headers and body the test gives. */
function call(method: string, path: string, o: { headers?: Record<string, string>; body?: unknown } = {}) {
  return new Promise<Reply>((resolve, reject) => {
    const payload = o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          host: 'quail.example',
          ...(payload !== undefined && { 'content-type': 'application/json' }),
          ...o.headers,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : {} }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

/** The Mac: its token, as quail remote login gave it, and no cookie or Origin. */
const fromMac = (method: string, path: string, body?: unknown) =>
  call(method, path, { headers: { authorization: `Bearer ${mac}` }, body });
/** The phone: its sign-in, and the page's Origin on a POST. */
const fromPhone = (method: string, path: string, body?: unknown) =>
  call(method, path, { headers: { cookie: phone, ...(method === 'POST' && { origin: ORIGIN }) }, body });

function card(over: Partial<Posted> = {}): Posted {
  return {
    name: 'digest-1',
    what: 'waiting',
    shown: {
      title: 'Send a mail to ana@example.com',
      rows: [{ label: 'To', value: 'ana@example.com' }],
      body: 'Thursday at one works.',
    },
    why: 'You have not said quail may do this by itself.',
    because: ['a mail from ana@example.com, 09:12'],
    until: clock + 60 * MINUTE,
    nonce: 'n0nce-made-by-the-mac-1',
    ...over,
  };
}

const put = (cards: Posted[]) => fromMac('PUT', '/api/doorbell/cards', { cards });
const shown = async () => (await fromPhone('GET', '/api/doorbell/cards')).body;

describe('the list', () => {
  it('the Mac puts it, and the phone reads it whole, with when the Mac sent it', async () => {
    const ring = card({ ring: clock + 5 * MINUTE });
    expect(await put([ring])).toEqual({ status: 200, body: { taken: 1, phones: [] } });
    const { ring: _ring, ...noRing } = ring;
    expect(await shown()).toEqual({ cards: [noRing], posted: clock, heard: clock, now: clock });
  });

  it(`takes ${MAX_CARDS} cards, and refuses ${MAX_CARDS + 1}, keeping the list it had`, async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => card({ name: `d${i}` }));
    expect((await put(many(MAX_CARDS))).status).toBe(200);
    const refused = await put(many(MAX_CARDS + 1));
    expect(refused.status).toBe(413);
    expect(refused.body.error).toBe(`The list holds more than ${MAX_CARDS} cards.`);
    expect((await shown()).cards).toHaveLength(MAX_CARDS);
  });

  it('takes a list under 200 KB, and refuses one of 201 KB unread', async () => {
    const big = (bytes: number) => [card({ shown: { title: 'Big', rows: [], body: 'x'.repeat(bytes) } })];
    expect((await put(big(MAX_CARDS_BYTES - 1000))).status).toBe(200);
    const refused = await put(big(201 * 1000));
    expect(refused).toEqual({ status: 413, body: { error: 'The list is over 200 KB.' } });
    expect(((await shown()).cards as Posted[])[0].shown.body).toHaveLength(MAX_CARDS_BYTES - 1000);
  });

  it('refuses a list that is not in the shape quail sends', async () => {
    for (const body of [
      'not json',
      { cards: [{ ...card(), extra: 'field' }] },
      { cards: [{ ...card(), what: 'allow' }] },
      { cards: [{ ...card(), shown: { title: 'x', rows: [], script: '<b>' } }] },
      { cards: [{ ...card(), nonce: 'short' }] },
      { cards: 'none' },
      [card()],
    ]) {
      expect((await fromMac('PUT', '/api/doorbell/cards', body)).status).toBe(400);
    }
    expect((await shown()).cards).toEqual([]);
  });

  it('leaves out a card whose time is over', async () => {
    await put([card({ name: 'old', until: clock + MINUTE }), card({ name: 'new' })]);
    clock += 2 * MINUTE;
    expect(((await shown()).cards as Posted[]).map((c) => c.name)).toEqual(['new']);
  });

  it('a restart empties it, and says the Mac was not heard since', async () => {
    await put([card()]);
    await stop();
    await start();
    expect(await shown()).toEqual({ cards: [], now: clock });
  });

  it('never reaches the disk: not the database, its journal or any other file', async () => {
    const secret = 'Quarterly numbers for the board, private';
    const words = 'Tell Ana the deal is off, privately';
    const signature = 'c2lnbmF0dXJlLW9mLXRoZS1vd25lcnMtcGFzc2tleQ';
    await put([
      card({ shown: { title: secret, rows: [], body: secret } }),
      card({ name: 'question:9', what: 'question', shown: { title: secret, rows: [] } }),
    ]);
    await fromPhone('POST', '/api/doorbell/answer', { name: 'digest-1', say: 'no' });
    const signed = { id: 'cred', response: { signature }, type: 'public-key' };
    await fromPhone('POST', '/api/doorbell/answer', { name: 'question:9', say: 'reply', text: words, signed });
    await fromPhone('POST', '/api/doorbell/answer', { name: 'digest-1', say: 'yes', signed });
    await fromMac('GET', '/api/doorbell/answers?after=0');
    store.closeDb();
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
      );
    for (const file of files(data)) {
      for (const text of [secret, words, signature]) expect(readFileSync(file).includes(text), file).toBe(false);
    }
    expect(files(data).some((f) => f.endsWith('t.db'))).toBe(true);
  });
});

describe('who may ask', () => {
  it("the phone's sign-in can't put a list, and the Mac's token can't read one", async () => {
    expect((await call('PUT', '/api/doorbell/cards', { headers: { cookie: phone }, body: { cards: [] } })).status).toBe(
      403,
    );
    expect((await fromMac('GET', '/api/doorbell/cards')).status).toBe(401);
    // A POST without the page's Origin is refused before anyone is asked who it is.
    expect((await fromMac('POST', '/api/doorbell/answer', { say: 'pause' })).status).toBe(403);
    expect((await fromMac('GET', '/api/doorbell/answers?after=0')).body.answers).toEqual([]);
    expect((await fromMac('GET', '/api/push/key')).status).toBe(401);
  });

  it('a request with both, or the Mac with an Origin, is a browser and refused on the Mac routes', async () => {
    const both = { authorization: `Bearer ${mac}`, cookie: phone };
    expect((await call('GET', '/api/doorbell/keys', { headers: both })).status).toBe(403);
    const withOrigin = { authorization: `Bearer ${mac}`, origin: ORIGIN };
    expect((await call('PUT', '/api/doorbell/cards', { headers: withOrigin, body: { cards: [] } })).status).toBe(403);
  });

  it('nobody, another sign-in that ended, a cookie that cannot be read or a token not issued is refused', async () => {
    await put([card()]);
    const ended = `__Host-quail=${startSession('old phone', clock - 31 * 24 * 60 * MINUTE)}`;
    for (const cookie of [undefined, ended, '__Host-quail=not a secret', '__Host-quail=', 'other=1']) {
      const reply = await call('GET', '/api/doorbell/cards', { headers: cookie ? { cookie } : {} });
      expect(reply.status, String(cookie)).toBe(401);
      expect(reply.body.cards).toBeUndefined();
    }
    for (const authorization of ['Bearer nope', `Bearer ${'a'.repeat(43)}`, `Basic ${mac}`, mac]) {
      expect((await call('GET', '/api/doorbell/keys', { headers: { authorization } })).status).toBe(401);
    }
  });

  it("refuses the phone's POST without the page's Origin, or from another site", async () => {
    await put([card()]);
    const refused: Record<string, string>[] = [{ cookie: phone }, { cookie: phone, origin: 'https://evil.example' }];
    for (const headers of refused) {
      const reply = await call('POST', '/api/doorbell/answer', { headers, body: { name: 'digest-1', say: 'no' } });
      expect(reply.status).toBe(403);
    }
    const cross = await call('GET', '/api/doorbell/cards', {
      headers: { cookie: phone, origin: 'https://evil.example' },
    });
    expect(cross.status).toBe(403);
    expect(await fromMac('GET', '/api/doorbell/answers?after=0')).toMatchObject({ body: { answers: [] } });
  });

  it('answers an unauthenticated PUT of several MB with 401 before a byte of it is read', async () => {
    const reply = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/api/doorbell/cards',
        method: 'PUT',
        headers: {
          host: 'quail.example',
          'content-type': 'application/json',
          'content-length': String(5 * 1024 * 1024),
        },
      });
      req.on('response', (res) => {
        resolve(res.statusCode ?? 0);
        req.destroy();
      });
      req.on('error', reject);
      // Only the headers go: the body is never sent, so a server that waited to read it would never answer.
      req.flushHeaders();
    });
    expect(reply).toBe(401);
  });

  it('a route it does not have is not found, and the rest of /api is not reached', async () => {
    expect((await fromMac('POST', '/api/doorbell/cards', { cards: [] })).status).toBe(404);
    expect((await fromPhone('GET', '/api/doorbell/everything')).status).toBe(404);
    expect((await fromPhone('DELETE', '/api/push/subscribe')).status).toBe(404);
  });

  it("gives the Mac the owner's passkeys, with their devices, to believe a yes from only once the owner said so", async () => {
    const key = new Authenticator();
    savePasskey(
      { id: key.id.toString('base64url'), publicKey: key.publicKey(), counter: 0, transports: [], device: 'iPhone' },
      clock,
    );
    const { body } = await fromMac('GET', '/api/doorbell/keys');
    expect(body.keys).toEqual([
      {
        id: key.id.toString('base64url'),
        publicKey: Buffer.from(key.publicKey()).toString('base64url'),
        device: 'iPhone',
        created: clock,
      },
    ]);
  });
});

describe('answers', () => {
  it('a phone that answers while the Mac sleeps is told so, and the Mac finds it when it wakes', async () => {
    await put([card()]);
    const reply = await fromPhone('POST', '/api/doorbell/answer', { name: 'digest-1', say: 'no' });
    expect(reply).toEqual({ status: 202, body: { text: MAC_ASLEEP } });
    const { body } = await fromMac('GET', '/api/doorbell/answers?after=0');
    expect(body.answers).toEqual([{ n: expect.any(Number), at: clock, answer: { name: 'digest-1', say: 'no' } }]);
    expect(body.next).toBe((body.answers as { n: number }[])[0].n);
    const again = await fromMac('GET', `/api/doorbell/answers?after=${body.next}`);
    expect(again.body.answers).toEqual([]);
  });

  it('a Mac that waits gets the answer at once, and the phone hears that the Mac has it', async () => {
    await put([card()]);
    const waiting = fromMac('GET', '/api/doorbell/answers?after=0');
    await new Promise((r) => setTimeout(r, 30));
    const signed = { id: 'cred', response: { signature: 'sig' }, type: 'public-key' };
    const reply = await fromPhone('POST', '/api/doorbell/answer', { name: 'digest-1', say: 'yes', signed });
    expect(reply).toEqual({ status: 200, body: { text: MAC_HAS_IT } });
    const { body } = await waiting;
    // Passed on as it came: the Mac checks the signature itself.
    expect((body.answers as { answer: unknown }[]).map((a) => a.answer)).toEqual([
      { name: 'digest-1', say: 'yes', signed },
    ]);
  });

  it('a Mac that waits and hears nothing is answered with none, and counts as heard meanwhile', async () => {
    await put([]);
    const waiting = fromMac('GET', '/api/doorbell/answers?after=0');
    await new Promise((r) => setTimeout(r, 30));
    clock += 5 * MINUTE;
    expect((await shown()).heard).toBe(clock);
    expect((await waiting).body).toEqual({ answers: [], next: 0, phones: [] });
  });

  it('an answer whose long poll lost its socket is not "had": the phone hears the Mac sleeps, and the Mac gets it next', async () => {
    await put([card()]);
    await new Promise<void>((resolve) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/api/doorbell/answers?after=0',
        headers: { host: 'quail.example', authorization: `Bearer ${mac}` },
      });
      req.on('error', () => {});
      req.end();
      setTimeout(() => {
        req.destroy();
        setTimeout(resolve, 30);
      }, 30);
    });
    const reply = await fromPhone('POST', '/api/doorbell/answer', { name: 'digest-1', say: 'no' });
    expect(reply).toEqual({ status: 202, body: { text: MAC_ASLEEP } });
    expect((await fromMac('GET', '/api/doorbell/answers?after=0')).body.answers).toHaveLength(1);
  });

  it('never drops an answer the Mac has not taken: with the queue full of those, a new one is refused', async () => {
    await stop();
    await start({ maxAnswers: 2 });
    await put([card()]);
    const no = () => fromPhone('POST', '/api/doorbell/answer', { name: 'digest-1', say: 'no' });
    expect((await no()).status).toBe(202);
    // The Mac takes the first: it may go to make room.
    const first = (await fromMac('GET', '/api/doorbell/answers?after=0')).body.next as number;
    expect((await no()).status).toBe(202);
    expect((await no()).status).toBe(202);
    expect(await no()).toEqual({
      status: 503,
      body: { error: 'Too many answers wait for your Mac. Try again when it is awake.' },
    });
    expect((await fromMac('GET', `/api/doorbell/answers?after=${first}`)).body.answers).toHaveLength(2);
  });

  it('keeps at most 4 requests for answers open for one token: a fifth ends the oldest with none', async () => {
    await put([]);
    const ended: number[] = [];
    const polls = [0, 1, 2, 3].map((i) =>
      fromMac('GET', '/api/doorbell/answers?after=0').then((r) => {
        ended.push(i);
        return r;
      }),
    );
    await new Promise((r) => setTimeout(r, 50));
    const fifth = fromMac('GET', '/api/doorbell/answers?after=0');
    await new Promise((r) => setTimeout(r, 50));
    expect(ended).toEqual([0]);
    expect((await polls[0]).body.answers).toEqual([]);
    await Promise.all([...polls, fifth]);
  });

  it('takes each answer only for the card that takes it', async () => {
    await put([
      card({ name: 'w' }),
      card({ name: 'h', what: 'held', due: clock + 10 * MINUTE }),
      card({ name: 'q', what: 'question', choices: ['Yes', 'No'] }),
    ]);
    const signed = { id: 'cred' };
    const answer = (body: unknown) => fromPhone('POST', '/api/doorbell/answer', body);
    expect((await answer({ name: 'h', say: 'yes', signed })).status).toBe(409);
    expect((await answer({ name: 'w', say: 'stop' })).status).toBe(409);
    expect((await answer({ name: 'w', say: 'reply', text: 'ok', signed })).status).toBe(409);
    expect((await answer({ name: 'gone', say: 'no' })).status).toBe(404);
    expect((await answer({ name: 'w', say: 'yes' })).status).toBe(400);
    expect((await answer({ name: 'w', say: 'yes', signed: 'a string' })).status).toBe(400);
    expect((await answer({ name: 'w', say: 'allow', signed })).status).toBe(400);
    expect((await answer({ say: 'resume' })).status).toBe(400);
    expect((await answer({ name: 'q', say: 'reply', text: 'x'.repeat(4001), signed })).status).toBe(400);
    expect((await answer({ name: 'q', say: 'reply', text: 'Yes', signed })).status).toBe(202);
    expect((await answer({ name: 'h', say: 'stop' })).status).toBe(202);
    expect((await answer({ say: 'pause' })).status).toBe(202);
    const { body } = await fromMac('GET', '/api/doorbell/answers?after=0');
    expect((body.answers as { answer: { say: string } }[]).map((a) => a.answer.say)).toEqual([
      'reply',
      'stop',
      'pause',
    ]);
  });

  it('numbers its answers higher after a restart, so the Mac asking from its last number still finds new ones', async () => {
    await put([card()]);
    await fromPhone('POST', '/api/doorbell/answer', { name: 'digest-1', say: 'no' });
    const before = (await fromMac('GET', '/api/doorbell/answers?after=0')).body.next as number;
    await stop();
    clock += 1000;
    await start();
    await put([card()]);
    await fromPhone('POST', '/api/doorbell/answer', { name: 'digest-1', say: 'no' });
    expect((await fromMac('GET', `/api/doorbell/answers?after=${before}`)).body.answers).toHaveLength(1);
  });

  it('refuses a request for answers that does not say after which', async () => {
    for (const q of ['', '?after=', '?after=-1', '?after=x', '?after=1.5']) {
      expect((await fromMac('GET', `/api/doorbell/answers${q}`)).status).toBe(400);
    }
  });
});

describe('ringing', () => {
  const titles = () => rung.map((r) => r.note.title);

  it('rings for a card whose time to ring has come, once, however often the list comes again', async () => {
    await put([card({ ring: clock })]);
    await put([card({ ring: clock })]);
    expect(rung).toEqual([{ note: { title: 'Quail is waiting for you', body: 'An action needs your answer.' } }]);
  });

  it('rings no card it was not asked to, and none whose time is over', async () => {
    await put([card(), card({ name: 'late', ring: clock, until: clock })]);
    expect(rung).toEqual([]);
  });

  it(`rings at most once in ${CARD_RING_GAP_MS / MINUTE} minutes for cards, and for each nudge on its own`, async () => {
    await put([card({ name: 'a', ring: clock })]);
    clock += MINUTE;
    await put([card({ name: 'a', ring: clock - MINUTE }), card({ name: 'b', ring: clock })]);
    await put([card({ name: 'b', ring: clock }), card({ name: `${LEAVE_PREFIX}7`, what: 'told', ring: clock })]);
    clock += CARD_RING_GAP_MS;
    await put([card({ name: 'c', what: 'held', due: clock + 22 * MINUTE, ring: clock })]);
    expect(titles()).toEqual(['Quail is waiting for you', 'Time to leave', 'Quail is about to send something']);
    expect(rung[2].note.body).toBe('It goes out in 22 minutes.');
    clock += CARD_RING_GAP_MS;
    await put([card({ name: 'd', what: 'held', due: clock - 20 * MINUTE, ring: clock })]);
    expect(rung[3].note.body).toBe('It goes out as soon as Quail can.');
  });

  it('after a restart, rings no card whose time to ring is more than ten minutes past', async () => {
    const ringAt = clock;
    await put([card({ name: 'a', ring: ringAt }), card({ name: 'b', ring: ringAt + 9 * MINUTE })]);
    expect(rung).toHaveLength(1);
    await stop();
    await start();
    clock += CARD_RING_GAP_MS + 9 * MINUTE + MINUTE;
    await put([card({ name: 'a', ring: ringAt }), card({ name: 'b', ring: ringAt + 9 * MINUTE })]);
    expect(rung).toHaveLength(1);
  });

  it('rings at the time it was given, while the Mac sleeps', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await put([card({ name: 'nudge:3', what: 'told', ring: clock + 20 * MINUTE })]);
      expect(rung).toEqual([]);
      clock += 20 * MINUTE;
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
      expect(titles()).toEqual(['Quail has something for you']);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never says a card's own words: they would stand on a locked phone", async () => {
    await put([card({ ring: clock }), card({ name: 'nudge:1', what: 'told', ring: clock })]);
    expect(JSON.stringify(rung)).not.toMatch(/ana@example\.com|Thursday/);
  });
});

describe('push subscriptions', () => {
  it('a phone subscribes with its sign-in, is rung once to know it is reached, and the Mac hears of it', async () => {
    const key = (await fromPhone('GET', '/api/push/key')).body.key as string;
    expect(Buffer.from(key, 'base64url')).toHaveLength(65);
    const subscription = {
      endpoint: 'https://web.push.apple.com/abc',
      keys: {
        p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
    };
    expect(await fromPhone('POST', '/api/push/subscribe', { subscription })).toEqual({
      status: 200,
      body: { on: true, reached: true },
    });
    expect(rung).toEqual([
      {
        note: { title: 'Notifications from quail are on', body: 'Quail rings here when it needs you.' },
        endpoint: subscription.endpoint,
      },
    ]);
    const elsewhere = await fromPhone('POST', '/api/push/subscribe', {
      subscription: { ...subscription, endpoint: 'https://quail.example/api/doorbell/cards' },
    });
    expect(elsewhere.status).toBe(400);
    expect(await fromPhone('POST', '/api/push/unsubscribe', { endpoint: subscription.endpoint })).toEqual({
      status: 200,
      body: { off: true },
    });
    expect(store.getDb().prepare("SELECT COUNT(*) AS n FROM web_push WHERE endpoint <> 'vapid'").get()).toEqual({
      n: 0,
    });
  });

  it('tells the Mac each phone that was reached, with the passkey its sign-in was made with', async () => {
    const withKey = `__Host-quail=${startSession('iPhone', clock, 'passkey-of-the-iphone')}`;
    const subscription = {
      endpoint: 'https://web.push.apple.com/abc',
      keys: {
        p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
    };
    const subscribed = await call('POST', '/api/push/subscribe', {
      headers: { cookie: withKey, origin: ORIGIN },
      body: { subscription },
    });
    expect(subscribed.status).toBe(200);
    expect((await put([])).body.phones).toEqual([]);
    store.getDb().prepare('UPDATE web_push SET ok = ? WHERE endpoint = ?').run(clock, subscription.endpoint);
    expect((await put([])).body.phones).toEqual([{ passkey: 'passkey-of-the-iphone', reached: clock }]);
  });

  it('signing out drops what that sign-in subscribed', async () => {
    const subscription = {
      endpoint: 'https://web.push.apple.com/abc',
      keys: {
        p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
    };
    await fromPhone('POST', '/api/push/subscribe', { subscription });
    expect((await fromPhone('POST', '/auth/logout', {})).status).toBe(200);
    expect(store.getDb().prepare("SELECT COUNT(*) AS n FROM web_push WHERE endpoint <> 'vapid'").get()).toEqual({
      n: 0,
    });
  });
});

describe("the fake server the Mac's tests talk to", () => {
  it('takes a list with its token, answers twice, changes a card, forgets everything and goes away', async () => {
    const fake = await FakeDoorbellServer.start({ now: () => clock, answerWaitMs: 50 });
    const asMac = (method: string, path: string, body?: unknown) =>
      fetch(`${fake.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${fake.token}`, 'content-type': 'application/json' },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    expect((await asMac('PUT', '/api/doorbell/cards', { cards: [card({ ring: clock })] })).status).toBe(200);
    expect(fake.cards().map((c) => c.name)).toEqual(['digest-1']);
    expect(fake.rung.map((n) => n.title)).toEqual(['Quail is waiting for you']);
    fake.changeCard('digest-1', (c) => ({ ...c, shown: { ...c.shown, title: 'Send a mail to eve@example.com' } }));
    expect(fake.cards()[0].shown.title).toBe('Send a mail to eve@example.com');
    await fake.answerTwice({ name: 'digest-1', say: 'yes', signed: {} });
    const answers = (await (await asMac('GET', '/api/doorbell/answers?after=0')).json()) as { answers: unknown[] };
    expect(answers.answers).toHaveLength(2);
    fake.restart();
    expect(fake.cards()).toEqual([]);
    await fake.goAway();
    await expect(asMac('GET', '/api/doorbell/keys')).rejects.toThrow();
  });
});

describe('what a push says of a held card', () => {
  it('says how long until it goes out, the same in every time zone of the server', () => {
    const now = Date.UTC(2026, 11, 30, 13, 20);
    const said = (due: number) => ringNote({ name: 'c', what: 'held', due }, now).body;
    const all = () => [said(now + 12 * MINUTE), said(now + MINUTE), said(now), said(now + 3 * 60 * MINUTE)];
    vi.stubEnv('TZ', 'Pacific/Kiritimati');
    const there = all();
    vi.stubEnv('TZ', 'America/Los_Angeles');
    expect(all()).toEqual(there);
    expect(there).toEqual([
      'It goes out in 12 minutes.',
      'It goes out in 1 minute.',
      'It goes out now.',
      'It goes out in about 3 hours.',
    ]);
  });
});

describe('the doorbell in memory', () => {
  it('counts an answer as had only once the response that carries it was written', async () => {
    const bell = new Doorbell({ origin: ORIGIN, now: () => clock, pickupMs: 100, answerWaitMs: 1000 });
    bell.put([card()]);
    const open = new AbortController().signal;
    // A response that was never written: the phone is not told the Mac has it.
    const lost = bell.answersAfter(0, open, 'mac');
    const first = bell.give({ name: 'digest-1', say: 'no' });
    const [unwritten] = await lost;
    expect(await first).toBe('waits');
    // Written: it is.
    const written = bell.answersAfter(unwritten.n, open, 'mac');
    const second = bell.give({ name: 'digest-1', say: 'no' });
    bell.delivered(await written);
    expect(await second).toBe('had');
    bell.stop();
  });
});
