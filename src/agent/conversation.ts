import type { Message } from 'ollama';
import { LEADING_SUMMARY } from '../attachments';
import type { CompactedCount } from '../store/db';
import { keptTurns, type PinnedFacts, renderPinned, withSummary } from './compaction';
import { kindOf } from './kind';
import { withReadReasoning } from './ownreasoning';
import { alwaysHolds, type StoredMessage, withoutReasoning, withReasoningGone, withText } from './request';
import { ownerTurnCount } from './revise';
import { type Owed, owedIn } from './steer';
import { INTERRUPTED_BY_USER } from './toolcall';

/**
 * A conversation's history and everything that has to change in step with it: the compaction summary and pinned facts,
 * the numbers that keep message positions stable across compaction, and the "already told" memos. Session used to hold
 * these as loose fields, and every change had to remember to reset the memos and tell the request recorder by hand.
 * Here every change goes through `apply`, which keeps them in line:
 *
 * - The cache prefix is sacred (docs/performance.md). `append` and `amendLast` only ever add bytes after what was
 *   sent, and `owe` adds none, so `lineage` stays; `cut`, `compact`, `rewrite` and `restore` change sent bytes, so `lineage` bumps. The request
 *   recorder compares `lineage` to tell an intended rewrite from a broken prefix.
 * - A memo ("the model has been told this git status / reminder") is recorded only with the bytes that carry it, and
 *   forgotten whenever `lineage` bumps, since the bytes may be gone. Never on an append: that would resend every step.
 *   The one exception is `projectFiles`, whose text is the whole block as sent: it is kept while a message still holds
 *   that block, because resending several thousand tokens after every trim of old tool output costs more than a
 *   search through the messages.
 * - `position` names the same message across compaction, so checkpoints, /edit numbers and the page's buttons hold.
 * - At most one message carries the summary; this module places it.
 */

/**
 * What a conversation has told the model once and need not repeat while the bytes that told it are still there.
 * `projectFiles` is code mode's <project_files> block, `projectChanges` the files created or deleted since it.
 */
export type Memo = 'reminder' | 'git' | 'projectFiles' | 'projectChanges';

/** No memos: a new conversation, or one whose sent bytes changed. */
const NO_MEMOS = { reminder: undefined, git: undefined, projectFiles: undefined, projectChanges: undefined };

/** The conversation as saved: what saveSession writes and loadSessionById gives back, field for field. */
export interface SavedConversation {
  messages: Message[];
  summary?: string;
  pinned?: PinnedFacts;
  /** Null when saved by a quail that did not keep the count; absent for a new conversation. */
  compacted?: CompactedCount | null;
}

/** A frozen picture of the conversation. Every change makes a new one; holding an old one is safe. */
export interface View {
  /**
   * Changes on every change, to a value no conversation has had before. A caller that waits (for a summary, a hook,
   * the owner) checks it is still the same.
   */
  readonly generation: number;
  /**
   * Changes only when already-sent history stops being a prefix of what came before (cut, compact, rewrite, restore).
   * Values are unique across conversations, so a new conversation never looks like the one before it.
   */
  readonly lineage: number;
  readonly messages: readonly StoredMessage[];
  readonly summary: string;
  readonly pinned: PinnedFacts;
  /**
   * `away`: messages compaction has removed from the front (what turns a position back into an index). `turns`: the
   * owner's messages among them (message numbers count on from it). `known`: false for a conversation saved compacted
   * by a quail that did not keep the count, whose positions may not be the ones its checkpoints recorded (#211).
   */
  readonly numbering: { readonly away: number; readonly turns: number; readonly known: boolean };
  /** The memos, with `at`: how many messages the conversation had when the memo was recorded. */
  readonly told: Readonly<Record<Memo, { readonly text: string; readonly at: number } | undefined>>;
  /** The conversation as saveSession takes it. */
  readonly saved: SavedConversation;
  /** A number for a point in the conversation (default: its end) that survives compaction. */
  position(index?: number): number;
  /**
   * The index of a position, or undefined when it is gone: summarised away, or past the end. Index 0 is refused once
   * compaction has run, since cutting there would also drop the summary the first kept message carries.
   */
  indexAt(position: number): number | undefined;
}

