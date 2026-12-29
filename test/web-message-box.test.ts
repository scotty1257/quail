import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { composerAsks } from '../web/src/composerask';
import { createComposer } from '../web/src/composing';
import { RequestError } from '../web/src/connection';
import { type CommandHandlers, runCommand } from '../web/src/desktop';
import type { Draft } from '../web/src/draft';
import { createErrorLine } from '../web/src/errorline';
import { catchDroppedFiles } from '../web/src/filedrop';
import { leave } from '../web/src/foot';
import {
  deletesHere,
  forgetUnsent,
  forgetUnsentOnSignOut,
  leftIn,
  leftLine,
  MAX_UNSENT_CHARS,
  moveDeleted,
  movedFrom,
  moveHome,
  unsentStore,
} from '../web/src/unsent';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The message box as a coding session uses it (#325): what is typed stays while the owner looks at another page, a
 * queued message a stopped turn left behind can still be sent, Escape stops a turn, and an old error goes away.
 */

const win = installFakeWindow();
// The viewer's dialog and canvas need a browser; here it only matters that it was opened.
vi.mock('../web/src/views/ImageViewer', () => ({ ImageViewer: () => null }));
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);

type Request = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** How each composer a test drew leaves the page, so none is still on it for the next test. */
const drawn: (() => void)[] = [];
beforeEach(() => {
  for (const leave of drawn.splice(0)) leave();
  forgetUnsent();
});

/** A composer as the page makes one, writing to `sessionId` (none on home), with the page's own store. */
function composer(
  sessionId?: string,
  o: {
    request?: Request;
    draft?: Draft;
    onError?: (m: string) => void;
    readFile?: (file: File) => Promise<string>;
  } = {},
) {
  let draft = o.draft;
  const c = createComposer({
    connection: { request: o.request ?? (async () => ({})) } as never,
    onError: o.onError ?? (() => {}),
    unsent: unsentStore,
    ...(o.readFile ? { readFile: o.readFile } : {}),
    drafts: {
      take: () => {
        const taken = draft;
        draft = undefined;
        return taken;
      },
      subscribe: () => () => {},
    },
  });
  c.setContext({ sessionId, held: false, queue: ['first', 'second'] });
  const disconnect = c.connect({ focus: () => {} });
  const leave = () => {
    disconnect();
    c.dispose();
  };
  drawn.push(leave);
  return {
    c,
    text: () => c.getSnapshot().text,
    images: () => c.getSnapshot().images,
    leave,
  };
}

describe('an unsent message', () => {
  it('is there again, with its images, when the owner comes back to the conversation', () => {
    const a = composer('a');
    a.c.fill({ text: 'half a thought', images: ['AAA'] });
    a.leave();
    const b = composer('b');
    expect(b.text()).toBe('');
    b.c.type('for b');
    b.leave();
    const again = composer('a');
    expect(again.text()).toBe('half a thought');
    expect(again.images()).toEqual(['AAA']);
  });

  it("is kept for home's box too", () => {
    const home = composer();
    home.c.type('a new idea');
    home.leave();
    expect(composer().text()).toBe('a new idea');
    expect(composer('a').text()).toBe('');
  });

  it('is dropped once it is sent, and once the owner clears it', async () => {
    const a = composer('a');
    a.c.type('send me');
    await a.c.submit();
    a.leave();
    expect(composer('a').text()).toBe('');
    const b = composer('b');
    b.c.type('never mind');
    b.c.type('');
    b.leave();
    expect(composer('b').text()).toBe('');
  });

  it('comes back when its send fails after the owner has left', async () => {
    let refuse: (e: Error) => void = () => {};
    const a = composer('a', { request: () => new Promise((_, reject) => (refuse = reject)) });
    a.c.type('lost on the way');
    const sending = a.c.submit();
    a.leave();
    refuse(new Error('offline'));
    await sending;
    expect(composer('a').text()).toBe('lost on the way');
  });

  it('comes back in the order it was typed when two fail after the owner has left', async () => {
    const refuse: ((e: Error) => void)[] = [];
    const a = composer('a', { request: () => new Promise((_, reject) => refuse.push(reject)) });
    a.c.type('first');
    const one = a.c.submit();
    a.c.type('second');
    const two = a.c.submit();
    a.leave();
    for (const fail of refuse) fail(new Error('offline'));
    await Promise.all([one, two]);
    expect(composer('a').text()).toBe('first\n\nsecond');
  });

  it('is not the message being edited: what was written before the edit is what is kept', () => {
    const a = composer('a');
    a.c.type('my draft');
    a.c.divert(async () => {});
    a.c.fill({ text: 'an old message', images: [] }, { replace: true });
    a.leave();
    expect(composer('a').text()).toBe('my draft');
  });

  it('gives way to a suggested prompt', () => {
    const a = composer('a');
    a.c.type('my draft');
    a.leave();
    const draft = { text: 'explain this repo', images: [], send: false, suggested: true };
    expect(composer('a', { draft }).text()).toBe('explain this repo');
  });

  it('goes when the owner signs out', async () => {
    const a = composer('a');
    a.c.type('private');
    expect(unsentStore.get('a')?.text).toBe('private');
    await leave({ post: async () => new Response('{}'), close: () => {}, replace: () => {} });
    expect(unsentStore.get('a')).toBeUndefined();
  });

  it('goes when the server ends the sign-in, and a send that this cuts off does not bring its message back', async () => {
    const hear: ((state: string) => void)[] = [];
    const stop = forgetUnsentOnSignOut({
      onState: (fn) => {
        hear.push(fn);
        return () => {};
      },
    });
    let refuse: (e: Error) => void = () => {};
    const b = composer('b');
    b.c.type('private');
    const a = composer('a', { request: () => new Promise((_, reject) => (refuse = reject)) });
    a.c.type('cut off');
    const sending = a.c.submit();
    for (const fn of hear) fn('offline');
    expect(unsentStore.get('b')?.text).toBe('private');
    for (const fn of hear) fn('signedOut');
    refuse(new Error('The connection dropped.'));
    await sending;
    a.leave();
    b.leave();
    expect([unsentStore.get('a'), unsentStore.get('b')]).toEqual([undefined, undefined]);
    // After the next sign-in, drafts are kept again.
    composer('c').c.type('new');
    expect(unsentStore.get('c')?.text).toBe('new');
    stop();
  });

  it('keeps the words of every draft, and lets the oldest images go past the cap', () => {
    const half = 'A'.repeat(MAX_UNSENT_CHARS / 2);
    for (const id of ['a', 'b', 'c']) {
      const box = composer(id);
      box.c.fill({ text: `draft ${id}`, images: [half] });
      box.leave();
    }
    const kept = ['a', 'b', 'c'].map((id) => unsentStore.get(id));
    expect(kept.map((k) => k?.text)).toEqual(['draft a', 'draft b', 'draft c']);
    expect(kept.map((k) => k?.attached.length)).toEqual([0, 1, 1]);
    // It says so where the draft is shown, once.
    const errors: string[] = [];
    const onError = (m: string) => errors.push(m);
    composer('b', { onError }).leave();
    expect(errors).toEqual([]);
    composer('a', { onError }).leave();
    composer('a', { onError }).leave();
    expect(errors).toEqual([
      'An image you had attached here was let go, because unsent images were taking up too much room. Attach it again.',
    ]);
  });

  it('counts the originals kept beside smaller copies, and lets those go before any image', () => {
    const file = new Blob([new Uint8Array(MAX_UNSENT_CHARS * 0.6)]);
    unsentStore.live('elsewhere', { add: () => {}, error: () => {} })();
    for (const id of ['a', 'b']) {
      const image = { id, name: 'photo.jpg', mime: 'image/jpeg', data: 'A'.repeat(1000) };
      unsentStore.keep(id, {
        text: `draft ${id}`,
        attached: [{ ...image, whole: { mime: 'image/jpeg', file, room: 1000 } }],
      });
    }
    const kept = ['a', 'b'].map((id) => unsentStore.get(id));
    expect(kept.map((k) => k?.attached.map((a) => a.data.length))).toEqual([[1000], [1000]]);
    expect(kept.map((k) => k?.attached.map((a) => a.whole !== undefined))).toEqual([[false], [true]]);
    expect(kept.map((k) => k?.dropped)).toEqual([undefined, undefined]);
  });

  it('says images went from a box that held nothing else, and keeps saying it until the box is shown', () => {
    const half = 'A'.repeat(MAX_UNSENT_CHARS / 2);
    const errors: string[] = [];
    unsentStore.live('elsewhere', { add: () => {}, error: () => {} })();
    for (const id of ['a', 'b', 'c']) {
      const attached = [1, 2].map((n) => ({ id: `${id}${n}`, name: 'Image', mime: 'image/png', data: half.slice(n) }));
      unsentStore.keep(id, { text: '', attached });
    }
    composer('a', { onError: (m) => errors.push(m) });
    expect(errors).toEqual([
      '2 images you had attached here were let go, because unsent images were taking up too much room. Attach them again.',
    ]);
  });
});

