import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_FRAME_BYTES } from '../src/engine/protocol/version';
import {
  type ComposerContext,
  type ComposerDeps,
  createComposer,
  forgetCommands,
  PICTURES_TOO_LARGE,
  TEXT_TOO_LONG,
} from '../web/src/composing';
import { RequestError } from '../web/src/connection';
import { setDraft, suggest, takeDraft } from '../web/src/draft';
import type { Shrink } from '../web/src/fitpictures';
import { rememberSent, sentImages } from '../web/src/sent';
import {
  forgetUnsent,
  leftIn,
  MAX_UNSENT_CHARS,
  mergeLate,
  moveHome,
  nextSend,
  type Unsent,
  unsentStore,
} from '../web/src/unsent';

/*
 * The composer's controller, driven as the page drives it but with no React and no document: a fake connection that
 * records each request and answers as the test says, and a view that counts the times it was asked for the focus.
 */

type Answer = (method: string, params: Record<string, unknown>) => unknown;

const COMMANDS = [
  { name: '/help', aliases: [], help: 'show commands and shortcuts' },
  { name: '/model', aliases: [], help: 'switch model' },
];

/** How to disconnect each composer a test made, so none takes the next test's drafts. */
const connected: (() => void)[] = [];

function composer(
  o: { answer?: Answer; ctx?: Partial<ComposerContext>; deps?: Partial<ComposerDeps>; connect?: boolean } = {},
) {
  const calls: [string, Record<string, unknown>][] = [];
  const log: string[] = [];
  const errors: string[] = [];
  const connection = {
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params]);
      log.push(`request ${method}`);
      if (o.answer) return o.answer(method, params);
      if (method === 'command.list') return { commands: COMMANDS };
      return {};
    },
  };
  const c = createComposer({
    connection: connection as never,
    onError: (m) => errors.push(m),
    onDraftChange: (text, images) => log.push(`draft "${text}" ${images.join(',')}`),
    readFile: async (file) => pngNamed(file.name),
    ...o.deps,
  });
  c.setContext({ sessionId: 's1', held: false, queue: [], ...o.ctx });
  let focused = 0;
  const disconnect = o.connect === false ? () => {} : c.connect({ focus: () => (focused += 1) });
  connected.push(disconnect);
  return {
    c,
    calls,
    log,
    errors,
    disconnect,
    focused: () => focused,
    snap: () => c.getSnapshot(),
    sent: (method: string) => calls.filter(([m]) => m === method).map(([, p]) => p),
  };
}