/** Memos to record with a change; an empty string forgets one. */
type Tells = Partial<Record<Memo, string>>;

export type Change =
  /**
   * Add messages after the end. The next user message carries the summary if no message does. A user message must
   * carry its kind (StoredMessage.kind): one without is refused, so no count has to guess it from the text.
   */
  | { kind: 'append'; messages: StoredMessage[]; told?: Tells }
  /** Add `text` to the end of the last message (a reminder on the newest, not yet sent, message). */
  | { kind: 'amendLast'; text: string; told?: Tells }
  /** Note on the last message which checks are left to do (StoredMessage.owes). It is never sent, so no byte changes. */
  | { kind: 'owe'; owes: Owed }
  /** Keep only the first `count` messages (/retry, /edit, /delete, /rewind). */
  | { kind: 'cut'; count: number }
  /**
   * Take back the last message, which no request has carried yet (an empty reply, stored when it came back and
   * dropped before the next request). Nothing sent changes, so the lineage and the memos stay.
   */
  | { kind: 'dropLast' }
  /**
   * Remove the first `cut` messages. With `pinned`, they were summarised into those facts (compaction); without, they
   * are dropped and any earlier summary is kept. Kept turns lose older tool output (keptTurns, sized by `tokensOf`).
   * `basis` is the generation the summary was asked for at: anything else is stale.
   */
  | {
      kind: 'compact';
      basis: number;
      cut: number;
      pinned?: PinnedFacts;
      tokensOf: (m: Message) => number;
    }
  /** Replace messages without changing their number (trim tool output, prune images). */
  | { kind: 'rewrite'; basis?: number; map: (messages: readonly StoredMessage[]) => StoredMessage[] }
  /** Go back to how the conversation was at `to`, one of its own earlier views: the room made since was of no use. */
  | { kind: 'restore'; to: View };

export type Applied = { ok: true; view: View; dropped: StoredMessage[] } | { ok: false; reason: 'stale' };

const NO_PINNED: PinnedFacts = Object.freeze({
  task: '',
  constraints: [],
  decisions: [],
  files: [],
  progress: '',
}) as PinnedFacts;

/**
 * Lineages and generations are drawn from shared counters, so two conversations (before and after /clear) never
 * share one: a basis or lineage taken from the old conversation can never match the new one.
 */
let lineages = 0;
let generations = 0;

interface State {
  messages: readonly StoredMessage[];
  summary: string;
  pinned: PinnedFacts;
  away: number;
  turns: number;
  known: boolean;
  told: Record<Memo, { text: string; at: number } | undefined>;
  generation: number;
  lineage: number;
}

export class Conversation {
  private state: State;
  private current: View;
  private detached = false;

  private constructor(state: State) {
    this.state = state;
    this.current = viewOf(state);
  }

