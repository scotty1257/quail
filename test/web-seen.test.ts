import { describe, expect, it } from 'vitest';
import type { ChatActivity } from '../web/src/live';
import { watchSeen } from '../web/src/seen';

/*
 * When a page tells the engine that its owner has seen a conversation: over a page whose conversations, marks and
 * window are plain values, changed as the engine and the owner would.
 */

type Chat = { holdsAll: boolean; ended?: string };

function page(o: { visible?: boolean } = {}) {
  const chats = new Map<string, Chat>();
  const marks = new Map<string, ChatActivity>();
  const listeners = new Set<() => void>();
  const window = { visible: o.visible ?? true };
  const said: string[] = [];
  const turns: (string | undefined)[] = [];
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  const seen = watchSeen({
    conversations: {
      get: (id: string) => {
        const turnId = chats.get(id)?.ended;
        return (turnId === undefined ? {} : { ended: { turnId, outcome: 'done' } }) as never;
      },
      holdsAll: (id: string) => chats.get(id)?.holdsAll ?? false,
      subscribe,
    },
    live: { view: () => marks, subscribe: (fn) => void subscribe(fn) as never },
    visible: () => window.visible,
    say: (id, turnId) => {
      said.push(id);
      turns.push(turnId);
    },
  });
  const tell = () => {
    for (const fn of listeners) fn();
  };
  const chat = (id: string, now: Partial<Chat>) => {
    chats.set(id, { holdsAll: false, ...chats.get(id), ...now });
    tell();
  };
  const mark = (id: string, activity?: ChatActivity) => {
    if (activity) marks.set(id, activity);
    else marks.delete(id);
    tell();
  };
  const look = (visible: boolean) => {
    window.visible = visible;
    seen.check();
  };
  /** What was said since the last time this was asked. */
  const heard = () => said.splice(0);
  /** The turns that were named since the last time this was asked, undefined for a word that named none. */
  const named = () => turns.splice(0);
  return { chat, mark, look, heard, named, show: seen.show };
}

describe('watchSeen', () => {
  it('says so when a conversation opens, once everything in it is on the page', () => {
    const p = page();
    p.show('a');
    p.chat('a', { holdsAll: false });
    expect(p.heard()).toEqual([]);
    p.chat('a', { holdsAll: true });
    expect(p.heard()).toEqual(['a']);
    // Nothing new to see: words streaming in say nothing.
    p.chat('a', {});
    expect(p.heard()).toEqual([]);
  });

  it('says so at the end of every turn it shows, and not again as the next one starts', () => {
    const p = page();
    p.chat('a', { holdsAll: true });
    p.show('a');
    p.heard();
    p.chat('a', { ended: 't1' });
    expect(p.heard()).toEqual(['a']);
    p.chat('a', { ended: undefined });
    expect(p.heard()).toEqual([]);
    p.chat('a', { ended: 't2' });
    expect(p.heard()).toEqual(['a']);
  });

  it('says nothing while the window is hidden, and does when it comes back into view', () => {
    const p = page({ visible: false });
    p.chat('a', { holdsAll: true });
    p.show('a');
    p.chat('a', { ended: 't1' });
    expect(p.heard()).toEqual([]);
    p.look(true);
    expect(p.heard()).toEqual(['a']);
    p.look(false);
    p.chat('a', { ended: 't2' });
    expect(p.heard()).toEqual([]);
    p.look(true);
    expect(p.heard()).toEqual(['a']);
  });

  it('waits for what it missed after a dropped connection', () => {
    const p = page();
    p.chat('a', { holdsAll: true });
    p.show('a');
    p.heard();
    p.chat('a', { holdsAll: false });
    p.mark('a', 'unseen');
    expect(p.heard()).toEqual([]);
    p.chat('a', { holdsAll: true, ended: 't4' });
    expect(p.heard()).toEqual(['a']);
  });

  it('says so of the conversation on screen alone, and of none on another page', () => {
    const p = page();
    p.chat('a', { holdsAll: true });
    p.chat('b', { holdsAll: true });
    p.mark('b', 'unseen');
    expect(p.heard()).toEqual([]);
    p.show('a');
    p.chat('b', { ended: 't1' });
    expect(p.heard()).toEqual(['a']);
    p.show('b');
    expect(p.heard()).toEqual(['b']);
    p.show(undefined);
    p.chat('b', { ended: 't2' });
    expect(p.heard()).toEqual([]);
    p.show('b');
    expect(p.heard()).toEqual(['b']);
  });

  it('answers a mark that reaches the conversation it shows, once', () => {
    const p = page();
    p.chat('a', { holdsAll: true });
    p.show('a');
    p.heard();
    p.mark('a', 'unseen');
    p.chat('a', {});
    expect(p.heard()).toEqual(['a']);
    p.mark('a');
    expect(p.heard()).toEqual([]);
    p.mark('a', 'unseen');
    expect(p.heard()).toEqual(['a']);
  });

  it('says nothing of one that can’t be opened or got back, whose reply it does not show', () => {
    const p = page();
    p.show('a');
    p.chat('a', { holdsAll: false });
    p.mark('a', 'unseen');
    p.look(false);
    p.look(true);
    expect(p.heard()).toEqual([]);
  });

  it('names the turn whose end it shows, and none while the next one runs or before any ended', () => {
    const p = page();
    p.chat('a', { holdsAll: true });
    p.show('a');
    p.chat('a', { ended: 't1' });
    expect(p.named()).toEqual([undefined, 't1']);
    p.chat('a', { ended: undefined });
    p.mark('a', 'unseen');
    expect(p.named()).toEqual([undefined]);
  });
});
