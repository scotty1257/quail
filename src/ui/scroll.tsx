import { Box, type DOMElement, measureElement, renderToString, Text } from 'ink';
import { type ReactNode, type Ref, useEffect, useRef, useState } from 'react';
import { wheel } from './mouse';
import { theme } from './theme';
import { itemsToRender, type ScrollMove, selectRows, type ViewItem } from './viewport';

/**
 * The fullscreen transcript's scrolling. Finished items are rendered to text once (cached per item key) and only the
 * rows that can be on screen are handed to Ink: Ink re-measures every mounted character on every frame, and the
 * spinner ticks often. The view is bottom-anchored; `scroll` is how many rows it is above the bottom.
 *
 * `keyOf` names an item's rendering (its id plus whatever changes how it looks: width, fold state); `render` draws one
 * item as a component. With `enabled` false (inline mode) the hook measures and converts nothing.
 */
export function useViewport<T extends { id: number }>({
  enabled,
  items,
  rows,
  columns,
  keyOf,
  render,
  isLive = () => false,
}: {
  enabled: boolean;
  items: T[];
  rows: number;
  columns: number;
  keyOf: (it: T) => string;
  render: (it: T) => ReactNode;
  /** Items that animate: kept mounted as components while in view (see `ViewItem.live`). */
  isLive?: (it: T) => boolean;
}) {
  const [scroll, setScroll] = useState(0);
  const viewportRef = useRef<DOMElement>(null);
  const contentRef = useRef<DOMElement>(null);
  // `content` is the full height: transcript rows plus the live part, measured after each render.
  const dims = useRef({ view: 0, content: 0 });
  const mountedRows = useRef(0);
  const transcriptRows = useRef(0);
  useEffect(() => {
    if (!enabled || !viewportRef.current || !contentRef.current) return;
    const view = measureElement(viewportRef.current).height;
    const live = measureElement(contentRef.current).height - mountedRows.current;
    const content = transcriptRows.current + Math.max(0, live);
    const prev = dims.current;
    dims.current = { view, content };
    // Scrolled up while new output arrives: hold the view still instead of drifting with it.
    if (scroll > 0 && content > prev.content && prev.content > 0) setScroll((x) => x + content - prev.content);
    const max = Math.max(0, content - view);
    if (scroll > max) setScroll(max);
  });
  const top = () => Math.max(0, dims.current.content - dims.current.view);
  const scrollBy = (d: number) => setScroll((x) => Math.max(0, Math.min(x + d, top())));
  // biome-ignore lint/correctness/useExhaustiveDependencies: scrollBy only reads a ref and the state setter
  useEffect(() => {
    if (!enabled) return;
    const onWheel = (d: number) => scrollBy(d);
    wheel.on('scroll', onWheel);
    return () => void wheel.off('scroll', onWheel);
  }, [enabled]);

  /** Apply a scroll key's move. */
  const move = (m: ScrollMove) => {
    if ('by' in m) return scrollBy(m.by);
    setScroll(m.to === 'top' ? top() : 0);
  };
  /** A page: the view's height less two rows of overlap. */
  const page = () => Math.max(1, dims.current.view - 2);

  // Each finished item as rows of text, cached by its key. renderToString can't run while Ink is rendering (they
  // share the layout engine), so new items are converted just after, and until then they're shown as ordinary
  // components. Only items within a screen of the view are converted: after a resize or ctrl+o the rest keep their
  // last height as an estimate and are converted when the view scrolls near them.
  const rowCache = useRef(new Map<string, string[]>());
  const heights = useRef(new Map<number, number>());
  const viewItems = (): ViewItem<T>[] =>
    items.map((it) => ({
      item: it,
      rows: rowCache.current.get(keyOf(it)),
      estimate: heights.current.get(it.id),
      live: isLive(it),
    }));
  const viewNeed = () => scroll + Math.max(dims.current.view, rows || 24) + 1;
  const [, setRowsReady] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const missing = itemsToRender(viewItems(), viewNeed() + Math.max(dims.current.view, rows || 24));
    if (!missing.length) return;
    const t = setImmediate(() => {
      if (rowCache.current.size > 5000) rowCache.current.clear();
      for (const it of missing) {
        const lines = renderToString(render(it), { columns: columns || 80 }).split('\n');
        rowCache.current.set(keyOf(it), lines);
        heights.current.set(it.id, lines.length);
      }
      setRowsReady((v) => v + 1);
    });
    return () => clearImmediate(t);
  });

  /**
   * The transcript as mounted this frame: only the rows that can be visible (the view's height plus how far it is
   * scrolled up; the live part below them covers part of that, so this is never short). Call it once per render.
   */
  const transcript = (): ReactNode[] => {
    const sel = selectRows(viewItems(), viewNeed());
    transcriptRows.current = sel.total;
    mountedRows.current = sel.mounted;
    return sel.parts.map((p, i) => (p.kind === 'rows' ? <Text key={`rows-${i}`}>{p.text}</Text> : render(p.item)));
  };

  return { scroll, setScroll, move, page, viewportRef, contentRef, transcript };
}

/** The line under a scrolled-up fullscreen view: how much is below and how to get back. */
export function ScrollHint({ scroll }: { scroll: number }) {
  if (scroll <= 0) return null;
  return (
    <Box paddingX={2} justifyContent="center">
      <Text wrap="truncate-end">
        <Text color={theme.accent}>{'↓ '}</Text>
        <Text color={theme.muted}>
          {scroll} more line{scroll === 1 ? '' : 's'} below
        </Text>
        <Text color={theme.faint}> · option/shift+↓ or PgDn to scroll · enter: bottom</Text>
      </Text>
    </Box>
  );
}

/**
 * The fullscreen transcript's frame. While the conversation fits it starts at the top, under the title bar, with the
 * banner first; once it overflows, the bottom stays in view and `scroll` lifts it. The spacer after the content takes
 * the spare rows: with none spare it is zero rows high and `flex-end` keeps the newest output on screen.
 */
export function ViewportFrame({
  viewportRef,
  contentRef,
  scroll,
  children,
}: {
  viewportRef?: Ref<DOMElement>;
  contentRef?: Ref<DOMElement>;
  scroll: number;
  children?: ReactNode;
}) {
  return (
    <Box
      ref={viewportRef}
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      overflow="hidden"
      justifyContent="flex-end"
    >
      <Box ref={contentRef} flexDirection="column" flexShrink={0} marginBottom={-scroll}>
        {children}
      </Box>
      <Box flexGrow={1} />
    </Box>
  );
}
