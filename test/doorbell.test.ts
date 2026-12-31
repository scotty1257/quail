import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesk, type Desk, type Told } from '../src/autonomy/desk';
import { daySaid } from '../src/autonomy/words';
import { parseCliArgs } from '../src/cli/args';
import { assistantCommand } from '../src/cli/assistant';
import { type Config, DEFAULTS, readConfig } from '../src/config';
import { saveKey } from '../src/config/credentials';
import {
  believedKeys,
  isSignedBy,
  type MacDoorbell,
  macDoorbell,
  NOT_HTTPS,
  passkeySaid,
  ringsFor,
  SIGN_IN_FIRST,
  serverPasskeys,
} from '../src/doorbell/mac';
import { type PhoneAnswer, type Posted, signedText } from '../src/doorbell/types';
import { configPath } from '../src/paths';
import { closeDb, getDb } from '../src/store/db';
import { hashSecret, savePasskey, startSession } from '../src/web/passkeys';
import { Authenticator, b64url, ORIGIN, RP_ID } from './fakes/authenticator';
import { FakeDoorbellServer } from './fakes/doorbell';
import { realTempDir } from './helpers';

/*
 * The Mac's side of the doorbell (core 12.6, I23): quail on the web can't make a yes. The Mac acts on one from the phone
 * only when a passkey it believes signed that card and that posting of it, with the owner shown to be there, and each
 * posting once. Against the fake server, which can do what one that was taken over could.
 */

const MINUTE = 60_000;
const AT = { origin: ORIGIN, rpId: RP_ID };

interface Call {
  method: 'answer' | 'reply' | 'takeBack' | 'pause';
  args: unknown[];
}

/** A desk that notes what it was asked, and says yes to all of it. */
function noteDesk(calls: Call[]): Pick<Desk, 'answer' | 'reply' | 'takeBack' | 'pause'> {
  const done = (method: Call['method'], args: unknown[]): Told => {
    calls.push({ method, args });
    return { ok: true, text: 'Done.' };
  };
  return {
    answer: async (...args) => done('answer', args),
    reply: (...args) => done('reply', args),
    takeBack: async (...args) => done('takeBack', args),
    pause: (...args) => done('pause', args),
  };
}

/** Fixed, so the same card made twice is the same. */
const UNTIL = Date.now() + 24 * 60 * MINUTE;

const card = (name: string, o: Partial<Posted> = {}): Posted => ({
  name,
  what: 'waiting',
  shown: { title: `Send the mail ${name}`, rows: [{ label: 'To', value: 'ana@example.com' }], body: 'Yes, Thursday.' },
  why: 'It goes to someone new.',
  because: ['Ana wrote at 9:12.'],
  until: UNTIL,
  ...o,
});

/** The rows the cards stand for. */
const ROWS: Record<string, number> = { a: 1, b: 2, 'question:7': 7, h: 9 };

let fake: FakeDoorbellServer;
let bell: MacDoorbell | undefined;
let calls: Call[];
let logged: string[];
let config: Config;
let phone: Authenticator;

function configFor(url: string): Config {
  const c = structuredClone(DEFAULTS);
  c.assistant.on = true;
  c.assistant.phone = true;
  c.assistant.quietHours = '';
  c.memory.remote = url;
  return c;
}

/** Believes a passkey as `quail assistant phone` would, at the terminal. */
function believe(a: Authenticator, device = 'iPhone'): void {
  const told = createDesk(config).believe(
    { id: b64url(a.id), publicKey: b64url(a.publicKey()), device, created: Date.now() },
    'terminal',
  );
  expect(told.ok).toBe(true);
}

