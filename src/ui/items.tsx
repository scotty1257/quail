import { useRef } from 'react';
import type { Session } from '../agent/session';
import { isProjectMode } from '../config';
import { AssistantBlock, Banner, Inset, Notice, StatsLine, ThoughtLine, ToolLine, UserMessage } from './components';
import { flowchartsLoaded } from './flowchart';
import { renderMarkdown } from './markdown';
import type { Item } from './transcript';

/** The banner's hint line: the keys of the project modes (code and work), or how to get help elsewhere. */
export const bannerTip = (mode: string) =>
  isProjectMode(mode) ? 'shift+tab modes · @ files · ! shell · /help' : '/help for commands · esc to interrupt';

/**
 * Whether a turn is drawn trimmed: in code mode, until ctrl+o expands it. A finished tool call is one row with its
 * summary (a diff or file shows on ctrl+o; a failed call keeps its detail), and a thought is left out. A turn that
 * edits five files read as a screenful of panels and "Thought for" rows before the answer.
 */
export const compactTurns = (mode: string, expanded: boolean): boolean => mode === 'code' && !expanded;

/**
 * Whether an item animates in fullscreen and so stays a mounted component while in view, instead of being cached as
 * text: the banner, whose egg spins. Once it scrolls out of view it is unmounted and its ticker stops.
 */
export const isLiveItem = (it: Item) => it.kind === 'banner';

/**
 * A function that draws one finished transcript item. Fullscreen redraws the transcript every frame, so answers can
 * re-wrap to the current width (scrollback can't: what inline mode printed stays wrapped at the old width): an
 * answer is re-rendered from its source when the width or the fold state (ctrl+o) changes, cached per item.
 */
export function useItemRenderer({
  session,
  version,
  columns,
  width,
  expanded,
  animate = false,
}: {
  session: Session;
  version: string;
  columns: number;
  width: number;
  expanded: boolean;
  /** Spin the banner's egg. Fullscreen only: there the banner stays a live component (see `isLiveItem`). */
  animate?: boolean;
}) {
  const wraps = useRef(new Map<string, string>());
  const compact = compactTurns(session.mode, expanded);
  const rewrapped = (it: Extract<Item, { kind: 'md' }>) => {
    if (!it.source) return it.rendered;
    const key = `${it.id}:${width}:${expanded ? 1 : 0}:${flowchartsLoaded() ? 1 : 0}`;
    let r = wraps.current.get(key);
    if (r === undefined) {
      if (wraps.current.size > 2000) wraps.current.clear();
      const { sources, links } = it;
      wraps.current.set(key, (r = renderMarkdown(it.source, width, { collapse: !expanded, sources, links })));
    }
    return r;
  };
  const draw = (it: Item) => {
    switch (it.kind) {
      case 'banner':
        return (
          <Banner
            key={it.id}
            mode={session.mode}
            model={session.model}
            cwd={session.cwd}
            version={version}
            width={columns || 80}
            tip={bannerTip(session.mode)}
            animate={animate}
          />
        );
      case 'user':
        return <UserMessage key={it.id} text={it.text} />;
      case 'md':
        return <AssistantBlock key={it.id} rendered={rewrapped(it)} first={it.first} gap={compact && it.afterTool} />;
      case 'thought':
        return <ThoughtLine key={it.id} seconds={it.seconds} text={it.text} expanded={expanded} compact={compact} />;
      case 'tool':
        return (
          <ToolLine
            key={it.id}
            name={it.name}
            label={it.label}
            risk={it.risk}
            result={it.result}
            ms={it.ms}
            expanded={expanded}
            compact={compact}
            width={width}
          />
        );
      case 'notice':
        return <Notice key={it.id} text={it.text} tone={it.tone} />;
      case 'stats':
        return <StatsLine key={it.id} model={it.model} stats={it.stats} wallMs={it.wallMs} expanded={expanded} />;
    }
  };
  return (it: Item) => (it.kind === 'banner' ? draw(it) : <Inset key={it.id}>{draw(it)}</Inset>);
}
