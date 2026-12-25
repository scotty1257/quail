import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildRequest } from '../src/agent/request';
import type { AgentEvent, Session } from '../src/agent/session';
import { sessionToContinue, sessionToResume } from '../src/cli/session';
import { type Config, DEFAULTS } from '../src/config';
import { resumeSession, savedConversation, switchMode } from '../src/interaction/lifecycle';
import { runCommand } from '../src/interaction/slash';
import type { CommandHost } from '../src/interaction/slash/host';
import { estimateTokens } from '../src/llm/tokens';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';
import { pngOf } from './fake-viewer';

/**
 * An image sent with a message, through a save and every way back into the conversation. The save used to drop it, so
 * the model answered about a picture it no longer had (#351).
 */
const fake = new FakeOllama();
const SEES = ['completion', 'tools', 'vision'];
const PHOTO = pngOf(4, 3);
const OTHER = pngOf(5, 2);
let cwd = '';

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  fake.capabilities = SEES;
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-images-db-')), 'quail.db'));
  cwd = mkdtempSync(join(tmpdir(), 'quail-images-'));
});

function config(over: Partial<Config> = {}): Config {
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', work: 'small', fast: 'small', heavy: 'small' },
    ...over,
  };
}

const newSession = (over?: Partial<Config>) =>
  createSession({ config: config(over), mode: 'chat', cwd, model: 'small', skills: false });

async function send(s: Session, text: string, images?: string[]): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const opts = { signal: new AbortController().signal, approve: async () => 'yes' as const, images };
  for await (const event of s.run(text, opts)) events.push(event);
  return events;
}

/** A saved conversation whose first message carried `images`. */
async function talked(images = [PHOTO], over?: Partial<Config>): Promise<Session> {
  const s = newSession(over);
  fake.script = [{ content: 'A grey square.' }];
  await send(s, 'What is this?', images);
  return s;
}

const reopened = (id: string, over?: Partial<Config>, model = 'small') =>
  createSession({
    config: config(over),
    mode: 'chat',
    cwd,
    model,
    skills: false,
    ...savedConversation(store.loadSession(id)),
  });

const bytesOf = (s: Session) =>
  JSON.stringify(
    buildRequest({
      prefix: { system: '', tools: [] },
      history: s.conversation.view.messages,
      reasoning: 'preserve',
    }),
  );

const imageRows = () =>
  (store.getDb().prepare('SELECT session FROM session_images ORDER BY session').all() as { session: string }[]).map(
    (r) => r.session,
  );

const noticesOf = (events: AgentEvent[]) => events.flatMap((e) => (e.type === 'notice' ? [e.text] : []));