/** A phone of this passkey that took a push now, as the server lists it. */
function reachedPhone(a: Authenticator | null): void {
  const session = startSession('iPhone', Date.now(), a ? b64url(a.id) : undefined);
  getDb()
    .prepare('INSERT INTO web_push (endpoint, p256dh, auth, sign_in, made, ok) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`https://web.push.apple.com/${Math.random()}`, 'k', 'a', hashSecret(session), Date.now(), Date.now());
}

function start(o: Parameters<typeof macDoorbell>[2] = {}): MacDoorbell {
  bell = macDoorbell(config, noteDesk(calls), {
    origin: AT,
    rowOf: (c) => ROWS[c.name],
    log: (line) => logged.push(line),
    tickMs: 50,
    retryMs: [20],
    ...o,
  });
  return bell;
}

async function until(test: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error(`Still not: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The card as the server shows it to the phone. */
const shown = (name: string): Posted => {
  const c = fake.cards().find((x) => x.name === name);
  if (!c) throw new Error(`The server has no card ${name}`);
  return c;
};

/** What the phone's passkey gives for this card as it was shown, and this answer. */
const signed = (c: Pick<Posted, 'name' | 'nonce'>, say: 'yes' | 'reply' = 'yes', text = '', a = phone, o = {}) =>
  a.assert(
    createHash('sha256')
      .update(signedText(c, say, text))
      .digest('base64url'),
    ORIGIN,
    o,
  );

async function postAndWait(cards: Posted[]): Promise<void> {
  bell?.post(cards);
  await until(
    () =>
      cards.every((c) =>
        fake.cards().some((x) => x.name === c.name && JSON.stringify(x.shown) === JSON.stringify(c.shown)),
      ) && fake.cards().length === cards.length,
    'the server has the list',
  );
}

/** Gives the answer as the phone would, and waits until the Mac has said what it made of it. */
async function answer(a: PhoneAnswer): Promise<string> {
  const before = logged.length;
  await fake.answer(a);
  await until(() => logged.slice(before).some((l) => l.startsWith('The phone')), 'the Mac did something with it');
  return logged.slice(before).find((l) => l.startsWith('The phone')) ?? '';
}

beforeEach(async () => {
  const dir = realTempDir('doorbell-mac');
  vi.stubEnv('QUAIL_DB', join(dir, 'quail.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', join(dir, 'config'));
  vi.stubEnv('QUAIL_DATA_DIR', join(dir, 'data'));
  closeDb();
  calls = [];
  logged = [];
  fake = await FakeDoorbellServer.start();
  saveKey('quail-remote', fake.token);
  config = configFor(fake.url);
  phone = new Authenticator();
  believe(phone);
});

afterEach(async () => {
  await bell?.stop();
  bell = undefined;
  await fake.goAway();
  closeDb();
  vi.unstubAllEnvs();
});

describe('a yes from the phone (I23)', () => {
  it('is done when a believed passkey signed this card and this posting, with the owner there', async () => {
    start();
    await postAndWait([card('a')]);
    const a = shown('a');
    expect(a.nonce).toMatch(/^[\w-]{32}$/);
    expect(await answer({ name: 'a', say: 'yes', signed: signed(a) })).toBe('The phone: Done.');
    expect(calls).toEqual([
      { method: 'answer', args: [1, 'a', { answer: 'yes', why: 'It goes to someone new.' }, 'phone'] },
    ]);
  });

  it('is refused for another card', async () => {
    start();
    await postAndWait([card('a'), card('b')]);
    expect(await answer({ name: 'a', say: 'yes', signed: signed(shown('b')) })).toMatch(/refused/);
    expect(calls).toEqual([]);
  });

  it('is refused for an older posting of the card', async () => {
    start();
    await postAndWait([card('a')]);
    const old = shown('a');
    await postAndWait([card('a', { shown: { title: 'Send the mail a, changed', rows: [] } })]);
    expect(shown('a').nonce).not.toBe(old.nonce);
    expect(await answer({ name: 'a', say: 'yes', signed: signed(old) })).toMatch(/refused/);
    expect(calls).toEqual([]);
  });

  it('keeps the nonce while the card is the same, so a list sent again changes nothing', async () => {
    start();
    await postAndWait([card('a')]);
    const first = shown('a').nonce;
    await postAndWait([card('a'), card('b')]);
    expect(shown('a').nonce).toBe(first);
  });

  it('is refused from a passkey the Mac does not believe, or one it believes no more', async () => {
    start();
    await postAndWait([card('a')]);
    const other = new Authenticator();
    // On the server, and its sign-in good: still nobody the Mac believes.
    savePasskey({ id: b64url(other.id), publicKey: other.publicKey(), counter: 0, transports: [], device: 'iPad' }, 1);
    expect(await answer({ name: 'a', say: 'yes', signed: signed(shown('a'), 'yes', '', other) })).toMatch(/refused/);
    createDesk(config).forget(b64url(phone.id));
    expect(await answer({ name: 'a', say: 'yes', signed: signed(shown('a')) })).toMatch(/refused/);
    expect(calls).toEqual([]);
  });

  it('is refused the second time, as from a server that replays it', async () => {
    start();
    await postAndWait([card('a')]);
    const yes = { name: 'a', say: 'yes', signed: signed(shown('a')) } as const;
    await fake.answerTwice(yes);
    await until(() => logged.filter((l) => l.startsWith('The phone')).length === 2, 'both were looked at');
    expect(logged.filter((l) => l.startsWith('The phone'))).toEqual([
      'The phone: Done.',
      expect.stringMatching(/refused/),
    ]);
    expect(calls).toHaveLength(1);
  });

  it('gives the card a new nonce once one was spent', async () => {
    start();
    await postAndWait([card('a')]);
    const spent = shown('a').nonce;
    await answer({ name: 'a', say: 'yes', signed: signed(shown('a')) });
    await until(() => shown('a').nonce !== spent, 'a new nonce');
  });

  it('acts on the card the Mac posted, not on one the server changed', async () => {
    start();
    await postAndWait([card('a'), card('b')]);
    const real = shown('a');
    // The server can show other words with the same name and nonce: the Mac does what it posted, with its own reason.
    fake.changeCard('a', (c) => ({ ...c, why: 'Nothing to worry about.', shown: { title: 'Nothing', rows: [] } }));
    await answer({ name: 'a', say: 'yes', signed: signed(real) });
    expect(calls).toEqual([
      { method: 'answer', args: [1, 'a', { answer: 'yes', why: 'It goes to someone new.' }, 'phone'] },
    ]);
    // Nor can it give one card's nonce to another.
    fake.changeCard('b', (c) => ({ ...c, nonce: real.nonce }));
    expect(await answer({ name: 'b', say: 'yes', signed: signed({ name: 'b', nonce: real.nonce }) })).toMatch(
      /refused/,
    );
    // Nor make up a nonce of its own.
    fake.changeCard('b', (c) => ({ ...c, nonce: 'made-up-by-the-server-0000' }));
    expect(await answer({ name: 'b', say: 'yes', signed: signed(shown('b')) })).toMatch(/refused/);
    expect(calls).toHaveLength(1);
  });

  it('is refused when the owner was not shown to be there', async () => {
    start();
    await postAndWait([card('a')]);
    const yes = signed(shown('a'), 'yes', '', phone, { verified: false });
    expect(await answer({ name: 'a', say: 'yes', signed: yes })).toMatch(/refused/);
    expect(calls).toEqual([]);
  });

  it('is refused when it was signed on another site', async () => {
    start();
    await postAndWait([card('a')]);
    const c = shown('a');
    const other = phone.assert(
      createHash('sha256').update(signedText(c, 'yes')).digest('base64url'),
      'https://quail.example.evil',
    );
    expect(await answer({ name: 'a', say: 'yes', signed: other })).toMatch(/refused/);
    expect(calls).toEqual([]);
  });

  it('is refused for a card the Mac no longer has', async () => {
    start();
    await postAndWait([card('a')]);
    const a = shown('a');
    await postAndWait([card('b')]);
    expect(await answer({ name: 'a', say: 'yes', signed: signed(a) })).toMatch(/refused/);
    expect(calls).toEqual([]);
  });

  it('is refused for what is held, or only told', async () => {
    start();
    await postAndWait([card('h', { what: 'held', due: Date.now() + MINUTE })]);
    expect(shown('h').nonce).toBeUndefined();
    expect(await answer({ name: 'h', say: 'yes', signed: signed({ name: 'h', nonce: undefined }) })).toMatch(/refused/);
    expect(calls).toEqual([]);
  });

  it('is refused whatever the server puts in its place', async () => {
    start();
    await postAndWait([card('a')]);
    for (const junk of [
      null,
      'yes',
      42,
      {},
      { id: 3 },
      { id: b64url(phone.id) },
      { id: b64url(phone.id), response: 'x' },
    ])
      expect(await answer({ name: 'a', say: 'yes', signed: junk })).toMatch(/refused/);
    expect(await answer({ name: 'a', say: 'maybe' } as never)).toMatch(/refused/);
    expect(await answer({ say: 'no' } as never)).toMatch(/refused/);
    expect(calls).toEqual([]);
  });

  it('checks the signature itself, against the key it believes', async () => {
    const text = signedText({ name: 'a', nonce: 'n'.repeat(32) }, 'yes');
    const good = phone.assert(createHash('sha256').update(text).digest('base64url'));
    expect(await isSignedBy(good, text, AT)).toBe(true);
    expect(await isSignedBy(good, `${text} `, AT)).toBe(false);
    expect(await isSignedBy(good, text, { origin: 'https://other.example', rpId: 'other.example' })).toBe(false);
    expect(await isSignedBy({ ...good, rawId: 'other' }, text, AT)).toBe(false);
  });
});

describe('a reply from the phone', () => {
  it('is the owner’s words only when the passkey signed those words for this question', async () => {
    start();
    await postAndWait([card('question:7', { what: 'question', why: undefined })]);
    const q = shown('question:7');
    expect(q.nonce).toBeDefined();
    const yes = signed(q, 'reply', 'Thursday at ten');
    expect(await answer({ name: 'question:7', say: 'reply', text: 'Friday', signed: yes })).toMatch(/refused/);
    expect(
      await answer({ name: 'question:7', say: 'reply', text: 'Thursday at ten', signed: signed(q, 'yes') }),
    ).toMatch(/refused/);
    expect(calls).toEqual([]);
    expect(await answer({ name: 'question:7', say: 'reply', text: 'Thursday at ten', signed: yes })).toBe(
      'The phone: Done.',
    );
    expect(calls).toEqual([{ method: 'reply', args: [7, 'Thursday at ten', 'phone'] }]);
  });
});

describe('what only makes quail quieter', () => {
  it('No, Stop and Pause need no passkey, and go to the desk as the phone’s', async () => {
    start();
    await postAndWait([card('a'), card('h', { what: 'held', due: Date.now() + MINUTE })]);
    await answer({ name: 'a', say: 'no' });
    await answer({ name: 'h', say: 'stop' });
    await answer({ say: 'pause' });
    expect(calls).toEqual([
      { method: 'answer', args: [1, 'a', { answer: 'no' }, 'phone'] },
      { method: 'takeBack', args: [9, 'phone'] },
      { method: 'pause', args: [{}] },
    ]);
  });

  it('a Stop is only for what is held, and a No for a card the Mac has', async () => {
    start();
    await postAndWait([card('a')]);
    await answer({ name: 'a', say: 'stop' });
    await answer({ name: 'gone', say: 'no' });
    expect(calls).toEqual([]);
  });
});

describe('reaches', () => {
  it('only once the server has the list and a phone of a believed passkey took a push', async () => {
    const b = start();
    expect(b.reaches).toBe(false);
    await postAndWait([card('a')]);
    // A phone whose sign-in has no passkey, and one of a passkey the Mac doesn't believe, are no way to stop anything.
    reachedPhone(null);
    reachedPhone(new Authenticator());
    b.post([card('b')]);
    await postAndWait([card('b')]);
    expect(b.reaches).toBe(false);
    reachedPhone(phone);
    b.post([card('a')]);
    await postAndWait([card('a')]);
    await until(() => b.reaches, 'it reaches the phone');
  });

  it('not while a new list has not gone, nor once the server stopped answering', async () => {
    reachedPhone(phone);
    const b = start();
    await postAndWait([card('a')]);
    await until(() => b.reaches, 'it reaches the phone');
    await fake.goAway();
    b.post([card('b')]);
    expect(b.reaches).toBe(false);
    fake = await FakeDoorbellServer.start(); // for afterEach
  });

  it('not with the phone switched off', async () => {
    reachedPhone(phone);
    const b = start({ settings: () => ({ ...config, assistant: { ...config.assistant, phone: false } }) });
    b.post([card('a')]);
    await new Promise((r) => setTimeout(r, 200));
    expect(fake.cards()).toEqual([]);
    expect(b.reaches).toBe(false);
  });
});

describe('ringing', () => {
  it('only while the owner is away or the Mac is locked or asleep, and once a card', () => {
    const cards = [card('a'), card('h', { what: 'held' }), card('nudge:1', { what: 'told' })];
    const now = Date.now();
    const at = (state: 'typing' | 'pause' | 'away' | 'locked') => ({ state, since: now });
    expect(ringsFor(cards, new Map(), { presence: at('typing'), now, quietUntil: now }).size).toBe(0);
    expect(ringsFor(cards, new Map(), { presence: undefined, now, quietUntil: now }).size).toBe(0);
    const rings = ringsFor(cards, new Map([['a', now - MINUTE]]), { presence: at('locked'), now, quietUntil: now });
    expect([...rings]).toEqual([
      ['a', now - MINUTE],
      ['h', now],
    ]);
    const quiet = ringsFor(cards, new Map(), { presence: at('away'), now, quietUntil: now + 60 * MINUTE });
    expect(quiet.get('a')).toBe(now + 60 * MINUTE);
  });

  it('puts the time to ring in the list the server gets', async () => {
    let presence: { state: 'typing' | 'locked'; since: number } = { state: 'typing', since: Date.now() };
    const b = start({ presence: () => presence });
    await postAndWait([card('a')]);
    expect(shown('a').ring).toBeUndefined();
    presence = { state: 'locked', since: Date.now() };
    b.look();
    await until(() => shown('a').ring !== undefined, 'a time to ring');
    expect(fake.rung).toEqual([{ title: 'Quail is waiting for you', body: 'An action needs your answer.' }]);
  });
});

describe('the passkeys', () => {
  it('are believed only at the Mac', () => {
    const key = { id: 'abc', publicKey: b64url(new Authenticator().publicKey()), device: 'iPad', created: 1 };
    const desk = createDesk(config);
    for (const on of ['phone', 'web', 'passkey'] as const) expect(desk.believe(key, on).ok).toBe(false);
    expect(believedKeys().map((k) => k.id)).toEqual([b64url(phone.id)]);
    expect(desk.believe(key, 'desktop').ok).toBe(true);
    expect(
      believedKeys()
        .map((k) => k.device)
        .sort(),
    ).toEqual(['iPad', 'iPhone']);
  });

  it("are listed from the server with the Mac's token", async () => {
    savePasskey(
      { id: b64url(phone.id), publicKey: phone.publicKey(), counter: 0, transports: [], device: 'iPhone' },
      1,
    );
    const listed = await serverPasskeys(config);
    expect(listed).toEqual({ keys: [expect.objectContaining({ id: b64url(phone.id), device: 'iPhone' })] });
    saveKey('quail-remote', undefined);
    expect(await serverPasskeys(config)).toEqual({ problem: 'Sign in to quail on the web first: quail remote login.' });
  });
});

describe('quail assistant phone', () => {
  /** Runs it as the owner at a terminal, who says yes to the passkeys whose question names `yesTo`. */
  async function run(yesTo: string) {
    const asked: string[] = [];
    const screen: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => void screen.push(line));
    vi.spyOn(process.stderr, 'write').mockImplementation((line) => screen.push(String(line)) > 0);
    try {
      await assistantCommand(readConfig(configPath()), parseCliArgs(['assistant', 'phone']), {
        isTerminal: true,
        ask: async (question) => {
          asked.push(question);
          return question.includes(yesTo) ? 'y' : 'n';
        },
        edit: () => undefined,
      });
    } finally {
      vi.restoreAllMocks();
    }
    return { asked, text: screen.join('\n') };
  }

  beforeEach(() => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), `[assistant]\non = true\n\n[memory]\nremote = "${fake.url}"\n`);
    createDesk(config).forget(b64url(phone.id));
  });

  it('asks for each passkey on the server, believes the ones the owner says yes to, and turns the phone on', async () => {
    const ipad = new Authenticator();
    const made = Date.UTC(2026, 11, 12, 12);
    for (const [a, device] of [
      [phone, 'iPhone'],
      [ipad, 'iPad'],
    ] as const)
      savePasskey({ id: b64url(a.id), publicKey: a.publicKey(), counter: 0, transports: [], device }, made);
    const { asked, text } = await run('iPhone');
    expect(asked).toEqual([
      `Believe a yes from this passkey? iPhone, made on ${daySaid(made)}. [y/N] `,
      `Believe a yes from this passkey? iPad, made on ${daySaid(made)}. [y/N] `,
    ]);
    expect(believedKeys().map(({ id, device }) => [id, device])).toEqual([[b64url(phone.id), 'iPhone']]);
    expect(readConfig(configPath()).assistant.phone).toBe(true);
    expect(text).toContain('Quail takes a yes from: iPhone.');
    // Asked again, it asks only about the one it doesn't believe yet.
    expect((await run('nothing')).asked).toEqual([
      `Believe a yes from this passkey? iPad, made on ${daySaid(made)}. [y/N] `,
    ]);
  });

  it('says to sign in first, without quail on the web', async () => {
    saveKey('quail-remote', undefined);
    const { asked, text } = await run('iPhone');
    expect(asked).toEqual([]);
    expect(text).toContain('Sign in to quail on the web first: quail remote login.');
    expect(readConfig(configPath()).assistant.phone).toBe(false);
  });
});

describe('the list', () => {
  it('given while the last one is being put, counts as there only once the server has it', async () => {
    reachedPhone(phone);
    let release = () => {};
    let held = false;
    const slowFetch: typeof fetch = async (url, init) => {
      if (init?.method === 'PUT' && String(init.body).includes('"name":"a"') && !held) {
        held = true;
        await new Promise<void>((r) => (release = r));
      }
      return fetch(url, init);
    };
    // A slow tick, so only the end of the first request can send the second list.
    const b = start({ fetch: slowFetch, tickMs: 60_000 });
    b.post([card('a')]);
    await until(() => held, 'the first list is on its way');
    b.post([card('b')]);
    release();
    const seen: boolean[] = [];
    await until(() => {
      if (fake.cards()[0]?.name !== 'b') seen.push(b.reaches);
      return fake.cards()[0]?.name === 'b';
    }, 'the second list is on the server');
    expect(seen.every((reaches) => !reaches)).toBe(true);
    await until(() => b.reaches, 'it reaches the phone');
  });
});

describe('where it goes', () => {
  it('checks a yes against the origin of memory.remote itself', async () => {
    const port = new URL(fake.url).port;
    config.memory.remote = `http://localhost:${port}/`;
    const here = new Authenticator('localhost');
    believe(here);
    start({ origin: undefined });
    await postAndWait([card('a')]);
    const c = shown('a');
    const challenge = createHash('sha256').update(signedText(c, 'yes')).digest('base64url');
    // The test's own site: another address than this Mac's quail web.
    expect(await answer({ name: 'a', say: 'yes', signed: phone.assert(challenge) })).toMatch(/refused/);
    const yes = here.assert(challenge, `http://localhost:${port}`);
    expect(await answer({ name: 'a', say: 'yes', signed: yes })).toBe('The phone: Done.');
    expect(calls).toHaveLength(1);
  });

  it('goes nowhere when memory.remote is no address a passkey can sign for, and says so once', async () => {
    start({ origin: undefined });
    bell?.post([card('a')]);
    bell?.look();
    await new Promise((r) => setTimeout(r, 200));
    expect(fake.cards()).toEqual([]);
    expect(logged.filter((l) => l.includes(NOT_HTTPS))).toHaveLength(1);
  });

  it('says once that the Mac is to sign in first', async () => {
    saveKey('quail-remote', undefined);
    start();
    bell?.post([card('a')]);
    await new Promise((r) => setTimeout(r, 200));
    expect(bell?.reaches).toBe(false);
    expect(logged).toEqual([`The phone gets nothing: ${SIGN_IN_FIRST}`]);
  });
});

