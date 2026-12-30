import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { ToggleButton } from '@astryxdesign/core/ToggleButton';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { memo, type ReactNode, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { FlowchartImage } from '../flowchart/load';
import { useFlowchart } from '../flowchart/useflowchart';
import { type Next, useFocusAfter } from '../focus';
import { readerJumped } from '../follow';
import { type CodeToken, highlight, type TokenKind } from '../highlight';
import { Code, GitFork, WrapText } from '../icons';
import { useCopied } from '../usecopied';
import { useRunsOver } from '../usemore';
import { DrawnWords } from './DrawnWords';

/** One coloured span of a code block: its kind and its character offsets into the text. */
export interface TokenRange {
  kind: TokenKind;
  start: number;
  end: number;
}

/** The offsets of every token that has a kind, in order. Plain text tokens are skipped; they take the block's colour. */
export function tokenRanges(tokens: CodeToken[]): TokenRange[] {
  const out: TokenRange[] = [];
  let offset = 0;
  for (const token of tokens) {
    const end = offset + token.text.length;
    if (token.kind) out.push({ kind: token.kind, start: offset, end });
    offset = end;
  }
  return out;
}

/** The CSS Custom Highlight API's registry, where the browser has one. */
function highlightRegistry(): HighlightRegistry | undefined {
  const registry = globalThis.CSS?.highlights;
  return registry && typeof StaticRange !== 'undefined' && typeof Highlight !== 'undefined' ? registry : undefined;
}

/**
 * Colours `node`'s text with the CSS Custom Highlight API and returns the undo. The text stays one plain text node
 * (copying and screen readers see the code untouched); the `::highlight(tok-<kind>)` rules colour the ranges. Without
 * the API the code is simply uncoloured.
 *
 * The ranges are static: the browser goes through every live one at every change of the page, so 3,000 lines of code,
 * with some 15,000 of them, made putting as many lines in the message box take seconds. When the text changes it is
 * coloured anew.
 */
function colour(node: Node, text: string, lang: string | undefined): () => void {
  const registry = highlightRegistry();
  if (!registry || node.childNodes.length !== 1 || node.firstChild?.nodeType !== Node.TEXT_NODE) return () => {};
  const { firstChild } = node;
  const added: { name: string; range: StaticRange }[] = [];
  for (const { kind, start, end } of tokenRanges(highlight(text, lang))) {
    const range = new StaticRange({
      startContainer: firstChild,
      startOffset: start,
      endContainer: firstChild,
      endOffset: end,
    });
    const name = `tok-${kind}`;
    let entry = registry.get(name);
    if (!entry) {
      entry = new Highlight();
      registry.set(name, entry);
    }
    entry.add(range);
    added.push({ name, range });
  }
  return () => {
    for (const { name, range } of added) registry.get(name)?.delete(range);
  };
}

/** The copy button's accessible name: it says "Copied" while the tick shows, so a screen reader hears the result. */
export const copyLabel = (copied: boolean): string => (copied ? 'Copied' : 'Copy code');

/** The wrap button's name, pressed or not: `aria-pressed` says which. */
const WRAP_LABEL = 'Wrap lines';

/**
 * The text a code block draws, as the page's textContent reads it: the language over the code, then the code. The
 * buttons and their tooltips have no text of their own (DrawnWords). Markdown counts it so that a streaming answer's
 * cuts land where the page measured them.
 */
export const codeBlockText = (text: string, lang: string | undefined): string => `${lang || 'text'}${text}`;

/**
 * How many lines a block of code draws unless it is wrapped (a long one scrolls across): each newline starts a line,
 * except one at the very end, since the line after it would be empty, and the browser gives it no height.
 */
export function codeLines(text: string): number {
  if (text === '') return 0;
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n').length;
}

/**
 * The line numbers beside a block of two or more lines; a one-line block has nothing to number, and a number before
 * a command could be read as part of it. Each line is an empty span the stylesheet numbers with a counter, so the
 * numbers are no text of the page's: the block's text (what a streaming answer's cuts are measured on, see
 * codeBlockText), Copy and a selection dragged across the block all hold the code alone. They stand outside the
 * scrolling code, so they stay put as a long line scrolls, and a screen reader skips them.
 */
function LineNumbers({ text }: { text: string }): ReactNode {
  const lines = codeLines(text);
  if (lines < 2) return null;
  return (
    <div className="code-lines" aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} />
      ))}
    </div>
  );
}

/**
 * Wrap, pressed while the lines are wrapped. It goes once every line fits, which can be at a press of its own
 * (unwrapped in a window widened since), so it hands the focus on to `next`.
 */
