import { mkdtempSync, realpathSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applySetting } from '../src/agent/livesettings';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHost } from '../src/engine/host';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { resumeSession, savedConversation } from '../src/interaction/lifecycle';
import { runCommand } from '../src/interaction/slash';
import type { CommandHost } from '../src/interaction/slash/host';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';
import { FakeViewer } from './fake-viewer';

/*
 * `/web off` and `grounding = "off"` said "no web search" while the model could still search. Off now means none, and
 * the tool list, which is part of the cached prefix, never changes in the middle of a conversation.
 */

const fake = new FakeOllama();
let engine: Server;
let engineUrl = '';
/** The queries the search engine was asked. */
let searches: string[] = [];
let cwd = '';

beforeAll(async () => {
  await fake.start();
  engine = createServer((req, res) => {
    searches.push(new URL(req.url ?? '/', 'http://x').searchParams.get('q') ?? '');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ results: [{ title: 'Quail', url: 'https://a.example/quail', content: 'A bird.' }] }));
  });
  await new Promise<void>((ready) => engine.listen(0, '127.0.0.1', ready));
  engineUrl = `http://127.0.0.1:${(engine.address() as AddressInfo).port}`;
});
afterAll(() => {
  fake.close();
  engine.close();
});
beforeEach(() => {
  fake.reset();
  searches = [];
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-weboff-db-')), 'quail.db'));
  cwd = mkdtempSync(join(tmpdir(), 'quail-weboff-'));
});

const config = (grounding: Config['grounding']): Config => ({
  ...structuredClone(DEFAULTS),
  host: fake.host,
  grounding,
  checkpoints: false,
  memory: { ...DEFAULTS.memory, capture: 'off' },
  web: { ...DEFAULTS.web, provider: 'searxng', searxngUrl: engineUrl },
  models: { ...DEFAULTS.models, ask: 'small', chat: 'small', code: 'small', work: 'small', fast: 'small' },
});

const newSession = (grounding: Config['grounding'], mode: Session['mode'] = 'chat') =>
  createSession({ config: config(grounding), mode, cwd, model: 'small', skills: false });

async function send(s: Session, text: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const opts = { signal: new AbortController().signal, approve: async () => 'yes' as const };
  for await (const event of s.run(text, opts)) events.push(event);
  return events;
}

/** Runs a slash command; `at` holds the conversation's session, which a mode change replaces. */
async function typed(line: string, at: { session: Session }): Promise<string> {
  const notices: string[] = [];
  const host = {
    session: () => at.session,
    busy: () => false,
    notice: (text: string) => void notices.push(text),
    refresh: () => {},
    replaceSession: (next: Session) => {
      at.session = next;
    },
  } as unknown as CommandHost;
  await runCommand(host, line);
  return notices.join('\n');
}

interface Sent {
  messages: { role: string; content: string }[];
  tools?: { function: { name: string } }[];
}
const lastSent = () => fake.requests.at(-1) as unknown as Sent;
const offered = (r = lastSent()) => (r.tools ?? []).map((t) => t.function.name);
/** What a model server caches first: the system prompt and the tools, byte for byte. */
const prefix = (r = lastSent()) => JSON.stringify([r.messages[0], r.tools]);
const lastUser = () => lastSent().messages.findLast((m) => m.role === 'user')?.content;
const searchCall = { tool_calls: [{ function: { name: 'web_search', arguments: { query: 'quail' } } }] };