  /**
   * A conversation from what was saved (none: a new, empty one). Never throws on old data: it moves the summary of
   * the oldest saves out of their leading `[summary]` system message, answers a tool call left without results (a
   * session saved while a tool ran), gives each user message of a save that predates stored kinds its kind (kindOf),
   * and works out whether the positions of a save without the compaction count can be trusted.
   * `newestCheckpointCount` is the position the newest saved checkpoint recorded.
   */
  static load(saved?: SavedConversation, o: { newestCheckpointCount?: number } = {}): Conversation {
    let messages: StoredMessage[] = Array.isArray(saved?.messages)
      ? saved.messages.map((m) => withReadReasoning(withKind(m)))
      : [];
    let summary = typeof saved?.summary === 'string' ? saved.summary : '';
    const first = messages[0];
    // Sessions saved before summaries moved into history kept them as a leading system message.
    const legacy =
      first?.role === 'system' && typeof first.content === 'string' && first.content.startsWith('[summary]');
    if (legacy) {
      summary = first.content.slice(9).trim();
      messages = messages.slice(1);
      const u = messages.findIndex((m) => m.role === 'user');
      if (u >= 0) messages[u] = { ...messages[u], content: withSummary(summary, messages[u].content) };
    }
    messages.push(...danglingResults(messages));
    let away = 0;
    let turns = 0;
    let known = true;
    if (saved?.compacted) {
      away = saved.compacted.away;
      turns = saved.compacted.turns;
    } else if (saved?.compacted === null) {
      // Saved without the count: one that never compacted has none to lose, and one that did holds a summary. A
      // newest checkpoint past the end means an older quail dropped turns with no summary to tell (#211). Only the
      // newest: a row saved before /clear started the checkpoints over (#215) holds those of the conversation before
      // it, which a shorter new one never reaches.
      const summarised = legacy || !!summary || messages.some((m) => LEADING_SUMMARY.test(m.content));
      const beyond = o.newestCheckpointCount !== undefined && o.newestCheckpointCount > messages.length;
      known = !summarised && !beyond;
    }
    return new Conversation({
      messages: freezeAll(messages),
      summary,
      pinned: saved?.pinned ?? NO_PINNED,
      away,
      turns,
      known,
      told: { ...NO_MEMOS },
      generation: ++generations,
      lineage: ++lineages,
    });
  }

  get view(): View {
    return this.current;
  }

  /** The messages for whatever reads them outside quail, without the reasoning that only its own model gets back. */
  forReaders(): StoredMessage[] {
    return this.current.messages.map(withoutReasoning);
  }

  /**
   * This conversation as it is saved now, after another window went on with it (Session.catchUp). Messages that were
   * only added there are added here, after bytes that stay as they were sent; anything else (a cut, a compaction) makes
   * it the saved conversation, loaded whole. `saved` has its images put back (sessionImages).
   */
  goneOn(saved: SavedConversation, o: { newestCheckpointCount?: number } = {}): Conversation {
    const theirs = Conversation.load(saved, o);
    const added = addedSince(this.current, theirs.view);
    if (!added) return theirs;
    // What the model was told last (the git status, the reminder) was told by the other side: say it again.
    this.apply({ kind: 'append', messages: added, told: { git: '', reminder: '', projectChanges: '' } });
    return this;
  }

  /**
   * The same conversation for the Session a mode switch makes. This reference is detached: any later `apply` on it
   * throws, which catches a stale Session or UI closure writing to a conversation that has moved on.
   */
  handOver(): Conversation {
    this.assertLive();
    this.detached = true;
    return new Conversation(this.state);
  }

