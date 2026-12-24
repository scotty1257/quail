import katex from 'katex';
import 'katex/dist/katex-swap.css';
import { type ReactNode, type RefObject, useLayoutEffect, useRef, useState } from 'react';

/**
 * KaTeX's limits for text from a model: no \href, \url or \html* commands (`trust: false`), a bounded number of macro
 * expansions so a self-referencing \def can't hang the page, and no size larger than this many ems. `strict: 'ignore'`
 * typesets what LaTeX would only warn about (Unicode in math, a newline in display mode) instead of failing.
 */
const OPTIONS = { throwOnError: true, trust: false, strict: 'ignore', maxExpand: 1000, maxSize: 20 } as const;

/**
 * Typesets `tex` into `target` with KaTeX, which builds DOM nodes and sets their styles through the CSSOM: the page's
 * `style-src 'self'` allows that, where it would refuse the `style=` attributes of KaTeX's HTML string. False when
 * KaTeX can't read the TeX, with `target` left empty.
 */
export function typeset(target: HTMLElement, tex: string, display: boolean): boolean {
  try {
    katex.render(tex, target, { ...OPTIONS, displayMode: display });
    return true;
  } catch {
    target.textContent = '';
    return false;
  }
}

/** The rendered length of math already typeset, by mathKey: see mathLength. */
const typesetLengths = new Map<string, number>();
const LENGTHS_KEPT = 1000;

const mathKey = (tex: string, display: boolean) => `${display ? 'D' : 'I'}${tex}`;

/**
 * How much of the page's textContent a piece of math adds, for the offset an answer's streaming fade counts in (see
 * Markdown's Draw). The fade's cuts are read from the page's textContent, and KaTeX's text (the glyphs and a MathML
 * copy of the source) is longer than the TeX, so once a piece has been typeset its real length is used; until then,
 * and when it fell back to its source, the source's length.
 */
export function mathLength(tex: string, display: boolean): number {
  return typesetLengths.get(mathKey(tex, display)) ?? tex.length;
}

function rememberLength(tex: string, display: boolean, length: number) {
  if (typesetLengths.size >= LENGTHS_KEPT) typesetLengths.clear();
  typesetLengths.set(mathKey(tex, display), length);
}

/**
 * One piece of math from an answer, typeset by KaTeX into an element this component owns and React leaves empty.
 * `block` is a display block on lines of its own (a div); otherwise it sits in the text, inline or, for `$$…$$` in a
 * sentence, as display math. TeX KaTeX can't read shows as its source, as inline code. Math is written left to right in
 * a right-to-left sentence too, and KaTeX lays its glyphs out for that alone.
 */
export function MathView({ tex, display, block }: { tex: string; display: boolean; block?: boolean }): ReactNode {
  const ref = useRef<HTMLElement>(null);
  const [failed, setFailed] = useState<string | undefined>(undefined);
  const key = mathKey(tex, display);
  useLayoutEffect(() => {
    const target = ref.current;
    if (!target) return;
    if (typeset(target, tex, display)) rememberLength(tex, display, target.textContent?.length ?? tex.length);
    else setFailed(key);
  }, [tex, display, key]);
  if (failed === key) {
    const source = (
      <code className="math-source" dir="ltr">
        {tex}
      </code>
    );
    return block ? <p>{source}</p> : source;
  }
  const className = display ? 'math math-display' : 'math';
  return block ? (
    <div ref={ref as RefObject<HTMLDivElement>} className={className} dir="ltr" />
  ) : (
    <span ref={ref as RefObject<HTMLSpanElement>} className={className} dir="ltr" />
  );
}
