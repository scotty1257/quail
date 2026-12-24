import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import type { Block, Frame as ReplayFrame } from '../src/interaction/blocks';
import { replay } from '../src/interaction/reduce';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';
import { FakeViewer, pngOf } from './fake-viewer';

/**
 * A conversation with an attached image, closed by the hub for being idle and opened again by a page: the model gets
 * the image, and the page can show it (#351).
 */
type EventFrame = Extract<Frame, { kind: 'event' }>;

const fake = new FakeOllama();
const PHOTO = pngOf(4, 3);
let root = '';
let hub: SessionHub;

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  fake.capabilities = ['completion', 'tools', 'vision'];
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-hub-images-db-')), 'quail.db'));
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-hub-images-')));
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models,
    memory: { capture: 'off', remote: '' },
  };
  hub = new SessionHub({ config, roots: [root], idleCloseMs: 20 });
});
afterEach(async () => {
  await hub.closeAll();
});

async function waitFor(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const viewer = () => new FakeViewer(hub, { maxBinaryBytes: 64 << 20 });
const eventsOf = (v: FakeViewer) => v.frames.filter((f): f is EventFrame => f.kind === 'event');
const ended = (v: FakeViewer) => eventsOf(v).filter((f) => f.controller?.kind === 'turn.ended').length;

/** The owner's messages as a page draws them from the frames it holds. */
const messagesOf = (v: FakeViewer) =>
  replay(
    eventsOf(v).map(
      (f) => ({ seq: f.seq, ...(f.event ? { event: f.event } : { controller: f.controller }) }) as ReplayFrame,
    ),
  ).blocks.filter((b): b is Extract<Block, { kind: 'user' }> => b.kind === 'user');

async function submit(v: FakeViewer, sessionId: string, text: string, images?: string[]) {
  const before = ended(v);
  const reply = await v.call('turn.submit', { sessionId, text, ...(images ? { images } : {}) });
  if (!reply.ok) throw new Error(reply.error.message);
  await waitFor(() => ended(v) > before, 'the turn to end');
}

/** Asks for the last message again, as the page's Retry does, and waits for the answer. */
async function retry(v: FakeViewer, sessionId: string) {
  const before = eventsOf(v).filter((f) => f.controller?.kind === 'turn.started').length;
  const reply = await v.call('session.revise', { sessionId, action: 'retry' });
  if (!reply.ok) throw new Error(reply.error.message);
  const last = () => eventsOf(v).findLast((f) => f.controller?.kind.startsWith('turn.'))?.controller?.kind;
  const started = () => eventsOf(v).filter((f) => f.controller?.kind === 'turn.started').length;
  await waitFor(() => started() > before && last() === 'turn.ended', 'the retry to end');
}

/** A conversation that began with an image, closed for being idle. */
async function idleConversation(): Promise<string> {
  const cwd = join(root, 'p');
  mkdirSync(cwd);
  const a = viewer();
  const opened = await a.call('session.open', { cwd, mode: 'chat' });
  if (!opened.ok) throw new Error(opened.error.message);
  const sessionId = opened.result.sessionId as string;
  fake.script = [{ content: 'A grey square.' }];
  await submit(a, sessionId, 'What is this?', [PHOTO]);
  a.conn.detach();
  await waitFor(() => hub.live().length === 0, 'the idle conversation to close');
  return sessionId;
}

describe('an attached image in a live conversation', () => {
  it('is drawn on every device from the moment it is sent, while the model still answers', async () => {
    const [a, b] = [viewer(), viewer()];
    const opened = await a.call('session.open', { cwd: root, mode: 'chat' });
    if (!opened.ok) throw new Error(opened.error.message);
    const sessionId = opened.result.sessionId as string;
    await b.attach(sessionId);
    fake.script = [{ hang: true }];
    await a.call('turn.submit', { sessionId, text: 'What is this?', images: [PHOTO] });
    await waitFor(() => messagesOf(b).length > 0, 'the message on the other device');
    const [message] = messagesOf(b);
    expect(message.images).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect((await b.call('image.read', { sessionId, sent: message.images?.[0] })).ok).toBe(true);
    expect(Buffer.from(b.binaries[0])).toEqual(Buffer.from(PHOTO, 'base64'));
    expect(ended(b)).toBe(0);
    for (const f of b.frames) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f)).toBe(true);
    // Saved under the same name, so the page can go on asking for it.
    await waitFor(() => fake.requests.length > 0, 'the request');
    await a.call('turn.interrupt', { sessionId });
    await waitFor(() => ended(b) > 0, 'the turn to end');
    expect((await b.call('image.read', { sessionId, sent: message.images?.[0] })).ok).toBe(true);
  });
});