/** A request the test answers later: `settle` resolves or rejects the oldest one waiting. */
function later() {
  const waiting: { resolve: (v: unknown) => void; reject: (e: Error) => void }[] = [];
  const answer: Answer = () => new Promise((resolve, reject) => waiting.push({ resolve, reject }));
  return { answer, waiting };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const file = (name: string, type = 'image/png') => ({ name, type }) as File;

/** A PNG's base64, as far as its first bytes say, that tells which file it stands for. */
function pngNamed(name: string): string {
  return `iVBORw0KGgo:${name}`;
}

beforeEach(() => {
  forgetCommands();
  takeDraft();
  takeDraft('s1');
});

afterEach(() => {
  for (const disconnect of connected.splice(0)) disconnect();
  takeDraft();
  takeDraft('s1');
});

describe('sending a line', () => {
  it('clears the box at once, so a second Enter sends nothing', async () => {
    const p = composer();
    p.c.type('hello');
    const first = p.c.submit();
    expect(p.snap().text).toBe('');
    const second = p.c.submit();
    await Promise.all([first, second]);
    expect(p.sent('turn.submit')).toEqual([{ sessionId: 's1', text: 'hello', queue: true }]);
    expect(p.snap().sends).toBe(1);
  });

  it('asks for every message to wait its turn, and runs a / line as a command', async () => {
    const p = composer();
    p.c.type('what changed?');
    await p.c.submit();
    p.c.type('/resume');
    await p.c.submit();
    expect(p.calls.filter(([m]) => m !== 'command.list')).toEqual([
      ['turn.submit', { sessionId: 's1', text: 'what changed?', queue: true }],
      ['command.invoke', { sessionId: 's1', line: '/resume' }],
    ]);
  });

  it('sends its images with a message, and with a command of your own', async () => {
    const p = composer();
    p.c.fill({ text: 'look', images: ['aGk='] });
    await p.c.submit();
    p.c.fill({ text: '/describe in detail', images: ['aGk='] });
    await p.c.submit();
    expect(p.calls.filter(([m]) => m !== 'command.list')).toEqual([
      ['turn.submit', { sessionId: 's1', text: 'look', images: ['aGk='], queue: true }],
      ['command.invoke', { sessionId: 's1', line: '/describe in detail', images: ['aGk='] }],
    ]);
    expect(p.snap().images).toEqual([]);
  });

  it('keeps its images in the box when the command is one of quail’s own, which takes none', async () => {
    const p = composer();
    p.c.fill({ text: '/model', images: ['aGk='] });
    const sending = p.c.submit();
    expect(p.snap()).toMatchObject({ text: '', images: ['aGk='] });
    await sending;
    expect(p.sent('command.invoke')).toEqual([{ sessionId: 's1', line: '/model' }]);
    expect(p.snap().images).toEqual(['aGk=']);
  });

  it('sends the attached picture with /image, which edits it, and clears the box', async () => {
    const p = composer({ ctx: { sessionId: 'c-image' }, answer: () => ({ ran: true }) });
    p.c.fill({ text: '/image make it night', images: ['aGk='] });
    const sending = p.c.submit();
    // It is a command, not a message on its way to the conversation.
    expect(p.snap()).toMatchObject({ text: '', images: [], sending: false });
    await sending;
    expect(p.sent('command.invoke')).toEqual([
      { sessionId: 'c-image', line: '/image make it night', images: ['aGk='] },
    ]);
    expect(p.snap()).toMatchObject({ text: '', images: [] });
  });

  it('gives /image back with its picture when it is refused', async () => {
    const p = composer({ answer: () => Promise.reject(new Error('Say what to change in the picture.')) });
    p.c.fill({ text: '/image', images: ['aGk='] });
    await p.c.submit();
    expect(p.snap()).toMatchObject({ text: '/image', images: ['aGk='] });
    expect(p.errors).toEqual(['Say what to change in the picture.']);
  });

  it('gives a command of your own back with its images when it is refused', async () => {
    const p = composer({ answer: () => Promise.reject(new Error('Unknown command /descibe.')) });
    p.c.fill({ text: '/descibe', images: ['aGk='] });
    await p.c.submit();
    expect(p.snap()).toMatchObject({ text: '/descibe', images: ['aGk='] });
  });

  it("hands the line to the page's own send when it has one, and sends nothing to a conversation", async () => {
    const taken: [string, string[]][] = [];
    const p = composer({ ctx: { sessionId: undefined, onSend: async (t, i) => void taken.push([t, i]) } });
    p.c.fill({ text: 'hello', images: ['aGk='] });
    await p.c.submit();
    expect(taken).toEqual([['hello', ['aGk=']]]);
    expect(p.sent('turn.submit')).toEqual([]);
  });

  it('gives the text and the images back with the reason when the send is refused', async () => {
    const p = composer({ answer: () => Promise.reject(new Error('The engine is busy.')) });
    p.c.fill({ text: 'look at this', images: ['aGk=', 'aGkh'] });
    await p.c.submit();
    expect(p.snap().text).toBe('look at this');
    expect(p.snap().images).toEqual(['aGk=', 'aGkh']);
    expect(p.errors).toEqual(['The engine is busy.']);
  });

  it('keeps the text when there is neither a conversation nor a send of the page’s own', async () => {
    const p = composer({ ctx: { sessionId: undefined } });
    p.c.type('hello');
    await p.c.submit();
    expect(p.snap().text).toBe('hello');
    expect(p.errors).toEqual(['There is no conversation to send this to. Start one from New.']);
    expect(p.calls.filter(([m]) => m !== 'command.list')).toEqual([]);
  });

  it('puts a failed message back ahead of what was typed since, and its images ahead of any attached since', async () => {
    const engine = later();
    const p = composer({ answer: engine.answer });
    p.c.fill({ text: 'fix the parser', images: ['OLD'] });
    const sending = p.c.submit();
    p.c.type('and the tests');
    p.c.fill({ text: '', images: ['NEW'] }, { append: true });
    p.c.type('and the tests');
    engine.waiting[0].reject(new Error('The engine is busy.'));
    await sending;
    expect(p.snap().text).toBe('fix the parser\n\nand the tests');
    expect(p.snap().images).toEqual(['OLD', 'NEW']);
  });

  describe('messages that all fail', () => {
    /** Three messages sent one after another, each with an image, and a way to refuse each. */
    function three(deps: Partial<ComposerDeps> = {}) {
      const engine = later();
      const p = composer({ answer: engine.answer, deps });
      const sends = ['one', 'two', 'three'].map((text) => {
        p.c.fill({ text, images: [text.toUpperCase()] });
        return p.c.submit();
      });
      const refuse = async (...order: number[]) => {
        for (const i of order) {
          engine.waiting[i].reject(new Error('The connection dropped.'));
          await sends[i];
        }
      };
      return { p, refuse };
    }

    it.each([[[0, 1, 2]], [[2, 1, 0]], [[2, 0, 1]]])(
      'come back in the order they were typed, whatever order they fail in (%j)',
      async (order) => {
        const { p, refuse } = three();
        p.c.type('typed since');
        await refuse(...order);
        expect(p.snap().text).toBe('one\n\ntwo\n\nthree\n\ntyped since');
        expect(p.snap().images).toEqual(['ONE', 'TWO', 'THREE']);
      },
    );

    it('come back in the order they were typed when the owner left the page between two of them', async () => {
      const { p, refuse } = three({ unsent: unsentStore });
      await refuse(1);
      p.disconnect();
      p.c.dispose();
      await refuse(2, 0);
      const back = composer({ deps: { unsent: unsentStore } });
      expect(back.snap().text).toBe('one\n\ntwo\n\nthree');
      expect(back.snap().images).toEqual(['ONE', 'TWO', 'THREE']);
      forgetUnsent();
    });

    it('come back in the order they were typed when the owner was back between two of them', async () => {
      const { p, refuse } = three({ unsent: unsentStore });
      p.disconnect();
      p.c.dispose();
      await refuse(1);
      const back = composer({ deps: { unsent: unsentStore } });
      await refuse(2, 0);
      expect(back.snap().text).toBe('one\n\ntwo\n\nthree');
      expect(back.snap().images).toEqual(['ONE', 'TWO', 'THREE']);
      forgetUnsent();
    });

    it('come back in the order they were typed when their images were too large to keep', async () => {
      const { p, refuse } = three({ unsent: unsentStore });
      p.disconnect();
      p.c.dispose();
      await refuse(1);
      // Another conversation's draft takes all the room there is for images.
      unsentStore.keep('s2', {
        text: '',
        attached: [{ id: 'b', name: 'b', mime: 'image/png', data: 'A'.repeat(MAX_UNSENT_CHARS) }],
      });
      expect(unsentStore.get('s1')).toMatchObject({ text: 'two', attached: [], dropped: 1 });
      await refuse(2, 0);
      expect(unsentStore.get('s1')?.text).toBe('one\n\ntwo\n\nthree');
      forgetUnsent();
    });

    it('come back in the order they were typed when an edit was open for the first and over for the second', async () => {
      const { p, refuse } = three();
      let aside: Unsent = { text: '', attached: [] };
      p.c.divert(
        async () => {},
        (late) => {
          aside = mergeLate(aside, late);
        },
      );
      p.c.fill({ text: 'an earlier message', images: [] }, { replace: true });
      await refuse(0);
      p.c.divert(undefined);
      const { text, attached, returned } = aside;
      p.c.fill({ text, images: attached.map((a) => a.data), returned }, { replace: true });
      await refuse(2, 1);
      expect(p.snap().text).toBe('one\n\ntwo\n\nthree');
      expect(p.snap().images).toEqual(['ONE', 'TWO', 'THREE']);
    });

    it.each([
      ['the first message’s, with the third back', [0, 2], 'ONE', ['TWO', 'THREE', 'MINE']],
      ['the third message’s, with the first back', [0, 2], 'THREE', ['ONE', 'TWO', 'MINE']],
      ['one of the owner’s own', [0, 2], 'MINE', ['ONE', 'TWO', 'THREE']],
      ['the only one that was back', [0], 'ONE', ['TWO', 'MINE']],
    ])('bring their pictures to the right place after a picture was removed: %s', async (_, back, removed, left) => {
      const { p, refuse } = three();
      p.c.fill({ text: 'typed since', images: ['MINE'] });
      await refuse(...back);
      const picture = p.snap().attached.find((a) => a.data === removed);
      p.c.detach(picture?.id ?? '');
      await refuse(1);
      expect(p.snap().images).toEqual(left);
    });

    it('keeps what the owner did to the first when the second fails', async () => {
      const { p, refuse } = three();
      await refuse(0);
      p.c.type('one, changed');
      await refuse(1);
      expect(p.snap().text).toBe('one, changed\n\ntwo');
      p.c.type('');
      await refuse(2);
      expect(p.snap().text).toBe('three');
      expect(p.snap().images).toEqual(['ONE', 'TWO', 'THREE']);
    });

    /** Each step is the whole box, as the page tells it after each change the owner makes. */
    it.each([
      ['the first got more words', [0, 2], ['one!\n\nthree'], 'one!\n\ntwo\n\nthree'],
      ['the first got other words', [0], ['', 'u', 'uno'], 'two\n\nuno'],
      ['the first was written over', [0], ['uno'], 'uno\n\ntwo'],
      ['the last got more words', [0, 2], ['one\n\nthree?'], 'one\n\ntwo\n\nthree?'],
      ['the first got a second line', [0], ['one\n', 'one\nm', 'one\nmore'], 'one\nmore\n\ntwo'],
      ['something new was begun under it', [0], ['one\n', 'one\n\n', 'one\n\nn', 'one\n\nnew'], 'one\n\ntwo\n\nnew'],
      ['something new was pasted under it', [0], ['one\n\nnew'], 'one\n\ntwo\n\nnew'],
      ['the words around the gap were joined', [0, 2], ['one\nthree', 'onethree'], 'onethree\n\ntwo'],
      ['the first was deleted', [0, 2], ['three'], 'two\n\nthree'],
      ['the last was deleted', [0, 2], ['one'], 'one\n\ntwo'],
    ])('come back in their order after the owner changed the box: %s', async (_, back, steps, after) => {
      const { p, refuse } = three();
      await refuse(...back);
      for (const text of steps) p.c.type(text);
      await refuse(1);
      expect(p.snap().text).toBe(after);
    });

    it('keep their order on a page the owner came back to, and around an edit, after the owner changed one', async () => {
      const { p, refuse } = three({ unsent: unsentStore });
      await refuse(0);
      p.c.type('one, changed');
      p.disconnect();
      p.c.dispose();
      await refuse(2, 1);
      const back = composer({ deps: { unsent: unsentStore } });
      expect(back.snap().text).toBe('one, changed\n\ntwo\n\nthree');
      forgetUnsent();
    });

    it('know nothing of what was in the box before it was sent', async () => {
      const { p, refuse } = three();
      await refuse(0);
      void p.c.submit();
      p.c.fill({ text: 'typed since', images: ['MINE'] });
      await refuse(1);
      expect(p.snap()).toMatchObject({ text: 'two\n\ntyped since', images: ['TWO', 'MINE'] });
    });
  });

  describe('a command and a message that both came back', () => {
    afterEach(() => forgetUnsent());
    const LEFT = 'A command goes on its own, so the rest is still here. Press Enter to send it.';
    /** Sends each line, all of which fail, and hands over a composer with them in the box and an engine that answers. */
    async function bothBack(lines: string[], images: Record<string, string[]> = {}) {
      let up = false;
      const p = composer({
        answer: () => {
          if (!up) throw new Error('The connection dropped.');
          return { ran: true };
        },
      });
      const sends = lines.map((text) => {
        p.c.fill({ text, images: images[text] ?? [] }, { replace: true });
        return p.c.submit();
      });
      await Promise.all(sends);
      up = true;
      p.calls.length = 0;
      return p;
    }
    /** What went to the engine, in order: a command's line, or a message's words with its images. */
    const went = (p: { calls: [string, Record<string, unknown>][] }) =>
      p.calls
        .filter(([method]) => method !== 'command.list')
        .map(([method, { line, text, images }]) => [method, line ?? text, ...((images as string[]) ?? [])]);

    it('go one at a time: the command on its own, then the message with its images', async () => {
      const p = await bothBack(['/plan on', 'delete the old logs'], { 'delete the old logs': ['LOGS'] });
      expect(p.snap().text).toBe('/plan on\n\ndelete the old logs');
      await p.c.submit();
      expect(went(p)).toEqual([['command.invoke', '/plan on']]);
      expect(p.snap()).toMatchObject({ text: 'delete the old logs', images: ['LOGS'], note: LEFT });
      await p.c.submit();
      expect(went(p).slice(1)).toEqual([['turn.submit', 'delete the old logs', 'LOGS']]);
      expect(p.snap()).toMatchObject({ text: '', images: [], note: undefined });
    });

    it('go one at a time when the message was first, with what was typed since behind them', async () => {
      const p = await bothBack(['one', 'two', '/review the diff', 'three'], {
        two: ['TWO'],
        '/review the diff': ['R'],
      });
      p.c.type(`${p.snap().text}\n\ntyped since`);
      await p.c.submit();
      await p.c.submit();
      await p.c.submit();
      expect(went(p)).toEqual([
        ['turn.submit', 'one\n\ntwo', 'TWO'],
        ['command.invoke', '/review the diff', 'R'],
        ['turn.submit', 'three\n\ntyped since'],
      ]);
    });

    it('keep their order when the first fails again', async () => {
      const p = await bothBack(['/plan on', 'delete the old logs']);
      const engine = later();
      const again = composer({ answer: engine.answer });
      again.c.fill({ text: p.snap().text, images: [], returned: p.snap().returned }, { replace: true });
      const sending = again.c.submit();
      engine.waiting[0].reject(new Error('The connection dropped.'));
      await sending;
      expect(again.snap().text).toBe('/plan on\n\ndelete the old logs');
      void again.c.submit();
      expect(went(again).at(-1)).toEqual(['command.invoke', '/plan on']);
    });

    it('are the owner’s to change: a command made part of a message goes with it', async () => {
      const p = await bothBack(['/plan on', 'delete the old logs']);
      p.c.type('plan on\n\ndelete the old logs');
      await p.c.submit();
      expect(went(p)).toEqual([['turn.submit', 'plan on\n\ndelete the old logs']]);
      expect(p.snap()).toMatchObject({ text: '', note: undefined });
    });

    it('do not take what the owner was writing meanwhile: a command under a message that failed, or over it', async () => {
      const engine = later();
      const p = composer({ answer: engine.answer });
      p.c.type('delete the old logs');
      const sending = p.c.submit();
      p.c.type('/plan on');
      engine.waiting[0].reject(new Error('The connection dropped.'));
      await sending;
      void p.c.submit();
      expect(p.snap().text).toBe('/plan on');
      expect(went(p).at(-1)).toEqual(['turn.submit', 'delete the old logs']);
    });

    it('go one at a time from New as well, once their conversation is gone', async () => {
      const said: string[] = [];
      unsentStore.live('elsewhere', { add: () => {}, error: () => {} })();
      const gone = createComposer({
        connection: {
          request: async () => {
            throw new Error('No open conversation has that session id.');
          },
        } as never,
        onError: () => {},
        unsent: unsentStore,
      });
      gone.setContext({ sessionId: 'gone', held: false, queue: [] });
      moveHome('gone', leftIn({ queue: ['/review the diff', 'look at the tests'] }));
      const sends = ['/plan on', 'delete the old logs'].map((line) => {
        gone.type(line);
        return gone.submit();
      });
      gone.dispose();
      await Promise.all(sends);
      const opened: string[] = [];
      /** New's box: its send opens a conversation in its place, whose box then says what went wrong elsewhere. */
      const home = () => {
        const page = composer({
          ctx: {
            sessionId: undefined,
            onSend: async (text) => {
              opened.push(text);
              await tick();
              page.disconnect();
              page.c.dispose();
              unsentStore.live('opened', { add: () => {}, error: (m) => said.push(m) });
            },
          },
          deps: { unsent: unsentStore },
        });
        return page;
      };
      const lines = ['/review the diff', 'look at the tests', '/plan on', 'delete the old logs'];
      expect(unsentStore.get()?.text).toBe(lines.join('\n\n'));
      for (const _ of lines) await home().c.submit();
      expect(opened).toEqual(lines);
      const kept = 'A command goes on its own, so the rest is still in the message box on New.';
      expect(said).toEqual([kept, kept, kept]);
    });

    it('keep their images when New’s box held only an image', async () => {
      const failed = (text: string, image: string, place: number) => ({ text, attached: [image], place });
      const box = [failed('/review the diff', 'R', 1), failed('look at the logs', 'L', 2)].reduce(mergeLate<string>, {
        text: '',
        attached: [],
      });
      const home = mergeLate({ text: '', attached: ['MINE'] }, { ...box, after: true, own: true });
      const { send, left } = nextSend(home);
      expect(send).toMatchObject({ text: '/review the diff', attached: ['MINE', 'R'] });
      expect(left).toMatchObject({ text: 'look at the logs', attached: ['L'] });
    });

    it('stay apart when one was taken back out of the queue', async () => {
      const p = composer({
        answer: (method) => (method === 'queue.recall' ? { text: '/review the diff', images: ['R'] } : { ran: true }),
        ctx: { queue: ['/review the diff'] },
      });
      p.c.fill({ text: 'delete the old logs', images: ['LOGS'] });
      await p.c.takeQueued(0);
      p.calls.length = 0;
      await p.c.submit();
      await p.c.submit();
      expect(went(p)).toEqual([
        ['turn.submit', 'delete the old logs', 'LOGS'],
        ['command.invoke', '/review the diff', 'R'],
      ]);
    });
  });

  it('starts a divert (Edit’s send) before it says the box is empty, which Edit relies on', async () => {
    const p = composer();
    p.c.divert(async (text) => void p.log.push(`divert ${text}`));
    p.c.type('Fix the lexer');
    p.log.length = 0;
    await p.c.submit();
    expect(p.log).toEqual(['divert Fix the lexer', 'draft "" ']);
    p.c.divert(undefined);
    p.c.type('plain');
    await p.c.submit();
    expect(p.sent('turn.submit')).toEqual([{ sessionId: 's1', text: 'plain', queue: true }]);
  });

  it('tells the page each change of the box once', () => {
    const p = composer();
    p.c.type('a');
    p.c.type('a');
    p.c.closeMenu();
    p.c.type('ab');
    expect(p.log).toEqual(['draft "a" ', 'draft "ab" ']);
  });
});

describe('a command run from the action search', () => {
  /** A composer with a message half written: words and a picture. */
  const writing = (o: Parameters<typeof composer>[0] = {}) => {
    const p = composer(o);
    p.c.fill({ text: 'half a thought', images: ['A'] });
    p.log.length = 0;
    return p;
  };
  const untouched = (p: ReturnType<typeof composer>) => {
    expect(p.snap()).toMatchObject({ text: 'half a thought', images: ['A'], sends: 0 });
    expect(p.snap().note).toBeUndefined();
    expect(p.log.filter((l) => l.startsWith('draft'))).toEqual([]);
  };

  it('goes the way a typed one does, and leaves the box as it is', async () => {
    const taken: string[] = [];
    const p = writing({ deps: { onSending: () => () => void taken.push('taken') } });
    await p.c.run('/model');
    expect(p.sent('command.invoke')).toEqual([{ sessionId: 's1', line: '/model' }]);
    expect(taken).toEqual(['taken']);
    untouched(p);
    await p.c.submit();
    expect(p.sent('turn.submit')).toEqual([{ sessionId: 's1', text: 'half a thought', images: ['A'], queue: true }]);
  });

  it('goes to the conversation while a message there is edited, not into the edit', async () => {
    const p = writing();
    const edits: string[] = [];
    p.c.divert(async (text) => void edits.push(text));
    await p.c.run('/compact');
    expect(edits).toEqual([]);
    expect(p.sent('command.invoke')).toEqual([{ sessionId: 's1', line: '/compact' }]);
  });

  it('leaves the slash menu open under it alone', async () => {
    const p = composer();
    p.c.focused(1);
    p.c.type('/');
    await tick();
    await p.c.run('/compact');
    expect(p.snap()).toMatchObject({ text: '/', menu: 'commands' });
  });

  it('says why when it is refused, and is not put in the box', async () => {
    const refuse: Answer = (method) => {
      if (method === 'command.invoke') throw new Error('Wait for quail to finish.');
      return {};
    };
    const p = writing({ answer: refuse });
    await p.c.run('/compact');
    expect(p.errors).toEqual(['Wait for quail to finish.']);
    untouched(p);
  });

  it('is not sent to a conversation the page does not follow, and says so with no word of the box', async () => {
    const p = writing({ deps: { refusal: (what) => `Not open for a ${what}.` } });
    await p.c.run('/compact');
    expect(p.calls).toEqual([]);
    expect(p.errors).toEqual(['Not open for a command.']);
    untouched(p);
  });

  it('is said where the owner is once they have left, as a command that did not run and is in no box', async () => {
    const { answer, waiting } = later();
    const p = writing({ answer, deps: { unsent: unsentStore } });
    const sending = p.c.run('/compact');
    const said: string[] = [];
    p.disconnect();
    p.c.dispose();
    const stop = unsentStore.live('s2', { add: () => {}, error: (m) => said.push(m) });
    waiting[0].reject(new Error('Wait for quail to finish.'));
    await sending;
    expect(said).toEqual(['A command in another conversation did not run. Wait for quail to finish.']);
    expect(unsentStore.get('s1')?.text).toBe('half a thought');
    stop();
    forgetUnsent();
  });

  it('is not said to be in New’s box when its conversation has gone', async () => {
    const { answer, waiting } = later();
    const p = composer({ answer, ctx: { sessionId: 'went' }, deps: { unsent: unsentStore } });
    const sending = p.c.run('/compact');
    const said: string[] = [];
    p.disconnect();
    p.c.dispose();
    moveHome('went', leftIn({ queue: [] }));
    const stop = unsentStore.live(undefined, { add: () => {}, error: (m) => said.push(m) });
    waiting[0].reject(new Error('It was deleted.'));
    await sending;
    expect(said).toEqual(['A command in another conversation did not run. It was deleted.']);
    expect(unsentStore.get()?.text ?? '').toBe('');
    stop();
    forgetUnsent();
  });

  it('turns reading aloud on or off here, with /say', async () => {
    const p = writing({ deps: { say: (arg) => `Said with "${arg}".` } });
    await p.c.run('/say');
    expect(p.calls).toEqual([]);
    expect(p.snap()).toMatchObject({ text: 'half a thought', images: ['A'], note: 'Said with "".' });
  });

  describe('on home', () => {
    it('opens a conversation with it, and leaves what was being written on New, which it says', async () => {
      const opened: [string, string[]][] = [];
      const said: string[] = [];
      const p = writing({
        ctx: {
          sessionId: undefined,
          onSend: async (text, images) => {
            opened.push([text, images]);
            p.disconnect();
            p.c.dispose();
            unsentStore.live('opened', { add: () => {}, error: (m) => said.push(m) });
          },
        },
        deps: { unsent: unsentStore },
      });
      await p.c.run('/model');
      expect(opened).toEqual([['/model', []]]);
      expect(said).toEqual(['What you were writing is still in the message box on New.']);
      expect(unsentStore.get()).toMatchObject({ text: 'half a thought' });
      forgetUnsent();
    });

    it('says why no conversation opened, with the box as it was', async () => {
      const onSend = async () => {
        throw new Error('Quail is still loading.');
      };
      const p = writing({ ctx: { sessionId: undefined, onSend } });
      await p.c.run('/model');
      expect(p.errors).toEqual(['Quail is still loading.']);
      untouched(p);
    });

    it('does not open a second one while the first still opens, and says so', async () => {
      const opened: string[] = [];
      const p = composer({
        ctx: { sessionId: undefined, held: true, onSend: async (text) => void opened.push(text) },
      });
      await p.c.run('/model');
      expect(opened).toEqual([]);
      expect(p.errors).toEqual(['The command did not run, because a conversation is opening. Try again there.']);
    });
  });
});

describe('a picture added while a message is edited', () => {
  /** Conversation s1 with a draft set aside, as Edit leaves it: the box holds the message. */
  function editing() {
    const p = composer({ deps: { unsent: unsentStore } });
    p.c.fill({ text: 'a draft', images: ['MINE'] });
    const late: string[] = [];
    p.c.divert(
      async () => {},
      (l) => late.push(l.text),
    );
    p.c.fill({ text: 'an earlier message', images: [] }, { replace: true });
    const leave = () => {
      p.disconnect();
      p.c.dispose();
    };
    return { p, leave };
  }
  afterEach(() => forgetUnsent());

  it('is with the draft when the owner comes back after leaving the page', async () => {
    const { p, leave } = editing();
    await p.c.attach([file('new.png')]);
    leave();
    expect(composer({ deps: { unsent: unsentStore } }).snap()).toMatchObject({
      text: 'a draft',
      images: ['MINE', pngNamed('new.png')],
    });
  });

  it('is not when it was removed again, and a queued message taken back meanwhile keeps its place', async () => {
    const { p, leave } = editing();
    await p.c.attach([file('gone.png'), file('new.png')]);
    p.c.detach(p.snap().attached[0].id);
    unsentStore.arrive('s1', { text: 'back from the queue', attached: [] });
    leave();
    expect(composer({ deps: { unsent: unsentStore } }).snap()).toMatchObject({
      text: 'back from the queue\n\na draft',
      images: ['MINE', pngNamed('new.png')],
    });
  });

  it('is there once when the edit ended before the owner left', async () => {
    const { p, leave } = editing();
    await p.c.attach([file('new.png')]);
    const added = p.snap().images;
    p.c.divert(undefined);
    p.c.fill({ text: 'a draft', images: ['MINE', ...added] }, { replace: true });
    leave();
    expect(unsentStore.get('s1')?.attached.map((a) => a.data)).toEqual(['MINE', pngNamed('new.png')]);
  });
});

describe("a message's images on their way to the transcript", () => {
  const user = (id: string, text: string, turnId: string) => ({ id, kind: 'user', text, turnId });
  const order = () => {
    const log: string[] = [];
    const sent = {
      remember: (_: string, text: string) => {
        log.push(`remember ${text}`);
        return { answered: () => log.push('answered'), failed: () => log.push('failed') };
      },
      recalled: (_: string, text: string) => void log.push(`recalled ${text}`),
    };
    return { log, sent };
  };

  it('are remembered before the request and bound on the reply', async () => {
    const { log, sent } = order();
    const p = composer({
      deps: { sent },
      answer: () => {
        log.push('request');
        return { turnId: 't7' };
      },
    });
    p.c.fill({ text: 'look', images: ['AAA'] });
    await p.c.submit();
    expect(log).toEqual(['remember look', 'request', 'answered']);
  });

  it('are let go when the send fails, and when a queued message comes back', async () => {
    const { log, sent } = order();
    const p = composer({ deps: { sent }, answer: () => Promise.reject(new Error('busy')) });
    p.c.fill({ text: 'look', images: ['AAA'] });
    await p.c.submit();
    expect(log).toEqual(['remember look', 'failed']);
    const q = composer({ deps: { sent }, answer: () => ({ text: 'queued one', images: ['BBB'] }) });
    await q.c.recall();
    expect(log.at(-1)).toBe('recalled queued one');
  });

  it('are bound to the turn the reply names, so they show under that message', async () => {
    const p = composer({ ctx: { sessionId: 'c-bind' }, answer: () => ({ turnId: 't7' }) });
    p.c.fill({ text: 'what is this?', images: ['AAA'] });
    await p.c.submit();
    expect(sentImages('c-bind', [user('t7:1', 'what is this?', 't7')]).get('t7:1')).toEqual(['AAA']);
  });

  it('are let go when the send fails, so a later queued message with the same words does not lend them', async () => {
    const p = composer({ ctx: { sessionId: 'c-fail' }, answer: () => Promise.reject(new Error('busy')) });
    p.c.fill({ text: 'look', images: ['OLD'] });
    await p.c.submit();
    expect(sentImages('c-fail', [user('a:1', 'look', 'a')]).size).toBe(0);
    rememberSent('c-fail', 'look', ['QUEUED']).answered({ queued: true });
    expect(sentImages('c-fail', [user('a:1', 'look', 'a')]).get('a:1')).toBeUndefined();
  });

  it('are bound to the turn a command of your own started, though the message shows other words', async () => {
    const p = composer({ ctx: { sessionId: 'c-own' }, answer: () => ({ ran: true, turn: true, turnId: 't3' }) });
    p.c.fill({ text: '/describe', images: ['AAA'] });
    await p.c.submit();
    expect(sentImages('c-own', [user('t3:1', 'Describe what you see.', 't3')]).get('t3:1')).toEqual(['AAA']);
  });

  it("are not remembered for one of quail's own commands, or when the page's own send takes the line", async () => {
    const p = composer({ ctx: { sessionId: 'c-cmd' }, answer: () => ({ turnId: 't1' }) });
    p.c.fill({ text: '/model', images: ['AAA'] });
    await p.c.submit();
    expect(sentImages('c-cmd', [user('t1:1', '/model', 't1')]).size).toBe(0);
    p.c.fill({ text: '/image at night', images: ['AAA'] }, { replace: true });
    await p.c.submit();
    expect(p.sent('command.invoke')).toHaveLength(2);
    expect(sentImages('c-cmd', [user('t1:1', '/image at night', 't1')]).size).toBe(0);
    const home = composer({ ctx: { sessionId: 'c-home', onSend: async () => {} } });
    home.c.fill({ text: 'hi', images: ['AAA'] });
    await home.c.submit();
    expect(sentImages('c-home', [user('t1:1', 'hi', 't1')]).size).toBe(0);
  });
});

describe('while home holds the box', () => {
  it('changes nothing and sends nothing', async () => {
    const p = composer({ ctx: { held: true, queue: ['first'] }, answer: () => ({ text: 'first' }) });
    p.c.type('more');
    p.c.fill({ text: 'filled', images: ['A'] });
    await p.c.attach([file('a.png')]);
    await p.c.submit();
    await p.c.recall();
    await p.c.takeQueued(0);
    p.c.pick({ value: '/help ', label: '/help' });
    expect(p.snap().text).toBe('');
    expect(p.snap().attached).toEqual([]);
    expect(p.calls).toEqual([]);
  });

  it('leaves a waiting draft for when the hold ends', () => {
    const p = composer({ ctx: { held: true } });
    suggest('what did we work on last week?');
    expect(p.snap().text).toBe('');
    p.c.setContext({ held: false, queue: [] });
    p.disconnect();
    connected.push(p.c.connect({ focus: () => {} }));
    expect(p.snap().text).toBe('what did we work on last week?');
  });
});

describe('a draft waiting for the composer', () => {
  it('marked to send is sent once, one microtask after the composer connects, with its images', async () => {
    setDraft('fix the test', 's1', { send: true, images: ['aGk='] });
    const p = composer({ connect: false });
    const disconnect = p.c.connect({ focus: () => {} });
    connected.push(disconnect);
    expect(p.sent('turn.submit')).toEqual([]);
    await Promise.resolve();
    expect(p.sent('turn.submit')).toEqual([{ sessionId: 's1', text: 'fix the test', images: ['aGk='], queue: true }]);
    // Connected again (a new draw, React's StrictMode), it finds nothing to send.
    disconnect();
    connected.push(p.c.connect({ focus: () => {} }));
    await tick();
    expect(p.sent('turn.submit')).toHaveLength(1);
  });

  it("leaves its images in the box when home's first line is one of quail's own commands", async () => {
    setDraft('/model', 's1', { send: true, images: ['aGk='] });
    const p = composer();
    await tick();
    expect(p.sent('command.invoke')).toEqual([{ sessionId: 's1', line: '/model' }]);
    expect(p.snap()).toMatchObject({ text: '', images: ['aGk='] });
  });

  it('sends its picture with /image as the first line', async () => {
    setDraft('/image make it night', 's1', { send: true, images: ['aGk='] });
    const p = composer();
    await tick();
    expect(p.sent('command.invoke')).toEqual([{ sessionId: 's1', line: '/image make it night', images: ['aGk='] }]);
    expect(p.snap()).toMatchObject({ text: '', images: [] });
  });

  it("is left for its own conversation's composer, and a suggestion fills whichever box takes it", async () => {
    setDraft('fix the test', 's1', { send: true });
    const other = composer({ ctx: { sessionId: 's2' } });
    await tick();
    expect(other.calls).toEqual([]);
    expect(takeDraft('s1')?.text).toBe('fix the test');
    suggest('find the failing test here and fix it');
    expect(other.snap().text).toBe('find the failing test here and fix it');
    expect(other.focused()).toBe(1);
  });

  it('as a suggestion is marked for the view to select its …, afresh each time it is picked', () => {
    const p = composer();
    const text = 'explain how … works in this repo';
    suggest(text);
    const first = p.snap().suggestion;
    expect(first).toEqual({ text });
    suggest(text);
    expect(p.snap().text).toBe(text);
    expect(p.snap().suggestion).not.toBe(first);
  });

  it('that is not a suggestion, such as a message put back to edit, is not marked', () => {
    const p = composer();
    setDraft('wait… try the other branch');
    expect(p.snap().text).toBe('wait… try the other branch');
    expect(p.snap().suggestion).toBeUndefined();
  });
});

describe('the menu', () => {
  it('opens the commands on / while the box has the focus, and asks for them once while the box starts with /', async () => {
    const p = composer();
    p.c.focused(0);
    p.c.type('/');
    await tick();
    expect(p.snap().menu).toBe('commands');
    p.c.type('/m');
    await tick();
    expect(p.snap().rows.map((r) => r.label)).toEqual(['/model']);
    expect(p.sent('command.list')).toHaveLength(1);
  });

  it('asks for the commands again after the list failed', async () => {
    let fail = true;
    const p = composer({
      answer: (m) => (m === 'command.list' && fail ? Promise.reject(new Error('down')) : { commands: COMMANDS }),
    });
    p.c.focused(0);
    p.c.type('/');
    await tick();
    expect(p.snap().menu).toBe('none');
    fail = false;
    p.c.type('/h');
    await tick();
    expect(p.snap().rows.map((r) => r.label)).toEqual(['/help']);
  });

  it('lists your skills after the built-ins, asking for this conversation’s', async () => {
    const own = [
      { name: '/better-ui', help: 'Polishes surfaces and icons.', source: 'skill', needsWords: false },
      { name: '/fix', help: 'Fixes an issue.', source: 'command', needsWords: true },
      { name: '/old', help: 'From an engine that does not say.', source: 'command' },
    ];
    const p = composer({ answer: (m) => (m === 'command.list' ? { commands: COMMANDS, own } : {}) });
    p.c.focused(0);
    p.c.type('/');
    await tick();
    expect(p.snap().sections.map((s) => s.heading)).toEqual(['Model', 'Skills', 'Your commands', 'Help']);
    p.c.type('/b');
    await tick();
    p.c.type('/be');
    await tick();
    expect(p.snap().rows).toEqual([
      { value: '/better-ui ', label: '/better-ui', hint: 'Polishes surfaces and icons.' },
    ]);
    // Typed in full, only one that needs no words is ready to send.
    const isReady = async (typed: string) => {
      p.c.type(typed);
      await tick();
      return p.snap().rows[0].complete === true;
    };
    expect([await isReady('/better-ui'), await isReady('/fix'), await isReady('/old')]).toEqual([true, false, false]);
    expect(p.sent('command.list')).toEqual([{ sessionId: 's1' }]);
  });

  it.each([' ', '\n', '\t'])(
    'closes for good once the command is followed by %j, so Enter sends every line',
    async (space) => {
      const p = composer();
      p.c.focused(0);
      p.c.type('/help');
      await tick();
      expect(p.snap().menu).toBe('commands');
      p.c.type(`/help${space}line2`);
      await tick();
      expect(p.snap().menu).toBe('none');
      await p.c.submit();
      expect(p.sent('command.invoke')).toEqual([{ sessionId: 's1', line: `/help${space}line2` }]);
    },
  );

  it('asks again each time the menu opens, so a skill added since shows', async () => {
    const p = composer();
    p.c.focused(0);
    p.c.type('/');
    await tick();
    p.c.type('/h');
    await tick();
    p.c.type('');
    await tick();
    p.c.type('/');
    await tick();
    expect(p.sent('command.list')).toHaveLength(2);
    p.c.type('/help');
    await p.c.submit();
    p.c.type('/');
    await tick();
    expect(p.sent('command.list')).toHaveLength(3);
  });

  it('asks again when the conversation changes while the menu is open', async () => {
    const p = composer();
    p.c.focused(0);
    p.c.type('/');
    await tick();
    p.c.setContext({ sessionId: 's2', held: false, queue: [] });
    p.c.type('/h');
    await tick();
    expect(p.sent('command.list')).toEqual([{ sessionId: 's1' }, { sessionId: 's2' }]);
  });

  it('asks on home without a conversation, for your own skills alone', async () => {
    const p = composer({ ctx: { sessionId: undefined } });
    p.c.focused(0);
    p.c.type('/');
    await tick();
    expect(p.snap().menu).toBe('commands');
    expect(p.sent('command.list')).toEqual([{}]);
  });

  it('falls back to the list without a conversation when the engine refuses the conversation', async () => {
    const p = composer({
      answer: (m, params) =>
        m === 'command.list' && params.sessionId ? Promise.reject(new Error('not found')) : { commands: COMMANDS },
    });
    p.c.focused(0);
    p.c.type('/');
    await tick();
    await tick();
    expect(p.sent('command.list')).toEqual([{ sessionId: 's1' }, {}]);
    expect(p.snap().rows.map((r) => r.label)).toEqual(['/model', '/help']);
  });

  it('asks for the conversation’s list again when the connection dropped, rather than leave its own skills out', async () => {
    let drops = 2;
    const own = [{ name: '/ship', help: 'Ships it.', source: 'skill' }];
    const p = composer({
      answer: (_m, params) => {
        if (drops-- > 0) return Promise.reject(new RequestError('offline', 'The connection dropped.'));
        return { commands: COMMANDS, ...(params.sessionId ? { own } : {}) };
      },
    });
    p.c.focused(0);
    p.c.type('/');
    await tick();
    expect(p.sent('command.list')).toEqual([{ sessionId: 's1' }, { sessionId: 's1' }, { sessionId: 's1' }]);
    expect(p.snap().rows.map((r) => r.label)).toContain('/ship');
  });

  it('reads a reply whose list of your own is not a list as built-ins alone', async () => {
    const p = composer({ answer: (m) => (m === 'command.list' ? { commands: COMMANDS, own: 'garbled' } : {}) });
    p.c.focused(0);
    p.c.type('/');
    await tick();
    expect(p.snap().rows.map((r) => r.label)).toEqual(['/model', '/help']);
  });

  it('drops an entry of your own that a built-in name or alias takes, or that is malformed', async () => {
    const commands = [
      { name: '/help', aliases: ['/?'], help: 'show commands and shortcuts' },
      { name: '/model', aliases: [], help: 'switch model' },
    ];
    const own = [
      { name: '/model', help: 'A skill named like a built-in.', source: 'skill' },
      { name: '/?', help: 'A command named like an alias.', source: 'command' },
      null,
      { name: 'demo', help: 'No slash.', source: 'skill' },
      { name: '/odd', help: 'Unknown source.', source: 'plugin' },
      { name: '/demo', source: 'skill' },
    ];
    const p = composer({ answer: (m) => (m === 'command.list' ? { commands, own } : {}) });
    p.c.focused(0);
    p.c.type('/');
    await tick();
    expect(p.snap().rows.map((r) => r.label)).toEqual(['/model', '/demo', '/help']);
    expect(p.snap().rows.find((r) => r.label === '/demo')?.hint).toBe('');
  });

  it('moves the highlight round the ends, and closes', async () => {
    const p = composer();
    p.c.focused(0);
    p.c.type('/');
    await tick();
    const n = p.snap().rows.length;
    p.c.moveSelection(-1);
    expect(p.snap().selected).toBe(n - 1);
    p.c.moveSelection(1);
    expect(p.snap().selected).toBe(0);
    p.c.closeMenu();
    expect(p.snap().menu).toBe('none');
  });

  it('drops the paths for what was typed before, when they come back after those for what was typed since', async () => {
    const engine = later();
    const p = composer({ answer: engine.answer });
    p.c.focused(0);
    p.c.type('look at @s');
    p.c.type('look at @sr');
    engine.waiting[1].resolve({ paths: ['src/'] });
    await tick();
    engine.waiting[0].resolve({ paths: ['scripts/', 'src/'] });
    await tick();
    expect(p.snap().rows.map((r) => r.label)).toEqual(['src/']);
  });

  it('shows a path in the menu on one line, in the order it is written, and puts the path itself in the message', async () => {
    const p = composer({ answer: () => ({ paths: ['a\u202Egpj\n.exe'] }) });
    p.c.focused(0);
    p.c.type('look at @a');
    await tick();
    const [row] = p.snap().rows;
    expect(row.label).toBe('a\\u202egpj\\n.exe');
    expect(JSON.stringify(row)).toContain('a\u202Egpj');
  });

  it('does not open when the paths come back after the box lost the focus', async () => {
    const engine = later();
    const p = composer({ answer: engine.answer });
    p.c.focused(0);
    p.c.type('look at @s');
    p.c.blurred();
    engine.waiting[0].resolve({ paths: ['src/'] });
    await tick();
    expect(p.snap().menu).toBe('none');
  });

  it('closes on blur, stays when the focus went to one of its rows, and comes back with the focus', async () => {
    const p = composer({ answer: () => ({ paths: ['src/'] }) });
    p.c.focused(0);
    p.c.type('look at @s');
    await tick();
    expect(p.snap().menu).toBe('files');
    p.c.blurred(true);
    expect(p.snap().menu).toBe('files');
    p.c.blurred();
    expect(p.snap().menu).toBe('none');
    p.c.focused('look at @s'.length);
    await tick();
    expect(p.snap().menu).toBe('files');
  });

  it('completes a path in the middle of a message, keeping the words after the caret', async () => {
    const p = composer({ answer: () => ({ paths: ['README.md'] }) });
    p.c.focused(0);
    p.c.type('compare @REA with the changelog and fix both', 'compare @REA'.length);
    await tick();
    const [row] = p.snap().rows;
    p.c.pick(row);
    expect(p.snap().text).toBe('compare @README.md with the changelog and fix both');
    expect(row.caret).toBe('compare @README.md '.length);
    expect(p.snap().menu).toBe('none');
  });

  it('completes at the end of a message', async () => {
    const p = composer({ answer: () => ({ paths: ['README.md'] }) });
    p.c.focused(0);
    p.c.type('compare @REA');
    await tick();
    p.c.pick(p.snap().rows[0]);
    expect(p.snap().text).toBe('compare @README.md ');
  });

  it('offers no paths on home, where there is no folder', async () => {
    const p = composer({ ctx: { sessionId: undefined } });
    p.c.focused(0);
    p.c.type('look at @s');
    await tick();
    expect(p.sent('files.complete')).toEqual([]);
    expect(p.snap().menu).toBe('none');
  });
});

/** An engine whose queue is `engine`: a recall takes the message named while it is there, as quail's does. */
const queueEngine =
  (engine: string[]): Answer =>
  (method, params) => {
    if (method !== 'queue.recall') return {};
    const at = params.text === undefined ? engine.length - 1 : engine.indexOf(params.text as string);
    if (at < 0) return { text: null };
    const [text] = engine.splice(at, 1);
    return { text };
  };

describe('a queued message', () => {
  it('drops on its ✕, telling the engine which one by its place and its words, and leaves the box as it was', async () => {
    const p = composer({ ctx: { queue: ['first', 'second'] }, answer: queueEngine(['first', 'second']) });
    p.c.type('still writing');
    await p.c.takeQueued(1, { drop: true });
    expect(p.sent('queue.recall')).toEqual([{ sessionId: 's1', index: 1, text: 'second' }]);
    expect(p.snap().text).toBe('still writing');
    // The ✕ pressed is gone from the page with its message, so the keyboard goes on in the box.
    expect(p.focused()).toBe(1);
  });

  it('goes back in the box on a press, to edit and send again', async () => {
    const p = composer({ ctx: { queue: ['first', 'second'] }, answer: queueEngine(['first', 'second']) });
    await p.c.takeQueued(0);
    expect(p.sent('queue.recall')).toEqual([{ sessionId: 's1', index: 0, text: 'first' }]);
    expect(p.snap().text).toBe('first');
    expect(p.focused()).toBe(1);
  });

  it('stays in the queue, and the page says why, when the press did not reach quail', async () => {
    const late = 'The connection was away for more than a minute, so Quail did not take the message out of the queue.';
    const p = composer({ ctx: { queue: ['first'] }, answer: () => Promise.reject(new RequestError('late', late)) });
    await p.c.takeQueued(0, { drop: true });
    await p.c.recall();
    expect(p.errors).toEqual([late, late]);
    expect(p.snap().text).toBe('');
  });

  describe('taken back when the page can’t tell whether it left the queue', () => {
    const untold = 'Quail can’t tell whether that went through. Look in the conversation before you do it again.';
    const lost = () => {
      throw new RequestError('offline', untold, true);
    };
    const named = (words: string) =>
      `Quail can’t tell whether this message was taken out of the queue: “${words}”. Look for it in the conversation before you write it again.`;

    it('is named by its words, as they may be nowhere else', async () => {
      const p = composer({ answer: lost, ctx: { queue: ['first', 'fix the tests'] } });
      await p.c.takeQueued(0);
      await p.c.recall();
      expect(p.errors).toEqual([named('first'), named('fix the tests')]);
    });

    it('is not when it was to go away anyway, or never left the queue', async () => {
      const p = composer({ answer: lost, ctx: { queue: ['first'] } });
      await p.c.takeQueued(0, { drop: true });
      const q = composer({
        answer: () => {
          throw new RequestError('offline', 'The connection dropped.');
        },
        ctx: { queue: ['first'] },
      });
      await q.c.takeQueued(0);
      expect([...p.errors, ...q.errors]).toEqual([untold, 'The connection dropped.']);
    });

    it('is named in the conversation the owner is in by then', async () => {
      const said: string[] = [];
      const engine = later();
      const p = composer({ answer: engine.answer, ctx: { queue: ['first'] }, deps: { unsent: unsentStore } });
      const taking = p.c.takeQueued(0);
      p.disconnect();
      p.c.dispose();
      const leave = unsentStore.live('s2', { add: () => {}, error: (m) => said.push(m) });
      engine.waiting[0].reject(new RequestError('offline', untold, true));
      await taking;
      leave();
      expect(said).toEqual([
        'Quail can’t tell whether this message was taken out of the queue of another conversation: “first”. Look for it in the conversation before you write it again.',
      ]);
    });
  });

  it('joins what is already in the box rather than replacing it', async () => {
    const p = composer({ ctx: { queue: ['first'] }, answer: queueEngine(['first']) });
    p.c.type('a note');
    await p.c.takeQueued(0);
    expect(p.snap().text).toBe('a note\n\nfirst');
  });

  it('changes nothing when it went to quail before the press reached the engine', async () => {
    const p = composer({ ctx: { queue: ['first'] }, answer: queueEngine([]) });
    p.c.type('a note');
    await p.c.takeQueued(0);
    expect(p.snap().text).toBe('a note');
  });

  it('comes back on Up, the newest one, with its images first', async () => {
    const p = composer({ answer: () => ({ text: 'look', images: ['QQQ'] }) });
    p.c.fill({ text: '', images: ['MINE'] });
    await p.c.recall();
    expect(p.sent('queue.recall')).toEqual([{ sessionId: 's1' }]);
    expect(p.snap().text).toBe('look');
    expect(p.snap().images).toEqual(['QQQ', 'MINE']);
  });
});

describe('quoting part of an answer', () => {
  it('adds the words after what the box holds, pictures and all, and opens no menu for them', async () => {
    const p = composer({ answer: () => ({ paths: ['src/a.ts'] }) });
    p.c.focused(0);
    p.c.fill({ text: 'About', images: ['MINE'] });
    expect(p.c.quote('see @src/a')).toBe(true);
    await tick();
    expect(p.snap()).toMatchObject({ text: 'About\n\n> see @src/a\n', images: ['MINE'], menu: 'none' });
    expect(p.sent('files.complete')).toEqual([]);
  });

  it('goes in through the field, for its undo', () => {
    const p = composer();
    p.c.type('About');
    const put: string[] = [];
    p.c.quote('this', (text) => {
      put.push(text);
      for (const now of ['', text]) p.c.type(now);
    });
    expect(put).toEqual(['About\n\n> this\n']);
    expect(p.snap().text).toBe(put[0]);
  });

  it('ends the way through the messages sent, so Up and Down move in the words', () => {
    const p = composer({ ctx: { history: ['second', 'first'] } });
    p.c.browse('older');
    p.c.quote('this');
    expect(p.snap()).toMatchObject({ text: 'second\n\n> this\n', browsing: undefined });
  });

  it('stops an Enter that waits for pictures: the message is another one now', async () => {
    let read = (_: string) => {};
    const p = composer({ deps: { readFile: () => new Promise((resolve) => (read = resolve)) } });
    p.c.type('with this');
    const attaching = p.c.attach([file('late.png')]);
    const sending = p.c.submit();
    p.c.quote('this');
    read(pngNamed('late.png'));
    await Promise.all([attaching, sending]);
    expect(p.snap()).toMatchObject({ text: 'with this\n\n> this\n', waiting: false });
    expect(p.sent('turn.submit')).toEqual([]);
  });

  it('puts nothing in a box that home holds, or in an earlier message that is being edited', () => {
    const put: string[] = [];
    const held = composer({ ctx: { held: true } });
    const editing = composer();
    editing.c.type('an earlier message');
    editing.c.divert(async () => {});
    for (const p of [held, editing]) expect(p.c.quote('this', (text) => put.push(text))).toBe(false);
    expect(put).toEqual([]);
    expect(editing.snap().text).toBe('an earlier message');
  });
});

describe('going back through the messages sent', () => {
  const HISTORY = ['third', 'second', 'first'];
  /** A composer in a conversation where these were sent, newest first, with the keyboard in its box. */
  function browser(o: Parameters<typeof composer>[0] = {}) {
    const p = composer({ ...o, ctx: { history: HISTORY, ...o.ctx } });
    p.c.focused(0);
    return p;
  }

  it('fills in the last one, older ones after it, and forward again to the empty box', () => {
    const p = browser();
    const seen = (['older', 'older', 'older', 'older', 'newer', 'newer', 'newer', 'newer'] as const).map((step) => {
      p.c.browse(step);
      return p.snap().text;
    });
    expect(seen).toEqual(['third', 'second', 'first', 'first', 'second', 'third', '', '']);
    expect(p.snap().browsing).toBeUndefined();
    p.c.browse('older');
    expect(p.snap()).toMatchObject({ text: 'third', browsing: { at: 0, messages: HISTORY } });
  });

  it('keeps the pictures already in the box, and stops an Enter that waits for more', async () => {
    let read = (_: string) => {};
    const p = browser({ deps: { readFile: () => new Promise((resolve) => (read = resolve)) } });
    p.c.fill({ text: 'with this', images: ['MINE'] });
    const attaching = p.c.attach([file('late.png')]);
    const sending = p.c.submit();
    expect(p.snap().waiting).toBe(true);
    p.c.type('');
    p.c.browse('older');
    expect(p.snap()).toMatchObject({ text: 'third', images: ['MINE'], waiting: false });
    read(pngNamed('late.png'));
    await Promise.all([attaching, sending]);
    // A picture that arrives changes no word: Up goes on from here.
    expect(p.snap()).toMatchObject({ text: 'third', images: ['MINE', pngNamed('late.png')], browsing: { at: 0 } });
    expect(p.sent('turn.submit')).toEqual([]);
  });

  it('goes in through the field, for its undo, and is no edit of the owner’s however the field gets there', () => {
    const p = browser({ ctx: { history: ['see @src/main.ts\nand this', 'first'] } });
    const put: string[] = [];
    p.c.browse('older', (text) => {
      put.push(text);
      // What the field says as it is changed: a first try taken back, then the words.
      for (const now of ['see @src/main.ts and', '', text]) p.c.type(now);
    });
    expect(put).toEqual(['see @src/main.ts\nand this']);
    expect(p.snap()).toMatchObject({ text: put[0], browsing: { at: 0 } });
    expect(p.sent('files.complete')).toEqual([]);
    // A step that leads nowhere touches nothing.
    p.c.browse('older', () => {});
    p.c.browse('older', (text) => put.push(text));
    expect(put).toHaveLength(1);
  });

  it('opens no menu by itself for a path or a mention, also when the box takes the focus again', async () => {
    const answer: Answer = (method) =>
      method === 'files.complete' ? { paths: ['src/main.ts'] } : { commands: COMMANDS };
    for (const text of ['/usr/bin/env', '//', 'look at @src/ma']) {
      const p = browser({ answer, ctx: { history: [text] } });
      p.c.browse('older');
      p.c.blurred();
      p.c.focused(text.length);
      await tick();
      expect(p.snap()).toMatchObject({ text, menu: 'none' });
      expect(p.calls).toEqual([]);
    }
    const p = browser({ answer, ctx: { history: ['look at @src/ma'] } });
    p.c.browse('older');
    p.c.type('look at @src/mai');
    await tick();
    expect(p.snap().menu).toBe('files');
  });

  it('drops the menu that was still being looked up for what stood in the box', async () => {
    const engine = later();
    const p = browser({ answer: engine.answer });
    p.c.type('/');
    p.c.type('');
    p.c.browse('older');
    engine.waiting[0]?.resolve({ commands: COMMANDS });
    await tick();
    expect(p.snap()).toMatchObject({ text: 'third', menu: 'none', browsing: { at: 0 } });
  });

  it('is sent as the message it was, never as a command', async () => {
    const sent = ['/usr/bin/env is missing', '// TODO: what is this?', 'read @notes.md'];
    for (const text of sent) {
      const p = browser({ ctx: { history: [text] } });
      p.c.browse('older');
      await p.c.submit();
      expect(p.calls).toEqual([['turn.submit', { sessionId: 's1', text, queue: true }]]);
      expect(p.snap()).toMatchObject({ text: '', browsing: undefined });
    }
  });

  it.each<[string, (p: ReturnType<typeof browser>) => unknown, string]>([
    ['an edit', (p) => p.c.type('third!'), 'third!'],
    ['the box emptied', (p) => p.c.type(''), ''],
    ['a send', (p) => p.c.submit(), ''],
    ['a suggestion with the same words', (p) => p.c.fill({ text: 'third', images: [] }), 'third'],
    ['a message opened to be edited, with the same words', (p) => p.c.divert(async () => {}), 'third'],
    ['another conversation', (p) => p.c.setContext({ sessionId: 's2', held: false, queue: [], history: [] }), 'third'],
    ['/clear', (p) => p.c.setContext({ sessionId: 's1', held: false, queue: [], history: [] }), 'third'],
  ])('ends with %s, and keeps what is in the box', async (_, end, left) => {
    const p = browser();
    p.c.browse('older');
    await end(p);
    expect(p.snap().browsing).toBeUndefined();
    expect(p.snap().text).toBe(left);
  });

  it('does not end while the transcript is drawn again, when nobody can say what is in it', () => {
    const p = browser();
    p.c.browse('older');
    p.c.setContext({ sessionId: 's1', held: false, queue: [] });
    p.c.browse('older');
    expect(p.snap().text).toBe('second');
  });

  it('is not moved by a message sent meanwhile, from another device or the queue', () => {
    const p = browser();
    p.c.browse('older');
    p.c.setContext({ sessionId: 's1', held: false, queue: [], history: ['fourth', ...HISTORY] });
    p.c.browse('older');
    expect(p.snap()).toMatchObject({ text: 'second', browsing: { at: 1, messages: HISTORY } });
    p.c.browse('newer');
    p.c.browse('newer');
    p.c.browse('older');
    expect(p.snap().text).toBe('fourth');
  });

  it('loses nothing that comes back to the box meanwhile', async () => {
    const engine = later();
    const p = browser({ answer: engine.answer });
    p.c.type('on its way');
    const sending = p.c.submit();
    p.c.browse('older');
    engine.waiting[0].reject(new Error('The connection dropped.'));
    await sending;
    expect(p.snap()).toMatchObject({ text: 'on its way\n\nthird', browsing: undefined });
  });

  it('is not there on home, nor while home holds the box or a message is edited', () => {
    const home = browser({ ctx: { sessionId: undefined, history: undefined } });
    const held = browser({ ctx: { held: true } });
    const editing = browser();
    editing.c.divert(async () => {});
    for (const p of [home, held, editing]) {
      p.c.browse('older');
      expect([p.snap().text, p.snap().browsing]).toEqual(['', undefined]);
    }
  });

  it.each([
    ['moved', 2, 2],
    ['with words selected', 1, 5],
    ['at the start', 0, 0],
  ])('ends once the caret is %s, also when it goes back to the end', (_, start, end) => {
    const p = browser();
    p.c.browse('older');
    p.c.caretAt({ value: 'third', selectionStart: 5, selectionEnd: 5 });
    expect(p.snap().browsing).toBeDefined();
    p.c.caretAt({ value: 'third', selectionStart: start, selectionEnd: end });
    p.c.caretAt({ value: 'third', selectionStart: 5, selectionEnd: 5 });
    expect([p.snap().text, p.snap().browsing]).toEqual(['third', undefined]);
    p.c.type('');
    p.c.browse('older');
    expect(p.snap()).toMatchObject({ text: 'third', browsing: { at: 0 } });
  });

  it('does not end for the caret of words that are still to be replaced in the field', () => {
    const p = browser();
    p.c.browse('older');
    p.c.browse('older', () => p.c.caretAt({ value: 'third', selectionStart: 0, selectionEnd: 5 }));
    p.c.caretAt({ value: 'third', selectionStart: 0, selectionEnd: 5 });
    expect(p.snap()).toMatchObject({ text: 'second', browsing: { at: 1 } });
  });

  describe('while a message is on its way', () => {
    const at = { sessionId: 's1', held: false };
    const busyWith = (engine: ReturnType<typeof later>, o: Partial<ComposerContext> = {}) => {
      const p = browser({ answer: engine.answer, ctx: o });
      p.c.type('a tpyo');
      return p;
    };

    it('says so from the Enter until the queue shows it, which is after the reply', async () => {
      const engine = later();
      const queue: string[] = [];
      const p = busyWith(engine, { queue });
      const sending = p.c.submit();
      expect(p.snap()).toMatchObject({ text: '', sending: true });
      engine.waiting[0].resolve({ queued: true });
      await sending;
      // An answer streams on meanwhile, which changes the messages on the page and not the queue.
      p.c.setContext({ ...at, queue, history: [...HISTORY] });
      expect(p.snap().sending).toBe(true);
      p.c.setContext({ ...at, queue: ['a tpyo'], history: HISTORY });
      expect(p.snap().sending).toBe(false);
    });

    it('says so until the conversation shows it, when it started a turn', async () => {
      const engine = later();
      const p = busyWith(engine);
      const sending = p.c.submit();
      engine.waiting[0].resolve({ turnId: 't4' });
      await sending;
      p.c.setContext({ ...at, queue: [], history: HISTORY });
      expect(p.snap().sending).toBe(true);
      p.c.setContext({ ...at, queue: [], history: ['a tpyo', ...HISTORY] });
      expect(p.snap().sending).toBe(false);
    });

    it('says so no longer once the reply comes to a page that shows it already, after a lost connection', async () => {
      const engine = later();
      const p = busyWith(engine);
      const sending = p.c.submit();
      p.c.setContext({ ...at, queue: [], history: ['a tpyo', ...HISTORY] });
      expect(p.snap().sending).toBe(true);
      engine.waiting[0].resolve({ turnId: 't4' });
      await sending;
      expect(p.snap().sending).toBe(false);
    });

    it('waits for every one of them, and for none that failed', async () => {
      const engine = later();
      const p = busyWith(engine);
      const first = p.c.submit();
      p.c.type('and this');
      const second = p.c.submit();
      engine.waiting[0].reject(new Error('No.'));
      await first;
      expect(p.snap().sending).toBe(true);
      engine.waiting[1].reject(new Error('No.'));
      await second;
      expect(p.snap().sending).toBe(false);
    });

    it('does not wait for a command of quail’s own, which can hold its reply for minutes, but for others', async () => {
      const engine = later();
      const p = browser({ answer: engine.answer });
      p.c.fill({ text: '/compact', images: [] });
      const own = p.c.submit();
      expect(p.snap()).toMatchObject({ text: '', sending: false });
      p.c.fill({ text: '/review', images: [] });
      const custom = p.c.submit();
      expect(p.snap().sending).toBe(true);
      for (const { resolve } of engine.waiting) resolve({ ran: true, turn: true });
      await Promise.all([own, custom]);
      expect(p.snap().sending).toBe(false);
    });
  });

  describe('while a queued message is being taken back', () => {
    it('waits for it: a second Up puts no old message beside it', async () => {
      const engine = later();
      const p = browser({ answer: engine.answer, ctx: { queue: ['queued'] } });
      const taking = p.c.recall();
      // The engine says that the queue is empty before it answers.
      p.c.setContext({ sessionId: 's1', held: false, queue: [], history: HISTORY });
      p.c.browse('older');
      expect(p.snap().text).toBe('');
      engine.waiting[0].resolve({ text: 'queued', images: [] });
      await taking;
      expect(p.snap()).toMatchObject({ text: 'queued', browsing: undefined });
    });

    it('sends and fills in nothing when it had just gone to quail, and the next Up has it', async () => {
      const p = browser({ answer: queueEngine([]), ctx: { queue: ['queued'] } });
      await p.c.recall();
      expect([p.snap().text, p.snap().browsing]).toEqual(['', undefined]);
      p.c.setContext({ sessionId: 's1', held: false, queue: [], history: ['queued', ...HISTORY] });
      p.c.browse('older');
      expect(p.snap().text).toBe('queued');
      expect(p.calls.map(([method]) => method)).toEqual(['queue.recall']);
      expect(p.errors).toEqual([]);
    });

    it('goes through the history again once taking it back has failed', async () => {
      const p = browser({ answer: () => Promise.reject(new Error('No.')), ctx: { queue: ['queued'] } });
      await p.c.recall();
      p.c.browse('older');
      expect(p.snap().text).toBe('third');
    });
  });
});

describe('images attached to the message', () => {
  it('come from image files only, read in, after those already there', async () => {
    const p = composer();
    await p.c.attach([file('a.png'), file('notes.txt', 'text/plain')]);
    await p.c.attach([file('b.jpg', 'image/jpeg')]);
    expect(p.snap().attached.map((a) => a.name)).toEqual(['a.png', 'b.jpg']);
    expect(p.snap().images).toEqual([pngNamed('a.png'), pngNamed('b.jpg')]);
  });

  it('are removed by id, giving the keyboard back to the box, and replaced by an edit under the same id', async () => {
    const p = composer();
    await p.c.attach([file('a.png'), file('b.png')]);
    const [a, b] = p.snap().attached;
    p.c.replaceAttachment(b.id, { name: 'b.png', mime: 'image/png', data: 'MARKED' });
    expect(p.snap().attached[1]).toEqual({ id: b.id, name: 'b.png', mime: 'image/png', data: 'MARKED', edited: true });
    p.c.detach(a.id);
    expect(p.snap().attached.map((x) => x.id)).toEqual([b.id]);
    expect(p.focused()).toBe(1);
  });

  it('from a fill go after those there, or in their place', () => {
    const p = composer();
    p.c.fill({ text: 'one', images: ['A'] });
    p.c.fill({ text: 'two', images: ['B'] });
    expect(p.snap().images).toEqual(['A', 'B']);
    p.c.fill({ text: 'three', images: ['C'] }, { replace: true });
    expect(p.snap().images).toEqual(['C']);
    expect(p.snap().text).toBe('three');
    p.c.fill({ text: 'four', images: [] }, { append: true });
    expect(p.snap().text).toBe('three\n\nfour');
  });
});

describe('pictures of a type models do not read', () => {
  const svg = btoa('<svg xmlns="http://www.w3.org/2000/svg"/>');

  it('are converted before they are sent', async () => {
    const shrink: Shrink = async () => ({ mime: 'image/png', data: pngNamed('converted') });
    const p = composer({ deps: { readFile: async () => svg, shrink } });
    await p.c.attach([file('logo.svg', 'image/svg+xml')]);
    p.c.type('what is this logo?');
    await p.c.submit();
    expect(p.sent('turn.submit')[0].images).toEqual([pngNamed('converted')]);
  });

  it('are named when the browser gives them no type, and never dropped without a word', async () => {
    const p = composer({
      deps: { readFile: async () => btoa('ftypheic'), shrink: () => Promise.reject(new Error('no')) },
    });
    await p.c.attach([file('IMG_1.HEIC', '')]);
    expect(p.errors).toEqual([
      '“IMG_1.HEIC” was not attached, because this browser could not read it. Save it as a JPEG or PNG and attach that.',
    ]);
    expect(p.snap().attached).toEqual([]);
  });

  it('are attached without the files beside them that are no pictures, which are named', async () => {
    const p = composer();
    await p.c.attach([file('data.csv', 'text/csv')]);
    await p.c.attach([file('shot.png'), file('data.csv', 'text/csv'), file('src', '')]);
    expect(p.errors).toEqual([
      '“data.csv” was not attached, because only pictures can be. Paste its text, or name its path in your message.',
      '2 files were not attached, because only pictures can be. Paste their text, or name their paths in your message.',
    ]);
    expect(p.snap().attached.map((a) => a.name)).toEqual(['shot.png']);
  });
});

describe('pictures larger than a message', () => {
  /** Files whose names say how many base64 characters they hold, and a canvas that fills the room it is given. */
  const photo = (chars: number) => file(`${chars}.png`);
  const readFile = async (f: File) => 'iVBORw0KGgo'.padEnd(Number.parseInt(f.name, 10), 'A');
  const shrink: Shrink = async (_, mime, room) => ({ mime, data: 'iVBORw0KGgo'.padEnd(room, 'S') });
  /** The bytes of the frame a send makes, near enough. */
  const frame = (params: Record<string, unknown>) => JSON.stringify(params).length;

  it('are made smaller as they are attached, and go in one frame with the words', async () => {
    const p = composer({ deps: { readFile, shrink } });
    await p.c.attach([photo(5_400_000)]);
    await p.c.attach([photo(2_000_000), photo(3_000)]);
    p.c.type('three pictures');
    await p.c.submit();
    const [sent] = p.sent('turn.submit');
    expect(sent.images).toHaveLength(3);
    expect(frame(sent)).toBeLessThan(MAX_FRAME_BYTES);
    // The small one went as it came.
    expect((sent.images as string[])[2]).toBe(await readFile(photo(3_000)));
    expect(p.errors).toEqual([]);
  });

  it('wait for Enter: a message sent while one is still being made smaller goes with it, once', async () => {
    let done = () => {};
    const slow: Shrink = async (...a) => {
      await new Promise<void>((resolve) => (done = resolve));
      return shrink(...a);
    };
    const p = composer({ deps: { readFile, shrink: slow } });
    const attaching = p.c.attach([photo(5_000_000)]);
    p.c.type('look');
    const sending = p.c.submit();
    const again = p.c.submit();
    await tick();
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.snap().text).toBe('look');
    done();
    await Promise.all([attaching, sending, again]);
    expect(p.sent('turn.submit')).toHaveLength(1);
    expect(p.sent('turn.submit')[0].images).toHaveLength(1);
    expect(p.snap()).toMatchObject({ text: '', attached: [] });
  });

  it('that cannot be read are named, and the message waiting for them stays in the box', async () => {
    const p = composer({ deps: { readFile, shrink: async () => Promise.reject(new Error('no')) } });
    const attaching = p.c.attach([photo(5_000_000)]);
    p.c.type('look');
    await Promise.all([attaching, p.c.submit()]);
    expect(p.errors).toEqual([
      '“5000000.png” was not attached, because this browser could not read it. Save it as a JPEG or PNG and attach that.',
    ]);
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.snap()).toMatchObject({ text: 'look', attached: [] });
  });

  it('say so when their file cannot be opened', async () => {
    const p = composer({ deps: { readFile: () => Promise.reject(new Error('gone')), shrink } });
    await p.c.attach([file('gone.png')]);
    expect(p.errors[0]).toContain('“gone.png” was not attached');
  });

  it('that met in the box from two messages are made to fit as it is sent', async () => {
    const p = composer({ deps: { shrink } });
    const large = 'iVBORw0KGgo'.padEnd(700_000, 'A');
    p.c.fill({ text: 'one', images: [large] });
    p.c.fill({ text: 'two', images: [large] }, { append: true });
    await p.c.submit();
    const [sent] = p.sent('turn.submit');
    expect(sent.images).toHaveLength(2);
    expect(frame(sent)).toBeLessThan(MAX_FRAME_BYTES);
  });

  it('stay in the box with the words and a reason when they cannot be, and nothing is sent', async () => {
    const p = composer({ deps: { shrink: async () => Promise.reject(new Error('no')) } });
    const large = 'iVBORw0KGgo'.padEnd(700_000, 'A');
    p.c.fill({ text: 'look', images: [large, large] });
    await p.c.submit();
    expect(p.errors).toEqual([PICTURES_TOO_LARGE]);
    p.c.fill({ text: 'a'.repeat(MAX_FRAME_BYTES), images: [] }, { replace: true });
    await p.c.submit();
    expect(p.errors).toEqual([PICTURES_TOO_LARGE, TEXT_TOO_LONG]);
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.snap().text).toHaveLength(MAX_FRAME_BYTES);
  });

  it('are shared out again when one is removed while another is being made smaller', async () => {
    const waits: (() => void)[] = [];
    const slow: Shrink = async (...a) => {
      await new Promise<void>((resolve) => waits.push(resolve));
      return shrink(...a);
    };
    const p = composer({ deps: { readFile, shrink: slow } });
    p.c.fill({ text: '', images: [await readFile(photo(700_000))] });
    const attaching = p.c.attach([photo(5_000_000)]);
    await tick();
    p.c.detach(p.snap().attached[0].id);
    while (p.snap().attached.length === 0) {
      waits.shift()?.();
      await tick();
    }
    await attaching;
    expect(p.snap().attached.map((a) => a.name)).toEqual(['5000000.png']);
    expect(p.snap().images[0].length).toBeGreaterThan(900_000);
  });

  it('grow back when the ones beside them are removed, from the marked-up bytes when they were marked up', async () => {
    const from: string[] = [];
    const noting: Shrink = async (blob, mime, room) => {
      from.push(
        Buffer.from(await blob.arrayBuffer())
          .toString('base64')
          .slice(0, 12),
      );
      return shrink(blob, mime, room);
    };
    const p = composer({ deps: { readFile, shrink: noting } });
    await p.c.attach([photo(5_000_000)]);
    const [first] = p.snap().attached;
    const marked = 'iVBORw0KGgoM'.padEnd(900_000, 'M');
    p.c.replaceAttachment(first.id, { name: 'marked.png', mime: 'image/png', data: marked });
    await p.c.attach([photo(5_000_000)]);
    const small = p.snap().images[0].length;
    expect(small).toBeLessThan(600_000);
    from.length = 0;
    p.c.detach(p.snap().attached[1].id);
    p.c.type('look');
    await p.c.submit();
    const [sent] = p.sent('turn.submit')[0].images as string[];
    expect(sent.length).toBeGreaterThan(small * 1.4);
    expect(from).toEqual(['iVBORw0KGgoM']);
  });

  it('forget the picture they were made from once marked up, so black-outs are never undone by a later fit', async () => {
    const p = composer({ deps: { readFile, shrink } });
    await p.c.attach([photo(5_000_000)]);
    const [a] = p.snap().attached;
    expect(a.whole).toBeDefined();
    p.c.replaceAttachment(a.id, { name: 'marked.png', mime: 'image/png', data: 'iVBORw0KGgoM' });
    expect(p.snap().attached[0].whole).toBeUndefined();
  });
});