describe('a conversation that starts with web search off', () => {
  it.each(['ask', 'chat'] as const)(
    'does not offer it to the model in %s mode, nor tell it to search',
    async (mode) => {
      await send(newSession('auto', mode), 'hello');
      expect(offered()).toContain('web_search');
      await send(newSession('off', mode), 'hello');
      expect(offered()).not.toContain('web_search');
      expect(offered()).toContain('fetch_url');
      expect(prefix()).not.toMatch(/web_search|not configured/);
      expect(prefix()).toContain('Web search is off');
    },
  );

  it.each(['code', 'work'] as const)('still offers it in %s mode, which the setting is not for', async (mode) => {
    await send(newSession('off', mode), 'hello');
    expect(JSON.stringify(lastSent())).toContain('web_search');
  });

  it('ends the turn of a model that goes on asking for a search after it was turned off', async () => {
    const at = { session: newSession('auto') };
    await send(at.session, 'hello');
    await typed('/web off', at);
    const before = fake.requests.length;
    fake.script = Array.from({ length: 9 }, (_, i) => ({
      tool_calls: [{ function: { name: 'web_search', arguments: { query: `quail ${i}` } } }],
    }));
    const events = await send(at.session, 'what is a quail?');
    expect(searches).toEqual([]);
    expect(fake.requests.length - before).toBe(3);
    expect(JSON.stringify(events)).toContain('What kept failing: web_search (web search is off)');
  });

  it('says that the model can search from the next conversation when it is turned on, and keeps the prefix', async () => {
    const at = { session: newSession('off') };
    await send(at.session, 'hello');
    const before = prefix();
    expect(await typed('/web auto', at)).toMatch(/started with web search off.*\/web always.*\/clear/s);
    await send(at.session, 'and now?');
    expect(prefix()).toBe(before);
    at.session.clear();
    await send(at.session, 'a new one');
    expect(offered()).toContain('web_search');
  });
});

describe('/web off in the middle of a conversation', () => {
  it('runs no search and tells the model so, with the tool list as it was', async () => {
    const at = { session: newSession('auto') };
    await send(at.session, 'hello');
    const before = prefix();
    expect(lastUser()).not.toContain('Web search is off');
    expect(await typed('/web off', at)).toContain('no web search');

    fake.script = [searchCall, { content: 'I can’t look that up.' }];
    const events = await send(at.session, 'what is a quail?');
    expect(searches).toEqual([]);
    expect(prefix()).toBe(before);
    expect(lastUser()).toContain('Web search is off for this message');
    const result = lastSent().messages.findLast((m) => m.role === 'tool')?.content;
    expect(result).toMatch(/web search is off/i);
    expect(events.find((e) => e.type === 'tool_end')).toMatchObject({ result: { isError: true } });

    expect(await typed('/web auto', at)).not.toContain('started with');
    fake.script = [searchCall, { content: 'A bird.' }];
    await send(at.session, 'try again');
    expect(searches).toEqual(['quail']);
    expect(prefix()).toBe(before);
    expect(lastUser()).not.toContain('Web search is off');
  });

  it('stays off through /code and back, where the new tool list leaves it out', async () => {
    const at = { session: newSession('auto') };
    await send(at.session, 'hello');
    await typed('/web off', at);
    await typed('/code', at);
    expect(at.session.mode).toBe('code');
    await typed('/chat', at);
    await send(at.session, 'what is a quail?');
    expect(at.session.grounding).toBe('off');
    expect(offered()).not.toContain('web_search');
  });

  it('stays off in the conversation /resume goes to, as auto mode and the rules do', async () => {
    const saved = newSession('auto');
    await send(saved, 'hello');
    const at = { session: newSession('auto') };
    await typed('/web off', at);
    const row = store.loadSession(saved.id);
    if (!row) throw new Error('not saved');
    expect(resumeSession(at.session, row).grounding).toBe('off');
  });
});

/** The conversation as `quail -r`, `quail -c` and the hub open it again, under the config as it is now. */
function reopened(id: string, setting: Config['grounding']): Session {
  const row = store.loadSession(id);
  if (!row) throw new Error('not saved');
  return createSession({ config: config(setting), mode: 'chat', cwd, model: 'small', ...savedConversation(row) });
}

