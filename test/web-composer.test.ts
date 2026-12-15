import { describe, expect, it } from 'vitest';
import {
  type ComposerState,
  commandMatches,
  composerKey,
  composerPlaceholder,
  deliverLine,
  holdFocus,
  mentionAt,
  mentionText,
  queuedRecall,
  recalledFrom,
  sendLine,
  submitLine,
} from '../web/src/composer';
import type { Connection } from '../web/src/connection';
import { rememberSent, sentImages } from '../web/src/sent';

const state = (o: Partial<ComposerState> = {}): ComposerState => ({ text: 'hello', busy: false, menu: 'none', ...o });
const key = (k: string, o: { shiftKey?: boolean; composing?: boolean } = {}) => ({
  key: k,
  shiftKey: o.shiftKey ?? false,
  composing: o.composing ?? false,
});

describe('composerKey', () => {
  it('enter sends, shift+enter adds a line, enter while composing does nothing', () => {
    expect(composerKey(key('Enter'), state())).toEqual({ type: 'send' });
    expect(composerKey(key('Enter', { shiftKey: true }), state())).toEqual({ type: 'newline' });
    expect(composerKey(key('Enter', { composing: true }), state())).toEqual({ type: 'none' });
    expect(composerKey(key('Enter'), state({ text: '   ' }))).toEqual({ type: 'none' });
  });

  it('a slash opens the command list', () => {
    expect(composerKey(key('/'), state({ text: '' }))).toEqual({ type: 'openCommands' });
    expect(composerKey(key('/'), state({ text: 'a/b' }))).toEqual({ type: 'none' });
    expect(composerKey(key('Enter'), state({ text: '/he', menu: 'commands' }))).toEqual({ type: 'pick' });
    expect(composerKey(key('Escape'), state({ menu: 'commands' }))).toEqual({ type: 'closeMenu' });
  });

  it('while a conversation opens from home, no key acts, so the box keeps its text and nothing sends twice', () => {
    for (const k of [key('Enter'), key('Enter', { shiftKey: true }), key('/'), key('ArrowUp'), key('Tab')])
      expect(composerKey(k, state({ held: true, text: 'more' }))).toEqual({ type: 'none' });
    expect(composerKey(key('Enter'), state({ held: true, menu: 'commands' }))).toEqual({ type: 'none' });
    expect(composerKey(key('Enter'), state({ held: false }))).toEqual({ type: 'send' });
  });

  it('sending while busy queues, and up brings the last queued message back', () => {
    expect(composerKey(key('Enter'), state({ busy: true }))).toEqual({ type: 'queue' });
    expect(composerKey(key('ArrowUp'), state({ busy: true, text: '' }))).toEqual({ type: 'recall' });
    expect(composerKey(key('ArrowUp'), state({ busy: true }))).toEqual({ type: 'none' });
  });
});

describe('the menus', () => {
  it('matches commands by prefix, aliases included', () => {
    const list = [
      { name: '/model', aliases: ['/m'], help: 'Pick a model' },
      { name: '/memory', aliases: [], help: 'What quail remembers' },
      { name: '/help', aliases: [], help: 'Commands' },
    ];
    expect(commandMatches(list, '/me').map((c) => c.name)).toEqual(['/memory']);
    expect(commandMatches(list, '/m').map((c) => c.name)).toEqual(['/model', '/memory']);
    expect(commandMatches(list, 'hello')).toEqual([]);
  });

  it('finds the @ mention the caret is in', () => {
    expect(mentionAt('look at @src/ma', 15)).toEqual({ start: 8, prefix: 'src/ma' });
    // A path with a space is written with "\\ ", as the terminal's completer writes it (#231).
    expect(mentionAt('@my\\ no', 7)).toEqual({ start: 0, prefix: 'my no' });
    expect(mentionText('my notes.md')).toBe('@my\\ notes.md ');
    expect(mentionText('my docs/')).toBe('@my\\ docs/');
    expect(mentionAt('mail me@example.com', 19)).toBeUndefined();
    expect(mentionAt('@', 1)).toEqual({ start: 0, prefix: '' });
  });
});

describe('a menu row press', () => {
  it('is kept from taking focus off the message box', () => {
    let prevented = false;
    holdFocus({ preventDefault: () => (prevented = true) });
    expect(prevented).toBe(true);
  });
});

