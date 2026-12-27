import type { Message } from 'ollama';
import { describe, expect, it } from 'vitest';
import type { StoredMessage } from '../src/agent/request';
import type { Block, Frame } from '../src/interaction/blocks';
import { inputBlock, untypedBlock } from '../src/interaction/pipedtext';
import { replay } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import { type Browsing, browse, browsingLine, sentMessages } from '../web/src/senthistory';

/*
 * What Up brings back in the message box: which of the transcript's messages it goes through and with what words, and
 * where each Up and Down leads.
 */

let made = 0;
/** A message on the page, as a live turn shows it. */
const said = (text: string, more: object = {}): Block => {
  made += 1;
  return { id: `t${made}:1`, kind: 'user', turnId: `t${made}`, text, turn: made, ...more };
};
const answer = (text: string): Block => ({
  id: `a${made}`,
  kind: 'assistant',
  turnId: `t${made}`,
  text,
  streaming: false,
  toolCalls: [],
});

/** The page's blocks for a saved conversation, as the engine replays it. */
function reopened(messages: Partial<StoredMessage>[]): Block[] {
  const bodies = replayFrames(messages as Message[], []);
  return replay(bodies.map(({ body, ...rest }, i) => ({ seq: i + 1, ...rest, ...body }) as unknown as Frame)).blocks;
}

describe('the messages Up goes back through', () => {
  it('are the ones the owner sent, newest first, without what quail said', () => {
    expect(sentMessages([said('first'), answer('One.'), said('second'), answer('Two.')])).toEqual(['second', 'first']);
    expect(sentMessages([])).toEqual([]);
  });

  it('hold no command, no ! line and none of the messages that a command wrote', () => {
    const blocks = [
      said('keep me'),
      said('/review the diff', { line: '/review the diff' }),
      // A label in place of the line that started it.
      said('Review of the diff', { line: '/review the diff' }),
      // A reopened conversation shows the line alone.
      said('/review the diff'),
      said('! npm test', { turn: undefined }),
      said('  '),
    ];
    expect(sentMessages(blocks)).toEqual(['keep me']);
  });

  it('hold no two equal neighbours, also when what stood between them is left out', () => {
    const blocks = [said('go on'), said('go on'), said('/compact', { line: '/compact' }), said('go on'), said('stop')];
    expect(sentMessages([...blocks, said('go on')])).toEqual(['go on', 'stop', 'go on']);
  });

  it('keep a message that starts with a slash but is no command: a path, and a // line', () => {
    const blocks = [said('/usr/bin/env is missing'), said('// TODO: what is this?'), said('look at @src/main.ts')];
    expect(sentMessages(blocks)).toEqual(['look at @src/main.ts', '// TODO: what is this?', '/usr/bin/env is missing']);
  });

  it('leave out what nobody typed, wherever it stands, but not the same words when the owner typed them', () => {
    const name = "Today's briefing";
    expect(sentMessages([said(name, { untyped: true }), said('thanks')])).toEqual(['thanks']);
    expect(sentMessages([said('go on'), said('a letter', { untyped: true }), said('go on')])).toEqual(['go on']);
    expect(sentMessages([said(name), said('hello')])).toEqual(['hello', name]);
  });

  it('hold no prompt that quail wrote and no text piped in alone, once the conversation is opened again', () => {
    const PROMPT = 'Give me my briefing…\n<today>data</today>';
    const wrote: Partial<StoredMessage>[] = [
      { content: PROMPT, typedLine: '' },
      { content: PROMPT, typedLine: '', label: 'today' },
      { content: 'a letter', ownWords: untypedBlock('a letter') },
      { content: 'thanks', ownWords: 'thanks' },
    ];
    expect(sentMessages(reopened(wrote.map((m) => ({ role: 'user', kind: 'owner', ...m }))))).toEqual(['thanks']);
  });

  it('have the line breaks a message box has, or the box would never hold what was filled in', () => {
    expect(sentMessages([said('one\r\ntwo\rthree\n')])).toEqual(['one\ntwo\nthree']);
  });

  it('are the words the owner typed, whatever went with them, once the conversation is opened again', () => {
    const attached = '\n\n<attached_files>\n<file path="notes.md">\nsecret plan\n</file>\n</attached_files>';
    const messages: Partial<StoredMessage>[] = [
      { role: 'user', kind: 'owner', content: `<context>\ntime\n</context>\n\nread @notes.md${attached}` },
      { role: 'assistant', content: 'Read it.' },
      { role: 'user', kind: 'owner', content: 'what is this?', images: ['aGk='] },
      { role: 'user', kind: 'owner', content: '', images: ['aGk='] },
      { role: 'user', kind: 'owner', content: `summarise it${inputBlock('a long page')}` },
      { role: 'user', kind: 'harness', content: '[automatic check] 2 errors' },
      { role: 'user', kind: 'shell', content: '<user_shell command="ls">\na.txt\n</user_shell>' },
      { role: 'user', kind: 'owner', content: 'Review this diff: …', typedLine: '/review' },
    ];
    expect(sentMessages(reopened(messages))).toEqual(['summarise it', 'what is this?', 'read @notes.md']);
  });
});

describe('Up and Down', () => {
  const sent = ['third', 'second', 'first'];

  /** What the box holds after each step, from an empty one. */
  const walk = (steps: string, messages = sent) => {
    let at: Browsing | undefined;
    return [...steps].map((step) => {
      const next = browse(at, step === 'u' ? 'older' : 'newer', messages);
      if (next) at = next.browsing;
      return next?.text;
    });
  };

  it('go back a message at a time, and forward, past the newest to the empty box', () => {
    expect(walk('uuudddu')).toEqual(['third', 'second', 'first', 'second', 'third', '', 'third']);
  });

  it('go nowhere before the first message, after the empty box, or in a conversation without any', () => {
    expect(walk('uuuu')).toEqual(['third', 'second', 'first', undefined]);
    expect(walk('d')).toEqual([undefined]);
    expect(walk('u', [])).toEqual([undefined]);
  });

  it('keep to the messages there were at the first Up, so one sent meanwhile moves nothing', () => {
    const first = browse(undefined, 'older', sent);
    const second = browse(first?.browsing, 'older', ['fourth', ...sent]);
    expect(second?.text).toBe('second');
    expect(browse(second?.browsing, 'newer', ['fourth', ...sent])?.text).toBe('third');
  });

  it('are told apart in the line under the box, which names only a way there is', () => {
    const line = (at: number, messages = ['d', 'c', 'b', 'a']) => browsingLine({ messages, at });
    expect(line(0)).toEqual({ shown: ['1 of 4', '↑ older'], said: 'Message 1 of 4. Up for older.' });
    expect(line(1)).toEqual({
      shown: ['2 of 4', '↑ older', '↓ newer'],
      said: 'Message 2 of 4. Up for older, Down for newer.',
    });
    expect(line(3)).toEqual({ shown: ['4 of 4', '↓ newer'], said: 'Message 4 of 4. Down for newer.' });
    expect(line(0, ['a'])).toEqual({ shown: ['1 of 1'], said: 'Message 1 of 1.' });
  });
});