describe('/web in a conversation that is opened again', () => {
  /** A conversation with one answer, after which `line` was typed and nothing else was sent. */
  async function leftAfter(line: string, setting: Config['grounding'] = 'auto'): Promise<Session> {
    const at = { session: newSession(setting) };
    await send(at.session, 'hello');
    await typed(line, at);
    return at.session;
  }

  it('is still off, though nothing was sent after /web off', async () => {
    for (const setting of ['auto', 'always'] as const) {
      const again = reopened((await leftAfter('/web off', setting)).id, setting);
      expect(again.grounding, setting).toBe('off');
      fake.script = [searchCall, { content: 'I can’t look that up.' }];
      await send(again, 'what is a quail?');
      expect(offered(), setting).not.toContain('web_search');
    }
    expect(searches).toEqual([]);
  });

  it('keeps the other choices too, and the last one counts', async () => {
    expect(reopened((await leftAfter('/web always')).id, 'auto').grounding).toBe('always');
    const at = { session: await leftAfter('/web off') };
    await typed('/web auto', at);
    expect(reopened(at.session.id, 'always').grounding).toBe('auto');
  });

  it('follows the config when /web was never used, and a config that is off now whatever was chosen', async () => {
    const plain = newSession('auto');
    await send(plain, 'hello');
    expect(reopened(plain.id, 'always').grounding).toBe('always');
    expect(reopened(plain.id, 'off').grounding).toBe('off');
    expect(reopened((await leftAfter('/web always')).id, 'off').grounding).toBe('off');
  });

  it('is read by /resume, and does not turn search on again in a run that turned it off', async () => {
    const row = (s: Session) => {
      const saved = store.loadSession(s.id);
      if (!saved) throw new Error('not saved');
      return saved;
    };
    const [off, always] = [row(await leftAfter('/web off')), row(await leftAfter('/web always'))];
    expect(resumeSession(newSession('auto'), off).grounding).toBe('off');
    expect(resumeSession(newSession('auto'), always).grounding).toBe('always');
    expect(resumeSession(await leftAfter('/web off'), always).grounding).toBe('off');
  });

  it('goes with the conversation into code mode, and with the one /clear puts away', async () => {
    const at = { session: await leftAfter('/web off') };
    await typed('/code', at);
    await send(at.session, 'hello from code');
    expect(reopened(at.session.id, 'auto').grounding).toBe('off');
    store.archiveSession(at.session.id, 'put-away');
    expect(reopened('put-away', 'auto').grounding).toBe('off');
  });

  it('gives way to Settings only where that turns search off', async () => {
    const off = await leftAfter('/web off');
    off.config.grounding = 'always';
    applySetting(off, 'grounding');
    expect(off.grounding).toBe('off');

    const always = await leftAfter('/web always');
    always.config.grounding = 'off';
    applySetting(always, 'grounding');
    expect(always.grounding).toBe('off');
    // Settings turned it off, not this conversation: its own choice counts again once that is undone.
    always.config.grounding = 'auto';
    applySetting(always, 'grounding');
    expect(always.grounding).toBe('always');
  });

  it('is still off after another program that has the conversation open saves it', async () => {
    for (const line of ['/web auto', '/web always', undefined]) {
      const first = newSession('auto');
      await send(first, 'hello');
      if (line) await typed(line, { session: first });
      const second = reopened(first.id, 'auto');
      await typed('/web off', { session: second });
      await send(first, 'and in the other program?');
      expect(reopened(first.id, 'auto').grounding, line).toBe('off');
    }
  });

  it('is kept by the next save when the database refused it at first', async () => {
    const s = await leftAfter('/web always');
    const db = store.getDb();
    db.exec("CREATE TRIGGER busy BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    await typed('/web off', { session: s });
    expect(reopened(s.id, 'auto').grounding).toBe('always');
    db.exec('DROP TRIGGER busy');
    await send(s, 'go on');
    expect(reopened(s.id, 'auto').grounding).toBe('off');
  });

  it('is kept by the next save after the database refused it, also when the mode was switched in between', async () => {
    const at = { session: await leftAfter('/web always') };
    const db = store.getDb();
    db.exec("CREATE TRIGGER busy BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    await typed('/web off', at);
    db.exec('DROP TRIGGER busy');
    await typed('/work', at);
    await send(at.session, 'go on');
    expect(reopened(at.session.id, 'auto').grounding).toBe('off');
  });

  it('leaves the conversation’s place in the lists alone, and reads a damaged value as off', async () => {
    const s = newSession('auto');
    await send(s, 'hello');
    store.getDb().prepare('UPDATE sessions SET updated = 5 WHERE id = ?').run(s.id);
    await typed('/web always', { session: s });
    expect(store.loadSession(s.id)?.updated).toBe(5);
    store.getDb().prepare("UPDATE sessions SET grounding = 'sometimes' WHERE id = ?").run(s.id);
    expect(reopened(s.id, 'auto').grounding).toBe('off');
  });
});

describe('/web off on quail web', () => {
  const until = async (done: () => boolean, what: string) => {
    for (let i = 0; !done(); i++) {
      if (i > 2000) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const turnsEnded = (v: FakeViewer) =>
    v.frames.filter((f) => f.kind === 'event' && f.controller?.kind === 'turn.ended').length;
  const submit = async (v: FakeViewer, sessionId: string, text: string) => {
    const before = turnsEnded(v);
    expect(await v.call('turn.submit', { sessionId, text })).toMatchObject({ ok: true });
    await until(() => turnsEnded(v) > before, 'the turn to end');
  };

  it('turned off in Settings, runs no more searches in the conversations that are open', async () => {
    const root = realpathSync(cwd);
    const hub = new SessionHub({ config: config('auto'), roots: [root] });
    const page = new FakeViewer(hub);
    const open = async () => {
      const opened = await page.call('session.open', { cwd: root, mode: 'chat' });
      if (!opened.ok) throw new Error(opened.error.message);
      return opened.result.sessionId as string;
    };
    const [plain, always] = [await open(), await open()];
    await submit(page, plain, 'hello');
    const before = prefix();
    expect(offered()).toContain('web_search');
    await page.call('command.invoke', { sessionId: always, line: '/web always' });

    expect(await page.call('config.set', { key: 'grounding', value: 'off' })).toMatchObject({ ok: true });
    fake.script = [searchCall, { content: 'I can’t look that up.' }];
    await submit(page, plain, 'what is a quail?');
    expect(searches).toEqual([]);
    expect(prefix()).toBe(before);
    expect(lastUser()).toContain('Web search is off for this message');
    // Off wins over a choice to search that was made before it.
    await submit(page, always, 'what is a quail?');
    expect(searches).toEqual([]);
    await hub.closeAll();
  });

  it.each(['closed for being idle', 'cut off with its server'])('holds after the conversation was %s', async (how) => {
    const idle = how === 'closed for being idle';
    const root = realpathSync(cwd);
    const first = new SessionHub({ config: config('auto'), roots: [root], ...(idle ? { idleCloseMs: 20 } : {}) });
    const page = new FakeViewer(first);
    const opened = await page.call('session.open', { cwd: root, mode: 'chat' });
    if (!opened.ok) throw new Error(opened.error.message);
    const sessionId = opened.result.sessionId as string;
    await submit(page, sessionId, 'hello');
    expect(offered()).toContain('web_search');
    expect(await page.call('command.invoke', { sessionId, line: '/web off' })).toMatchObject({ ok: true });
    if (idle) {
      page.conn.detach();
      await until(() => first.live().length === 0, 'the idle conversation to close');
    }

    // A server that was cut off saved nothing more: the next one has only the database.
    const next = idle ? first : new SessionHub({ config: config('auto'), roots: [root] });
    const later = new FakeViewer(next);
    await later.attach(sessionId);
    fake.script = [searchCall, { content: 'I can’t look that up.' }];
    await submit(later, sessionId, 'what is a quail?');
    expect(searches).toEqual([]);
    expect(offered()).not.toContain('web_search');
    await Promise.all([...new Set([first, next])].map((hub) => hub.closeAll()));
  });
});

describe('today’s briefing', () => {
  it.each([
    ['always', 'auto'],
    ['auto', 'auto'],
    ['off', 'off'],
  ] as const)('with web search on %s searches for nothing first, and leaves it on %s', async (setting, left) => {
    const frames: Frame[] = [];
    const host = new SessionHost({
      config: config(setting),
      send: (f) => void frames.push(f),
      briefing: async () => 'BRIEFING DATA',
    });
    fake.script = [{ content: 'Good morning.' }];
    const open = { kind: 'request', requestId: 'r1', method: 'session.open', params: { cwd, today: true } };
    await host.handle(open as Extract<Frame, { kind: 'request' }>);
    const ended = () => frames.some((f) => f.kind === 'event' && f.controller?.kind === 'turn.ended');
    for (let i = 0; i < 1000 && !ended(); i++) await new Promise((r) => setTimeout(r, 5));
    const { session } = (host as unknown as { live: { session: Session } }).live;
    expect(session.grounding).toBe(left);
    expect(searches).toEqual([]);
    expect(offered().includes('web_search')).toBe(left !== 'off');
    // Its own setting, not a choice of the owner's to keep with the conversation.
    expect(store.loadSession(session.id)?.grounding).toBeUndefined();
    await host.closeAll();
  });
});