describe('a picture the app reads for a paste', () => {
  /** A box with words, a paste whose files come when the test says, and Enter pressed at once. */
  async function pasting(files: File[], without = (now: string) => ({ value: `${now} pasted`, caret: 0 })) {
    const p = composer();
    p.c.type('look at this');
    let read: (files: File[]) => void = () => {};
    const pasted = p.c.attachPasted(new Promise((resolve) => (read = resolve)), without);
    const sending = p.c.submit();
    expect(p.snap()).toMatchObject({ text: 'look at this', waiting: true });
    read(files);
    await Promise.all([pasted, sending]);
    return p;
  }

  it('goes with an Enter pressed before it was there', async () => {
    const p = await pasting([file('shot.png')]);
    expect(p.sent('turn.submit')).toMatchObject([{ text: 'look at this', images: [pngNamed('shot.png')] }]);
  });

  it('is the words of the paste when there was none, which go too', async () => {
    const p = await pasting([]);
    expect(p.sent('turn.submit')).toMatchObject([{ text: 'look at this pasted' }]);
    expect(p.snap()).toMatchObject({ text: '', sends: 1 });
  });
});

describe('a file that never finishes reading', () => {
  afterEach(() => vi.useRealTimers());

  it('is given up in the end and named, so later messages go', async () => {
    vi.useFakeTimers();
    const p = composer({
      deps: { readFile: (f) => (f.name === 'cloud.heic' ? new Promise(() => {}) : Promise.resolve(pngNamed(f.name))) },
    });
    p.c.type('look at these');
    const attaching = p.c.attach([file('here.png'), file('cloud.heic', 'image/heic')]);
    const sending = p.c.submit();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(p.snap().waiting).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all([attaching, sending]);
    expect(p.errors).toEqual([
      '“cloud.heic” was not attached, because reading it took too long. If it is still downloading, wait for that, then attach it again.',
    ]);
    expect(p.snap()).toMatchObject({ text: 'look at these', waiting: false });
    expect(p.snap().attached.map((a) => a.name)).toEqual(['here.png']);
    await p.c.submit();
    expect(p.sent('turn.submit')).toHaveLength(1);
  });
});

