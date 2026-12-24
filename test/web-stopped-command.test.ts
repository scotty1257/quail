import { afterEach, describe, expect, it } from 'vitest';
import { createComposer } from '../web/src/composing';
import { RequestError } from '../web/src/connection';
import { runCommand } from '../web/src/desktop';
import { sendStop } from '../web/src/stop';
import { forgetUnsent, unsentStore } from '../web/src/unsent';

/*
 * A command stopped while its message was written, on a page that was loaded again since it was sent: the reply to the
 * Stop brings it, as the reply to the command went with the page.
 */

const MESSAGE = 'You stopped /slow before its message was ready, so it was not sent.';
const stopped = (text = '/slow one', images = ['iVBORw0KGgo=']) => ({
  interrupted: true,
  unsent: { text, images, message: MESSAGE },
});
/** The engine, which answers a Stop with `reply`. */
const engine = (reply: unknown) => (async () => reply) as never;

const stopHere = (request: never, sessionId: string) => sendStop(request, { sessionId, turnId: null });

const leaves: (() => void)[] = [];
/** A message box on the page, whose sends the test answers. */
function box(sessionId: string, send: (line: string) => Promise<unknown> = async () => ({})) {
  const errors: string[] = [];
  const connection = {
    request: async (method: string, params: { line: string }) => (method === 'command.invoke' ? send(params.line) : {}),
  };
  const c = createComposer({
    connection: connection as never,
    onError: (m) => errors.push(m),
    unsent: unsentStore,
    sent: { remember: () => ({ answered: () => {}, failed: () => {} }), recalled: () => {} },
  });
  c.setContext({ sessionId, held: false, queue: [] });
  const disconnect = c.connect({ focus: () => {} });
  const leave = () => {
    disconnect();
    c.dispose();
  };
  leaves.push(leave);
  const held = () => ({ text: c.getSnapshot().text, images: c.getSnapshot().images });
  return { c, errors, held, leave };
}

afterEach(() => {
  for (const leave of leaves.splice(0)) leave();
  forgetUnsent();
});

describe('a command that is stopped after its page was loaded again', () => {
  it('comes back to the message box with its pictures, ahead of what is there, and says why', async () => {
    const { c, held, errors } = box('s1');
    c.type('something new');
    await stopHere(engine(stopped()), 's1');
    expect(held()).toEqual({ text: '/slow one\n\nsomething new', images: ['iVBORw0KGgo='] });
    expect(errors).toEqual([MESSAGE]);
  });

  it('stays ahead of a message sent after it that fails later', async () => {
    let fail = (_: Error) => {};
    const { c, held } = box('s1', () => new Promise((_, reject) => (fail = reject)));
    c.type('/later');
    void c.submit();
    await stopHere(engine(stopped()), 's1');
    fail(new Error('No.'));
    await new Promise((r) => setTimeout(r, 0));
    expect(held().text).toBe('/slow one\n\n/later');
  });

  it('comes back also with the Stop in the app’s menu', async () => {
    const { held, errors } = box('s1');
    const handlers = { request: engine(stopped()), composer: () => {}, fail: (m: string) => errors.push(m) };
    runCommand({ kind: 'stop' }, { sessionId: 's1', stop: { sessionId: 's1', turnId: null } }, handlers as never);
    await new Promise((r) => setTimeout(r, 0));
    expect(held()).toEqual({ text: '/slow one', images: ['iVBORw0KGgo='] });
    expect(errors).toEqual([MESSAGE]);
  });

  it('waits in its conversation for an owner who has left it, and says so where they are', async () => {
    box('s1').leave();
    const other = box('s2');
    await stopHere(engine(stopped()), 's1');
    expect(other.held().text).toBe('');
    expect(other.errors).toEqual([
      `A command in another conversation was not sent. It is back in that conversation’s message box. ${MESSAGE}`,
    ]);
    other.leave();
    expect(box('s1').held()).toEqual({ text: '/slow one', images: ['iVBORw0KGgo='] });
  });

  it('comes back once to the page that sent it, when only its connection dropped', async () => {
    const { c, held } = box('s1', async () => {
      throw new RequestError('offline', 'The connection dropped.');
    });
    c.type('/slow one');
    await c.submit();
    expect(held().text).toBe('/slow one');
    await stopHere(engine(stopped('/slow one', [])), 's1');
    expect(held().text).toBe('/slow one');
    // The same command from a page that has gone is another one, once this page's own was answered.
    c.type('');
    await stopHere(engine(stopped('/slow one', [])), 's1');
    expect(held().text).toBe('/slow one');
  });

  it('is not looked for when Stop ended something else', async () => {
    const { held, errors } = box('s1');
    for (const reply of [{ interrupted: true }, { interrupted: false }, {}, undefined, { unsent: { text: 3 } }])
      await stopHere(engine(reply), 's1');
    expect(held()).toEqual({ text: '', images: [] });
    expect(errors).toEqual([]);
  });
});