describe('an attached image after the hub closed an idle conversation', () => {
  it('goes to the model again, in the same bytes', async () => {
    const sessionId = await idleConversation();
    const b = viewer();
    await b.attach(sessionId);
    await submit(b, sessionId, 'And its colour?');
    const [first, second] = fake.requests;
    expect(second.messages[1]).toEqual(first.messages[1]);
    expect(second.messages[1].images).toEqual([PHOTO]);
  });

  it('is named by the reopened transcript, and served to the page that follows it', async () => {
    const sessionId = await idleConversation();
    const b = viewer();
    await b.attach(sessionId);
    for (const f of b.frames) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f)).toBe(true);
    const [message] = messagesOf(b);
    expect(message.images).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect(message.imagesGone).toBeUndefined();

    const reply = await b.call('image.read', { sessionId, sent: message.images?.[0] });
    if (!reply.ok) throw new Error(reply.error.message);
    const bytes = Buffer.from(PHOTO, 'base64');
    expect(reply.result).toMatchObject({ mime: 'image/png', bytes: bytes.byteLength });
    expect(Buffer.from(b.binaries[0])).toEqual(bytes);
  });

  it('is drawn again after /retry, from the message that was sent again', async () => {
    const sessionId = await idleConversation();
    const b = viewer();
    await b.attach(sessionId);
    const [before] = messagesOf(b);
    await retry(b, sessionId);
    const [message] = messagesOf(b);
    expect(message.id).not.toBe(before.id);
    expect(message.images).toEqual(before.images);
    expect(fake.requests.at(-1)?.messages[1].images).toEqual([PHOTO]);
    expect((await b.call('image.read', { sessionId, sent: message.images?.[0] })).ok).toBe(true);
  });

  it('is still said to be gone after /retry, to the page and to the model', async () => {
    const sessionId = await idleConversation();
    store.getDb().exec('DELETE FROM session_images');
    const b = viewer();
    await b.attach(sessionId);
    await retry(b, sessionId);
    expect(messagesOf(b)[0]).toMatchObject({ text: 'What is this?', imagesGone: 1 });
    expect(fake.requests.at(-1)?.messages[1].content).toContain('[an image sent with this message is gone');
  });

  it('is said to be gone when its save is lost', async () => {
    const sessionId = await idleConversation();
    store.getDb().exec('DELETE FROM session_images');
    const b = viewer();
    await b.attach(sessionId);
    const [message] = messagesOf(b);
    expect(message.images).toBeUndefined();
    expect(message.imagesGone).toBe(1);
    for (const f of b.frames) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f)).toBe(true);
  });

  it('is served to nobody else, and nothing else is served as one', async () => {
    const sessionId = await idleConversation();
    const b = viewer();
    await b.attach(sessionId);
    const sent = messagesOf(b)[0].images?.[0];
    const refusal = async (v: FakeViewer, params: Record<string, unknown>) => {
      const reply = await v.call('image.read', params);
      expect(v.binaries).toHaveLength(0);
      return reply.ok ? undefined : reply.error.code;
    };
    expect(await refusal(viewer(), { sessionId, sent })).toBe('notFound');
    expect(await refusal(b, { sessionId, sent: 'a'.repeat(64) })).toBe('notFound');
    const line = (params: unknown) =>
      decodeFrame(JSON.stringify({ kind: 'request', requestId: 'r1', method: 'image.read', params })).ok;
    expect(line({ sessionId, sent })).toBe(true);
    expect(line({ sessionId, sent: '../x' })).toBe(false);
    expect(line({ sessionId, sent, path: '/a.png' })).toBe(false);
    expect(line({ sessionId })).toBe(false);
  });
});
