import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { TextInput } from '@astryxdesign/core/TextInput';
import { isImeKeyEvent } from '@astryxdesign/core/utils';
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopBridge } from '../desktop';
import {
  countText,
  type FindPlace,
  findMatches,
  onOpenFind,
  paintMatches,
  placeOf,
  revealAndSettle,
  startingMatch,
  stepMatch,
} from '../find';
import { NavArrowDown, NavArrowUp, Xmark } from '../icons';

/** How long the page may go on changing (a reply streaming in) before the marks and the count are brought up to date. */
const RESEARCH_MS = 200;

/** Where the page's own content is: the shell's main area, so the sidebar isn't searched, else the whole page. */
const searched = (): Element => document.querySelector('[role="main"]') ?? document.body;

/** What the bar shows: the match it is on, counted from 0, and how many there are. */
interface Found {
  at: number;
  count: number;
}

const NOTHING: Found = { at: -1, count: 0 };

/**
 * The Quail app's Find: the bar Edit ▸ Find… (⌘F) opens at the top right of the window. The first match at or below
 * the top of the view is found as you type; Enter and Find Next go on, Shift+Enter and Find Previous go back, and
 * Escape or the X closes it and gives the keyboard back to where it was. It follows the page as it changes, without
 * scrolling it. It keeps the last phrase, so Find Next works after it is closed.
 */
export function FindBar({ desktop }: { desktop: Pick<DesktopBridge, 'onCommand'> }): ReactNode {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<Found>(NOTHING);
  const bar = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  /** The latest matches and the one stood on, read by the menu's commands and the page's observer. */
  const now = useRef<{ matches: Range[]; at: number; place?: FindPlace; page?: string; query: string }>({
    matches: [],
    at: -1,
    query: '',
  });
  /** The page changed since the last search, so the matches may no longer be where they were. */
  const stale = useRef(false);
  const cameFrom = useRef<Element | null>(null);

  const stand = useCallback((matches: Range[], at: number, reveal: boolean) => {
    const match = matches[at];
    now.current = { ...now.current, matches, at, place: match && placeOf(match, at), page: location.href };
    paintMatches(matches, match);
    if (reveal && match) revealAndSettle(match, bar.current);
    setFound({ at, count: matches.length });
  }, []);

  const search = useCallback(
    (reveal: boolean) => {
      const { place, page, query: wanted } = now.current;
      // Another conversation or page: the match stood on, and its number, say nothing about this one.
      const from = page === location.href ? place : undefined;
      stale.current = false;
      const root = searched();
      const matches = findMatches(root, wanted, bar.current);
      stand(matches, startingMatch(matches, from, Math.max(0, root.getBoundingClientRect().top)), reveal);
    },
    [stand],
  );

  const step = useCallback(
    (by: 1 | -1) => {
      if (stale.current) search(false);
      const { matches, at } = now.current;
      stand(matches, stepMatch(at, by, matches.length), true);
    },
    [search, stand],
  );

  const show = useCallback(() => {
    const focused = document.activeElement;
    if (!bar.current?.contains(focused)) cameFrom.current = focused;
    setOpen(true);
    // Already open: the box takes the keyboard back with its phrase selected, as ⌘F does in every Mac app.
    input.current?.focus();
    input.current?.select();
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    now.current = { ...now.current, matches: [], at: -1, place: undefined };
    paintMatches([], undefined);
    setFound(NOTHING);
    const back = cameFrom.current;
    cameFrom.current = null;
    if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true });
  }, []);

  const isOpen = useRef(open);
  isOpen.current = open;
  useEffect(
    () =>
      desktop.onCommand((c) => {
        if (c.kind === 'find') show();
        else if (c.kind === 'findNext' || c.kind === 'findPrevious') {
          // Closed, or with nothing to look for, there is no match to go on from: the bar opens on the last phrase.
          if (!isOpen.current || !now.current.query.trim()) show();
          else step(c.kind === 'findNext' ? 1 : -1);
        }
      }),
    [desktop, show, step],
  );
  useEffect(() => onOpenFind(show), [show]);

  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    input.current?.select();
    search(true);
    let due: ReturnType<typeof setTimeout> | undefined;
    const changed = new MutationObserver((records) => {
      if (records.every((r) => bar.current?.contains(r.target))) return;
      stale.current = true;
      if (due !== undefined) return;
      due = setTimeout(() => {
        due = undefined;
        search(false);
      }, RESEARCH_MS);
    });
    // Text and what opens or folds: a class that changes as something moves is no new text.
    changed.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ['hidden', 'open', 'aria-expanded'],
    });
    return () => {
      clearTimeout(due);
      changed.disconnect();
    };
  }, [open, search]);

  if (!open) return null;
  const onKeyDown = (e: KeyboardEvent) => {
    // An input method's own Enter and Escape choose or drop what is being composed.
    if (isImeKeyEvent(e.nativeEvent)) return;
    const typing = e.target === input.current;
    if (e.key !== 'Escape' && !(e.key === 'Enter' && typing)) return;
    // The bar's own: Escape here must not stop a turn, answer an approval or close what is under it.
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') close();
    else step(e.shiftKey ? -1 : 1);
  };
  const none = found.count === 0;
  return (
    // biome-ignore lint/a11y/useSemanticElements: <search> is newer than the readers it is for; the role is the same
    <div
      role="search"
      aria-label="Find in this page"
      className="find-bar"
      ref={bar}
      data-keeps-escape
      onKeyDown={onKeyDown}
    >
      <TextInput
        ref={input}
        label="Find"
        isLabelHidden
        size="sm"
        placeholder="Find"
        value={query}
        onChange={(text) => {
          setQuery(text);
          now.current.query = text;
          search(true);
        }}
        hasSpellCheck={false}
      />
      <span className="find-count" role="status">
        {countText(query, found.at, found.count)}
      </span>
      <IconButton
        size="sm"
        variant="ghost"
        label="Previous match"
        tooltip="Previous match (⇧⌘G)"
        icon={<Icon icon={NavArrowUp} />}
        isDisabled={none}
        onClick={() => step(-1)}
      />
      <IconButton
        size="sm"
        variant="ghost"
        label="Next match"
        tooltip="Next match (⌘G)"
        icon={<Icon icon={NavArrowDown} />}
        isDisabled={none}
        onClick={() => step(1)}
      />
      <IconButton
        size="sm"
        variant="ghost"
        label="Close Find"
        tooltip="Close (Esc)"
        icon={<Icon icon={Xmark} />}
        onClick={close}
      />
    </div>
  );
}