/** A connection that records each request and answers it, or refuses it with `refuse`. */
function recording(refuse?: string) {
  const sent: [string, unknown][] = [];
  const connection = {
    request: async (method: string, params: unknown) => {
      sent.push([method, params]);
      if (refuse) throw new Error(refuse);
      return {};
    },
  } as unknown as Pick<Connection, 'request'>;
  return { sent, connection };
}

describe('sending a line', () => {
  it('runs a line that starts with / as a command, and sends anything else as a message', async () => {
    const { sent, connection } = recording();
    await sendLine(connection, 's1', '/resume');
    await sendLine(connection, 's1', 'what changed?');
    expect(sent).toEqual([
      ['command.invoke', { sessionId: 's1', line: '/resume' }],
      ['turn.submit', { sessionId: 's1', text: 'what changed?' }],
    ]);
  });

  it('sends images and the queue flag with a message only when there are some', async () => {
    const { sent, connection } = recording();
    await sendLine(connection, 's1', 'look', { images: ['aGk='], queue: true });
    await sendLine(connection, 's1', 'plain', { images: [], queue: false });
    await sendLine(connection, 's1', '/model', { images: ['aGk='], queue: true });
    expect(sent).toEqual([
      ['turn.submit', { sessionId: 's1', text: 'look', images: ['aGk='], queue: true }],
      ['turn.submit', { sessionId: 's1', text: 'plain' }],
      ['command.invoke', { sessionId: 's1', line: '/model' }],
    ]);
  });

  it('hands the line to onSend when the page gives one, and sends nothing to a conversation', async () => {
    const { sent, connection } = recording();
    const taken: [string, string[]][] = [];
    const failed: string[] = [];
    await submitLine(
      {
        connection,
        onSend: async (text, images) => {
          taken.push([text, images]);
        },
      },
      'hello',
      { images: ['aGk='], queue: false },
      (back) => failed.push(back.text),
    );
    expect(taken).toEqual([['hello', ['aGk=']]]);
    expect(sent).toEqual([]);
    expect(failed).toEqual([]);
  });

  it('gives the text and the images back with the reason when onSend refuses it', async () => {
    const { connection } = recording();
    const failed: [{ text: string; images: string[] }, string][] = [];
    const onSend = async () => {
      throw new Error('Quail is still loading. Send again in a moment.');
    };
    await submitLine({ connection, onSend }, 'hello', { images: ['aGk='], queue: false }, (back, message) =>
      failed.push([back, message]),
    );
    expect(failed).toEqual([[{ text: 'hello', images: ['aGk='] }, 'Quail is still loading. Send again in a moment.']]);
  });

  it('sends to the conversation without onSend, and gives the text back when the engine refuses it', async () => {
    const ok = recording();
    await submitLine({ connection: ok.connection, sessionId: 's1' }, 'hi', { images: [], queue: true }, () => {});
    expect(ok.sent).toEqual([['turn.submit', { sessionId: 's1', text: 'hi', queue: true }]]);
    const refused = recording('The engine is busy.');
    const failed: [{ text: string; images: string[] }, string][] = [];
    await submitLine(
      { connection: refused.connection, sessionId: 's1' },
      'look at this',
      { images: ['aGk=', 'aGkh'], queue: false },
      (back, message) => failed.push([back, message]),
    );
    // The images go back with the text, so a failed send loses nothing the owner attached.
    expect(failed).toEqual([[{ text: 'look at this', images: ['aGk=', 'aGkh'] }, 'The engine is busy.']]);
  });

  it("resolves with the engine's reply, which names the turn a message started or says it was queued", async () => {
    const connection = {
      request: async (_: string, params: { queue?: boolean }) => (params.queue ? { queued: true } : { turnId: 't7' }),
    } as unknown as Pick<Connection, 'request'>;
    const target = { connection, sessionId: 's1' };
    expect(await submitLine(target, 'now', { images: ['aGk='], queue: false }, () => {})).toEqual({ turnId: 't7' });
    expect(await submitLine(target, 'later', { images: ['aGk='], queue: true }, () => {})).toEqual({ queued: true });
    expect(
      await submitLine(
        { connection: recording('busy').connection, sessionId: 's1' },
        'x',
        { images: [], queue: false },
        () => {},
      ),
    ).toBeUndefined();
  });

  it('keeps the text when there is neither a conversation nor onSend, rather than dropping it', async () => {
    const { sent, connection } = recording();
    const failed: string[] = [];
    await submitLine({ connection }, 'hello', { images: [], queue: false }, (back) => failed.push(back.text));
    expect(failed).toEqual(['hello']);
    expect(sent).toEqual([]);
  });
});

