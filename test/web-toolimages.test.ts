import { act, createElement } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES, MAX_FRAME_BYTES, PROTOCOL } from '../src/engine/protocol';
import type { Block } from '../src/interaction/blocks';
import { Connection, type WebSocketLike } from '../web/src/connection';
import { ImageNotFound, readSentImage, readToolImage } from '../web/src/toolimages';
import { installFakeWindow } from './fake-dom';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('reading a tool image from the engine', () => {
  it('asks image.read for the session and path, and returns the bytes with their type', async () => {
    const requestBinary = vi.fn().mockResolvedValue({ result: { mime: 'image/png' }, bytes: PNG.buffer });
    const got = await readToolImage({ requestBinary }, 's1', '/work/.quail/images/a.png');
    expect(requestBinary).toHaveBeenCalledWith('image.read', { sessionId: 's1', path: '/work/.quail/images/a.png' });
    expect(got.mime).toBe('image/png');
    expect([...new Uint8Array(got.bytes)]).toEqual([...PNG]);
  });

  it('asks for an image sent with a message by its id, and fails the same ways', async () => {
    const requestBinary = vi.fn().mockResolvedValueOnce({ result: { mime: 'image/jpeg' }, bytes: PNG.buffer });
    expect((await readSentImage({ requestBinary }, 's1', 'abc')).mime).toBe('image/jpeg');
    expect(requestBinary).toHaveBeenCalledWith('image.read', { sessionId: 's1', sent: 'abc' });
    requestBinary.mockRejectedValueOnce(new Error('Image not found'));
    await expect(readSentImage({ requestBinary }, 's1', 'abc')).rejects.toBeInstanceOf(ImageNotFound);
  });

  it('turns any refusal into one ImageNotFound, so the tile reads the same for a missing file', async () => {
    const requestBinary = vi.fn().mockRejectedValue(new Error('Image not found'));
    await expect(readToolImage({ requestBinary }, 's1', '/x')).rejects.toBeInstanceOf(ImageNotFound);
  });

  it('reads again, and never says the image is gone, when the connection dropped', async () => {
    const dropped = Object.assign(new Error('The connection dropped.'), { code: 'offline' });
    const read = { result: { mime: 'image/png' }, bytes: PNG.buffer };
    const requestBinary = vi.fn().mockRejectedValueOnce(dropped).mockRejectedValueOnce(dropped).mockResolvedValue(read);
    await expect(readToolImage({ requestBinary }, 's1', '/x')).resolves.toMatchObject({ mime: 'image/png' });
    expect(requestBinary).toHaveBeenCalledTimes(3);
  });

  it('still calls a refusal from the engine not found', async () => {
    const refused = Object.assign(new Error('Image not found'), { code: 'notFound' });
    const requestBinary = vi.fn().mockRejectedValue(refused);
    await expect(readToolImage({ requestBinary }, 's1', '/x')).rejects.toBeInstanceOf(ImageNotFound);
  });
});

describe('a tool image on a page whose connection drops', () => {
  afterEach(() => vi.useRealTimers());

  it('shows once the connection is back, however long it was away', async () => {
    vi.useFakeTimers();
    const win = installFakeWindow();
    const { createRoot } = await import('react-dom/client');
    const { ToolImages } = await import('../web/src/views/ToolImages');
    let up = false;
    // A server that refuses every socket until it is up again, then answers image.read with a picture.
    const socket = (): WebSocketLike => {
      const s: WebSocketLike = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close: () => {},
        send: (text) => {
          const frame = JSON.parse(text);
          const say = (f: unknown) => s.onmessage?.({ data: JSON.stringify(f) });
          if (frame.kind === 'hello')
            say({
              kind: 'ready',
              protocol: PROTOCOL,
              engine: { version: 'test' },
              capabilities: [...CAPABILITIES],
              limits: { maxFrameBytes: MAX_FRAME_BYTES },
            });
          else {
            say({ kind: 'reply', requestId: frame.requestId, ok: true, result: { bytes: 8, mime: 'image/png' } });
            s.onmessage?.({ data: PNG.buffer });
          }
        },
      };
      setTimeout(() => (up ? s.onopen?.() : s.onclose?.({ code: 1006 })), 10);
      return s;
    };
    const connection = new Connection({ url: 'wss://quail.example/ws', socket });
    connection.connect();
    const node = win.document.createElement('div');
    win.document.body.appendChild(node);
    const root = createRoot(node as unknown as Element);
    const read = (path: string) => readToolImage(connection, 's1', path);
    await act(async () => root.render(createElement(ToolImages, { images: [{ path: '/w/a.png' }] as never, read })));
    await act(async () => void (await vi.advanceTimersByTimeAsync(10 * 60_000)));
    expect(node.querySelectorAll('img')).toHaveLength(0);
    up = true;
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(node.querySelectorAll('img')).toHaveLength(1);
    await act(async () => root.unmount());
  });
});

describe('the images of a reopened message on the page', () => {
  const page = installFakeWindow();
  afterAll(() => vi.unstubAllGlobals());
  let createRoot: typeof import('react-dom/client').createRoot;
  let Transcript: typeof import('../web/src/views/Transcript').Transcript;
  beforeAll(async () => {
    ({ createRoot } = await import('react-dom/client'));
    ({ Transcript } = await import('../web/src/views/Transcript'));
  });

  it('asks for each image a message names once, and for nothing when it names none', async () => {
    const user = (id: string, over: object = {}): Block => ({ id, kind: 'user', turnId: id, text: 'look', ...over });
    const blocks = [user('a'), user('b', { imagesGone: 1 }), user('c', { images: ['id1', 'id2', 'id1'] })];
    const readSent = vi.fn(() => new Promise<never>(() => {}));
    const root = createRoot(page.document.createElement('div') as unknown as Element);
    await act(async () => root.render(createElement(Transcript, { blocks, onAnswer: async () => true, readSent })));
    expect(readSent.mock.calls).toEqual([['id1'], ['id2']]);
    await act(async () => root.unmount());
  });
});
