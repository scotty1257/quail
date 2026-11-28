import { useRef } from 'react';
import type { Session } from '../agent/session';
import { AssistantBlock, Banner, Notice, StatsLine, ThoughtLine, ToolLine, UserMessage } from './components';
import { renderMarkdown } from './markdown';
import type { Item } from './transcript';

/** The banner's hint line: the code-mode keys, or how to get help elsewhere. */
export const bannerTip = (mode: string) =>
  mode === 'code' ? 'shift+tab modes · @ files · ! shell · /help' : '/help for commands · esc to interrupt';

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
}: {
  session: Session;
  version: string;
  columns: number;
  width: number;
  expanded: boolean;
}) {
  const wraps = useRef(new Map<string, string>());
  const rewrapped = (it: Extract<Item, { kind: 'md' }>) => {
    if (!it.source) return it.rendered;
    const key = `${it.id}:${width}:${expanded ? 1 : 0}`;
    let r = wraps.current.get(key);
    if (r === undefined) {
      if (wraps.current.size > 2000) wraps.current.clear();
      wraps.current.set(key, (r = renderMarkdown(it.source, width, { collapse: !expanded })));
    }
    return r;
  };
  return (it: Item) => {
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
          />
        );
      case 'user':
        return <UserMessage key={it.id} text={it.text} />;
      case 'md':
        return <AssistantBlock key={it.id} rendered={rewrapped(it)} first={it.first} />;
      case 'thought':
        return <ThoughtLine key={it.id} seconds={it.seconds} text={it.text} expanded={expanded} />;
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
          />
        );
      case 'notice':
        return <Notice key={it.id} text={it.text} tone={it.tone} />;
      case 'stats':
        return (
          <StatsLine
            key={it.id}
            model={it.model}
            tokens={it.tokens}
            tps={it.tps}
            seconds={it.seconds}
            cached={it.cached}
            prefill={it.prefill}
            wall={it.wall}
          />
        );
    }
  };
}