describe('what is left in a conversation that is gone', () => {
  const image = (data: string) => ({ id: data.slice(0, 4), name: 'Image', mime: 'image/png', data });
  const none = { queue: [] };
  beforeEach(() => unsentStore.live('elsewhere', { add: () => {}, error: () => {} })());

  it('is what was queued, then what the box held', () => {
    expect(leftIn(none)).toBeUndefined();
    const draft = { text: 'half a thought', attached: [image('AAAA')] };
    expect(leftIn({ draft, queue: ['one', 'two'] })).toEqual({ ...draft, text: 'one\n\ntwo\n\nhalf a thought' });
    expect(leftIn({ queue: ['one'] })).toEqual({ text: 'one', attached: [] });
  });

  it('is the draft and the edit when a message was being edited', () => {
    const draft = { text: 'half a thought', attached: [image('AAAA')], dropped: 1 };
    expect(leftIn({ draft, edit: 'Fix the parser', queue: [] })).toEqual({
      ...draft,
      text: 'half a thought\n\nFix the parser',
    });
  });

  it('has an image added during the edit once', async () => {
    const png = `iVBORw0KGgo${'A'.repeat(5)}`;
    const composer = createComposer({
      connection: { request: async () => ({}) } as never,
      onError: () => {},
      unsent: unsentStore,
      readFile: async () => png,
    });
    composer.setContext({ sessionId: 'a', held: false, queue: [] });
    composer.type('half a thought');
    composer.divert(async () => {});
    composer.fill({ text: 'Fix the parser', images: [] }, { replace: true });
    await composer.attach([{ name: 'new.png', type: 'image/png' } as File]);
    const { text: edit } = composer.getSnapshot();
    const left = leftIn({ draft: unsentStore.get('a'), edit, queue: [] });
    expect(left?.text).toBe('half a thought\n\nFix the parser');
    expect(left?.attached.map((a) => a.data)).toEqual([png]);
  });

  it('goes to the box of a new conversation once, however often it is asked for', () => {
    moveHome('a', leftIn({ queue: ['one'] }));
    moveHome('a', leftIn({ queue: ['one'] }));
    expect(unsentStore.get()?.text).toBe('one');
  });

  it('takes its images along without pushing out another draft’s', () => {
    const half = 'A'.repeat(MAX_UNSENT_CHARS / 2);
    unsentStore.keep('other', { text: 'other', attached: [image(half)] });
    unsentStore.keep('a', { text: '', attached: [image(half)] });
    moveHome('a', unsentStore.get('a'));
    expect(unsentStore.get()?.attached).toHaveLength(1);
    expect(unsentStore.get('other')?.attached).toHaveLength(1);
    expect(unsentStore.get('a')).toBeUndefined();
  });

  it('says which images did not go along, in the conversation and in the new box', () => {
    const half = 'A'.repeat(MAX_UNSENT_CHARS / 2);
    unsentStore.keep('a', { text: '', attached: [image(half), image(half.slice(1))] });
    unsentStore.keep('b', { text: 'b', attached: [image(half)] });
    const gone = '2 images you had not sent were let go, because unsent images were taking up too much room.';
    moveHome('a', leftIn({ draft: unsentStore.get('a'), queue: [] }));
    expect(leftLine(movedFrom('a'))).toBe(gone);
    const errors: string[] = [];
    composer(undefined, { onError: (m) => errors.push(m) });
    expect(errors).toEqual([
      '2 images you had attached here were let go, because unsent images were taking up too much room. Attach them again.',
    ]);
  });

  it('is said in one line, whatever it is', () => {
    expect(leftLine(undefined)).toBeUndefined();
    moveHome('a', undefined);
    expect(leftLine(movedFrom('a'))).toBeUndefined();
    const text = 'What you had not sent is in the message box on New';
    unsentStore.arrive('a', { text: 'one', attached: [] });
    expect(leftLine(movedFrom('a'))).toBe(`${text}.`);
    unsentStore.arrive('a', { text: 'two', attached: [], dropped: 1 });
    expect(leftLine(movedFrom('a'))).toBe(
      `${text}. An image you had not sent was let go, because unsent images were taking up too much room.`,
    );
    moveHome('b', undefined, 1);
    expect(leftLine(movedFrom('b'))).toBe('An image of a message that was waiting did not go along. Attach it again.');
  });

  it('stands below what New’s box holds, on the page or not', () => {
    unsentStore.keep(undefined, { text: 'my new idea', attached: [] });
    moveHome('a', { text: 'one', attached: [] });
    const home = composer(undefined);
    expect(home.text()).toBe('my new idea\n\none');
    moveHome('b', { text: 'two', attached: [] });
    expect(home.text()).toBe('my new idea\n\none\n\ntwo');
  });

  it('moves when another device deletes a conversation that is not on the page, and New says so', () => {
    unsentStore.keep('a', { text: 'half a thought', attached: [] });
    moveDeleted('a', { queue: ['count the owls'], queueImages: [2] });
    moveDeleted('b');
    const errors: string[] = [];
    const home = composer(undefined, { onError: (m) => errors.push(m) });
    expect(home.text()).toBe('count the owls\n\nhalf a thought');
    expect(errors).toEqual([
      'A conversation you had left something unsent in was deleted. What you had not sent is in the message box on New. 2 images of messages that were waiting did not go along. Attach them again.',
    ]);
  });

  it('is said when the question before the delete named only a draft and messages were waiting too', () => {
    const errors: string[] = [];
    composer(undefined, { onError: (m) => errors.push(m) });
    const asked = [deletesHere('a'), deletesHere('b')];
    unsentStore.keep('a', { text: 'half a thought', attached: [] });
    moveDeleted('a');
    expect(errors).toEqual([]);
    moveDeleted('b', { queue: ['count the owls'] });
    expect(errors).toEqual([
      'A conversation you had left something unsent in was deleted. What you had not sent is in the message box on New.',
    ]);
    for (const done of asked) done();
  });

  it('takes along the messages the reply to a delete hands back, unless the page had them already', () => {
    const home = composer(undefined);
    // Never opened here: the page hears of the delete first, and knows of no message.
    unsentStore.keep('a', { text: 'half a thought', attached: [] });
    moveDeleted('a');
    moveDeleted('a', { queue: ['count the owls', 'and the quail'], queueImages: [0, 1] });
    expect(home.text()).toBe('half a thought\n\ncount the owls\n\nand the quail');
    expect(leftLine(movedFrom('a'))).toBe(
      'What you had not sent is in the message box on New. An image of a message that was waiting did not go along. Attach it again.',
    );
    // Open here: the page's own queue moved, and the reply names the same messages.
    moveDeleted('b', { queue: ['once'] });
    moveDeleted('b', { queue: ['once'] });
    expect(home.text()).toBe('half a thought\n\ncount the owls\n\nand the quail\n\nonce');
  });

  it('is said to be gone when the reply to a delete came too late, unless the page had the messages already', () => {
    const errors: string[] = [];
    const home = composer(undefined, { onError: (m) => errors.push(m) });
    const asked = [deletesHere('a'), deletesHere('b')];
    unsentStore.keep('a', { text: 'half a thought', attached: [] });
    moveDeleted('a');
    moveDeleted('a', { queue: [], gone: true });
    moveDeleted('b', { queue: ['once'] });
    errors.length = 1;
    moveDeleted('b', { queue: [], gone: true });
    expect(home.text()).toBe('half a thought\n\nonce');
    expect(errors).toEqual([
      'A conversation you had left something unsent in was deleted. What you had not sent is in the message box on New. The messages that were waiting there are gone, because the connection was away for more than a minute.',
    ]);
    for (const done of asked) done();
  });

  it('is no longer said to be on New once it has left the box there', () => {
    moveHome('a', { text: 'one', attached: [] });
    moveHome('b', { text: 'two', attached: [], dropped: 1 });
    unsentStore.keep(undefined, { text: '', attached: [] });
    expect(leftLine(movedFrom('a'))).toBeUndefined();
    // What was let go still is.
    expect(leftLine(movedFrom('b'))).toContain('An image you had not sent was let go');
  });
});