  apply(c: Change): Applied {
    this.assertLive();
    const s = this.state;
    switch (c.kind) {
      case 'append': {
        const unkinded = c.messages.find((m) => m.role === 'user' && !m.kind);
        if (unkinded) throw new Error(`a user message was appended without a kind: ${unkinded.content.slice(0, 60)}`);
        const added = this.carrySummary(c.messages);
        const messages = freezeAll([...s.messages, ...added]);
        return this.commit({ ...s, messages, told: recordTold(s.told, c.told, messages.length) }, false, []);
      }
      case 'amendLast': {
        const last = s.messages.at(-1);
        if (!last) throw new Error('amendLast on an empty conversation');
        const messages = c.text
          ? freezeAll([...s.messages.slice(0, -1), withText(last, (content) => content + c.text)])
          : s.messages;
        return this.commit({ ...s, messages, told: recordTold(s.told, c.told, messages.length) }, false, []);
      }
      case 'owe': {
        const last = s.messages.at(-1);
        if (!last) throw new Error('owe on an empty conversation');
        const messages = freezeAll([...s.messages.slice(0, -1), { ...last, owes: c.owes }]);
        return this.commit({ ...s, messages }, false, []);
      }
      case 'cut': {
        if (!Number.isInteger(c.count) || c.count < 0 || c.count > s.messages.length)
          throw new Error(`cut to ${c.count} of ${s.messages.length} messages`);
        const dropped = s.messages.slice(c.count);
        return this.commit({ ...s, messages: s.messages.slice(0, c.count) }, true, dropped);
      }
      case 'dropLast': {
        const last = s.messages.at(-1);
        if (!last) throw new Error('dropLast on an empty conversation');
        return this.commit({ ...s, messages: freezeAll(s.messages.slice(0, -1)) }, false, [last]);
      }
      case 'compact': {
        if (!Number.isInteger(c.cut) || c.cut < 0 || c.cut > s.messages.length)
          throw new Error(`compact at ${c.cut} of ${s.messages.length} messages`);
        if (c.basis !== s.generation) return { ok: false, reason: 'stale' };
        const pinned = c.pinned ?? s.pinned;
        const summary = c.pinned ? renderPinned(c.pinned) : s.summary;
        const gone = s.messages.slice(0, c.cut);
        const tail = s.messages.slice(c.cut);
        // What comes before the kept replies changes, so their models take none of their reasoning back (carriedReasoning).
        const tailLeft = c.cut || summary ? tail.map(withReasoningGone) : tail;
        const kept: StoredMessage[] = summary && tail.length ? keptTurns(tailLeft, summary, c.tokensOf) : [...tailLeft];
        const owes = tail.some((m) => m.owes) ? undefined : owedIn(gone);
        if (owes && kept.length) kept[0] = { ...kept[0], owes };
        const next: State = {
          ...s,
          messages: freezeAll(kept),
          summary,
          pinned,
          away: s.away + c.cut,
          turns: s.turns + ownerTurnCount(gone),
        };
        return this.commit(next, true, gone);
      }
      case 'rewrite': {
        if (c.basis !== undefined && c.basis !== s.generation) return { ok: false, reason: 'stale' };
        const messages = c.map(s.messages);
        if (messages.length !== s.messages.length)
          throw new Error(`a rewrite changed ${s.messages.length} messages into ${messages.length}`);
        // Nothing replaced is no change: the prefix still stands.
        if (messages.every((m, i) => m === s.messages[i])) return { ok: true, view: this.current, dropped: [] };
        return this.commit({ ...s, messages: freezeAll(messages) }, true, []);
      }
      case 'restore': {
        const { messages, summary, pinned, numbering } = c.to;
        return this.commit({ ...s, messages, summary, pinned, ...numbering }, true, []);
      }
    }
  }

  private commit(next: State, rewrites: boolean, dropped: readonly StoredMessage[]): Applied {
    this.state = {
      ...next,
      generation: ++generations,
      // The bytes that carried a memo may be gone, so the next message carries them again.
      ...(rewrites ? { lineage: ++lineages, told: { ...NO_MEMOS, projectFiles: stillCarried(next) } } : {}),
    };
    this.current = viewOf(this.state);
    return { ok: true, view: this.current, dropped: [...dropped] };
  }

  /**
   * `added`, with the summary in front of its first user message when no message carries it any more: a cut took the
   * one that did (/delete, /edit or /rewind back to the first kept turn), or the conversation was saved empty and
   * resumed. So the summary is on the first message again and there is never more than one.
   */
  private carrySummary(added: StoredMessage[]): StoredMessage[] {
    const { summary, messages } = this.state;
    if (!summary || messages.some((m) => LEADING_SUMMARY.test(m.content))) return added;
    const u = added.findIndex((m) => m.role === 'user');
    if (u < 0) return added;
    return added.map((m, i) => (i === u ? { ...m, content: withSummary(summary, m.content) } : m));
  }

  private assertLive() {
    if (this.detached) throw new Error('this conversation was handed over to another session');
  }
}

