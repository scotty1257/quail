/**
 * The Conversation module's invariants (src/agent/conversation.ts): the cache prefix only changes with a lineage
 * bump, memos reset only then, positions survive compaction, one message carries the summary, a stale compaction is
 * refused, programmer errors throw, a handed-over reference is dead, and every shape of old save loads.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PinnedFacts } from '../src/agent/compaction';
import { Conversation, type View } from '../src/agent/conversation';
import type { MessageKind } from '../src/agent/kind';
import { asSent, type StoredMessage } from '../src/agent/request';
import { INTERRUPTED_BY_USER } from '../src/agent/toolcall';
import { LEADING_SUMMARY } from '../src/attachments';
import * as store from '../src/store/db';

const user = (content: string, kind: MessageKind = 'owner'): StoredMessage => ({ role: 'user', kind, content });
/** A user message as a save from before kinds were stored holds it. */
const unkinded = (content: string): StoredMessage => ({ role: 'user', content });
const assistant = (content: string): StoredMessage => ({ role: 'assistant', content });
const tokens = (m: Message) => Math.ceil(m.content.length / 4);
const facts = (task: string): PinnedFacts => ({ task, constraints: [], decisions: [], files: [], progress: '' });

/** A conversation of `turns` question-and-answer turns. */
function turns(n: number): Conversation {
  const c = Conversation.load();
  for (let i = 1; i <= n; i++) c.apply({ kind: 'append', messages: [user(`q${i}`), assistant(`a${i}`)] });
  return c;
}

const carriers = (v: View) => v.messages.filter((m) => LEADING_SUMMARY.test(m.content)).length;

/** A small deterministic generator, so the property test is the same every run. */
function rng(seed: number) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

describe('the cache prefix', () => {
  it('appends and amends keep every earlier message byte-identical and never bump the lineage', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const next = rng(seed);
      const c = turns(1);
      for (let step = 0; step < 40; step++) {
        const before = c.view;
        // What a request sent: everything but the newest message, which an amend may still add to.
        const sent = before.messages.slice(0, -1).map((m) => JSON.stringify(m));
        if (next() < 0.6) {
          const m = next() < 0.5 ? user(`m${step}`) : assistant(`m${step}`);
          c.apply({ kind: 'append', messages: [m], told: { git: `g${step}` } });
        } else c.apply({ kind: 'amendLast', text: `\n\nr${step}`, told: { reminder: `r${step}` } });
        const after = c.view;
        expect(after.lineage).toBe(before.lineage);
        expect(after.generation).toBeGreaterThan(before.generation);
        expect(after.messages.slice(0, sent.length).map((m) => JSON.stringify(m))).toEqual(sent);
      }
    }
  });

  it('bumps the lineage on every cut, compaction and rewrite', () => {
    const c = turns(4);
    const seen = new Set([c.view.lineage]);
    const bumped = (v: View) => {
      expect(seen.has(v.lineage)).toBe(false);
      seen.add(v.lineage);
    };
    bumped(expectOk(c.apply({ kind: 'cut', count: 6 })));
    bumped(expectOk(c.apply({ kind: 'compact', basis: c.view.generation, cut: 2, tokensOf: tokens })));
    bumped(
      expectOk(
        c.apply({ kind: 'rewrite', map: (ms) => ms.map((m, i) => (i === 0 ? { ...m, content: 'changed' } : m)) }),
      ),
    );
  });

  it('gives a new conversation a lineage no earlier one had', () => {
    expect(Conversation.load().view.lineage).not.toBe(Conversation.load().view.lineage);
  });

  it('treats a rewrite that replaces nothing as no change', () => {
    const c = turns(2);
    const before = c.view;
    expect(expectOk(c.apply({ kind: 'rewrite', map: (ms) => [...ms] }))).toBe(before);
  });

  it('freezes what it holds, so a message cannot be changed in place', () => {
    const c = turns(1);
    expect(() => {
      (c.view.messages[0] as { content: string }).content = 'x';
    }).toThrow();
    expect(() => (c.view.messages as StoredMessage[]).push(user('x'))).toThrow();
  });
});