describe('a composer the owner has left', () => {
  /** Conversation a with a send that is out, and the way to make it fail. */
  function sendingFromA(errors: string[] = [], why = new Error('offline')) {
    let refuse: (e: Error) => void = () => {};
    const a = composer('a', {
      request: () => new Promise((_, reject) => (refuse = reject)),
      onError: (m) => errors.push(`dead: ${m}`),
    });
    a.c.type('first try');
    const sending = a.c.submit();
    a.leave();
    return async () => {
      refuse(why);
      await sending;
    };
  }

  it('gives a failed send to the box now on the page, ahead of what is typed there, and says why there', async () => {
    const errors: string[] = [];
    const fail = sendingFromA(errors);
    composer('b').leave();
    const back = composer('a', { onError: (m) => errors.push(m) });
    back.c.type('typed since');
    await fail();
    expect(back.text()).toBe('first try\n\ntyped since');
    back.c.type(`${back.text()}!`);
    expect(unsentStore.get('a')?.text).toBe('first try\n\ntyped since!');
    expect(errors).toEqual(['offline']);
  });

  it('says it in the conversation the owner is in, naming what failed', async () => {
    const errors: string[] = [];
    const fail = sendingFromA(errors);
    const b = composer('b', { onError: (m) => errors.push(m) });
    await fail();
    expect(b.text()).toBe('');
    expect(errors).toEqual([
      'A message in another conversation was not sent. It is back in that conversation’s message box. offline',
    ]);
    b.leave();
    expect(composer('a').text()).toBe('first try');
  });

  it('never says that a message was not sent when the page cannot tell', async () => {
    const untold = () => new RequestError('offline', 'Quail can’t tell.', true);
    const errors: string[] = [];
    const fail = sendingFromA(errors, untold());
    const b = composer('b', { onError: (m) => errors.push(m) });
    await fail();
    expect(errors.splice(0)).toEqual([
      'Quail can’t tell whether a message in another conversation arrived. It is back in that conversation’s message box.',
    ]);
    b.leave();
    const again = sendingFromA(errors, untold());
    moveHome('a', undefined);
    composer(undefined, { onError: (m) => errors.push(m) });
    await again();
    expect(errors).toEqual([
      'Quail can’t tell whether your last message arrived, and its conversation is gone. It is in the message box on New.',
    ]);
  });

  it('says of a message that did not come out of the queue that it is still there, its conversation gone or not', async () => {
    const errors: string[] = [];
    const takingFromA = () => {
      let refuse: (e: Error) => void = () => {};
      const a = composer('a', { request: () => new Promise((_, reject) => (refuse = reject)) });
      const taking = a.c.takeQueued(0);
      a.leave();
      return async () => {
        refuse(new Error('busy'));
        await taking;
      };
    };
    const fail = takingFromA();
    composer('b', { onError: (m) => errors.push(m) });
    await fail();
    const again = takingFromA();
    moveHome('a', undefined);
    composer('b', { onError: (m) => errors.push(m) });
    await again();
    const left = 'A message in another conversation is still in its queue. busy';
    expect(errors).toEqual([left, left]);
  });

  it('follows the owner to a new conversation when its own is gone, below what is there, and says where it is', async () => {
    const errors: string[] = [];
    const fail = sendingFromA(errors);
    moveHome('a', undefined);
    const home = composer(undefined, { onError: (m) => errors.push(m) });
    // Ahead of it, a failed `/command` would take these words as its arguments.
    home.c.type('typed since');
    await fail();
    expect(home.text()).toBe('typed since\n\nfirst try');
    expect(unsentStore.get('a')).toBeUndefined();
    const said = 'A message was not sent, because its conversation is gone. It is in the message box on New.';
    expect(errors).toEqual([said]);
  });

  it('says so on New when that is not on the page yet', async () => {
    const errors: string[] = [];
    const fail = sendingFromA(errors);
    moveHome('a', undefined);
    await fail();
    expect(composer(undefined, { onError: (m) => errors.push(m) }).text()).toBe('first try');
    expect(errors).toEqual([
      'A message was not sent, because its conversation is gone. It is in the message box on New.',
    ]);
  });

  it('gives New a message whose conversation was deleted while its send was out', async () => {
    const errors: string[] = [];
    const fail = sendingFromA(errors);
    composer('b', { onError: (m) => errors.push(m) });
    moveDeleted('a');
    await fail();
    expect(errors).toEqual([
      'A message was not sent, because its conversation is gone. It is in the message box on New.',
    ]);
    expect(unsentStore.get('a')).toBeUndefined();
    expect(unsentStore.get()?.text).toBe('first try');
  });

  it('shows a send that failed between the first draw of the next box and its connecting', async () => {
    const fail = sendingFromA();
    const c = createComposer({ connection: {} as never, onError: () => {}, unsent: unsentStore });
    c.setContext({ sessionId: 'a', held: false, queue: [] });
    await fail();
    drawn.push(c.connect({ focus: () => {} }));
    expect(c.getSnapshot().text).toBe('first try');
  });

  it('says it once the conversation is opened again when no box is on the page', async () => {
    const errors: string[] = [];
    await sendingFromA()();
    const back = composer('a', { onError: (m) => errors.push(m) });
    back.leave();
    composer('a', { onError: (m) => errors.push(m) });
    expect(errors).toEqual(['offline']);
  });

  it('adds an image that was still being read, and never replaces newer words', async () => {
    let read: (data: string) => void = () => {};
    const a = composer('a', { readFile: () => new Promise((resolve) => (read = resolve)) });
    a.c.type('look at this');
    const attaching = a.c.attach([new File(['x'], 'shot.png', { type: 'image/png' })]);
    a.leave();
    const now = composer('a');
    now.c.type('look at this one');
    now.leave();
    read('iVBORw0KGgoPNG');
    await attaching;
    const back = composer('a');
    expect(back.text()).toBe('look at this one');
    expect(back.images()).toEqual(['iVBORw0KGgoPNG']);
  });

  it('says that a message still waiting for its pictures was not sent, and keeps it with them', async () => {
    const errors: string[] = [];
    const leaveWaiting = async (sessionId?: string) => {
      let read: (data: string) => void = () => {};
      const box = composer(sessionId, { readFile: () => new Promise((resolve) => (read = resolve)) });
      const attaching = box.c.attach([new File(['x'], 'shot.png', { type: 'image/png' })]);
      box.c.type('look at this');
      const sending = box.c.submit();
      box.leave();
      return async () => {
        read('iVBORw0KGgoPNG');
        await Promise.all([attaching, sending]);
      };
    };
    const a = await leaveWaiting('a');
    const home = await leaveWaiting();
    const b = composer('b', { onError: (m) => errors.push(m) });
    await a();
    await home();
    b.leave();
    const back = composer('a', { onError: (m) => errors.push(m) });
    expect(back.text()).toBe('look at this');
    expect(back.images()).toEqual(['iVBORw0KGgoPNG']);
    expect(errors).toEqual([
      'A message in another conversation was not sent, because you left while its pictures were being read. It is in that conversation’s message box.',
      'Your message from New was not sent, because you left while its pictures were being read. It is in the message box there.',
    ]);
  });

  it('waits for the pictures picked before the owner left and came back', async () => {
    const errors: string[] = [];
    const sent: unknown[] = [];
    let read: (data: string) => void = () => {};
    const request = async (method: string, params: { text?: string; images?: string[] }) => {
      if (method === 'turn.submit') sent.push([params.text, params.images]);
      return {};
    };
    const a = composer('a', { readFile: () => new Promise((resolve) => (read = resolve)) });
    a.c.type('look at this');
    const attaching = a.c.attach([new File(['x'], 'shot.png', { type: 'image/png' })]);
    const left = a.c.submit();
    a.leave();
    const back = composer('a', { request, onError: (m) => errors.push(m) });
    const sending = back.c.submit();
    expect(back.c.getSnapshot().waiting).toBe(true);
    read('iVBORw0KGgoPNG');
    await Promise.all([attaching, left, sending]);
    expect(sent).toEqual([['look at this', ['iVBORw0KGgoPNG']]]);
    expect(errors).toEqual([]);
  });

  it.each([
    ['says so to an owner who came back and left it as it was', undefined, 1],
    ['says nothing once the owner who came back has typed on', 'look at this one', 0],
  ])('that left with an Enter waiting %s', async (_what, typed, said) => {
    const errors: string[] = [];
    let read: (data: string) => void = () => {};
    const a = composer('a', { readFile: () => new Promise((resolve) => (read = resolve)) });
    a.c.type('look at this');
    const attaching = a.c.attach([new File(['x'], 'shot.png', { type: 'image/png' })]);
    const left = a.c.submit();
    a.leave();
    const back = composer('a', { onError: (m) => errors.push(m) });
    if (typed) back.c.type(typed);
    read('iVBORw0KGgoPNG');
    await Promise.all([attaching, left]);
    expect(errors).toHaveLength(said);
    expect(back.text()).toBe(typed ?? 'look at this');
    expect(back.images()).toEqual(['iVBORw0KGgoPNG']);
  });

  /** Conversation a, left with an edit open and a picture for it being read, and come back to; `read` ends that. */
  function backFromEdit() {
    const errors: string[] = [];
    const sent: unknown[] = [];
    let read: (data: string) => void = () => {};
    const deps = {
      onError: (m: string) => errors.push(m),
      request: async (method: string, params: { text?: string; images?: string[] }) => {
        if (method === 'turn.submit') sent.push([params.text, params.images]);
        return {};
      },
    };
    const a = composer('a', { ...deps, readFile: () => new Promise((resolve) => (read = resolve)) });
    a.c.type('my draft');
    a.c.divert(async () => {});
    a.c.fill({ text: 'question one', images: [] }, { replace: true });
    const attaching = a.c.attach([new File(['x'], 'shot.png', { type: 'image/png' })]);
    a.leave();
    const finish = async () => {
      read('iVBORw0KGgoPNG');
      await attaching;
    };
    return { errors, sent, back: composer('a', deps), read: finish };
  }

  it.each([
    ['holds an Enter that waits there', true],
    ['holds one pressed as it comes', false],
  ])('left with a picture for an edit being read gets it in the draft, and %s, once', async (_what, waits) => {
    const { errors, sent, back, read } = backFromEdit();
    const sending = waits ? back.c.submit() : undefined;
    await read();
    await (sending ?? back.c.submit());
    expect(sent).toEqual([]);
    expect(back.images()).toEqual(['iVBORw0KGgoPNG']);
    expect(errors).toEqual([expect.stringContaining('a picture you added while editing is now part of it')]);
    await back.c.submit();
    expect(sent).toEqual([['my draft', ['iVBORw0KGgoPNG']]]);
    expect(errors).toHaveLength(1);
  });

  it('left with a picture for an edit being read sends another edit made there meanwhile', async () => {
    const { errors, sent, back, read } = backFromEdit();
    const edits: string[] = [];
    back.c.divert(
      async (text) => void edits.push(text),
      () => {},
    );
    back.c.fill({ text: 'question one, better', images: [] }, { replace: true });
    const sending = back.c.submit();
    await read();
    await sending;
    expect(edits).toEqual(['question one, better']);
    expect([sent, errors]).toEqual([[], []]);
  });

  describe('whose picture is refused', () => {
    afterEach(() => vi.useRealTimers());

    /** Conversation a, left with a file on its way that will be refused; `refuse` ends the reading of it. */
    function leaving(o: { enter?: boolean } = {}) {
      vi.useFakeTimers({ toFake: ['Date'] });
      const errors: string[] = [];
      const sent: unknown[] = [];
      const deps = {
        onError: (m: string) => errors.push(m),
        request: async (method: string, params: { text?: string }) => {
          if (method === 'turn.submit') sent.push(params.text);
          return {};
        },
      };
      let fail: (e: Error) => void = () => {};
      const a = composer('a', { ...deps, readFile: () => new Promise((_, reject) => (fail = reject)) });
      a.c.type('look at this');
      const attaching = a.c.attach([new File(['x'], 'shot.png', { type: 'image/png' })]);
      const left = o.enter ? a.c.submit() : undefined;
      a.leave();
      const refuse = async () => {
        fail(new Error('unreadable'));
        await Promise.all([attaching, left]);
      };
      return { errors, sent, refuse, comeBack: () => composer('a', deps) };
    }

    it('holds an Enter pressed as the refusal shows, once, whether it came while they were away or since', async () => {
      for (const enter of [false, true]) {
        for (const away of [true, false]) {
          const p = leaving({ enter });
          if (away) await p.refuse();
          const back = p.comeBack();
          if (!away) await p.refuse();
          expect(p.errors).toEqual([expect.stringContaining('“shot.png” was not attached')]);
          await back.c.submit();
          expect(p.sent).toEqual([]);
          expect(back.text()).toBe('look at this');
          await back.c.submit();
          await back.c.submit();
          expect(p.sent).toEqual(['look at this']);
          back.leave();
        }
      }
    });

    it('sends at the next Enter when one there was already waiting for it', async () => {
      const p = leaving({ enter: true });
      const back = p.comeBack();
      const waiting = back.c.submit();
      await p.refuse();
      await waiting;
      expect(p.sent).toEqual([]);
      expect(p.errors).toHaveLength(1);
      await back.c.submit();
      expect(p.sent).toEqual(['look at this']);
    });

    it('sends at once when it was said before the owner left, since it is not on the page they come back to', async () => {
      const p = leaving();
      const a = p.comeBack();
      await p.refuse();
      a.leave();
      await p.comeBack().c.submit();
      expect(p.sent).toEqual(['look at this']);
    });

    it('is said again to an owner who was in another conversation, and holds an Enter there once', async () => {
      const p = leaving();
      const b = composer('b', { onError: (m) => p.errors.push(m) });
      await p.refuse();
      expect(p.errors).toEqual([expect.stringMatching(/^A picture for another conversation was not attached\. “shot/)]);
      b.leave();
      const back = p.comeBack();
      expect(p.errors.slice(1)).toEqual([expect.stringMatching(/^“shot\.png” was not attached/)]);
      await back.c.submit();
      expect(p.sent).toEqual([]);
      await back.c.submit();
      expect(p.sent).toEqual(['look at this']);
      // Said once there: the next time the conversation is opened it is old news.
      back.leave();
      p.comeBack();
      expect(p.errors).toHaveLength(2);
    });

    it.each([
      ['since', false],
      ['before', true],
    ])('is said with the others refused while the owner was away, though a send failed %s', async (_when, before) => {
      const errors: string[] = [];
      const fails: ((e: Error) => void)[] = [];
      const a = composer('a', { readFile: () => new Promise((_, reject) => fails.push(reject)) });
      const picks = ['one.png', 'two.png'].map((name) => a.c.attach([new File(['x'], name, { type: 'image/png' })]));
      a.leave();
      const lost = () => unsentStore.fail('a', 'The connection was lost.', 'not said: no box is on the page');
      if (before) lost();
      for (const fail of fails) fail(new Error('unreadable'));
      await Promise.all(picks);
      if (!before) lost();
      composer('a', { onError: (m) => errors.push(m) });
      const refusals = '“one\\.png” was not .* “two\\.png” was not .* attach that\\.';
      const all = before ? `^The connection was lost\\. ${refusals}$` : `^${refusals} The connection was lost\\.$`;
      expect(errors).toEqual([expect.stringMatching(new RegExp(all))]);
    });
  });

  it('keeps a queued message that was taken back as the owner left', async () => {
    let answer: (reply: unknown) => void = () => {};
    const a = composer('a', { request: () => new Promise((resolve) => (answer = resolve)) });
    a.c.type('my draft');
    const taking = a.c.takeQueued(0);
    a.leave();
    answer({ text: 'first', images: [] });
    await taking;
    expect(composer('a').text()).toBe('my draft\n\nfirst');
  });

  it('writes nothing over the newer draft when its edit ends after the owner has left', () => {
    const a = composer('a');
    a.c.type('old draft');
    a.leave();
    const now = composer('a');
    now.c.type('newer draft');
    now.leave();
    a.c.fill({ text: 'old draft', images: [] }, { replace: true });
    a.c.type('');
    expect(composer('a').text()).toBe('newer draft');
  });

  it('does not turn an edit that failed into a draft', async () => {
    const errors: string[] = [];
    let refuse: (e: Error) => void = () => {};
    const a = composer('a');
    a.c.divert(() => new Promise((_, reject) => (refuse = reject)));
    a.c.type('the edit');
    const sending = a.c.submit();
    a.leave();
    const b = composer('b', { onError: (m) => errors.push(m) });
    refuse(new Error('busy'));
    await sending;
    expect(b.text()).toBe('');
    expect(errors).toEqual(['An edit in another conversation was not sent, so the message there is as it was. busy']);
    b.leave();
    expect(composer('a').text()).toBe('');
  });

  it('gives New an edit that failed because its conversation is gone', async () => {
    const errors: string[] = [];
    let refuse: (e: Error) => void = () => {};
    const a = composer('a');
    a.c.divert(() => new Promise((_, reject) => (refuse = reject)));
    a.c.type('the edit');
    const sending = a.c.submit();
    a.leave();
    moveHome('a', undefined);
    const home = composer(undefined, { onError: (m) => errors.push(m) });
    refuse(new Error('gone'));
    await sending;
    expect(home.text()).toBe('the edit');
    expect(errors).toEqual([
      'A message was not sent, because its conversation is gone. It is in the message box on New.',
    ]);
  });
});

