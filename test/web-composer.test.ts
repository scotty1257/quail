import { describe, expect, it } from 'vitest';
import { mentionText } from '../src/interaction/mentiontext';
import {
  BANG_REFUSAL,
  type ComposerState,
  commandMatches,
  composerHints,
  composerKey,
  composerPlaceholder,
  FOLDED_PLACEHOLDER_ROOM,
  hintsDescription,
  holdFocus,
  mentionAt,
  queuedRecall,
  recalledFrom,
  sendLine,
  tabLeavesAfter,
} from '../web/src/composer';

const state = (o: Partial<ComposerState> = {}): ComposerState => ({ text: 'hello', busy: false, menu: 'none', ...o });
type Held = Partial<Record<'shiftKey' | 'composing' | 'metaKey' | 'ctrlKey' | 'altKey', boolean>>;
const key = (k: string, o: Held = {}) => ({
  key: k,
  shiftKey: o.shiftKey ?? false,
  composing: o.composing ?? false,
  metaKey: o.metaKey ?? false,
  ctrlKey: o.ctrlKey ?? false,
  altKey: o.altKey ?? false,
});

describe('composerKey', () => {
  it('enter sends, shift+enter adds a line, enter while composing does nothing', () => {
    expect(composerKey(key('Enter'), state())).toEqual({ type: 'send' });
    expect(composerKey(key('Enter', { shiftKey: true }), state())).toEqual({ type: 'newline' });
    expect(composerKey(key('Enter', { composing: true }), state())).toEqual({ type: 'none' });
  });

  it('Enter in a blank box is taken and does nothing, so a double Enter leaves no blank line; Shift+Enter adds one', () => {
    for (const text of ['', '   ', '\n'])
      for (const busy of [false, true]) {
        expect(composerKey(key('Enter'), state({ text, busy }))).toEqual({ type: 'ignore' });
        expect(composerKey(key('Enter', { metaKey: true }), state({ text, busy }))).toEqual({ type: 'ignore' });
        expect(composerKey(key('Enter', { shiftKey: true }), state({ text, busy }))).toEqual({ type: 'newline' });
        expect(composerKey(key('Enter', { composing: true }), state({ text, busy }))).toEqual({ type: 'none' });
      }
  });

  it('a slash opens the command list', () => {
    expect(composerKey(key('/'), state({ text: '' }))).toEqual({ type: 'openCommands' });
    expect(composerKey(key('/'), state({ text: 'a/b' }))).toEqual({ type: 'none' });
    expect(composerKey(key('Enter'), state({ text: '/he', menu: 'commands' }))).toEqual({ type: 'pick' });
    expect(composerKey(key('Escape'), state({ menu: 'commands' }))).toEqual({ type: 'closeMenu' });
  });

  it('Enter sends a command typed in full from its open menu, and Tab still completes it', () => {
    const typed = state({ text: '/export', menu: 'commands', complete: true });
    expect(composerKey(key('Enter'), typed)).toEqual({ type: 'send' });
    expect(composerKey(key('Enter'), { ...typed, busy: true })).toEqual({ type: 'queue' });
    expect(composerKey(key('Enter', { shiftKey: true }), typed)).toEqual({ type: 'newline' });
    expect(composerKey(key('Tab'), typed)).toEqual({ type: 'pick' });
    expect(composerKey(key('Escape'), typed)).toEqual({ type: 'closeMenu' });
  });

  it('Escape stops an Enter that waits for pictures, after an open menu', () => {
    expect(composerKey(key('Escape'), state({ waiting: true }))).toEqual({ type: 'stopSending' });
    expect(composerKey(key('Escape'), state({ waiting: true, inFence: true }))).toEqual({ type: 'stopSending' });
    expect(composerKey(key('Escape'), state({ waiting: true, menu: 'files' }))).toEqual({ type: 'closeMenu' });
  });

  it('while a conversation opens from home, no key acts, so the box keeps its text and nothing sends twice', () => {
    for (const k of [key('Enter'), key('Enter', { shiftKey: true }), key('/'), key('ArrowUp'), key('Tab')])
      expect(composerKey(k, state({ held: true, text: 'more' }))).toEqual({ type: 'none' });
    expect(composerKey(key('Enter'), state({ held: true, menu: 'commands' }))).toEqual({ type: 'none' });
    expect(composerKey(key('Enter'), state({ held: false }))).toEqual({ type: 'send' });
  });

  it('inside an open code fence, Enter adds a line, busy or not, and Tab and Shift+Tab indent and outdent', () => {
    const fence = state({ text: '```ts\nconst a', inFence: true, cycle: true });
    expect(composerKey(key('Enter'), fence)).toEqual({ type: 'newline' });
    expect(composerKey(key('Enter'), { ...fence, busy: true })).toEqual({ type: 'newline' });
    expect(composerKey(key('Enter', { shiftKey: true }), fence)).toEqual({ type: 'newline' });
    expect(composerKey(key('Tab'), fence)).toEqual({ type: 'indent' });
    expect(composerKey(key('Tab', { shiftKey: true }), fence)).toEqual({ type: 'outdent' });
  });

  it('after Escape in a fence, Tab and Shift+Tab leave the box as usual', () => {
    const left = state({ text: '```\nx', inFence: true, tabLeaves: true, cycle: true });
    expect(composerKey(key('Tab'), left)).toEqual({ type: 'none' });
    expect(composerKey(key('Tab', { shiftKey: true }), left)).toEqual({ type: 'none' });
    expect(composerKey(key('Enter'), left)).toEqual({ type: 'newline' });
  });

  it('in a fence, an open menu still takes Enter and Tab, and an input method still owns them', () => {
    const fence = state({ text: '```\n@sr', inFence: true });
    expect(composerKey(key('Enter'), { ...fence, menu: 'files' })).toEqual({ type: 'pick' });
    expect(composerKey(key('Tab'), { ...fence, menu: 'files' })).toEqual({ type: 'pick' });
    expect(composerKey(key('Enter', { composing: true }), fence)).toEqual({ type: 'none' });
    expect(composerKey(key('Tab', { composing: true }), fence)).toEqual({ type: 'none' });
  });

  it('Escape in a fence lets Tab leave the box until another key is typed; modifiers and Tab keep it', () => {
    const fence = { inFence: true, menuOpen: false, composing: false };
    expect(tabLeavesAfter('Escape', fence, false)).toBe(true);
    for (const k of ['Tab', 'Shift', 'Control', 'Alt', 'Meta']) expect(tabLeavesAfter(k, fence, true)).toBe(true);
    expect(tabLeavesAfter('a', fence, true)).toBe(false);
    expect(tabLeavesAfter('Enter', fence, true)).toBe(false);
    // Escape that closes a menu, or Escape outside a block, frees nothing.
    expect(tabLeavesAfter('Escape', { ...fence, menuOpen: true }, false)).toBe(false);
    expect(tabLeavesAfter('Escape', { ...fence, inFence: false }, false)).toBe(false);
  });

  it('keys an input method is composing with neither free Tab nor trap it again', () => {
    const composing = { inFence: true, menuOpen: false, composing: true };
    expect(tabLeavesAfter('Escape', composing, false)).toBe(false);
    expect(tabLeavesAfter('a', composing, true)).toBe(true);
  });

  it('Command+Enter and Control+Enter send anywhere in the box, an open block included, and queue while busy', () => {
    for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
      expect(composerKey(key('Enter', mod), state())).toEqual({ type: 'send' });
      expect(composerKey(key('Enter', mod), state({ text: '```\nx', inFence: true }))).toEqual({ type: 'send' });
      expect(composerKey(key('Enter', mod), state({ text: '```\nx', inFence: true, busy: true }))).toEqual({
        type: 'queue',
      });
    }
  });

  it('Command+Enter does nothing on an empty box, while composing or while home holds the box, and picks a row', () => {
    const cmd = { metaKey: true };
    expect(composerKey(key('Enter', cmd), state({ text: '  ', inFence: true }))).toEqual({ type: 'ignore' });
    expect(composerKey(key('Enter', { ...cmd, composing: true }), state({ inFence: true }))).toEqual({ type: 'none' });
    expect(composerKey(key('Enter', cmd), state({ held: true }))).toEqual({ type: 'none' });
    expect(composerKey(key('Enter', cmd), state({ menu: 'files', inFence: true }))).toEqual({ type: 'pick' });
  });

  it('outside a fence, Enter, Tab and Shift+Tab do what they always did', () => {
    const prose = state({ text: '```ts\nx\n```', inFence: false, cycle: true });
    expect(composerKey(key('Enter'), prose)).toEqual({ type: 'send' });
    expect(composerKey(key('Enter'), { ...prose, busy: true })).toEqual({ type: 'queue' });
    expect(composerKey(key('Tab'), prose)).toEqual({ type: 'none' });
    expect(composerKey(key('Tab', { shiftKey: true }), prose)).toEqual({ type: 'cycleMode' });
  });

  it('sending while busy queues, and up brings the last queued message back', () => {
    expect(composerKey(key('Enter'), state({ busy: true }))).toEqual({ type: 'queue' });
    expect(composerKey(key('ArrowUp'), state({ busy: true, text: '', queued: true }))).toEqual({ type: 'recall' });
    expect(composerKey(key('ArrowUp'), state({ busy: true, queued: true }))).toEqual({ type: 'none' });
  });

  it('while a message is on its way, up takes it back when quail is busy, and does nothing when it is idle', () => {
    const sent = state({ text: '', history: true, sending: true });
    // The page hears that it waits in the queue only after the engine has it.
    expect(composerKey(key('ArrowUp'), { ...sent, busy: true })).toEqual({ type: 'recall' });
    // The last message of the history would be the one before it.
    expect(composerKey(key('ArrowUp'), sent)).toEqual({ type: 'none' });
    expect(composerKey(key('ArrowUp'), { ...sent, queued: true })).toEqual({ type: 'none' });
    // Up and Down go on from an old message that is in the box already.
    expect(composerKey(key('ArrowUp'), { ...sent, text: 'old', browsing: true })).toEqual({ type: 'older' });
  });

  describe('Up and Down through the messages sent', () => {
    const empty = state({ text: '', history: true });
    const filled = state({ text: 'sent before', history: true, browsing: true });

    it('go back from an empty box, and on from a message as it was filled in', () => {
      expect(composerKey(key('ArrowUp'), empty)).toEqual({ type: 'older' });
      expect(composerKey(key('ArrowUp'), filled)).toEqual({ type: 'older' });
      expect(composerKey(key('ArrowDown'), filled)).toEqual({ type: 'newer' });
      // Also where the message leaves a code block open.
      expect(composerKey(key('ArrowUp'), { ...filled, inFence: true })).toEqual({ type: 'older' });
    });

    it("are the browser's in any other text, in an empty box on the way down, and with nothing sent (home)", () => {
      for (const k of ['ArrowUp', 'ArrowDown'])
        expect(composerKey(key(k), state({ text: 'my words', history: true }))).toEqual({ type: 'none' });
      expect(composerKey(key('ArrowDown'), empty)).toEqual({ type: 'none' });
      expect(composerKey(key('ArrowUp'), state({ text: '' }))).toEqual({ type: 'none' });
    });

    it('take a queued message back first while Quail works, and only then go through the history', () => {
      expect(composerKey(key('ArrowUp'), { ...empty, busy: true, queued: true })).toEqual({ type: 'recall' });
      expect(composerKey(key('ArrowUp'), { ...empty, busy: true })).toEqual({ type: 'older' });
      // A message from the history stays the way on, though one waits in the queue.
      expect(composerKey(key('ArrowUp'), { ...filled, busy: true, queued: true })).toEqual({ type: 'older' });
      // What Stop left in the queue is on the page, with buttons of its own.
      expect(composerKey(key('ArrowUp'), { ...empty, queued: true })).toEqual({ type: 'older' });
    });

    it("are the browser's with Shift, Option, Command or Control, in an open menu and while composing", () => {
      for (const held of [
        { shiftKey: true },
        { altKey: true },
        { metaKey: true },
        { ctrlKey: true },
        { composing: true },
      ])
        for (const box of [empty, filled, { ...empty, busy: true, queued: true }])
          for (const k of ['ArrowUp', 'ArrowDown']) expect(composerKey(key(k, held), box)).toEqual({ type: 'none' });
      for (const k of ['ArrowUp', 'ArrowDown'])
        expect(composerKey(key(k), { ...filled, menu: 'files' })).toEqual({ type: 'none' });
      expect(composerKey(key('ArrowUp'), { ...empty, held: true })).toEqual({ type: 'none' });
    });

    it('leave Enter as it is: the message is sent again, or waits its turn', () => {
      expect(composerKey(key('Enter'), filled)).toEqual({ type: 'send' });
      expect(composerKey(key('Enter'), { ...filled, busy: true })).toEqual({ type: 'queue' });
    });
  });

  it('up with a modifier is some other shortcut: ⌥⌘↑ is the app’s Previous Conversation', () => {
    const queued = state({ busy: true, text: '', queued: true });
    for (const mod of [{ metaKey: true, altKey: true }, { metaKey: true }, { altKey: true }, { ctrlKey: true }])
      expect(composerKey(key('ArrowUp', mod), queued), JSON.stringify(mod)).toEqual({ type: 'none' });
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

describe('a queued message recalled to the composer', () => {
  it('comes back with its words and the images that went with it', () => {
    expect(recalledFrom({ text: 'look', images: ['aGk=', 3, 'aGkh'] })).toEqual({
      text: 'look',
      images: ['aGk=', 'aGkh'],
    });
    expect(recalledFrom({ text: 'plain' })).toEqual({ text: 'plain', images: [] });
  });

  it('is asked for by its place and its words when pressed, so the engine takes that one or none', () => {
    // As an engine before 1.25 needs it, which refuses a name it does not know: no id at all.
    const asked = { sessionId: 's1', index: 2, text: 'first' };
    expect(queuedRecall('s1', ['first', 'second', 'first'], 2)).toStrictEqual(asked);
    expect(queuedRecall('s1', ['first', 'second', 'first'], 2, [])).toStrictEqual(asked);
  });

  it('is asked for by its id too when the engine gave one, since two can have the same words', () => {
    const ids = ['a1', 'b2', 'c3'];
    expect(queuedRecall('s1', ['first', 'second', 'first'], 2, ids)).toEqual({
      sessionId: 's1',
      index: 2,
      text: 'first',
      id: 'c3',
    });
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
  it('names Quail and nothing else while idle: the keys are caps beside it (composerHints)', () => {
    expect(composerPlaceholder({ busy: false })).toBe('Message Quail');
    expect(composerPlaceholder({ busy: true })).toBe('Quail is working. Type to queue a message');
  });

  it('points at the card while an approval waits, and says a message typed meanwhile is queued', () => {
    const waiting = composerPlaceholder({ busy: true, approvalWaiting: true });
    expect(waiting).toBe('Answer the card above, or type to queue a message');
    expect(composerPlaceholder({ busy: true, approvalWaiting: false })).toBe(
      'Quail is working. Type to queue a message',
    );
  });

  it('says the conversation is opening while home holds the box', () => {
    expect(composerPlaceholder({ busy: false, held: true })).toBe('Opening the conversation…');
  });

  it('is one short sentence while the keyboard folds the box to one line, so it is never cut mid-sentence', () => {
    const folded = (o: Partial<Parameters<typeof composerPlaceholder>[0]>) =>
      composerPlaceholder({ busy: false, folded: true, ...o });
    expect(folded({ busy: true, approvalWaiting: true })).toBe('Answer the card');
    expect(folded({ busy: true })).toBe('Quail is working');
    expect(folded({})).toBe('Message Quail');
    // Home's box is in no dock, so it never folds: its hint is the same either way.
    expect(folded({ held: true })).toBe('Opening the conversation…');
    for (const o of [{ busy: true, approvalWaiting: true }, { busy: true }, {}]) {
      expect(folded(o).length, folded(o)).toBeLessThanOrEqual(FOLDED_PLACEHOLDER_ROOM);
      expect(folded(o), 'a whole sentence, or the name alone').toMatch(/^[A-Z][^.]*\.?$/);
    }
  });
});

describe("the field's key caps", () => {
  const idle = { busy: false, files: true, text: '' };

  it('offer / for commands, and @ for files only where there is a folder to complete paths in', () => {
    expect(composerHints(idle)).toEqual([
      { key: '/', label: 'commands' },
      { key: '@', label: 'files' },
    ]);
    expect(composerHints({ ...idle, files: false })).toEqual([{ key: '/', label: 'commands' }]);
  });

  it('show only while the field is empty and idle, so they never sit beside typed words or another hint', () => {
    expect(composerHints({ ...idle, text: 'h' })).toEqual([]);
    // Only spaces is still something typed: the caret has moved past where the caps would be read.
    expect(composerHints({ ...idle, text: ' ' })).toEqual([]);
    expect(composerHints({ ...idle, busy: true })).toEqual([]);
    expect(composerHints({ ...idle, held: true })).toEqual([]);
    expect(composerHints({ ...idle, approvalWaiting: true })).toEqual([]);
  });

  it('read to a screen reader as a sentence, since the caps themselves are hidden from it', () => {
    expect(hintsDescription(composerHints(idle))).toBe('Type / for commands or @ for files.');
    expect(hintsDescription(composerHints({ ...idle, files: false }))).toBe('Type / for commands.');
    expect(hintsDescription([])).toBe('');
  });
});

describe('sendLine routes as the terminal does', () => {
  const run = async (line: string) => {
    const sent: Array<[string, unknown]> = [];
    const connection = {
      request: (async (m: string, p: unknown) => {
        sent.push([m, p]);
        return {};
      }) as never,
    };
    const result = await sendLine(connection, 's1', line).then(
      () => undefined,
      (e: Error) => e,
    );
    return { sent, result };
  };

  it('sends a path or a // comment as a message', async () => {
    for (const line of [
      '/usr/local/bin/node: bad interpreter, what does this mean?',
      '//TODO what is this',
      '/etc/hosts',
    ]) {
      const { sent } = await run(line);
      expect(
        sent.map(([m]) => m),
        line,
      ).toEqual(['turn.submit']);
    }
  });

  it('still runs real commands, custom ones included', async () => {
    for (const line of ['/model', '/model save', '/my-custom arg', '/help']) {
      const { sent } = await run(line);
      expect(
        sent.map(([m]) => m),
        line,
      ).toEqual(['command.invoke']);
    }
  });

  it('refuses !cmd without sending anything, and says why', async () => {
    const { sent, result } = await run('!git status');
    expect(sent).toEqual([]);
    expect(result?.message).toBe(BANG_REFUSAL);
    expect(BANG_REFUSAL).toMatch(/terminal/);
  });

  it('sends a message that merely contains !', async () => {
    const { sent } = await run('what does ! mean in bash?');
    expect(sent.map(([m]) => m)).toEqual(['turn.submit']);
  });
});
