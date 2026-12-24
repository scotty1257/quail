import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHost } from '../src/engine/host';
import type { Frame } from '../src/engine/protocol/frames';
import { resumeSession } from '../src/interaction/lifecycle';
import { runCommand } from '../src/interaction/slash';
import type { CommandHost } from '../src/interaction/slash/host';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';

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
    await host.closeAll();
  });
});