describe('a queued message that a stopped turn left waiting', () => {
  it('is sent by its place and words, and a refusal is said', async () => {
    const calls: unknown[] = [];
    const errors: string[] = [];
    const a = composer('a', {
      request: async (method, params) => {
        calls.push([method, params]);
        if (calls.length > 1) throw new Error('Quail is working.');
        return { turnId: 't1' };
      },
      onError: (m) => errors.push(m),
    });
    await a.c.sendQueued(1);
    expect(calls).toEqual([['queue.send', { sessionId: 'a', index: 1, text: 'second' }]]);
    await a.c.sendQueued(0);
    expect(errors).toEqual(['Quail is working.']);
  });

  it('is named by its id, to send it and to drop it', async () => {
    const ids: unknown[] = [];
    const a = composer('a', { request: async (_method, params) => void ids.push((params as { id?: string }).id) });
    a.c.setContext({ sessionId: 'a', held: false, queue: ['same', 'same'], queueIds: ['a1', 'b2'] });
    await a.c.sendQueued(1);
    await a.c.takeQueued(0, { drop: true });
    expect(ids).toEqual(['b2', 'a1']);
  });

  it('goes in place of one that was pressed before it, also before that is answered', async () => {
    const sent: unknown[] = [];
    const answers: ((reply: unknown) => void)[] = [];
    const a = composer('a', {
      request: (_method, params) => {
        sent.push((params as { text: string }).text);
        return new Promise((resolve) => answers.push(resolve));
      },
    });
    const presses = [0, 1, 1, 0].map((index) => a.c.sendQueued(index));
    // The third repeats the one before it. The last doesn't: it changes the choice back.
    expect(sent).toEqual(['first', 'second', 'first']);
    // The answer to an earlier one says nothing of the last, which is still on its way.
    answers[0]({});
    await presses[0];
    await a.c.sendQueued(0);
    expect(sent).toHaveLength(3);
    for (const answer of answers) answer({});
    await Promise.all(presses);
    void a.c.sendQueued(0);
    expect(sent).toHaveLength(4);
  });

  it('goes once when Send is pressed twice, and can be pressed again after an answer', async () => {
    let answer: (reply: unknown) => void = () => {};
    const request = vi.fn(() => new Promise((resolve) => (answer = resolve)));
    const a = composer('a', { request });
    const sending = a.c.sendQueued(0);
    await a.c.sendQueued(0);
    expect(request).toHaveBeenCalledTimes(1);
    answer({ turnId: 't1' });
    await sending;
    void a.c.sendQueued(1);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("a conversation's error line", () => {
  it('goes once something sent after it is taken, and not before', () => {
    const line = createErrorLine();
    line.say('Unknown command /status.');
    const taken = line.sending();
    expect(line.get()).toBe('Unknown command /status.');
    taken();
    expect(line.get()).toBeUndefined();
  });

  it('keeps an error said by the command itself, the same words included', () => {
    const line = createErrorLine();
    line.say('No such page.');
    const taken = line.sending();
    line.say('No such page.');
    taken();
    expect(line.get()).toBe('No such page.');
  });

  it('is told by the composer when a message or a command is taken, and not when it is refused', async () => {
    const taken = vi.fn();
    let refuse = false;
    const c = createComposer({
      connection: {
        request: async () => {
          if (refuse) throw new Error('no');
          return {};
        },
      } as never,
      onError: () => {},
      onSending: () => taken,
    });
    c.setContext({ sessionId: 'a', held: false, queue: [] });
    c.type('hello');
    await c.submit();
    c.type('/help me');
    await c.submit();
    expect(taken).toHaveBeenCalledTimes(2);
    refuse = true;
    c.type('again');
    await c.submit();
    expect(taken).toHaveBeenCalledTimes(2);
  });
});

describe('the message box on the page', () => {
  let createRoot: typeof import('react-dom/client').createRoot;
  let Composer: typeof import('../web/src/views/Composer').Composer;
  const mounted: { root: Root; node: FakeNode }[] = [];
  beforeAll(async () => {
    ({ createRoot } = await import('react-dom/client'));
    ({ Composer } = await import('../web/src/views/Composer'));
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const { root, node } of mounted.splice(0)) {
      await act(async () => root.unmount());
      node.parentNode?.removeChild(node);
    }
  });
  afterAll(() => vi.unstubAllGlobals());

  async function mount(props: Record<string, unknown>, stopped: unknown = {}) {
    const methods: string[] = [];
    const connection = {
      request: async (method: string) => {
        methods.push(method);
        if (method === 'turn.interrupt') return stopped;
        return method === 'command.list' ? { commands: [{ name: '/help', aliases: [], help: 'help' }] } : {};
      },
    };
    const node = win.document.createElement('div');
    win.document.body.appendChild(node);
    const root = createRoot(node as unknown as Element);
    mounted.push({ root, node });
    const show = (more: Record<string, unknown> = {}) =>
      act(async () =>
        root.render(
          createElement(Composer, { connection, sessionId: 's1', onError: () => {}, ...props, ...more } as never),
        ),
      );
    await show();
    const pressEscape = async (target: FakeNode = win.document.body, before?: (e: FakeEvent) => void) => {
      const e = new FakeEvent('keydown', { key: 'Escape' });
      before?.(e);
      await act(async () => void target.dispatchEvent(e));
    };
    const stops = () => methods.filter((m) => m === 'turn.interrupt').length;
    return { node, show, pressEscape, stops, methods };
  }

  it('stops the running turn on Escape, from the box or anywhere on the page, and does nothing when idle', async () => {
    const p = await mount({ busy: true });
    await p.pressEscape();
    await p.pressEscape(p.node.querySelector('.composer-text') as FakeNode);
    expect(p.stops()).toBe(2);
    await p.show({ busy: false });
    await p.pressEscape();
    expect(p.stops()).toBe(2);
  });

  it('takes back a command that its Stop ended, when the page was loaded again since', async () => {
    const unsent = { text: '/slow one', message: 'You stopped /slow before its message was ready.' };
    const errors: string[] = [];
    const p = await mount({ busy: true, onError: (m: string) => errors.push(m) }, { interrupted: true, unsent });
    await p.pressEscape();
    expect((p.node.querySelector('.composer-text') as FakeNode).value).toBe('/slow one');
    expect(errors).toEqual(['You stopped /slow before its message was ready.']);
    forgetUnsent();
  });

  it.each([
    ['the command it was pressed for', 'holding-3', 2],
    ['another message', undefined, 1],
  ])('stops a turn that began before its Stop arrived when that is the turn of %s', async (_whose, hold, stops) => {
    let answer = (_: unknown) => {};
    const answered = new Promise((resolve) => {
      answer = resolve;
    });
    const p = await mount({ busy: true, stop: { sessionId: 's1', turnId: null, hold: 'holding-3' } }, answered);
    await p.pressEscape();
    await p.show({ stop: { sessionId: 's1', turnId: 't1', hold } });
    expect(p.stops()).toBe(1);
    await act(async () => answer({ interrupted: false }));
    expect(p.stops()).toBe(stops);
  });

  it.each([
    ['an approval waits', { approvalWaiting: true }],
    ['the page has a use for it (speech, an edit, a question)', { escapeTaken: true }],
  ])('leaves Escape alone while %s', async (_why, props) => {
    const p = await mount({ busy: true, ...props });
    await p.pressEscape();
    expect(p.stops()).toBe(0);
  });

  it('leaves Escape alone while a menu is open, wherever the focus is', async () => {
    const p = await mount({ busy: true });
    const box = p.node.querySelector('.composer-text') as FakeNode;
    await act(async () => {
      box.focus();
      box.value = '/';
      box.setSelectionRange(1, 1);
      box.dispatchEvent(new FakeEvent('input'));
    });
    expect(p.node.querySelector('[role="listbox"]')).not.toBeNull();
    await p.pressEscape();
    expect(p.stops()).toBe(0);
  });

  it('leaves the first Escape in an open ``` block to free Tab; the next one stops', async () => {
    const p = await mount({ busy: true });
    const box = p.node.querySelector('.composer-text') as FakeNode;
    const code = '```\nlet x';
    await act(async () => {
      box.focus();
      box.value = code;
      box.setSelectionRange(code.length, code.length);
      box.dispatchEvent(new FakeEvent('input'));
    });
    await p.pressEscape(box);
    expect(p.stops()).toBe(0);
    await p.pressEscape(box);
    expect(p.stops()).toBe(1);
  });

  it('leaves Escape to whatever claimed it, and to another field', async () => {
    const p = await mount({ busy: true });
    await p.pressEscape(win.document.body, (e) => e.preventDefault());
    const field = win.document.createElement('input');
    win.document.body.appendChild(field);
    await p.pressEscape(field);
    win.document.body.removeChild(field);
    expect(p.stops()).toBe(0);
  });

  describe('dropped on', () => {
    /** The box with "first last" in it, and what a drop on it or beside it does. */
    async function dropping() {
      vi.stubGlobal(
        'FileReader',
        class {
          result = 'data:image/png;base64,iVBORw0KGgo=';
          onload = () => {};
          readAsDataURL = () => queueMicrotask(() => this.onload());
        },
      );
      const errors: string[] = [];
      const p = await mount({ onError: (m: string) => errors.push(m) });
      const box = p.node.querySelector('.composer-text') as FakeNode;
      // The browser's own editing is not here, so the composer takes the words; it finds the drop point.
      Object.assign(win.document, {
        execCommand: () => false,
        caretPositionFromPoint: () => ({ offsetNode: box, offset: 6 }),
      });
      await act(async () => {
        box.focus();
        box.value = 'first last';
        box.setSelectionRange(10, 10);
        box.dispatchEvent(new FakeEvent('input'));
      });
      const drag = async (type: string, types: string[], files: unknown[] = [], text = '') => {
        const dataTransfer = { types, files, getData: (t: string) => (t === 'text/plain' ? text : '') };
        const e = Object.assign(new FakeEvent(type), { dataTransfer });
        await act(async () => void box.dispatchEvent(e));
        return e.defaultPrevented;
      };
      const pictures = () => p.node.querySelectorAll('.attachment').length;
      return { box, drag, errors, pictures };
    }
    const png = () => new File(['png'], 'shot.png', { type: 'image/png' });
    const csv = () => new File(['a,b'], 'data.csv', { type: 'text/csv' });

    it('leaves text to the browser, which puts it in at the drop point, and takes files from it', async () => {
      const p = await dropping();
      for (const type of ['dragover', 'drop']) {
        expect(await p.drag(type, ['text/plain', 'text/html'])).toBe(false);
        expect(await p.drag(type, ['text/uri-list', 'text/plain'])).toBe(false);
        // Taken from the browser, which would open the file in place of the page.
        expect(await p.drag(type, ['Files'], [csv()])).toBe(true);
      }
      expect(p.pictures()).toBe(0);
      expect(await p.drag('drop', ['Files'], [png()])).toBe(true);
      expect(p.pictures()).toBe(1);
      expect(p.box.value).toBe('first last');
    });

    it('says which file is no picture, and puts the text that came with it in at the drop point', async () => {
      const p = await dropping();
      await p.drag('drop', ['Files', 'text/plain'], [csv()], 'and\r\n');
      expect(p.box.value).toBe('first and\nlast');
      expect(p.errors[0]).toContain('“data.csv” was not attached, because only pictures can be.');
    });

    it('keeps the words that came with a picture, but not the address of one dragged from a page', async () => {
      const p = await dropping();
      await p.drag('drop', ['Files', 'text/plain'], [png()], 'https://example.com/shot.png');
      expect(p.box.value).toBe('first last');
      await p.drag('drop', ['Files', 'text/plain'], [png()], 'its caption ');
      expect(p.box.value).toBe('first its caption last');
      expect(p.pictures()).toBe(2);
    });

    it('takes a picture dropped beside the box, for as long as it is on the page', async () => {
      const p = await dropping();
      const page = Object.assign(new EventTarget(), { document: { querySelector: () => null } });
      catchDroppedFiles(page as unknown as Window);
      const drop = async () => {
        const dataTransfer = { types: ['Files'], items: [], files: [png()], getData: () => '' };
        const e = Object.assign(new Event('drop', { cancelable: true }), { dataTransfer });
        await act(async () => void page.dispatchEvent(e));
        return (dataTransfer as { dropEffect?: string }).dropEffect;
      };
      expect(await drop()).toBe('copy');
      expect(p.pictures()).toBe(1);
      for (const { root } of mounted) await act(async () => root.render(null));
      expect(await drop()).toBe('none');
    });
  });

  describe('dropped on the app’s window', () => {
    type Paths = (string | undefined)[];
    const FOLDER = '/Users/me/work';
    const png = () => new File(['png'], 'shot.png', { type: 'image/png' });
    const text = (name: string) => new File(['x'], name, { type: 'text/plain' });

    /** The box in the app with "first last" in it and the caret after "first", and a window files are dropped on. */
    async function inApp(props: Record<string, unknown> = {}) {
      vi.stubGlobal(
        'FileReader',
        class {
          result = 'data:image/png;base64,iVBORw0KGgo=';
          onload = () => {};
          readAsDataURL = () => queueMicrotask(() => this.onload());
        },
      );
      const asked: { files: File[]; folder?: string }[] = [];
      let answer: (paths: Paths | Error) => void = () => {};
      const droppedPaths = (files: File[], folder?: string) => {
        asked.push({ files, folder });
        return new Promise((resolve, reject) => {
          answer = (paths) => (paths instanceof Error ? reject(paths) : resolve(paths));
        });
      };
      vi.stubGlobal('quailDesktop', { droppedPaths, onCommand: () => () => {} });
      const errors: string[] = [];
      const p = await mount({ folder: FOLDER, onError: (m: string) => errors.push(m), ...props });
      const box = p.node.querySelector('.composer-text') as FakeNode & { selectionStart: number; selectionEnd: number };
      // The browser's own editing, which Command+Z undoes: the text goes in place of the selection, as a key's would.
      const edits: string[] = [];
      const execCommand = (command: string, _: boolean, insert: string) => {
        if (win.document.activeElement !== box) return false;
        edits.push(`${command} ${insert}`);
        const { selectionStart: start, selectionEnd: end } = box;
        box.value = box.value.slice(0, start) + insert + box.value.slice(end);
        box.setSelectionRange(start + insert.length, start + insert.length);
        box.dispatchEvent(new FakeEvent('input'));
        return true;
      };
      Object.assign(win.document, { execCommand });
      await act(async () => {
        box.focus();
        box.value = 'first last';
        box.setSelectionRange(5, 5);
        box.dispatchEvent(new FakeEvent('input'));
      });
      const document = { querySelector: () => null, documentElement: { toggleAttribute: () => {} } };
      const page = Object.assign(new EventTarget(), { document });
      catchDroppedFiles(page as unknown as Window, { app: true });
      const drag = async (type: 'dragover' | 'drop', files: (File | string)[], words = '') => {
        const list = files.map((f) => (typeof f === 'string' ? new File([], f) : f));
        const items = files.map((f, i) => ({
          kind: 'file',
          type: list[i].type,
          getAsFile: () => list[i],
          webkitGetAsEntry: () => ({ isDirectory: typeof f === 'string', name: list[i].name }),
        }));
        const dataTransfer = { types: ['Files'], items, files: list, getData: () => words };
        const e = Object.assign(new Event(type, { cancelable: true }), { dataTransfer });
        await act(async () => void page.dispatchEvent(e));
        return e.defaultPrevented;
      };
      const paths = (given: Paths | Error) =>
        act(async () => {
          answer(given);
          await new Promise((r) => setTimeout(r, 20));
        });
      const pictures = () => p.node.querySelectorAll('.attachment').length;
      return { ...p, box, drag, paths, asked, errors, pictures, edits };
    }
    afterEach(() => vi.stubGlobal('quailDesktop', undefined));

    it('mentions each file at the caret, by the path the app gives, and attaches the pictures', async () => {
      const p = await inApp();
      const [notes, plan] = [text('notes.md'), text('my plan.txt')];
      expect(await p.drag('drop', [notes, png(), plan])).toBe(true);
      expect(p.asked).toEqual([{ files: [notes, plan], folder: FOLDER }]);
      expect(p.box.value).toBe('first last');
      await p.paths(['notes.md', '~/my plan.txt']);
      expect(p.box.value).toBe('first @notes.md @~/my\\ plan.txt last');
      expect(p.box.selectionEnd).toBe('first @notes.md @~/my\\ plan.txt '.length);
      expect(p.edits).toHaveLength(1);
      expect(p.pictures()).toBe(1);
      expect(p.errors).toEqual([]);
    });

    it('mentions them after the words when the caret is not in the box, which gets it', async () => {
      const p = await inApp();
      p.box.blur();
      await p.drag('drop', [text('notes.md')]);
      await p.paths(['notes.md']);
      expect(p.box.value).toBe('first last @notes.md ');
      expect(win.document.activeElement).toBe(p.box);
    });

    it('puts them below a quote the caret is in, and at the caret on the line under one', async () => {
      const p = await inApp();
      const dropWith = async (value: string, caret?: number) => {
        await act(async () => {
          p.box.value = value;
          p.box.dispatchEvent(new FakeEvent('input'));
          if (caret === undefined) p.box.blur();
          else p.box.setSelectionRange(caret, caret);
        });
        await p.drag('drop', [text('a.txt')]);
        await p.paths(['a.txt']);
        return p.box.value;
      };
      expect(await dropWith('> their words\n> and more', 4)).toBe('> their words\n> and more\n@a.txt ');
      expect(await dropWith('> their words\n', 14)).toBe('> their words\n@a.txt ');
      // The caret is elsewhere, so they go after the message, which ends in a quote.
      expect(await dropWith('> their words')).toBe('> their words\n@a.txt ');
    });

    it('asks for no path when all of them are pictures', async () => {
      const p = await inApp();
      await p.drag('drop', [png(), png()]);
      expect(p.asked).toEqual([]);
      expect(p.pictures()).toBe(2);
      expect(p.box.value).toBe('first last');
    });

    it('says why a file was left out, and leaves a folder among files out too', async () => {
      const p = await inApp();
      await p.drag('drop', [text('a.txt'), text('b\u202etxt.sh'), 'docs']);
      await p.paths(['a.txt', 'b\u202etxt.sh']);
      expect(p.box.value).toBe('first @a.txt last');
      expect(p.errors).toHaveLength(1);
      expect(p.errors[0]).toContain('“b\\u202etxt.sh” was not mentioned');
      expect(p.errors[0]).toContain('“docs” was not mentioned, because it is a folder.');
    });

    it('says that a folder was left out beside a picture too', async () => {
      const p = await inApp();
      await p.drag('drop', [png(), 'docs']);
      expect(p.pictures()).toBe(1);
      expect(p.asked).toEqual([]);
      expect(p.errors).toEqual([
        '“docs” was not mentioned, because it is a folder. Drop it by itself to start a conversation there.',
      ]);
    });

    it('treats a file that is not on the disk as a browser does, and so any file when the app can’t say', async () => {
      const p = await inApp();
      await p.drag('drop', [text('made.txt')]);
      await p.paths([undefined]);
      await p.drag('drop', [text('other.txt')]);
      await p.paths(new Error('no answer'));
      expect(p.box.value).toBe('first last');
      expect(p.errors.map((e) => e.split(',')[0])).toEqual([
        '“made.txt” was not attached',
        '“other.txt” was not attached',
      ]);
    });

    it('puts the text that came with them in, unless it only names them', async () => {
      const p = await inApp();
      await p.drag('drop', [text('a.txt')], '/Users/me/work/a.txt');
      await p.paths(['a.txt']);
      expect(p.box.value).toBe('first @a.txt last');
      await p.drag('drop', [text('b.txt')], 'and ');
      await p.paths(['b.txt']);
      expect(p.box.value).toBe('first @a.txt and @b.txt last');
    });

    it('holds an Enter pressed before the paths are here, so no message goes without them', async () => {
      const p = await inApp();
      await p.drag('drop', [text('a.txt')]);
      await act(async () => void p.box.dispatchEvent(new FakeEvent('keydown', { key: 'Enter' })));
      expect(p.methods).not.toContain('turn.submit');
      await p.paths(['a.txt']);
      expect(p.methods).not.toContain('turn.submit');
      expect(p.box.value).toBe('first @a.txt last');
    });

    it('keeps them for the conversation they were dropped on when the owner has gone to another', async () => {
      const p = await inApp();
      await p.drag('drop', [text('a.txt')]);
      for (const { root } of mounted) await act(async () => root.render(null));
      await p.paths(['a.txt']);
      expect(unsentStore.get('s1')?.text).toContain('@a.txt');
      forgetUnsent();
    });

    describe('and one of them refused', () => {
      const enter = (p: Awaited<ReturnType<typeof inApp>>) =>
        act(async () => {
          p.box.dispatchEvent(new FakeEvent('keydown', { key: 'Enter' }));
          await new Promise((r) => setTimeout(r, 5));
        });
      const sends = (p: { methods: string[] }) => p.methods.filter((m) => m === 'turn.submit').length;
      const NAME = 'evil\u202etxt.sh';
      const REFUSED = '“evil\\u202etxt.sh” was not mentioned, because its name';

      it('holds an Enter pressed right after once, with the reason still on the page, as a refused picture does', async () => {
        const p = await inApp();
        await p.drag('drop', [text(NAME)]);
        await p.paths([NAME]);
        expect(p.errors).toEqual([expect.stringContaining(REFUSED)]);
        await enter(p);
        expect(sends(p)).toBe(0);
        expect(p.box.value).toBe('first last');
        await enter(p);
        expect(sends(p)).toBe(1);
        expect(p.errors).toHaveLength(1);
      });

      it('holds an Enter that waits for its path, and the next one goes', async () => {
        const p = await inApp();
        await p.drag('drop', [text(NAME)]);
        await enter(p);
        await p.paths([NAME]);
        expect(sends(p)).toBe(0);
        expect(p.errors).toEqual([expect.stringContaining(REFUSED)]);
        await enter(p);
        expect(sends(p)).toBe(1);
      });

      it('says why to an owner who has gone to another conversation, and again when they are back', async () => {
        const p = await inApp();
        await p.drag('drop', [text(NAME)]);
        for (const { root } of mounted) await act(async () => root.render(null));
        const there: string[] = [];
        const b = composer('s2', { onError: (m) => there.push(m) });
        await p.paths([NAME]);
        expect(there).toEqual([
          expect.stringContaining(`A file for another conversation was not mentioned. ${REFUSED}`),
        ]);
        b.leave();
        const back: string[] = [];
        composer('s1', { onError: (m) => back.push(m) });
        expect(back).toEqual([expect.stringContaining(REFUSED)]);
        expect(back[0]).toMatch(/^“evil/);
        forgetUnsent();
      });
    });

    it('opens none of several folders and says so, and says that a package is no folder to open', async () => {
      const p = await inApp();
      expect(await p.drag('drop', ['docs', 'src', 'test'])).toBe(true);
      await act(async () => {});
      expect(p.errors).toEqual(['3 folders were not mentioned. Drop one by itself to start a conversation there.']);
      expect(await p.drag('drop', ['Letter.rtfd'])).toBe(true);
      await act(async () => {});
      expect(p.errors[1]).toMatch(/^“Letter\.rtfd” was not mentioned, because Finder shows it as a file/);
      expect(p.asked).toEqual([]);
      expect(p.box.value).toBe('first last');
    });

    it('takes nothing while the box is held, and shows nothing', async () => {
      const p = await inApp({ held: true });
      for (const type of ['dragover', 'drop'] as const)
        for (const file of [text('a.txt'), png()]) await p.drag(type, [file]);
      expect(p.node.querySelector('.composer-drop')).toBeNull();
      expect(p.asked).toEqual([]);
      expect(p.pictures()).toBe(0);
      await p.show({ held: false });
      await p.drag('drop', [png()]);
      expect(p.pictures()).toBe(1);
    });

    it('says in the box what a drop will do, and leaves a drop on the box itself to the window', async () => {
      const p = await inApp();
      const said = () => p.node.querySelector('.composer-drop')?.textContent;
      expect(said()).toBeUndefined();
      await p.drag('dragover', [text('a.txt')]);
      expect(said()).toBe('Drop to mention');
      await p.drag('drop', [png()]);
      expect(said()).toBeUndefined();
      const onBox = Object.assign(new FakeEvent('drop'), { dataTransfer: { types: ['Files'], files: [png()] } });
      await act(async () => void p.box.dispatchEvent(onBox));
      expect(onBox.defaultPrevented).toBe(false);
      expect(p.pictures()).toBe(1);
    });
  });

  describe('pasted a file copied in Finder, in the app', () => {
    afterEach(() => vi.stubGlobal('quailDesktop', undefined));

    /** The box with words in it, a paste of a file the page can't read, and Enter pressed at once. */
    async function pasted(images: unknown[], words: string) {
      let answer: (images: unknown[]) => void = () => {};
      const clipboardImages = () => new Promise((resolve) => (answer = resolve));
      vi.stubGlobal('quailDesktop', { clipboardImages, onCommand: () => () => {} });
      const sent: { text?: string; images?: string[] }[] = [];
      const request = async (method: string, params: object) => {
        if (method === 'turn.submit') sent.push(params);
        return {};
      };
      const p = await mount({ connection: { request } });
      const box = p.node.querySelector('.composer-text') as FakeNode;
      await act(async () => {
        box.focus();
        box.value = 'look at this ';
        box.setSelectionRange(13, 13);
        box.dispatchEvent(new FakeEvent('input'));
      });
      const clipboardData = { files: [], types: ['Files'], getData: () => words };
      await act(async () => void box.dispatchEvent(Object.assign(new FakeEvent('paste'), { clipboardData })));
      await act(async () => void box.dispatchEvent(new FakeEvent('keydown', { key: 'Enter' })));
      expect(sent).toEqual([]);
      await act(async () => {
        answer(images);
        await new Promise((r) => setTimeout(r, 20));
      });
      return { sent, box };
    }

    it('sends the picture with an Enter pressed at once', async () => {
      const bytes = Buffer.from('iVBORw0KGgo=', 'base64');
      const { sent } = await pasted(
        [{ name: 'shot.png', type: 'image/png', bytes: new Uint8Array(bytes) }],
        'shot.png',
      );
      expect(sent).toMatchObject([{ text: 'look at this', images: ['iVBORw0KGgo='] }]);
    });

    it('sends the words when the copied file was no picture', async () => {
      const { sent, box } = await pasted([], 'report.pdf');
      expect(sent).toMatchObject([{ text: 'look at this report.pdf' }]);
      expect(box.value).toBe('');
    });
  });

  describe('with a message that waits for its pictures', () => {
    /** The app's menu as main.tsx wires it to the page, as far as Stop goes. */
    const menu: CommandHandlers = {
      request: async () => ({}),
      composer: (ask) => composerAsks.ask(ask),
      fail: (message) => expect.unreachable(message),
      go: () => {},
      reveal: () => {},
      open: async () => {},
      deed: () => {},
    };

    /** A box with one picture and words, and Enter pressed while a second picture is read. */
    async function waiting(props: Record<string, unknown> = {}) {
      vi.useFakeTimers();
      const reads: (() => void)[] = [];
      vi.stubGlobal(
        'FileReader',
        class {
          result = 'data:image/png;base64,iVBORw0KGgo=';
          onload = () => {};
          readAsDataURL = () => void reads.push(() => this.onload());
        },
      );
      const p = await mount(props);
      const box = p.node.querySelector('.composer-text') as FakeNode;
      const read = () =>
        act(async () => {
          for (const done of reads.splice(0)) done();
        });
      const drop = () =>
        act(async () => {
          const files = [new File(['png'], 'shot.png', { type: 'image/png' })];
          box.dispatchEvent(
            Object.assign(new FakeEvent('drop'), { dataTransfer: { types: ['Files'], files, getData: () => '' } }),
          );
        });
      await drop();
      await read();
      await act(async () => {
        box.focus();
        box.value = 'look at these';
        box.setSelectionRange(13, 13);
        box.dispatchEvent(new FakeEvent('input'));
      });
      await drop();
      await act(async () => void box.dispatchEvent(new FakeEvent('keydown', { key: 'Enter' })));
      const line = () => p.node.querySelector('.composer-waiting');
      const later = () => act(async () => vi.advanceTimersByTime(300));
      const sent = () => p.methods.includes('turn.submit');
      return { ...p, box, read, line, later, sent };
    }

    it('says so once it takes a moment, and Don’t send stops it', async () => {
      const p = await waiting();
      // A picture is usually read at once: the line does not flash for that.
      expect(p.line()).toBeNull();
      await p.later();
      expect(p.line()?.textContent).toContain('Sends when its pictures are ready, unless you change it.');
      const [stop] = (p.line() as FakeNode).querySelectorAll('button');
      expect(stop.textContent).toBe('Don’t send');
      await act(async () => void stop.dispatchEvent(new FakeEvent('click', {})));
      expect(p.line()).toBeNull();
      await p.read();
      expect(p.sent()).toBe(false);
      expect(p.box.value).toBe('look at these');
    });

    it('stops with the turn when the app’s menu stops it, and leaves the focus where it is', async () => {
      const p = await waiting({ busy: true });
      p.box.blur();
      await act(async () => runCommand({ kind: 'stop' }, { sessionId: 's1', stop: { sessionId: 's1' } }, menu));
      expect(win.document.activeElement).not.toBe(p.box);
      await p.read();
      expect(p.sent()).toBe(false);
      expect(p.box.value).toBe('look at these');
    });

    it('goes when they are read, and the line with it', async () => {
      const p = await waiting();
      await p.later();
      await p.read();
      expect(p.sent()).toBe(true);
      expect(p.line()).toBeNull();
    });

    it('stops when a picture is opened, so it is not sent before it is marked up', async () => {
      const p = await waiting();
      await act(async () => void p.node.querySelector('.attachment-open')?.dispatchEvent(new FakeEvent('click', {})));
      await p.read();
      expect(p.sent()).toBe(false);
    });

    it('stops on Escape before a running turn does, and with it on Stop', async () => {
      const p = await waiting({ busy: true });
      await p.pressEscape(p.box);
      expect(p.stops()).toBe(0);
      await p.pressEscape(p.box);
      expect(p.stops()).toBe(1);
      await p.read();
      expect(p.sent()).toBe(false);
    });
  });

  it('says a queued message was not sent once the turn is stopped, and offers to send it', async () => {
    vi.useFakeTimers();
    const p = await mount({ busy: true, queue: ['then the tests'] });
    const sends = () => p.node.querySelectorAll('button').filter((b) => b.textContent === 'Send');
    expect(p.node.querySelector('.queued-label')?.textContent).toBe('Queued, sends when Quail is done');
    expect(sends()).toHaveLength(0);
    // Between two turns the engine is idle for a moment: the label does not flash.
    await p.show({ busy: false });
    expect(p.node.querySelector('.queued-label')?.textContent).toBe('Queued, sends when Quail is done');
    await act(async () => vi.advanceTimersByTime(300));
    expect(p.node.querySelector('.queued-label')?.textContent).toBe('Not sent: Quail was stopped.');
    expect(sends()).toHaveLength(1);
    await act(async () => void sends()[0].dispatchEvent(new FakeEvent('click', {})));
    expect(p.methods).toContain('queue.send');
  });

  it('sends a queued message into the running turn, and shows that it goes in until it has', async () => {
    const p = await mount({ busy: true, turnRuns: true, queue: ['use tabs', 'then the tests'] });
    const sends = () => p.node.querySelectorAll('button').filter((b) => b.textContent === 'Send now');
    expect(sends()).toHaveLength(2);
    await act(async () => void sends()[1].dispatchEvent(new FakeEvent('click', {})));
    expect(p.methods).toContain('queue.send');
    await p.show({ queueNext: 1 });
    expect(sends()).toHaveLength(1);
    expect(p.node.querySelector('.queued-label')?.textContent).toBe('Goes in after this step');
  });
});