/**
 * The results a tool call left without any needs (quit, a closed terminal or an interrupt mid-call): servers reject
 * a call with no result, so each gets the interrupted result a cancelled turn gives. Only the newest assistant turn
 * can owe any.
 */
export function danglingResults(messages: readonly Message[]): StoredMessage[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const results = messages.slice(i + 1).filter((x) => x.role === 'tool').length;
      return m.tool_calls
        .slice(results)
        .map((call) => ({ role: 'tool', content: INTERRUPTED_BY_USER, tool_name: call.function.name }));
    }
    if (m.role === 'user') return [];
  }
  return [];
}

/** The messages `theirs` has after all of `mine`, or undefined when it is not `mine` with something added. */
function addedSince(mine: View, theirs: View): StoredMessage[] | undefined {
  // A summary no message carries goes on the next message added (carrySummary), and theirs has it already.
  if (mine.summary && !mine.messages.some((m) => LEADING_SUMMARY.test(m.content))) return undefined;
  const start = (v: View) => JSON.stringify([v.summary, v.numbering]);
  const asSaved = (m: StoredMessage) => JSON.stringify({ ...m, images: undefined });
  if (start(mine) !== start(theirs) || mine.messages.length > theirs.messages.length) return undefined;
  const same = mine.messages.every((m, i) => asSaved(m) === asSaved(theirs.messages[i]));
  return same ? theirs.messages.slice(mine.messages.length) : undefined;
}

/** A loaded message with its kind: a user message saved before kinds were stored gets one from its text. */
function withKind(m: StoredMessage): StoredMessage {
  const kind = kindOf(m);
  return kind && m.kind !== kind ? { ...m, kind } : m;
}

function recordTold(told: State['told'], tells: Tells | undefined, at: number): State['told'] {
  if (!tells) return told;
  const next = { ...told };
  for (const key of Object.keys(tells) as Memo[]) {
    const text = tells[key];
    if (text === undefined) continue;
    next[key] = text ? { text, at } : undefined;
  }
  return next;
}

/** The project-files memo when a message still holds the block it names (see the module comment). */
function stillCarried(s: State): State['told']['projectFiles'] {
  const memo = s.told.projectFiles;
  return memo && s.messages.some((m) => m.role === 'user' && alwaysHolds(m, memo.text)) ? memo : undefined;
}

/** Messages are frozen as they enter, so code that changes one in place (and so a sent byte) fails loudly. */
function freezeAll(messages: StoredMessage[]): readonly StoredMessage[] {
  for (const m of messages) Object.freeze(m);
  return Object.freeze(messages);
}

function viewOf(s: State): View {
  const told = Object.freeze({
    reminder: s.told.reminder && Object.freeze({ ...s.told.reminder }),
    git: s.told.git && Object.freeze({ ...s.told.git }),
    projectFiles: s.told.projectFiles && Object.freeze({ ...s.told.projectFiles }),
    projectChanges: s.told.projectChanges && Object.freeze({ ...s.told.projectChanges }),
  });
  return Object.freeze({
    generation: s.generation,
    lineage: s.lineage,
    messages: s.messages,
    summary: s.summary,
    pinned: s.pinned,
    numbering: Object.freeze({ away: s.away, turns: s.turns, known: s.known }),
    told,
    saved: {
      messages: s.messages as Message[],
      summary: s.summary,
      pinned: s.pinned,
      // Unknown stays unknown: saving 0 would claim positions this conversation can't vouch for.
      compacted: s.known ? { away: s.away, turns: s.turns } : null,
    },
    position: (index = s.messages.length) => index + s.away,
    indexAt: (position: number) => {
      // A damaged saved checkpoint count names no message.
      if (!Number.isSafeInteger(position) || position < 0) return undefined;
      const index = position - s.away;
      if (index > s.messages.length) return undefined;
      if (s.away > 0 && index < 1) return undefined;
      return index;
    },
  });
}