describe("a message's images on their way to the transcript", () => {
  const user = (id: string, text: string, turnId: string) => ({ id, kind: 'user', text, turnId });
  const answering = (reply: Record<string, unknown>) =>
    ({ request: async () => reply }) as unknown as Pick<Connection, 'request'>;

  it('are bound to the turn the reply names, so they show under that message', async () => {
    const target = { connection: answering({ turnId: 't7' }), sessionId: 'c-bind' };
    await deliverLine(target, 'what is this?', { images: ['AAA'], queue: false }, () => {});
    expect(sentImages('c-bind', [user('t7:1', 'what is this?', 't7')]).get('t7:1')).toEqual(['AAA']);
  });

  it('are let go when the send fails, so a later queued message with the same words does not lend them', async () => {
    const failed: string[] = [];
    const target = { connection: recording('The engine is busy.').connection, sessionId: 'c-fail' };
    await deliverLine(target, 'look', { images: ['OLD'], queue: false }, (back) => failed.push(back.text));
    expect(failed).toEqual(['look']);
    // An earlier message with the same words is looked at now; a send still waiting would have kept it unlooked at.
    expect(sentImages('c-fail', [user('a:1', 'look', 'a')]).size).toBe(0);
    rememberSent('c-fail', 'look', ['QUEUED']).answered({ queued: true });
    expect(sentImages('c-fail', [user('a:1', 'look', 'a')]).get('a:1')).toBeUndefined();
  });

  it('are not remembered for a command, or when the page sends in place of a conversation', async () => {
    await deliverLine(
      { connection: answering({ turnId: 't1' }), sessionId: 'c-cmd' },
      '/model',
      { images: ['AAA'], queue: false },
      () => {},
    );
    expect(sentImages('c-cmd', [user('t1:1', '/model', 't1')]).size).toBe(0);
    await deliverLine(
      { connection: answering({ turnId: 't1' }), sessionId: 'c-home', onSend: async () => {} },
      'hi',
      { images: ['AAA'], queue: false },
      () => {},
    );
    expect(sentImages('c-home', [user('t1:1', 'hi', 't1')]).size).toBe(0);
  });
});

describe('a queued message recalled to the composer', () => {
  it('comes back with its words and the images that went with it', () => {
    expect(recalledFrom({ text: 'look', images: ['aGk=', 3, 'aGkh'] })).toEqual({
      text: 'look',
      images: ['aGk=', 'aGkh'],
    });
    expect(recalledFrom({ text: 'plain' })).toEqual({ text: 'plain', images: [] });
  });

  it('is asked for by its place and its words when pressed, so the engine takes that one or none', () => {
    expect(queuedRecall('s1', ['first', 'second', 'first'], 2)).toEqual({ sessionId: 's1', index: 2, text: 'first' });
  });

  it('is not asked for at a place the page shows nothing, which would name no message', () => {
    expect(queuedRecall('s1', ['first'], 1)).toBeUndefined();
    expect(queuedRecall('s1', [], 0)).toBeUndefined();
    expect(queuedRecall('s1', ['first'], -1)).toBeUndefined();
  });

  it('is nothing when the queue was empty or the request failed', () => {
    expect(recalledFrom({ text: null })).toBeUndefined();
    expect(recalledFrom(undefined)).toBeUndefined();
  });
});

describe('the placeholder', () => {
  it('names Quail, and offers @ for files only where there is a folder to complete paths in', () => {
    expect(composerPlaceholder({ busy: false, files: true })).toBe('Message Quail, / for commands, @ for files');
    expect(composerPlaceholder({ busy: false, files: false })).toBe('Message Quail, / for commands');
    expect(composerPlaceholder({ busy: true, files: true })).toBe('Quail is working. Type to queue a message');
  });

  it('points at the card while an approval waits, and says a message typed meanwhile is queued', () => {
    const waiting = composerPlaceholder({ busy: true, files: true, approvalWaiting: true });
    expect(waiting).toBe('Answer the card above, or type to queue a message.');
    expect(composerPlaceholder({ busy: true, files: true, approvalWaiting: false })).toBe(
      'Quail is working. Type to queue a message',
    );
  });

  it('says the conversation is opening while home holds the box', () => {
    expect(composerPlaceholder({ busy: false, files: false, held: true })).toBe('Opening the conversation…');
  });
});
