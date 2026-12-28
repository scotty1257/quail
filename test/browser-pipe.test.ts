import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserError } from '../src/browser';
import { type CdpEvent, CdpPipe } from '../src/browser/pipe';

/** What Chrome says to quail, in pieces of any size, and what a page can make it say. */

const MB = 1024 * 1024;

function pipe(onEvent?: (e: CdpEvent) => void) {
  const [out, input] = [new PassThrough(), new PassThrough()];
  const events: CdpEvent[] = [];
  const broken = vi.fn<(why: BrowserError) => void>();
  const cdp = new CdpPipe(out, input, onEvent ?? ((e) => void events.push(e)), broken);
  const says = async (...chunks: (string | Buffer)[]) => {
    for (const chunk of chunks) input.write(chunk);
    await vi.waitFor(() => expect(input.readableLength).toBe(0));
  };
  return { cdp, events, broken, says };
}

const event = (method: string, params: object = {}) => `${JSON.stringify({ method, params })}\0`;

describe('messages from Chrome', () => {
  it('are read whole, however they are cut', async () => {
    const { events, says } = pipe();
    const bytes = Buffer.from(event('A', { message: 'Grüße 🦜' }) + event('B') + event('C'));
    await says(...Array.from(bytes, (_, i) => bytes.subarray(i, i + 1)));
    await says(bytes);
    expect(events.map((e) => e.method)).toEqual(['A', 'B', 'C', 'A', 'B', 'C']);
    expect(events[0].params.message).toBe('Grüße 🦜');
  });

  it('take as long as they are large, and not as long as that squared', async () => {
    const { events, says } = pipe();
    const pieces = Array.from({ length: 6000 }, () => Buffer.alloc(8 * 1024, 'x'));
    const started = Date.now();
    await says('{"method":"Big","params":{"message":"', ...pieces, '"}}\0');
    // 40 ms on the author's Mac; it was 19 s when each piece had all that came before looked through again.
    expect(Date.now() - started).toBeLessThan(3000);
    expect(events[0].params.message).toHaveLength((6000 * MB) / 128);
  });

  it('that are too large are done without, and the next ones are read', async () => {
    const { cdp, events, broken, says } = pipe();
    const large = Array.from({ length: 65 }, () => Buffer.alloc(MB, 'x'));
    const asked = cdp.send('Page.captureScreenshot').catch((e: Error) => e.message);
    await says('{"id":1,"result":{"data":"', ...large, '"}}\0');
    expect(await asked).toContain('too large');
    await says('{"method":"Runtime.consoleAPICalled","params":{"a":"', ...large, '"}}\0');
    // One that Chrome holds until quail has its say is told by its number, so that it is refused.
    await says('{"method":"Fetch.requestPaused","params":{"requestId":"r-7","request":{"a":"', ...large, '"}}}\0');
    await says(event('Page.frameNavigated'));
    expect(events).toEqual([
      { method: 'Fetch.requestPaused', params: { requestId: 'r-7' } },
      { method: 'Page.frameNavigated', params: {} },
    ]);
    expect(broken).not.toHaveBeenCalled();
  });

  it.each([
    [
      'one quail needs that is too large',
      ['{"method":"Page.frameNavigated","params":{"a":"', Buffer.alloc(65 * MB, 'x'), '"}}\0'],
    ],
    ['one that is no JSON', ['{"method":\0']],
  ])('%s ends the browser in plain words, and not quail', async (_, chunks) => {
    const { broken, says } = pipe();
    await says(...chunks);
    expect(broken).toHaveBeenCalledOnce();
    expect(broken.mock.calls[0][0].message).toContain("quail couldn't read, so quail closed it. Use open to start it");
  });

  it('that quail stumbles over end the browser, and not quail', async () => {
    const { broken, says } = pipe(() => {
      throw new TypeError('no such thing');
    });
    await says(event('A'));
    expect(broken).toHaveBeenCalledOnce();
  });
});
