import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applySetting } from '../src/agent/livesettings';
import type { Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import type { TomlScalar } from '../src/config/edit';
import { CONFIG_FIELDS, type ConfigField, fieldValue } from '../src/config/fields';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { saveSetting } from '../src/ui/settings';
import { FakeOllama } from './fake-ollama';

/*
 * What a change in Settings does to the conversations that are open. The terminal has one and quail web and the app
 * have many; all must take the same settings at once, or a page says "Saved." while a conversation goes on as it was.
 */

const fake = new FakeOllama();
let cwd = '';
beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-open-settings-db-')), 'quail.db'));
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'quail-open-settings-')));
});

const config = (over: Partial<Config> = {}): Config => ({
  ...structuredClone(DEFAULTS),
  host: fake.host,
  checkpoints: false,
  memory: { ...DEFAULTS.memory, capture: 'off' },
  models: { ...DEFAULTS.models, ask: 'small', chat: 'small', code: 'small', work: 'small', fast: 'small' },
  ...over,
});

const NOW = CONFIG_FIELDS.filter((f) => f.applies === 'now');
const field = (key: string): ConfigField => {
  const found = CONFIG_FIELDS.find((f) => f.key === key);
  if (!found) throw new Error(`no setting ${key}`);
  return found;
};

/** Texts that are times: any other text is refused. */
const OTHER_TIMES: Record<string, string> = { 'assistant.quietHours': '23:00-6:00', 'assistant.digests': '9:00' };

/** A value the setting doesn't have in `c`. */
function another(c: Config, f: ConfigField): TomlScalar {
  if (Object.hasOwn(OTHER_TIMES, f.key)) return OTHER_TIMES[f.key];
  const value = fieldValue(c, f);
  if (f.kind === 'bool') return value !== true;
  if (f.kind === 'number') return Number(value) + 1;
  if (f.kind === 'choice') return f.choices?.find((choice) => choice !== value) ?? '';
  return 'another';
}

/** Everything a session holds as a plain value, less what names the conversation: a copied setting shows up here. */
const copiesIn = (s: Session) =>
  Object.fromEntries(
    Object.entries(s).filter(
      ([key, value]) => typeof value !== 'object' && typeof value !== 'function' && key !== 'id',
    ),
  );

/** A client of the hub: the desktop app when `operator`, which may change every setting, else a page. */
function clientOf(hub: SessionHub, o: { operator?: boolean } = {}) {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => void frames.push(f) }, o);
  let n = 0;
  return async (method: string, params: Record<string, unknown>) => {
    const requestId = `r${++n}`;
    await conn.handle({ kind: 'request', requestId, method, params } as Extract<Frame, { kind: 'request' }>);
    const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
    if (reply?.kind !== 'reply' || !reply.ok) throw new Error(`${method}: ${JSON.stringify(reply)}`);
    return reply.result as Record<string, unknown>;
  };
}

/** The session behind a conversation of the hub's. */
const sessionIn = (hub: SessionHub, id: unknown) =>
  (hub as unknown as { conversations: Map<unknown, { host: { live: { session: Session } } }> }).conversations.get(id)
    ?.host.live.session as Session;

describe('a setting that applies now', () => {
  it.each(NOW.map((f) => f.key))('%s reaches an open conversation, in the terminal and on a page', async (key) => {
    const f = field(key);
    const path = join(cwd, 'config.toml');
    const [terminal, engine] = [config(), config()];
    const value = another(terminal, f);
    const chat = { mode: 'chat', cwd, skills: false } as const;

    const inTerminal = createSession({ config: terminal, ...chat });
    expect(saveSetting(path, terminal, f, value, (changed) => applySetting(inTerminal, changed.key))?.tone).toBe('ok');

    const hub = new SessionHub({ config: engine, roots: [cwd] });
    const call = clientOf(hub, { operator: true });
    const { sessionId } = await call('session.open', { cwd, mode: 'chat' });
    const onPage = sessionIn(hub, sessionId);
    expect(await call('config.set', { key, value })).toMatchObject({ saved: true, applies: 'now' });

    // A conversation started there after the change is what an open one must now be like.
    const next = await call('session.open', { cwd, mode: 'chat' });
    expect(fieldValue(onPage.config, f)).toEqual(value);
    expect(copiesIn(onPage)).toEqual(copiesIn(sessionIn(hub, next.sessionId)));
    expect(copiesIn(inTerminal)).toEqual(copiesIn(createSession({ config: terminal, ...chat })));
    await hub.closeAll();
  });
});

describe('what Settings says beside "Saved."', () => {
  const STARTED_OFF = /started with web search off.*\/web always.*\/clear/;
  const TYPED_OFF = /stays off.*\/web off/;

  it('names the open conversations that turning web search on does not reach', async () => {
    const hub = new SessionHub({ config: config({ grounding: 'off' }), roots: [cwd] });
    const call = clientOf(hub);
    const { sessionId } = await call('session.open', { cwd, mode: 'chat' });
    // Before its first message a conversation has no tool list yet, so the change reaches it whole.
    expect((await call('config.set', { key: 'grounding', value: 'auto' })).note).toBeUndefined();
    await call('config.set', { key: 'grounding', value: 'off' });

    const s = sessionIn(hub, sessionId);
    void s.frozenPrefix;
    expect((await call('config.set', { key: 'grounding', value: 'auto' })).note).toMatch(STARTED_OFF);
    // A search before each answer is quail's own and needs no tool.
    expect((await call('config.set', { key: 'grounding', value: 'always' })).note).toBeUndefined();

    const other = await call('session.open', { cwd, mode: 'chat' });
    await call('command.invoke', { sessionId: other.sessionId, line: '/web off' });
    const { note } = await call('config.set', { key: 'grounding', value: 'auto' });
    expect(note).toMatch(STARTED_OFF);
    expect(note).toMatch(TYPED_OFF);
    expect(sessionIn(hub, other.sessionId).grounding).toBe('off');
    // Nothing to add when it is turned off, which reaches them all, or for another setting.
    expect((await call('config.set', { key: 'grounding', value: 'off' })).note).toBeUndefined();
    expect((await call('config.set', { key: 'maxSteps', value: 41 })).note).toBeUndefined();
    await hub.closeAll();
  });

  it('says it in the terminal’s settings too', () => {
    const c = config();
    const s = createSession({ config: c, mode: 'chat', cwd, skills: false });
    s.chooseWeb('off');
    const say = (value: string) =>
      saveSetting(join(cwd, 'config.toml'), c, field('grounding'), value, (f) => applySetting(s, f.key))?.text;
    expect(say('always')).toMatch(TYPED_OFF);
    expect(s.grounding).toBe('off');
    expect(say('off')).toBe('Web grounding for ask and chat → off. Applies now.');
  });

  it('says nothing of a code conversation, which the setting is not for', () => {
    const s = createSession({ config: config({ grounding: 'off' }), mode: 'code', cwd, skills: false });
    void s.frozenPrefix;
    s.config.grounding = 'auto';
    expect(applySetting(s, 'grounding')).toBeUndefined();
    expect(s.grounding).toBe('auto');
  });
});
