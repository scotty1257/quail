import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { decodeFrame } from '../src/engine/protocol/frames';
import { TOOL_IMAGE_DIR } from '../src/tools/toolimages';
import { FakeOllama } from './fake-ollama';
import { FakeViewer, pngOf } from './fake-viewer';

const fake = new FakeOllama();
let root = '';
let hub: SessionHub;
let folders = 0;

beforeAll(() => fake.start());
afterAll(() => fake.close());

function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models,
    memory: { capture: 'off', remote: '' },
  };
}

beforeEach(() => {
  fake.reset();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-image-read-')));
  hub = new SessionHub({ config: testConfig(), roots: [root] });
});
afterEach(async () => {
  await hub.closeAll();
});

const PNG = Buffer.from(pngOf(4, 3), 'base64');

/** A chat conversation in a fresh folder with a `.quail/images` holding a.png, and a client following it. */
async function conversation(o: { binary?: boolean; images?: boolean } = {}) {
  const cwd = join(root, `p${++folders}`);
  const images = join(cwd, TOOL_IMAGE_DIR);
  mkdirSync(cwd);
  if (o.images !== false) {
    mkdirSync(images, { recursive: true });
    writeFileSync(join(images, 'a.png'), PNG);
  }
  const client = new FakeViewer(hub, o.binary === false ? {} : { maxBinaryBytes: 64 << 20 });
  const opened = await client.call('session.open', { cwd, mode: 'chat' });
  if (!opened.ok) throw new Error(opened.error.message);
  const sessionId = opened.result.sessionId as string;
  return { cwd, images, client, sessionId, read: (path: string) => client.call('image.read', { sessionId, path }) };
}

/** Reads `path` and expects a refusal with no binary message after it; resolves to the refusal's error. */
async function refused(c: Awaited<ReturnType<typeof conversation>>, path: string) {
  const reply = await c.read(path);
  expect(reply.ok, path).toBe(false);
  expect(c.client.binaries).toHaveLength(0);
  if (reply.ok) throw new Error('read');
  return reply.error;
}

describe('image.read: a tool’s saved picture, fenced to the conversation’s .quail/images', () => {
  it('sends the reply, then the file’s bytes as one binary message', async () => {
    const c = await conversation();
    const reply = await c.read(join(c.images, 'a.png'));
    if (!reply.ok) throw new Error(reply.error.message);
    expect(reply.result).toEqual({
      imageId: expect.stringMatching(/^[0-9a-f]{32}$/),
      bytes: PNG.length,
      mime: 'image/png',
    });
    expect(decodeFrame(JSON.stringify(reply)).ok).toBe(true);
    const next = c.client.log[c.client.log.indexOf(reply) + 1];
    expect(next && 'binary' in next).toBe(true);
    expect(c.client.binaries).toHaveLength(1);
    expect(Buffer.from(c.client.binaries[0]).equals(PNG)).toBe(true);
  });

  it('decodes the request, which names a conversation and an absolute path and nothing else', () => {
    const line = (params: unknown) =>
      JSON.stringify({ kind: 'request', requestId: 'r1', method: 'image.read', params });
    expect(decodeFrame(line({ sessionId: 's1', path: '/a/.quail/images/a.png' })).ok).toBe(true);
    expect(decodeFrame(line({ sessionId: 's1', path: 'a.png' })).ok).toBe(false);
    expect(decodeFrame(line({ sessionId: 's1' })).ok).toBe(false);
    expect(decodeFrame(line({ sessionId: 's1', path: '/a.png', mime: 'image/png' })).ok).toBe(false);
  });

  it('refuses a picture in the folder but outside .quail/images', async () => {
    const c = await conversation();
    writeFileSync(join(c.cwd, 'secret.png'), PNG);
    const error = await refused(c, join(c.cwd, 'secret.png'));
    expect(error).toEqual({ code: 'untrusted', message: 'That file is not one of this conversation’s images.' });
  });

  it('refuses a path that climbs out with ..', async () => {
    const c = await conversation();
    writeFileSync(join(c.cwd, '.quail', 'x.png'), PNG);
    const error = await refused(c, `${c.images}/../x.png`);
    expect(error.code).toBe('untrusted');
  });

  it('refuses a picture in a folder below .quail/images: saved pictures sit directly in it', async () => {
    const c = await conversation();
    mkdirSync(join(c.images, 'sub'));
    writeFileSync(join(c.images, 'sub', 'a.png'), PNG);
    const error = await refused(c, join(c.images, 'sub', 'a.png'));
    expect(error).toEqual({ code: 'untrusted', message: 'That file is not one of this conversation’s images.' });
  });

  it('refuses a FIFO named like a picture, without waiting for a writer', async () => {
    const c = await conversation();
    execFileSync('mkfifo', [join(c.images, 'pipe.png')]);
    const error = await refused(c, join(c.images, 'pipe.png'));
    expect(error.code).toBe('invalid');
  });

  it('refuses a symlink in .quail/images that points outside it', async () => {
    const c = await conversation();
    const outside = join(root, 'outside.png');
    writeFileSync(outside, PNG);
    symlinkSync(outside, join(c.images, 'link.png'));
    const error = await refused(c, join(c.images, 'link.png'));
    expect(error.code).toBe('untrusted');
  });

  it('refuses a file whose bytes are not a picture, whatever its name says', async () => {
    const c = await conversation();
    writeFileSync(join(c.images, 'notes.txt'), 'just some notes, not a picture');
    writeFileSync(join(c.images, 'notes.png'), 'just some notes, not a picture');
    for (const name of ['notes.txt', 'notes.png']) {
      const error = await refused(c, join(c.images, name));
      expect(error, name).toEqual({ code: 'invalid', message: 'That file is not a png, jpeg, webp or gif image.' });
    }
  });

  it('says "Image not found" for a picture that is no longer there', async () => {
    const c = await conversation();
    const error = await refused(c, join(c.images, 'gone.png'));
    expect(error).toEqual({ code: 'notFound', message: 'Image not found' });
  });

  it('refuses every read when the folder has no .quail/images', async () => {
    const c = await conversation({ images: false });
    const error = await refused(c, join(c.images, 'a.png'));
    expect(error.code).toBe('notFound');
  });

  it('refuses a folder inside .quail/images', async () => {
    const c = await conversation();
    mkdirSync(join(c.images, 'sub.png'));
    const error = await refused(c, join(c.images, 'sub.png'));
    expect(error.code).toBe('invalid');
  });

  it('refuses a conversation the client does not follow, and one that does not exist', async () => {
    const c = await conversation();
    const stranger = new FakeViewer(hub, { maxBinaryBytes: 64 << 20 });
    const path = join(c.images, 'a.png');
    for (const sessionId of [c.sessionId, 'no-such-session']) {
      const reply = await stranger.call('image.read', { sessionId, path });
      expect(reply.ok, sessionId).toBe(false);
      if (!reply.ok) expect(reply.error.code).toBe('notFound');
    }
    expect(stranger.binaries).toHaveLength(0);
  });

  it('refuses a client that cannot take a binary message', async () => {
    const c = await conversation({ binary: false });
    const reply = await c.read(join(c.images, 'a.png'));
    expect(reply.ok).toBe(false);
    if (!reply.ok) expect(reply.error.code).toBe('unavailable');
  });

  it('refuses a picture bigger than one binary message to this client carries', async () => {
    const cwd = join(root, 'small');
    mkdirSync(join(cwd, TOOL_IMAGE_DIR), { recursive: true });
    writeFileSync(join(cwd, TOOL_IMAGE_DIR, 'a.png'), PNG);
    const client = new FakeViewer(hub, { maxBinaryBytes: PNG.length - 1 });
    const opened = await client.call('session.open', { cwd, mode: 'chat' });
    if (!opened.ok) throw new Error(opened.error.message);
    const sessionId = opened.result.sessionId as string;
    const reply = await client.call('image.read', { sessionId, path: join(cwd, TOOL_IMAGE_DIR, 'a.png') });
    expect(reply.ok).toBe(false);
    if (!reply.ok) expect(reply.error.code).toBe('tooLarge');
    expect(client.binaries).toHaveLength(0);
  });
});

