import { useLayoutEffect, useMemo, useRef } from 'react';
import type { SavedView } from '../saved';

/*
 * A rename is typed in the conversation's own row, and the rows change under it: the list is read again whenever a
 * conversation starts, stops or is changed elsewhere. A row that moves to another group is a new row to React, and one
 * whose conversation was deleted on another device goes away. Neither may take what was typed with it.
 */

/** A rename whose row went away with the form open: the conversation, its title then, and what was typed. */
export interface CutRename {
  id: string;
  was: string;
  typed: string;
}

/** Hands a cut rename from the row that goes to the one that comes in its place (useKeptRename). */
export interface RenameKeeper {
  cut: (rename: CutRename) => void;
  /** The title to go on with in this conversation's new row, once. */
  resume: (id: string) => string | undefined;
}

/**
 * The keeper for a list's rows, held by a component that stays while they change. `onLost` is told of a rename that no
 * new row took over, unless nothing was typed. It runs after the rows' own effects: React runs those of children first.
 */
export function useRenameKeeper(onLost: (rename: CutRename) => void): RenameKeeper {
  const kept = useRef<CutRename>(undefined);
  const keeper = useMemo<RenameKeeper>(
    () => ({
      cut: (rename) => {
        kept.current = rename;
      },
      resume: (id) => {
        if (kept.current?.id !== id) return undefined;
        const { typed } = kept.current;
        kept.current = undefined;
        return typed;
      },
    }),
    [],
  );
  useLayoutEffect(() => {
    const lost = kept.current;
    kept.current = undefined;
    const typed = lost?.typed.trim();
    if (lost && typed && typed !== lost.was) onLost(lost);
  });
  return keeper;
}

/**
 * For a row: when it goes while its rename form is open, what `typed` gives is kept (undefined: no form, or it is being
 * saved), and when it comes in place of one that went, `reopen` gets that title.
 */
export function useKeptRename(
  keeper: RenameKeeper | undefined,
  conversation: { id: string; name: string },
  typed: () => string | undefined,
  reopen: (title: string) => void,
): void {
  const latest = useRef({ conversation, typed, reopen });
  latest.current = { conversation, typed, reopen };
  const { id } = conversation;
  useLayoutEffect(() => {
    const title = keeper?.resume(id);
    if (title !== undefined) latest.current.reopen(title);
    return () => {
      const now = latest.current;
      const left = now.typed();
      if (left !== undefined) keeper?.cut({ id, was: now.conversation.name, typed: left });
    };
  }, [keeper, id]);
}

/**
 * What the page says about a rename whose row is gone. The conversation was deleted when it is not among all that are
 * saved; a list that is full (`limit`) may only have lost it to newer ones.
 */
export function renameLostText(lost: CutRename, { rows, limit }: Pick<SavedView, 'rows' | 'limit'>): string {
  const isDeleted = rows !== undefined && rows.length < limit && !rows.some((row) => row.id === lost.id);
  const why = isDeleted ? 'was deleted' : 'is no longer in the list';
  return `“${lost.was}” ${why}, so its new title was not saved: ${lost.typed.trim()}`;
}
