import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The mic button in a conversation's composer, on React's client renderer with a fake microphone. A conversation hands
 * the composer the page's real Connection, whose request is a class method: the composer once passed it on unbound,
 * so the clip's first request ran with the wrong `this` and the Quail app showed "Cannot read properties of undefined
 * (reading 'set')" instead of recording.
 */

const win = installFakeWindow();
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);
vi.stubGlobal('navigator', {
  userAgent: 'test',
  mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
});
vi.stubGlobal(
  'AudioContext',
  class {
    sampleRate = 48_000;
    destination = {};
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    close() {
      return Promise.resolve();
    }
  },
);
vi.stubGlobal(
  'AudioWorkletNode',
  class {
    port: { onmessage: unknown } = { onmessage: null };
    connect() {}
    disconnect() {}
  },
);

/** A connection like the page's: `request` reads the instance's own fields, so it only works called on it. */
class MethodConnection {
  private readonly pending = new Map<string, string>();
  readonly methods: string[] = [];
  async request(method: string): Promise<Record<string, unknown>> {
    this.pending.set(method, method);
    this.methods.push(method);
    if (method === 'voice.transcribe.start') return { clipId: 'clip-1' };
    if (method === 'command.list') return { commands: [] };
    return {};
  }
}

let createRoot: typeof import('react-dom/client').createRoot;
let Composer: typeof import('../web/src/views/Composer').Composer;
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Composer } = await import('../web/src/views/Composer'));
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("a conversation composer's mic button", () => {
  it("records with the conversation's connection, whose request is a method", async () => {
    const connection = new MethodConnection();
    const errors: string[] = [];
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    mounted.push({ root, node: container });
    await act(async () =>
      root.render(
        createElement(Composer, {
          connection: connection as never,
          sessionId: 's1',
          voice: true,
          onError: (m) => errors.push(m),
        }),
      ),
    );
    const mic = container.querySelector('[aria-label="Record a message"]');
    if (!mic) throw new Error('no mic button');
    await act(async () => {
      mic.dispatchEvent(new FakeEvent('click', {}));
    });
    const stop = container.querySelector('.mic-recording');
    if (!stop) throw new Error('not recording');
    await act(async () => {
      stop.dispatchEvent(new FakeEvent('click', {}));
    });
    expect(errors).toEqual([]);
    expect(connection.methods[0]).toBe('voice.transcribe.start');
  });

  it('keeps Escape from stopping the turn while it records, wherever the focus is', async () => {
    const connection = new MethodConnection();
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    mounted.push({ root, node: container });
    const props = { connection: connection as never, sessionId: 's1', voice: true, busy: true, onError: () => {} };
    await act(async () => root.render(createElement(Composer, props)));
    const pressEscape = () =>
      act(async () => void win.document.body.dispatchEvent(new FakeEvent('keydown', { key: 'Escape' })));
    await act(async () => {
      container.querySelector('[aria-label="Record a message"]')?.dispatchEvent(new FakeEvent('click', {}));
    });
    expect(container.querySelector('.mic-recording')).not.toBeNull();
    await pressEscape();
    expect(connection.methods).not.toContain('turn.interrupt');
  });
});