describe('an Enter pressed just after a picture was refused', () => {
  afterEach(() => vi.useRealTimers());

  /** A box with words, and a file that was refused a moment ago. */
  async function refused(o: Parameters<typeof composer>[0] = {}) {
    vi.useFakeTimers({ toFake: ['Date'] });
    const p = composer(o);
    p.c.type('look at this');
    await p.c.attach([file('shot.png'), file('data.csv', 'text/csv')]);
    expect(p.errors).toHaveLength(1);
    return p;
  }

  it('is held once, since the owner had no time to read it, and the next one sends the message once', async () => {
    const p = await refused();
    await p.c.submit();
    expect(p.calls).toEqual([]);
    expect(p.snap()).toMatchObject({ text: 'look at this', waiting: false, sends: 0 });
    expect(p.snap().attached.map((a) => a.name)).toEqual(['shot.png']);
    await p.c.submit();
    await p.c.submit();
    expect(p.sent('turn.submit').map((s) => s.images)).toEqual([[pngNamed('shot.png')]]);
    expect(p.errors).toHaveLength(1);
  });

  it('sends at once when the refusal has been on the page for a while', async () => {
    const p = await refused();
    vi.setSystemTime(Date.now() + 1500);
    await p.c.submit();
    expect(p.sent('turn.submit')).toHaveLength(1);
  });

  it('sends at once what the refusal is not about: a command that takes no pictures, or another conversation', async () => {
    const command = await refused();
    command.c.type('/help');
    await command.c.submit();
    expect(command.sent('command.invoke')).toHaveLength(1);
    const elsewhere = await refused();
    elsewhere.c.setContext({ sessionId: 's2', held: false, queue: [] });
    await elsewhere.c.submit();
    expect(elsewhere.sent('turn.submit')).toHaveLength(1);
  });

  it('is held when an Enter before it was stopped, since that one was not held for the refusal', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let read: (data: string) => void = () => {};
    const p = composer({ deps: { readFile: () => new Promise((resolve) => (read = resolve)) } });
    p.c.type('look');
    const attaching = p.c.attach([file('shot.png')]);
    const first = p.c.submit();
    p.c.type('look at this');
    read('');
    await Promise.all([attaching, first]);
    expect(p.errors).toHaveLength(1);
    await p.c.submit();
    expect(p.calls).toEqual([]);
    await p.c.submit();
    expect(p.sent('turn.submit')).toHaveLength(1);
  });

  it('was held already when it was waiting as the picture was refused', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const p = composer();
    p.c.type('look at this');
    const attaching = p.c.attach([file('data.csv', 'text/csv')]);
    await Promise.all([attaching, p.c.submit()]);
    expect(p.calls).toEqual([]);
    await p.c.submit();
    expect(p.sent('turn.submit')).toHaveLength(1);
  });
});

