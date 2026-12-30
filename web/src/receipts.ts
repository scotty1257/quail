import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RECEIPTS_AT_ONCE } from '../../src/engine/protocol/version';
import type { EffectView } from '../../src/interaction/assistant';
import type { Block } from '../../src/interaction/blocks';
import { inOneLine } from '../../src/util/text';
import { assistantClient } from './assistantclient';
import type { Connection } from './connection';

/**
 * What a conversation's rows say of the acts its calls did for the owner (ToolResult.effect), and their Undo. The row
 * of each act in `effects` says what came of it, so the page asks for those rows (assistant.receipts by ids) when it
 * first sees them, and again for one it undid: a mail sent last week and put back since says `Put back` today.
 */

type Request = Connection['request'];

const NONE: ReadonlyMap<number, EffectView> = new Map();

/** What the transcript is given: each act's row as the engine last told it, and how to take one back. */
export interface Receipts {
  views: ReadonlyMap<number, EffectView>;
  /** Undo, or Stop for one that waits for its time. What the engine said, ready to show. */
  takeBack: (id: number) => Promise<string>;
}

/** The ids of every act the conversation's calls did, in the order they appear, each once. */
export function effectIdsIn(blocks: readonly Block[]): number[] {
  return [...new Set(blocks.flatMap((b) => (b.kind === 'tool' && b.effect !== undefined ? [b.effect] : [])))];
}

/** What an act's line says, and the button it has: none for what can't be taken back any more. */
export interface ReceiptLine {
  text: string;
  /** ✓ for one that was done. Decoration: the words say it too. */
  mark?: string;
  button?: 'Undo' | 'Stop';
}

/**
 * What came of an act, as its line in the conversation says it: the receipt for one that was done, and the state in words
 * for every other. Undo only where the desk allows taking it back (`can`), so a row undone last week has no button.
 */
export function receiptLine(e: EffectView): ReceiptLine {
  const title = inOneLine(e.shown.title);
  const why = e.why ? ` ${inOneLine(e.why)}` : '';
  const canTakeBack = e.can.includes('takeBack');
  switch (e.state) {
    case 'done':
      return {
        text: e.receipt ? inOneLine(e.receipt) : `Done: ${title}.`,
        mark: '✓',
        ...(canTakeBack && { button: 'Undo' as const }),
      };
    case 'held':
      return { text: `It has your yes and waits: ${title}.`, ...(canTakeBack && { button: 'Stop' as const }) };
    case 'undone':
      return { text: `Put back: ${title}.` };
    case 'stopped':
      return { text: `Stopped: ${title}.` };
    case 'failed':
    case 'expired':
      return { text: `Not done: ${title}.${why}` };
    case 'declined':
      return { text: `You said no: ${title}.` };
    case 'edited':
      return { text: `You changed it: ${title}.` };
    case 'sending':
      return { text: `Being done: ${title}.` };
    case 'waiting':
      return { text: `It waits for your answer: ${title}.` };
    case 'unknown':
      return { text: `Quail can't tell whether this was done: ${title}.${why}` };
  }
}

/** The ids not asked for yet, in groups the engine takes at once. */
export function idsToAsk(ids: readonly number[], asked: ReadonlySet<number>): number[][] {
  const fresh = ids.filter((id) => !asked.has(id));
  const groups: number[][] = [];
  for (let at = 0; at < fresh.length; at += RECEIPTS_AT_ONCE) groups.push(fresh.slice(at, at + RECEIPTS_AT_ONCE));
  return groups;
}

/**
 * The rows of the acts `ids` names, asked for once each in the conversation `session`, and again for one the owner took
 * back here. Without `request` (a page with no engine) there are none. A row the engine can't give (one made on another
 * Mac) stays without a line: the call's own row says what it did.
 */
export function useReceipts(request: Request | undefined, ids: readonly number[], session: string): Receipts {
  const [seen, setSeen] = useState<{ session: string; views: ReadonlyMap<number, EffectView> }>({
    session,
    views: NONE,
  });
  // A new conversation starts with none of the last one's.
  const views = seen.session === session ? seen.views : NONE;
  const asked = useRef({ session, ids: new Set<number>() });
  if (asked.current.session !== session) asked.current = { session, ids: new Set() };
  const key = ids.join(',');

  const ask = useCallback(
    async (some: readonly number[], of: string) => {
      if (!request) return;
      const { receipts } = await assistantClient.receipts(request, { ids: [...some] });
      // A reply that comes after the owner went to another conversation is not this one's.
      if (asked.current.session !== of) return;
      setSeen((was) => {
        const kept = was.session === of ? [...was.views] : [];
        return { session: of, views: new Map([...kept, ...receipts.map((r) => [r.id, r] as const)]) };
      });
    },
    [request],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for `ids`, which is a new array each render.
  useEffect(() => {
    for (const group of idsToAsk(ids, asked.current.ids)) {
      const { ids: pending } = asked.current;
      for (const id of group) pending.add(id);
      // Asked again when the rows change next, as after the link came back.
      ask(group, session).catch(() => {
        for (const id of group) pending.delete(id);
      });
    }
  }, [key, session, ask]);

  const takeBack = useCallback(
    async (id: number): Promise<string> => {
      if (!request) return 'Quail is not connected.';
      try {
        const { text } = await assistantClient.takeBack(request, { id });
        return text;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      } finally {
        await ask([id], session).catch(() => {});
      }
    },
    [request, ask, session],
  );
  return useMemo(() => ({ views, takeBack }), [views, takeBack]);
}