describe('image.read: the images folder itself', () => {
  it('refuses every read when .quail/images is a symlink out of the conversation’s folder', async () => {
    const c = await conversation({ images: false });
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'a.png'), PNG);
    mkdirSync(join(c.cwd, '.quail'));
    symlinkSync(elsewhere, c.images);
    const error = await refused(c, join(c.images, 'a.png'));
    expect(error).toEqual({ code: 'untrusted', message: 'That file is not one of this conversation’s images.' });
  });

  it('refuses every read when .quail/images is a symlink to the conversation’s folder or to .quail', async () => {
    for (const target of ['folder', '.']) {
      const c = await conversation({ images: false });
      writeFileSync(join(c.cwd, 'a.png'), PNG);
      mkdirSync(join(c.cwd, '.quail'));
      writeFileSync(join(c.cwd, '.quail', 'a.png'), PNG);
      symlinkSync(target === 'folder' ? c.cwd : '.', c.images);
      const error = await refused(c, join(c.images, 'a.png'));
      expect(error, target).toEqual({
        code: 'untrusted',
        message: 'That file is not one of this conversation’s images.',
      });
    }
  });

  it('refuses every read when .quail is a symlink, even to a folder inside the conversation’s folder', async () => {
    const c = await conversation({ images: false });
    mkdirSync(join(c.cwd, 'other', 'images'), { recursive: true });
    writeFileSync(join(c.cwd, 'other', 'images', 'a.png'), PNG);
    symlinkSync(join(c.cwd, 'other'), join(c.cwd, '.quail'));
    const error = await refused(c, join(c.images, 'a.png'));
    expect(error.code).toBe('untrusted');
  });

  it('serves a picture from the images folder of a conversation whose folder is reached through a symlink', async () => {
    const real = join(root, 'real');
    mkdirSync(join(real, TOOL_IMAGE_DIR), { recursive: true });
    writeFileSync(join(real, TOOL_IMAGE_DIR, 'a.png'), PNG);
    const linked = join(root, 'linked');
    symlinkSync(real, linked);
    const client = new FakeViewer(hub, { maxBinaryBytes: 64 << 20 });
    const opened = await client.call('session.open', { cwd: linked, mode: 'chat' });
    if (!opened.ok) throw new Error(opened.error.message);
    const sessionId = opened.result.sessionId as string;
    const reply = await client.call('image.read', { sessionId, path: join(linked, TOOL_IMAGE_DIR, 'a.png') });
    expect(reply.ok).toBe(true);
    expect(client.binaries).toHaveLength(1);
  });
});