describe('an Enter in the draft after an edit ended while a picture for it was being read', () => {
  afterEach(() => vi.useRealTimers());
  const SAID =
    'This message was not sent yet, because a picture you added while editing is now part of it. Press Enter to send both.';

  /** A draft with a picture of its own, back in the box after an edit; `read` ends the reading of the edit's file. */
  function cancelled(files = [file('late')], o: Parameters<typeof composer>[0] = {}) {
    vi.useFakeTimers({ toFake: ['Date'] });
    let done: (data?: string) => void = () => {};
    const readFile = (f: File) => new Promise<string>((ok) => (done = (data = pngNamed(f.name)) => ok(data)));
    const p = composer({ ...o, deps: { readFile, ...o.deps } });
    p.c.fill({ text: 'my draft', images: [pngNamed('mine')] });
    p.c.divert(async () => {});
    p.c.fill({ text: 'question one', images: [] }, { replace: true });
    const attaching = p.c.attach(files);
    p.c.divert(undefined);
    p.c.fill({ text: 'my draft', images: [pngNamed('mine')] }, { replace: true });
    const read = async (data?: string) => {
      done(data);
      await attaching;
    };
    return { ...p, read };
  }
  const both = [pngNamed('mine'), pngNamed('late')];

  it('is held at once, and the next one waits for the picture and sends it with the draft', async () => {
    const p = cancelled();
    await p.c.submit();
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.snap()).toMatchObject({ text: 'my draft', waiting: false });
    expect(p.errors).toEqual([SAID]);
    const sending = p.c.submit();
    expect(p.snap().waiting).toBe(true);
    await p.read();
    await sending;
    expect(p.sent('turn.submit').map((s) => [s.text, s.images])).toEqual([['my draft', both]]);
    expect(p.errors).toHaveLength(1);
  });

  it('is held once when the picture has only just come, and not when it has been in the box for a while', async () => {
    const p = cancelled();
    await p.read();
    expect(p.snap().images).toEqual(both);
    expect(p.errors).toEqual([]);
    await p.c.submit();
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.errors).toEqual([SAID]);
    await p.c.submit();
    expect(p.sent('turn.submit').map((s) => s.images)).toEqual([both]);
    const later = cancelled();
    await later.read();
    vi.setSystemTime(Date.now() + 1500);
    await later.c.submit();
    expect(later.sent('turn.submit').map((s) => s.images)).toEqual([both]);
    expect(later.errors).toEqual([]);
  });

  it('is held for the refusal alone when the file could not be attached', async () => {
    const p = cancelled();
    await p.read('');
    await p.c.submit();
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.errors).toEqual([expect.stringMatching(/^“late” was not attached/)]);
    await p.c.submit();
    expect(p.sent('turn.submit').map((s) => s.images)).toEqual([[pngNamed('mine')]]);
  });

  it('is not held for a command, which takes no pictures, nor in a later edit, but still in the draft after', async () => {
    const p = cancelled();
    p.c.type('/help');
    await p.c.submit();
    expect(p.sent('command.invoke')).toHaveLength(1);
    const edits: string[] = [];
    p.c.divert(
      async (text) => void edits.push(text),
      () => {},
    );
    p.c.fill({ text: 'question two', images: [] }, { replace: true });
    const sending = p.c.submit();
    await p.read();
    await sending;
    expect(edits).toEqual(['question two']);
    p.c.divert(undefined);
    p.c.fill({ text: 'my draft', images: both }, { replace: true });
    await p.c.submit();
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.errors).toEqual([SAID]);
  });

  it('is not held for a picture the edit showed before it ended', async () => {
    const p = composer();
    p.c.divert(async () => {});
    p.c.type('question one');
    await p.c.attach([file('shown')]);
    p.c.divert(undefined);
    p.c.fill({ text: 'my draft', images: p.snap().images }, { replace: true });
    await p.c.submit();
    expect(p.sent('turn.submit').map((s) => s.images)).toEqual([[pngNamed('shown')]]);
  });

  it('is held after a second edit, however long the picture was in the draft behind it', async () => {
    const p = cancelled();
    p.c.divert(
      async () => {},
      () => {},
    );
    p.c.fill({ text: 'question two', images: [] }, { replace: true });
    await p.read();
    vi.setSystemTime(Date.now() + 5000);
    p.c.divert(undefined);
    p.c.fill({ text: 'my draft', images: both }, { replace: true });
    await p.c.submit();
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.errors).toEqual([SAID]);
    await p.c.submit();
    expect(p.sent('turn.submit').map((s) => s.images)).toEqual([both]);
  });

  it('does nothing in a draft without words, which is never sent, and is held once it has some', async () => {
    const p = cancelled();
    p.c.type('');
    await p.read();
    await p.c.submit();
    expect([p.sent('turn.submit'), p.errors]).toEqual([[], []]);
    p.c.type('with words');
    await p.c.submit();
    expect([p.sent('turn.submit'), p.errors]).toEqual([[], [SAID]]);
    await p.c.submit();
    expect(p.sent('turn.submit').map((s) => [s.text, s.images])).toEqual([['with words', both]]);
  });

  it('is not held once the owner has taken the picture out', async () => {
    const p = cancelled();
    await p.read();
    p.c.detach(p.snap().attached[1].id);
    await p.c.submit();
    expect(p.sent('turn.submit').map((s) => s.images)).toEqual([[pngNamed('mine')]]);
    expect(p.errors).toEqual([]);
  });

  it('is held as well when it waits for a paste that turns out to be a picture', async () => {
    const p = composer();
    p.c.divert(async () => {});
    p.c.type('question one');
    let clipboard: (files: File[]) => void = () => {};
    const pasted = p.c.attachPasted(new Promise((resolve) => (clipboard = resolve)), () => undefined);
    p.c.divert(undefined);
    p.c.fill({ text: 'my draft', images: [] }, { replace: true });
    const sending = p.c.submit();
    clipboard([file('late')]);
    await Promise.all([pasted, sending]);
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.snap()).toMatchObject({ text: 'my draft', waiting: false, images: [pngNamed('late')] });
    expect(p.errors).toEqual([SAID]);
    await p.c.submit();
    expect(p.sent('turn.submit')).toHaveLength(1);
  });

  it('gets none of the words of a paste for the edit, as it gets none that were typed there', async () => {
    const p = composer();
    p.c.divert(async () => {});
    p.c.type('question one');
    let clipboard: (files: File[]) => void = () => {};
    const paste = new Promise<File[]>((resolve) => (clipboard = resolve));
    const pasted = p.c.attachPasted(paste, (now) => ({ value: `${now} pasted`, caret: 0 }));
    p.c.divert(undefined);
    p.c.fill({ text: 'my draft', images: [] }, { replace: true });
    clipboard([]);
    await pasted;
    expect(p.snap().text).toBe('my draft');
  });
});

