import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Text } from '@astryxdesign/core/Text';
import { type KeyboardEvent, type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import {
  type ContextBreakdown,
  type ContextPart,
  type ContextRow,
  contextGrid,
  contextHeadline,
  contextNotes,
  contextRows,
  shareOf,
  shortTokens,
} from '../../../src/interaction/contextview';
import type { Connection } from '../connection';
import { MenuPopover } from './MenuPopover';
import { LoadError, Loading, useLoad } from './page';

/** The grid's shape: a hundred cells, so each is one percent of what quail can use. */
const GRID = { columns: 20, lines: 5 };

/** How tall the menu is, in pixels: the headline, the grid, every row and both notes without scrolling. */
const CONTEXT_MENU_HEIGHT = 500;

/**
 * Whether a conversation's context menu is open, and what opens and closes it. `used` is the engine's count: once it
 * goes (a /clear, from any client) the menu closes, because its numbers are of a conversation that is gone and so may
 * be the ring it stands at. `ask` opens it for /context, which needs no count: from then on there is always a ring,
 * an empty one if need be (`asked`).
 */
export function useContextMenu(used: number | undefined): {
  shown: boolean;
  asked: boolean;
  open: () => void;
  ask: () => void;
  close: () => void;
  button: RefObject<HTMLButtonElement | null>;
} {
  const [shown, setShown] = useState(false);
  const [asked, setAsked] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const counted = (used ?? 0) > 0;
  const [wasCounted, setWasCounted] = useState(counted);
  // Set while rendering, not in an effect, so the menu is never drawn without the ring it stands at.
  if (counted !== wasCounted) {
    setWasCounted(counted);
    if (!counted) setShown(false);
  }
  const open = useCallback(() => setShown(true), []);
  const close = useCallback(() => setShown(false), []);
  const ask = useCallback(() => {
    setAsked(true);
    setShown(true);
  }, []);
  return { shown, asked, open, ask, close, button };
}

/**
 * Where a conversation's context goes, as a menu at the ring by Send (or opened by `/context`): the same breakdown
 * the terminal's panel shows, read from the engine each time it opens. While a slash command's question waits it
 * stays shut, as the model picker does, so the two are never on screen together.
 */
export function SessionContextMenu({
  connection,
  sessionId,
  open,
  blocked,
  onClose,
  onOpen,
  anchorRef,
}: {
  connection: Pick<Connection, 'request'>;
  sessionId: string;
  open: boolean;
  /** A slash command's question is showing. */
  blocked: boolean;
  onClose: () => void;
  onOpen: () => void;
  /** The ring's button. */
  anchorRef: RefObject<HTMLElement | null>;
}): ReactNode {
  useEffect(() => {
    if (open && blocked) onClose();
  }, [open, blocked, onClose]);
  // Escape closes the menu wherever in it the focus is: while it reads there is no control to focus, so Astryx focuses
  // the dialog itself, outside the panel. The press is claimed here, as the model picker claims its own, so no Escape
  // handler further out (the dock's, which leaves an edit) acts on it too.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !open) return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
    anchorRef.current?.focus();
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it has no box; it only hears the menu's Escape.
    <div className="context-menu" onKeyDown={onKeyDown}>
      <MenuPopover
        open={open && !blocked}
        onClose={onClose}
        onOpen={onOpen}
        anchorRef={anchorRef}
        enabled={!blocked}
        label="Context"
        alignment="end"
        height={CONTEXT_MENU_HEIGHT}
        hasAutoFocus
      >
        {() => <ContextPanel connection={connection} sessionId={sessionId} />}
      </MenuPopover>
    </div>
  );
}

/** Reads the breakdown as it mounts, and shows it, or that it is coming, or why it could not be read. */
export function ContextPanel({
  connection,
  sessionId,
}: {
  connection: Pick<Connection, 'request'>;
  sessionId: string;
}): ReactNode {
  const loaded = useLoad(() => connection.request('session.context', { sessionId }), [sessionId]);
  return (
    <div className="context-panel">
      {loaded.data ? (
        <ContextDetails breakdown={loaded.data} />
      ) : loaded.error ? (
        <LoadError what="the context" error={loaded.error} onRetry={loaded.reload} />
      ) : (
        <Loading text="Reading the context…" />
      )}
    </div>
  );
}

/** The breakdown: how full the context is, the grid, a row per category that opens to its parts, and the notes. */
export function ContextDetails({ breakdown }: { breakdown: ContextBreakdown }): ReactNode {
  const rows = contextRows(breakdown);
  return (
    <>
      <Text as="p" type="body" weight="medium">
        {contextHeadline(breakdown)}
      </Text>
      <ContextGrid rows={rows} />
      <div className="context-rows">
        {rows.map((row) =>
          row.parts.length ? (
            <Collapsible
              key={row.id}
              className="context-row"
              chevronPosition="end"
              defaultIsOpen={false}
              trigger={<RowLine row={row} budget={breakdown.budget} />}
            >
              <Parts parts={row.parts} budget={breakdown.budget} label={row.name} />
              {row.id === 'messages' && breakdown.largest.length > 0 && (
                <>
                  <Text as="p" type="supporting" weight="medium" className="context-parts-heading">
                    Largest items
                  </Text>
                  <Parts parts={breakdown.largest} budget={breakdown.budget} label="Largest items" />
                </>
              )}
            </Collapsible>
          ) : (
            <div key={row.id} className="context-row context-row-plain">
              <RowLine row={row} budget={breakdown.budget} />
            </div>
          ),
        )}
      </div>
      {contextNotes(breakdown, 'Quail').map((note) => (
        <Text key={note} as="p" type="supporting">
          {note}
        </Text>
      ))}
    </>
  );
}

/** The usage grid. It is a picture of the rows under it, which say the same in words, so a screen reader skips it. */
function ContextGrid({ rows }: { rows: ContextRow[] }): ReactNode {
  return (
    <div className="context-grid" aria-hidden="true">
      {contextGrid(rows, GRID)
        .flat()
        .map((id, i) => (
          <span key={i} className={`context-cell context-${id}`} />
        ))}
    </div>
  );
}

/** A row's words: its cell as the grid draws it, its name, its tokens and their share of what quail can use. */
function RowLine({ row, budget }: { row: ContextRow; budget: number }): ReactNode {
  return (
    <span className="context-line">
      <span className={`context-cell context-${row.id}`} aria-hidden="true" />
      <span className="context-name">{row.name}</span>
      <Numbers tokens={row.tokens} budget={budget} />
    </span>
  );
}

function Numbers({ tokens, budget }: { tokens: number; budget: number }): ReactNode {
  return (
    <>
      <span className="context-number">
        {shortTokens(tokens)}
        <span className="sr-only"> tokens,</span>
      </span>
      <span className="context-number">{shareOf(tokens, budget)}</span>
    </>
  );
}

function Parts({ parts, budget, label }: { parts: ContextPart[]; budget: number; label: string }): ReactNode {
  return (
    <ul className="context-parts" aria-label={label}>
      {parts.map((part, i) => (
        // Two parts can share a name: two servers' tools, two headings.
        <li key={i} className="context-line">
          <span className="context-name">{part.name}</span>
          <Numbers tokens={part.tokens} budget={budget} />
        </li>
      ))}
    </ul>
  );
}