describe('an attached image after the conversation is reopened', () => {
  it('is sent again, in a request that starts with the bytes of the one before', async () => {
    const s = await talked([PHOTO, OTHER]);
    const again = reopened(s.id);
    expect(bytesOf(again)).toBe(bytesOf(s));
    await send(again, 'And its colour?');
    const [first, second] = fake.requests;
    expect(second.messages[1]).toEqual(first.messages[1]);
    expect(second.messages[1].images).toEqual([PHOTO, OTHER]);
    expect(noticesOf(await send(again, 'Sure?'))).toEqual([]);
  });

  it('is sent again after quail -c and quail -r', async () => {
    const s = await talked();
    for (const saved of [sessionToContinue(undefined, cwd), sessionToResume(s.id.slice(0, 8))]) {
      const again = createSession({ config: config(), mode: 'chat', cwd, model: 'small', ...savedConversation(saved) });
      expect(bytesOf(again)).toBe(bytesOf(s));
    }
  });

  it('is sent again after /resume', async () => {
    const earlier = await talked();
    let current = newSession();
    // The parts of a front end that `/resume <id>` uses.
    const host = {
      session: () => current,
      busy: () => false,
      commands: () => [],
      notice: () => {},
      refresh: () => {},
      resetTranscript: async () => {},
      replaceSession: (next: Session) => {
        current = next;
      },
    };
    expect(await runCommand(host as unknown as CommandHost, `/resume ${earlier.id}`)).toBe('ran');
    expect(current.id).toBe(earlier.id);
    expect(bytesOf(current)).toBe(bytesOf(earlier));
  });

  it('stays through a second save and reopen, and a tool result keeps its image the same way', async () => {
    const s = await talked();
    s.conversation.apply({
      kind: 'append',
      messages: [
        { role: 'assistant', content: '', tool_calls: [{ function: { name: 'look', arguments: {} } }] },
        { role: 'tool', tool_name: 'look', content: 'a snapshot', images: [OTHER] },
        { role: 'assistant', content: 'Seen.' },
      ],
    });
    s.save();
    const again = reopened(s.id);
    again.save();
    expect(bytesOf(reopened(s.id))).toBe(bytesOf(s));
    expect(imageRows()).toEqual([s.id, s.id]);
  });

  it('is gone from the database with the last message that had it, and stored once however often it is sent', async () => {
    const s = await talked([PHOTO, PHOTO]);
    await send(s, 'Again', [PHOTO]);
    expect(imageRows()).toEqual([s.id]);
    s.conversation.apply({ kind: 'cut', count: 0 });
    await send(s, 'Something else');
    expect(imageRows()).toEqual([]);
  });

  it('is not in what a search or a list of conversations reads', async () => {
    const s = await talked();
    const row = store.getDb().prepare('SELECT messages FROM sessions WHERE id = ?').get(s.id) as { messages: string };
    expect(row.messages).not.toContain(PHOTO.slice(0, 40));
    expect(await store.searchSessions(PHOTO.slice(0, 12))).toEqual([]);
  });
});

describe('deleting a conversation deletes its images', () => {
  const deletions: [string, (id: string) => unknown][] = [
    ['by the start of its id', (id) => store.deleteSessions([id.slice(0, 8)])],
    ['by its id', (id) => store.deleteSessionsById([id])],
    [
      'by prune',
      (id) => {
        store.getDb().prepare('UPDATE sessions SET updated = 0 WHERE id = ?').run(id);
        return store.pruneSessions(1);
      },
    ],
  ];
  it.each(deletions)('%s, and leaves the others', async (_how, remove) => {
    const [gone, kept] = [await talked(), await talked()];
    remove(gone.id);
    expect(store.hasSession(gone.id)).toBe(false);
    expect(imageRows()).toEqual([kept.id]);
  });

  it('and /clear on a page moves them with the conversation it puts away', async () => {
    const s = await talked();
    store.archiveSession(s.id, 'put-away');
    expect(imageRows()).toEqual(['put-away']);
    expect(bytesOf(reopened('put-away'))).toBe(bytesOf(s));
  });
});

describe('an image that cannot be sent again', () => {
  it('is said to be gone, to the model and to the owner, when its save is lost', async () => {
    const s = await talked();
    store.getDb().exec('DELETE FROM session_images');
    const again = reopened(s.id);
    const events = await send(again, 'And its colour?');
    const [first, second] = fake.requests;
    expect(second.messages[1].images).toBeUndefined();
    expect(second.messages[1].content).toBe(
      `${first.messages[1].content}\n[an image sent with this message is gone: quail could not read it back]`,
    );
    expect(noticesOf(events)).toEqual([
      'An image in this conversation could not be read back from its save, so the model no longer sees it. Attach it again to ask about it.',
    ]);
    expect(noticesOf(await send(again, 'Sure?'))).toEqual([]);
    // Said the same way for ever, or each reopen would change bytes the server has cached.
    expect(bytesOf(reopened(s.id))).toBe(bytesOf(again));
    // Another mode is the same conversation: the owner has been told.
    expect(noticesOf(await send(switchMode(again, 'work'), 'Go on.'))).toEqual([]);
  });

  it('is left out for a model that cannot see, and both are told', async () => {
    const s = await talked();
    fake.capabilities = ['completion', 'tools'];
    const again = reopened(s.id);
    const events = await send(again, 'And its colour?');
    const sent = fake.requests[1].messages[1];
    expect(sent.images).toBeUndefined();
    expect(sent.content).toContain("[the picture with this message is left out: this model can't take it]");
    expect(noticesOf(events)).toEqual([
      "small can't see images, so the pictures sent earlier in this conversation are left out of what it reads.",
    ]);
    expect(noticesOf(await send(again, 'Sure?'))).toEqual([]);
    expect(fake.requests[2].messages[1]).toEqual(sent);
    // Nothing is lost: a model that sees gets them back.
    fake.capabilities = SEES;
    await send(again, 'Now?');
    expect(fake.requests[3].messages[1].images).toEqual([PHOTO]);
  });

  it('is left out of a summary too, asked for before any message', async () => {
    const s = await talked();
    fake.script = [{ content: 'Square.' }];
    await send(s, `Shape? ${'Look closely. '.repeat(500)}`); // a chat that fits is left alone
    fake.capabilities = ['completion', 'tools'];
    const again = reopened(s.id);
    fake.requests.length = 0;
    await again.compact(undefined, { budget: 1 });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].messages.some((m) => m.images)).toBe(false);
  });
});