describe('an Enter that waits for pictures', () => {
  /** A box whose files are read when the test says, with words, a picture already in it and one on its way. */
  async function waiting(o: Parameters<typeof composer>[0] = {}) {
    const reads: (() => void)[] = [];
    const readFile = async (f: File) => {
      await new Promise<void>((resolve) => reads.push(resolve));
      return pngNamed(f.name);
    };
    const p = composer({ ...o, deps: { readFile, ...o.deps } });
    p.c.fill({ text: 'my new question', images: [pngNamed('first')] });
    const attaching = p.c.attach([file('second')]);
    const sending = p.c.submit();
    /** The pictures are read now, and whatever still waits for them goes. */
    const read = async () => {
      while (reads.length) {
        reads.shift()?.();
        await tick();
      }
      await Promise.all([attaching, sending]);
    };
    return { ...p, read };
  }

  it('says so until the message goes, with every picture', async () => {
    const p = await waiting();
    expect(p.snap()).toMatchObject({ text: 'my new question', waiting: true });
    await p.read();
    expect(p.snap()).toMatchObject({ text: '', attached: [], waiting: false, sends: 1 });
    expect(p.sent('turn.submit').map((s) => s.images)).toEqual([[pngNamed('first'), pngNamed('second')]]);
  });

  it('never sends the message being edited, when Edit is pressed meanwhile', async () => {
    const p = await waiting();
    const edits: string[] = [];
    const aside: unknown[] = [];
    p.c.divert(
      async (text) => void edits.push(text),
      (late) => aside.push(late.attached.map((a) => a.name)),
    );
    p.c.fill({ text: 'question one', images: [] }, { replace: true });
    await p.read();
    expect({ edits, sent: p.sent('turn.submit') }).toEqual({ edits: [], sent: [] });
    expect(p.snap()).toMatchObject({ text: 'question one', waiting: false, sends: 0 });
    // The picture goes to the draft the edit set aside.
    expect(aside).toEqual([['second']]);
  });

  it.each<[string, (p: Awaited<ReturnType<typeof waiting>>) => unknown]>([
    ['the owner types on', (p) => p.c.type('my new question, and more')],
    ['a picture is removed', (p) => p.c.detach(p.snap().attached[0].id)],
    [
      'a picture is marked up',
      (p) => p.c.replaceAttachment(p.snap().attached[0].id, { name: 'm', mime: 'image/png', data: pngNamed('marked') }),
    ],
    ['another picture is attached', (p) => void p.c.attach([file('third')])],
    ['a suggestion joins the box', (p) => p.c.fill({ text: 'explain this', images: [] }, { append: true })],
    ['a picture joins the box', (p) => p.c.fill({ text: '', images: [pngNamed('more')] }, { append: true })],
    ['a queued message is taken back', (p) => p.c.takeQueued(0)],
    ['the owner stops it', (p) => p.c.stopSending()],
    ['the box turns to another conversation', (p) => p.c.setContext({ sessionId: 's2', held: false, queue: [] })],
  ])('stops, and keeps the message in the box, when %s', async (_what, change) => {
    const answer: Answer = (method) => (method === 'queue.recall' ? { text: 'queued words', images: [] } : {});
    const p = await waiting({ answer, ctx: { queue: ['queued words'] } });
    await change(p);
    await p.read();
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.snap().waiting).toBe(false);
    expect(p.snap().text).toContain('my new question');
    // Another Enter sends what the box holds now, once.
    await p.c.submit();
    expect(p.sent('turn.submit')).toHaveLength(1);
  });

  it('stops when an edit ends meanwhile, so the draft given back is not sent for it', async () => {
    const p = composer({ deps: { readFile: () => tick().then(() => pngNamed('late')) } });
    p.c.divert(async () => {});
    p.c.type('the edit');
    const attaching = p.c.attach([file('late')]);
    const sending = p.c.submit();
    p.c.divert(undefined);
    p.c.fill({ text: 'the edit', images: [] }, { replace: true });
    await Promise.all([attaching, sending]);
    expect(p.sent('turn.submit')).toEqual([]);
  });

  it('is not begun by Enter in an empty box, so words typed later wait for their own Enter', async () => {
    const p = composer({ deps: { readFile: () => tick().then(() => pngNamed('late')) } });
    const attaching = p.c.attach([file('late')]);
    const sending = p.c.submit();
    expect(p.snap().waiting).toBe(false);
    p.c.type('not yet');
    await Promise.all([attaching, sending]);
    expect(p.sent('turn.submit')).toEqual([]);
    expect(p.snap().text).toBe('not yet');
  });

  it('is not needed for one of quail’s own commands, which takes no pictures', async () => {
    const p = composer({ deps: { readFile: () => tick().then(() => pngNamed('late')) } });
    const attaching = p.c.attach([file('late')]);
    p.c.type('/model');
    const sending = p.c.submit();
    expect(p.sent('command.invoke')).toEqual([{ sessionId: 's1', line: '/model' }]);
    await Promise.all([attaching, sending]);
    expect(p.snap()).toMatchObject({ text: '', images: [pngNamed('late')] });
  });
});