describe('dropLast', () => {
  it('takes back an unsent last message without a lineage bump, and keeps the memos', () => {
    const c = turns(1);
    c.apply({ kind: 'append', messages: [user('q2')], told: { git: 'g' } });
    c.apply({ kind: 'amendLast', text: '\n\nnote', told: { reminder: 'note' } });
    c.apply({ kind: 'append', messages: [assistant('')] });
    const before = c.view;
    const dropped = c.apply({ kind: 'dropLast' });
    expect(dropped.ok && dropped.dropped).toEqual([assistant('')]);
    expect(c.view.lineage).toBe(before.lineage);
    expect(c.view.generation).not.toBe(before.generation);
    expect(c.view.told).toEqual(before.told);
    expect(c.view.messages.at(-1)?.content).toBe('q2\n\nnote');
    expect(() => Conversation.load().apply({ kind: 'dropLast' })).toThrow();
  });
});

describe('generations', () => {
  it('are never reused, even by a new conversation (/clear)', () => {
    const old = turns(1);
    const basis = old.view.generation;
    const fresh = Conversation.load();
    fresh.apply({ kind: 'append', messages: [user('q'), assistant('a'), user('q'), assistant('a')] });
    const seen = new Set([basis]);
    for (const g of [fresh.view.generation, Conversation.load().view.generation]) {
      expect(seen.has(g)).toBe(false);
      seen.add(g);
    }
    // A summary asked for before /clear can't land on the new conversation.
    expect(fresh.apply({ kind: 'compact', basis, cut: 2, tokensOf: tokens })).toEqual({ ok: false, reason: 'stale' });
  });
});

describe('memos', () => {
  it('are recorded only with the bytes that carry them, and an append keeps them', () => {
    const c = turns(1);
    c.apply({ kind: 'append', messages: [user('with status')], told: { git: 'clean' } });
    expect(c.view.told.git).toEqual({ text: 'clean', at: 3 });
    c.apply({ kind: 'amendLast', text: '\n\n<reminder>', told: { reminder: '<reminder>' } });
    c.apply({ kind: 'append', messages: [assistant('ok'), user('next')] });
    expect(c.view.told).toEqual({ git: { text: 'clean', at: 3 }, reminder: { text: '<reminder>', at: 3 } });
  });

  it('forget one told as the empty string', () => {
    const c = turns(1);
    c.apply({ kind: 'amendLast', text: '\n\nnote', told: { reminder: 'note' } });
    c.apply({ kind: 'amendLast', text: '', told: { reminder: '' } });
    expect(c.view.told.reminder).toBeUndefined();
    expect(c.view.messages.at(-1)?.content).toBe('a1\n\nnote');
  });

  it('reset whenever the lineage bumps', () => {
    for (const change of [
      { kind: 'cut', count: 2 },
      { kind: 'compact', basis: 0, cut: 2, tokensOf: tokens },
      { kind: 'rewrite', map: (ms: readonly StoredMessage[]) => ms.map((m) => ({ ...m })) },
    ] as const) {
      const c = turns(2);
      c.apply({ kind: 'append', messages: [user('q')], told: { git: 'g', reminder: 'r' } });
      const basis = c.view.generation;
      expectOk(c.apply(change.kind === 'compact' ? { ...change, basis } : change));
      expect(c.view.told).toEqual({ git: undefined, reminder: undefined });
    }
  });
});

