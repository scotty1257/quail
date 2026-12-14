import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { type CodeToken, highlight, type TokenKind } from '../highlight';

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
  return registry && typeof Range !== 'undefined' && typeof Highlight !== 'undefined' ? registry : undefined;
}

/**
 * Colours `node`'s text with the CSS Custom Highlight API and returns the undo. The text stays one plain text node
 * (copying and screen readers see the code untouched); the `::highlight(tok-<kind>)` rules colour the ranges. Without
 * the API the code is simply uncoloured.
 */
function colour(node: Node, text: string, lang: string | undefined): () => void {
  const registry = highlightRegistry();
  if (!registry || node.childNodes.length !== 1 || node.firstChild?.nodeType !== Node.TEXT_NODE) return () => {};
  const added: { name: string; range: Range }[] = [];
  for (const { kind, start, end } of tokenRanges(highlight(text, lang))) {
    const range = new Range();
    range.setStart(node.firstChild, start);
    range.setEnd(node.firstChild, end);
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

/**
 * The text a code block draws, as the page's textContent reads it: the language over the code, then the code. The
 * copy button has no text of its own. Markdown counts it so that a streaming answer's cuts land where the page
 * measured them.
 */
export const codeBlockText = (text: string, lang: string | undefined): string => `${lang || 'text'}${text}`;

/**
 * A fenced code block: its language, a copy button and the code coloured through the Custom Highlight API. The
 * button says "Copy code", then "Copied" with a tick for a moment after it has written `text` to the clipboard.
 * `rise` (a block that arrived in an answer streaming live) is read once, when it mounts, so the block rises into
 * place once and a block that was already there never does.
 */
export function CodeBlock({ text, lang, rise = false }: { text: string; lang?: string; rise?: boolean }): ReactNode {
  const ref = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState(false);
  const [rises] = useState(rise);

  useEffect(() => (ref.current ? colour(ref.current, text, lang) : undefined), [text, lang]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = () => {
    navigator.clipboard?.writeText(text)?.then(
      () => setCopied(true),
      () => {},
    );
  };

  return (
    <div className={rises ? 'code-block rise-code' : 'code-block'}>
      <div className="code-head">
        <span className="code-lang">{lang || 'text'}</span>
        <IconButton
          size="sm"
          variant="ghost"
          label={copyLabel(copied)}
          icon={<Icon icon={copied ? 'check' : 'copy'} />}
          onClick={copy}
        />
      </div>
      <pre className="code">
        <code ref={ref} data-lang={lang || undefined}>
          {text}
        </code>
      </pre>
    </div>
  );
}