function WrapButton(props: { wrapped: boolean; onWrap: (on: boolean) => void; next: Next }): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  useFocusAfter(button, props.next);
  return (
    <Tooltip content={<DrawnWords words={WRAP_LABEL} />}>
      <ToggleButton
        ref={button}
        size="sm"
        isIconOnly
        label={WRAP_LABEL}
        icon={<Icon icon={WrapText} />}
        isPressed={props.wrapped}
        onPressedChange={props.onWrap}
      />
    </Tooltip>
  );
}

/** Turns a flowchart's block between its drawing and its source: named for what a press shows. */
function DrawingButton({ drawn, onPress }: { drawn: boolean; onPress: () => void }): ReactNode {
  const label = drawn ? 'Show source' : 'Show drawing';
  return (
    <Tooltip content={<DrawnWords words={label} />}>
      <IconButton
        size="sm"
        variant="ghost"
        label={label}
        icon={<Icon icon={drawn ? Code : GitFork} />}
        onClick={onPress}
      />
    </Tooltip>
  );
}

/** How far a drawing shrinks to fit before it scrolls: its 16px words are still 12px then. */
const DRAWING_SHRINKS_TO = 0.75;

/**
 * A flowchart's drawing, at its own size or a little under it, in a box that scrolls across when that is still wider
 * than the answer. An image: nothing the model wrote in the chart can run, load or be pressed.
 */
function Drawing({ image }: { image: FlowchartImage }): ReactNode {
  return (
    <div className="flowchart">
      <img
        src={image.src}
        width={image.width}
        height={image.height}
        style={{ minWidth: image.width * DRAWING_SHRINKS_TO }}
        alt="Flowchart"
      />
    </div>
  );
}

/**
 * A fenced code block: its language, its buttons, and the code coloured through the Custom Highlight API with its line
 * numbers beside it. Copy says "Copy code", then "Copied" with a tick for a moment after it has written `text` to the
 * clipboard. Wrap is there while a line runs past the edge, and while the lines are wrapped, to undo it; the numbers go
 * meanwhile, since they would no longer stand beside their lines.
 *
 * `chart` (a flowchart's text, see flowchartSource) is drawn in the code's place, once it could be. The code stays in
 * the page, hidden, so the block's text is the same either way (codeBlockText), and a button turns between the two.
 *
 * `rise` (a block that arrived in an answer streaming live) is read once, when it mounts, so the block rises into place
 * once and a block that was already there never does. Memoised: an answer that streams on after its code is drawn again
 * for every word, and the finished blocks in it stay as they are.
 */
export const CodeBlock = memo(function CodeBlock({
  text,
  lang,
  rise = false,
  chart,
}: {
  text: string;
  lang?: string;
  rise?: boolean;
  chart?: string;
}): ReactNode {
  const ref = useRef<HTMLElement>(null);
  const block = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLPreElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const [copied, onCopied] = useCopied();
  const [wrapped, setWrapped] = useState(false);
  const image = useFlowchart(chart);
  const [sourceShown, setSourceShown] = useState(false);
  const drawn = image !== undefined && !sourceShown;
  const runsOver = useRunsOver(box, wrapped || drawn);
  const [rises] = useState(rise);

  useEffect(() => (ref.current ? colour(ref.current, text, lang) : undefined), [text, lang]);

  // Drawn at once, so that the page hears the block grew for its reader before it would move to keep its end in view,
  // and the button pressed with it.
  const change = (set: () => void) => {
    flushSync(set);
    if (block.current) readerJumped(block.current);
  };
  const wrap = (on: boolean) => change(() => setWrapped(on));

  const copy = () => {
    navigator.clipboard?.writeText(text)?.then(onCopied, () => {});
  };

  return (
    <div
      ref={block}
      className={rises ? 'code-block rise-code' : 'code-block'}
      dir="ltr"
      data-wrapped={wrapped ? '' : undefined}
    >
      <div className="code-head">
        <span className="code-lang">{lang || 'text'}</span>
        <div className="code-tools">
          {!drawn && (wrapped || runsOver) && (
            <WrapButton wrapped={wrapped} onWrap={wrap} next={() => copyButton.current} />
          )}
          {image && <DrawingButton drawn={drawn} onPress={() => change(() => setSourceShown(drawn))} />}
          <Tooltip content={<DrawnWords words={copyLabel(copied)} />}>
            <IconButton
              ref={copyButton}
              size="sm"
              variant="ghost"
              label={copyLabel(copied)}
              icon={<Icon icon={copied ? 'check' : 'copy'} />}
              onClick={copy}
            />
          </Tooltip>
        </div>
      </div>
      {drawn && <Drawing image={image} />}
      <div className="code-body" hidden={drawn}>
        {!wrapped && <LineNumbers text={text} />}
        <pre className="code" ref={box}>
          <code className="code-text" ref={ref} data-lang={lang || undefined}>
            {text}
          </code>
        </pre>
      </div>
    </div>
  );
});