describe('positions and numbers', () => {
  it('name the same message across a compaction, and the owner count only grows', () => {
    const c = turns(5);
    const at = c.view.position(6); // q4
    const before = c.view.numbering.turns;
    expectOk(c.apply({ kind: 'compact', basis: c.view.generation, cut: 4, pinned: facts('t'), tokensOf: tokens }));
    expect(c.view.numbering).toEqual({ away: 4, turns: 2, known: true });
    expect(c.view.numbering.turns).toBeGreaterThanOrEqual(before);
    expect(c.view.indexAt(at)).toBe(2);
    expect(c.view.messages[2].content).toBe('q4');
    // The first kept message carries the summary: cutting there would drop it.
    expect(c.view.indexAt(c.view.position(0))).toBeUndefined();
    expect(c.view.indexAt(c.view.position() + 1)).toBeUndefined();
    // A damaged saved count names no message.
    for (const bad of [-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(c.view.indexAt(bad)).toBeUndefined();
    expectOk(c.apply({ kind: 'cut', count: 4 }));
    expect(c.view.numbering.turns).toBe(2);
  });

  it('do not count shell runs and harness messages as the owner’s', () => {
    const c = Conversation.load();
    c.apply({
      kind: 'append',
      messages: [
        user('q1'),
        assistant('a'),
        user('<user_shell>ls</user_shell>', 'shell'),
        assistant('noted'),
        // Counted by its stored kind: a harness message needs no tag.
        user('Please check the build again.', 'harness'),
        assistant('ok'),
        user('q2'),
      ],
    });
    expectOk(c.apply({ kind: 'compact', basis: c.view.generation, cut: 6, tokensOf: tokens }));
    expect(c.view.numbering.turns).toBe(1);
  });

  it('refuse a user message appended without a kind', () => {
    const c = Conversation.load();
    expect(() => c.apply({ kind: 'append', messages: [unkinded('q')] })).toThrow(/without a kind/);
    expect(c.view.messages).toHaveLength(0);
  });
});

describe('the summary', () => {
  it('is carried by exactly one message after compactions, cuts and appends', () => {
    const c = turns(6);
    expectOk(c.apply({ kind: 'compact', basis: c.view.generation, cut: 4, pinned: facts('one'), tokensOf: tokens }));
    expect(carriers(c.view)).toBe(1);
    expectOk(c.apply({ kind: 'compact', basis: c.view.generation, cut: 2, pinned: facts('two'), tokensOf: tokens }));
    expect(carriers(c.view)).toBe(1);
    expect(c.view.messages[0].content).toMatch(/^<conversation_summary>\nTask: two/);
    // A cut back to the first kept message takes the carrier; the next user message carries it again.
    expectOk(c.apply({ kind: 'cut', count: 0 }));
    expect(carriers(c.view)).toBe(0);
    c.apply({ kind: 'append', messages: [assistant('not a carrier'), user('again')] });
    expect(carriers(c.view)).toBe(1);
    expect(c.view.messages[1].content).toMatch(/^<conversation_summary>[\s\S]*again$/);
    c.apply({ kind: 'append', messages: [user('later')] });
    expect(carriers(c.view)).toBe(1);
  });

  it('is kept when turns are dropped without one', () => {
    const c = turns(4);
    expectOk(c.apply({ kind: 'compact', basis: c.view.generation, cut: 2, pinned: facts('kept'), tokensOf: tokens }));
    expectOk(c.apply({ kind: 'compact', basis: c.view.generation, cut: 2, tokensOf: tokens }));
    expect(c.view.pinned.task).toBe('kept');
    expect(carriers(c.view)).toBe(1);
    expect(c.view.messages[0].content).toMatch(/Task: kept[\s\S]*q3$/);
  });
});

describe('restore', () => {
  it('puts a compacted conversation back as it was, and its numbers with it', () => {
    const c = turns(3);
    const before = c.view;
    const position = before.position(2);
    c.apply({ kind: 'compact', basis: before.generation, cut: 4, pinned: facts('t'), tokensOf: tokens });
    c.apply({ kind: 'amendLast', text: ' more', told: { reminder: 'r' } });
    const lineage = c.view.lineage;
    c.apply({ kind: 'restore', to: before });
    expect(c.view.saved).toEqual(before.saved);
    expect(c.view.numbering).toEqual(before.numbering);
    expect(c.view.indexAt(position)).toBe(2);
    // The server has read other bytes since, and the message that carried the reminder is gone.
    expect(c.view.lineage).toBeGreaterThan(lineage);
    expect(c.view.told.reminder).toBeUndefined();
  });
});

describe('a message that requests carry a shorter text for', () => {
  const shortened = () => {
    const c = turns(1);
    c.apply({ kind: 'append', messages: [{ ...user('all of it'), sentTo: { m: { content: 'some' } } }] });
    return c;
  };

  it('takes a reminder and a summary in both texts', () => {
    const c = shortened();
    c.apply({ kind: 'amendLast', text: ' now' });
    expect(c.view.messages.at(-1)).toMatchObject({ content: 'all of it now', sentTo: { m: { content: 'some now' } } });
    c.apply({ kind: 'compact', basis: c.view.generation, cut: 2, pinned: facts('t'), tokensOf: tokens });
    const [m] = c.view.messages;
    expect(m.content).toMatch(/^<conversation_summary>\nTask: t\n<\/conversation_summary>\n\nall of it now$/);
    expect(asSent(m, 'm').content).toMatch(/^<conversation_summary>\nTask: t\n<\/conversation_summary>\n\nsome now$/);
  });
});

describe('the project files a shortened message held', () => {
  it('count as told only while every model still gets them', () => {
    const files = '<project_files>all</project_files>';
    const told = (sent: string) => {
      const c = turns(1);
      c.apply({ kind: 'append', messages: [user(`${files} go`)], told: { projectFiles: files } });
      c.apply({
        kind: 'rewrite',
        map: (ms) => ms.map((m, i) => (i === ms.length - 1 ? { ...m, sentTo: { small: { content: sent } } } : m)),
      });
      return c.view.told.projectFiles?.text;
    };
    expect(told(`${files} g`)).toBe(files);
    expect(told('<project_files>a')).toBeUndefined();
  });
});

describe('stale and wrong changes', () => {
  it('refuse a compaction asked for at another generation', () => {
    const c = turns(3);
    const basis = c.view.generation;
    c.apply({ kind: 'append', messages: [user('meanwhile')] });
    const before = c.view;
    expect(c.apply({ kind: 'compact', basis, cut: 2, pinned: facts('x'), tokensOf: tokens })).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(c.view).toBe(before);
    expect(c.apply({ kind: 'rewrite', basis, map: (ms) => [...ms] })).toEqual({ ok: false, reason: 'stale' });
  });

  it('throw on a cut past the end, a rewrite that changes the length and a compaction past the end', () => {
    const c = turns(1);
    expect(() => c.apply({ kind: 'cut', count: 3 })).toThrow();
    expect(() => c.apply({ kind: 'cut', count: -1 })).toThrow();
    expect(() => c.apply({ kind: 'rewrite', map: (ms) => ms.slice(1) })).toThrow();
    expect(() => c.apply({ kind: 'compact', basis: c.view.generation, cut: 3, tokensOf: tokens })).toThrow();
  });

  it('report what a cut and a compaction dropped', () => {
    const c = turns(3);
    const cut = c.apply({ kind: 'cut', count: 4 });
    expect(cut.ok && cut.dropped.map((m) => m.content)).toEqual(['q3', 'a3']);
    const compacted = c.apply({ kind: 'compact', basis: c.view.generation, cut: 2, tokensOf: tokens });
    expect(compacted.ok && compacted.dropped.map((m) => m.content)).toEqual(['q1', 'a1']);
  });
});

describe('handOver', () => {
  it('carries the conversation on and detaches the old reference', () => {
    const c = turns(3);
    expectOk(c.apply({ kind: 'compact', basis: c.view.generation, cut: 2, pinned: facts('t'), tokensOf: tokens }));
    c.apply({ kind: 'append', messages: [user('q')], told: { git: 'g' } });
    const before = c.view;
    const next = c.handOver();
    expect(next.view.messages).toBe(before.messages);
    expect(next.view.numbering).toEqual(before.numbering);
    expect(next.view.summary).toBe(before.summary);
    expect(next.view.told).toEqual(before.told);
    expect(() => c.apply({ kind: 'append', messages: [user('stale')] })).toThrow(/handed over/);
    expect(() => c.handOver()).toThrow();
    next.apply({ kind: 'append', messages: [assistant('fine')] });
  });
});

describe('load', () => {
  it('starts a new conversation empty, with known positions', () => {
    const v = Conversation.load().view;
    expect(v.messages).toEqual([]);
    expect(v.numbering).toEqual({ away: 0, turns: 0, known: true });
    expect(v.saved).toEqual({
      messages: [],
      summary: '',
      pinned: facts(''),
      compacted: { away: 0, turns: 0 },
    });
  });

  it('never throws on what an old or damaged save could hold', () => {
    for (const saved of [
      { messages: [] },
      { messages: undefined as unknown as Message[] },
      { messages: [{ role: 'system', content: '[summary]' }] },
      { messages: [{ role: 'assistant', content: '', tool_calls: [] }], compacted: null },
    ]) {
      expect(() => Conversation.load(saved)).not.toThrow();
    }
  });
});

describe('old saves round-trip through the store', () => {
  beforeAll(() => {
    process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-conversation-'));
    process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
    store.closeDb();
  });
  afterAll(() => store.closeDb());

  /** Save the conversation as an older quail would have, read it back, and load it. */
  function roundTrip(
    messages: Message[],
    kept: { summary?: string; compacted?: null | { away: number; turns: number } },
    o: { newestCheckpointCount?: number } = {},
  ) {
    const id = `c-${Math.random().toString(36).slice(2)}`;
    store.saveSession({ id, mode: 'chat', model: 'm', title: 't', cwd: '/tmp' }, messages, '', kept);
    const row = store.loadSessionById(id);
    if (!row) throw new Error('not saved');
    return Conversation.load(row, o).view;
  }

  it('compacted NULL without a summary: positions are known', () => {
    const v = roundTrip([unkinded('q'), assistant('a')], { compacted: null });
    expect(v.numbering).toEqual({ away: 0, turns: 0, known: true });
  });

  it('compacted NULL with a summary: positions are not known', () => {
    const v = roundTrip([unkinded('<conversation_summary>\nS\n</conversation_summary>\n\nq'), assistant('a')], {
      summary: 'S',
      compacted: null,
    });
    expect(v.numbering.known).toBe(false);
    expect(v.saved.compacted).toBeNull();
    expect(carriers(v)).toBe(1);
  });

  it('a leading [summary] message moves onto the first user message', () => {
    const v = roundTrip([{ role: 'system', content: '[summary] what came before' }, unkinded('q'), assistant('a')], {
      compacted: null,
    });
    expect(v.summary).toBe('what came before');
    expect(v.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(v.messages[0].content).toBe('<conversation_summary>\nwhat came before\n</conversation_summary>\n\nq');
    // It was compacted by a quail that kept no count.
    expect(v.numbering.known).toBe(false);
  });

  it('a dangling tool call gets its interrupted result', () => {
    const call = { function: { name: 'read_file', arguments: { path: 'a' } } };
    const v = roundTrip([unkinded('q'), { role: 'assistant', content: '', tool_calls: [call, call] }], {});
    expect(v.messages.slice(2)).toEqual([
      { role: 'tool', content: INTERRUPTED_BY_USER, tool_name: 'read_file' },
      { role: 'tool', content: INTERRUPTED_BY_USER, tool_name: 'read_file' },
    ]);
  });

  it('a newest checkpoint past the end of a save without the count: positions are not known', () => {
    const messages = [unkinded('q'), assistant('a')];
    expect(roundTrip(messages, { compacted: null }, { newestCheckpointCount: 5 }).numbering.known).toBe(false);
    expect(roundTrip(messages, { compacted: null }, { newestCheckpointCount: 2 }).numbering.known).toBe(true);
    // With the count saved, the checkpoints are trusted.
    const counted = roundTrip(messages, { compacted: { away: 4, turns: 2 } }, { newestCheckpointCount: 9 });
    expect(counted.numbering).toEqual({ away: 4, turns: 2, known: true });
  });

  it('a save mixing messages with and without kinds: the old ones are classified once, and saved with kinds', () => {
    const shell = '<user_shell command="ls" exit="0">\na.txt\n</user_shell>';
    const v = roundTrip(
      [
        unkinded('q1'),
        assistant('a1'),
        unkinded('[automatic check] `npm test` failed'),
        assistant('fixed'),
        unkinded(shell),
        assistant('noted'),
        // Saved by this quail: the stored kind is read, whatever the text says.
        user('Run the checks once more.', 'harness'),
        assistant('ok'),
        user('[Stop hook] is what I typed'),
        assistant('a2'),
        { role: 'user', content: 'q3', kind: 'nonsense' } as unknown as StoredMessage,
      ],
      {},
    );
    expect(v.messages.filter((m) => m.role === 'user').map((m) => m.kind)).toEqual([
      'owner',
      'harness',
      'shell',
      'harness',
      'owner',
      'owner',
    ]);
    const c = Conversation.load(v.saved);
    expectOk(c.apply({ kind: 'compact', basis: c.view.generation, cut: 10, tokensOf: tokens }));
    expect(c.view.numbering.turns).toBe(2);
    const id = 'mixed-again';
    store.saveSession({ id, mode: 'chat', model: 'm', title: 't', cwd: '/tmp' }, v.saved.messages, '', v.saved);
    const raw = store.loadSessionById(id)?.messages ?? [];
    expect(raw.filter((m) => m.role === 'user').every((m) => (m as StoredMessage).kind)).toBe(true);
  });

  it('saves and loads its own shape back unchanged', () => {
    const c = turns(4);
    expectOk(c.apply({ kind: 'compact', basis: c.view.generation, cut: 2, pinned: facts('t'), tokensOf: tokens }));
    const { saved } = c.view;
    const id = 'own-shape';
    store.saveSession({ id, mode: 'chat', model: 'm', title: 't', cwd: '/tmp' }, saved.messages, '', saved);
    const back = Conversation.load(store.loadSessionById(id)).view;
    expect(back.saved).toEqual(saved);
  });
});

function expectOk(a: ReturnType<Conversation['apply']>): View {
  if (!a.ok) throw new Error(`refused: ${a.reason}`);
  return a.view;
}