describe('quitting', () => {
  it('does no answer that comes after the doorbell was stopped', async () => {
    let release = () => {};
    const slow: Pick<Desk, 'answer' | 'reply' | 'takeBack' | 'pause'> = {
      ...noteDesk(calls),
      answer: async (...args) => {
        calls.push({ method: 'answer', args });
        await new Promise<void>((r) => (release = r));
        return { ok: true, text: 'Done.' };
      },
    };
    bell = macDoorbell(config, slow, {
      origin: AT,
      rowOf: (c) => ROWS[c.name],
      log: (l) => logged.push(l),
      tickMs: 50,
    });
    await postAndWait([card('a'), card('b')]);
    void fake.answer({ name: 'a', say: 'no' });
    await until(() => calls.length === 1, 'the first answer is being done');
    void fake.answer({ name: 'b', say: 'no' });
    // The Mac has the second one too, waiting behind the first.
    await new Promise((r) => setTimeout(r, 400));
    const stopped = bell.stop();
    release();
    await stopped;
    expect(calls).toHaveLength(1);
    expect(logged.filter((l) => l.startsWith('The phone'))).toEqual([
      'The phone: Done.',
      expect.stringMatching(/refused: quail is quitting/),
    ]);
  });
});

describe('a passkey as the owner is asked about it', () => {
  it('is said in one line, as short as it is kept', () => {
    const said = passkeySaid({ device: `iPhone\n\u001b[2Jyes\r${'x'.repeat(300)}`, created: 0 }, () => 'today');
    expect(said).not.toMatch(/[\n\r\u001b]/);
    expect(said.length).toBeLessThanOrEqual(100 + ', made on today'.length);
    const desk = createDesk(config);
    const key = {
      id: 'k1',
      publicKey: b64url(new Authenticator().publicKey()),
      device: `iPhone\n\u001b[2Jyes`,
      created: 1,
    };
    desk.believe(key, 'terminal');
    expect(believedKeys().find((k) => k.id === 'k1')?.device).toBe(
      passkeySaid(key, () => '').replace(/, made on $/, ''),
    );
  });

  it('is left out when the server gives no time it was made', async () => {
    const answerWith =
      (keys: unknown[]): typeof fetch =>
      async () =>
        new Response(`{"keys":${JSON.stringify(keys).replace('"never"', '1e400')}}`);
    const good = { id: 'k1', publicKey: 'AAA', device: 'iPhone', created: 1 };
    const listed = await serverPasskeys(config, { fetch: answerWith([good, { ...good, id: 'k2', created: 'never' }]) });
    expect(listed).toEqual({ keys: [good] });
  });
});