describe('the size of a reopened conversation', () => {
  it('is the size the server last counted, images included', async () => {
    const s = await talked();
    expect(s.lastPromptTokens).toBeGreaterThan(0);
    expect(reopened(s.id).lastPromptTokens).toBe(s.lastPromptTokens);
  });

  it('is compacted before its first request when it no longer fits', async () => {
    const s = await talked();
    fake.script = [{ content: 'Square.' }];
    await send(s, 'Shape?');
    // As a server would count two large images: far more than the words, which are all quail can estimate.
    store
      .getDb()
      .prepare('UPDATE sessions SET prompt_tokens = ? WHERE id = ?')
      .run(s.contextBudget - 10, s.id);
    const again = resumeSession(newSession(), store.loadSession(s.id)!);
    fake.requests.length = 0;
    fake.responder = (r) =>
      r.format ? { content: JSON.stringify({ task: 'Name a square', progress: 'named' }) } : undefined;
    const events = await send(again, 'Colour?');
    expect(events.some((e) => e.type === 'compacting')).toBe(true);
    expect(fake.requests[0].format).toBeDefined();
  });

  it.each([
    ['after a reopening', (s: Session) => resumeSession(newSession(), store.loadSession(s.id)!)],
    ['after a switch of model', (s: Session) => s],
  ])('does not count images that are left out, and is not compacted for them, %s', async (_when, goOn) => {
    const s = await talked();
    fake.script = [{ content: 'Square.' }];
    await send(s, 'Shape?');
    s.lastPromptTokens = s.contextBudget - 10;
    s.save();
    fake.capabilities = ['completion', 'tools'];
    const again = goOn(s);
    fake.script = [{ content: 'Grey.' }];
    const events = await send(again, 'Colour?');
    expect(events.some((e) => e.type === 'compacting')).toBe(false);
    expect(fake.requests.at(-1)?.messages.some((m) => m.images)).toBe(false);
  });

  it('is still compacted when its words alone don’t fit', async () => {
    const s = await talked();
    let notes = 'Keep these numbers: ';
    for (let i = 0; estimateTokens(notes) < s.contextBudget; i += 100)
      notes += Array.from({ length: 100 }, (_, k) => i + k).join(' ');
    fake.script = [{ content: 'Kept.' }];
    await send(s, notes);
    s.lastPromptTokens = s.contextBudget - 10;
    s.save();
    fake.capabilities = ['completion', 'tools'];
    const events = await send(resumeSession(newSession(), store.loadSession(s.id)!), 'Colour?');
    expect(events.some((e) => e.type === 'compacting')).toBe(true);
  });

  it('counts as unknown when it was saved without one, or as something that is no count', async () => {
    const s = await talked();
    for (const bad of [null, -5, 'many']) {
      store.getDb().prepare('UPDATE sessions SET prompt_tokens = ? WHERE id = ?').run(bad, s.id);
      expect(reopened(s.id).lastPromptTokens).toBe(0);
    }
  });
});
