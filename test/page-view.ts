// biome-ignore-all lint/suspicious/noExplicitAny: a page script returns any JSON value, as in test/terminal-harness.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ASTRYX, ASTRYX_CORE, CSS, NEUTRAL_THEME_CSS, ROOT } from './css';
import { inPage } from './terminal-harness';

/*
 * quail's own views in a real layout engine, with the page's stylesheets in the order the page loads them: for what a
 * rule does, which a test of the stylesheet's text can't tell (a rule on the wrong element reads just as well).
 */

const RESET = readFileSync(join(ROOT, 'node_modules', '@astryxdesign', 'core', 'src', 'reset.css'), 'utf8');
const PALETTES = readFileSync(join(ROOT, 'web', 'src', 'palettes.css'), 'utf8');
/** The page's stylesheets, in the order it loads them, for a test that draws a view with an entry of its own. */
export const STYLES = [RESET, ASTRYX_CORE, NEUTRAL_THEME_CSS, ASTRYX.replace(/@import[^;]*;/g, ''), PALETTES, CSS].join(
  '\n',
);

/**
 * `draw(name, props)` puts a view on the page and returns its box; `redraw` draws it there again with other props.
 * `followEnd` keeps a scroller at its end as the conversation does.
 */
const VIEWS = `
  import { createElement } from 'react';
  import { flushSync } from 'react-dom';
  import { createRoot } from 'react-dom/client';
  import { Markdown } from './web/src/markdown';
  import { ApprovalCard } from './web/src/views/ApprovalCard';
  import { ServerForm } from './web/src/views/ExtensionForms';
  import { CardView } from './web/src/views/CardView';
  import { DiffBody } from './web/src/views/Diff';
  import { ImageViewer } from './web/src/views/ImageViewer';
  import { Transcript } from './web/src/views/Transcript';
  export { followEnd } from './web/src/follow';
  export { setTheme } from './web/src/theme';
  const VIEWS = { ApprovalCard, CardView, DiffBody, ServerForm, ImageViewer, Markdown, Transcript };
  const roots = new WeakMap();
  export function redraw(box, name, props) {
    flushSync(() => roots.get(box).render(createElement(VIEWS[name], props)));
  }
  export function draw(name, props) {
    const box = document.createElement('div');
    document.body.append(box);
    roots.set(box, createRoot(box));
    redraw(box, name, props);
    return box;
  }`;

/** What a script can ask of the page beside `T.draw` and `wait()`: `settled()` is when nothing moves any more. */
const HELPERS = `
  document.documentElement.setAttribute('data-astryx-theme', 'neutral');
  const button = (name) =>
    [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent).startsWith(name));
  const settled = async () => {
    for (let moving = document.getAnimations(); moving.length; moving = document.getAnimations())
      await Promise.allSettled(moving.map((animation) => animation.finished));
  };
  /** The pieces of \`box\`'s text from left to right as they are drawn, whatever order they were written in. */
  const drawn = (box, pieces) => {
    const texts = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let all = '';
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      nodes.push({ node, from: all.length });
      all += node.data;
    }
    const at = (offset) => {
      const { node, from } = nodes.findLast((n) => n.from <= offset);
      return [node, offset - from];
    };
    const left = (piece) => {
      const start = all.indexOf(piece);
      if (start < 0) throw new Error('not drawn: ' + piece + ' in ' + all);
      const range = document.createRange();
      range.setStart(...at(start));
      const [node, offset] = at(start + piece.length - 1);
      range.setEnd(node, offset + 1);
      return range.getBoundingClientRect().left;
    };
    return pieces.map((piece) => [piece, left(piece)]).sort((a, b) => a[1] - b[1]).map(([piece]) => piece);
  };
  /** The same of a text box, whose words no range reaches: a copy that is drawn as the box is. */
  const drawnIn = (field, pieces) => {
    const style = getComputedStyle(field);
    const copy = document.createElement('div');
    copy.textContent = field.value;
    for (const p of ['direction', 'unicodeBidi', 'font', 'whiteSpace', 'textAlign']) copy.style[p] = style[p];
    document.body.append(copy);
    const order = drawn(copy, pieces);
    copy.remove();
    return order;
  };
`;

/** Runs `script` in a page that can draw quail's views (VIEWS), with HELPERS; returns what it returns. `body` is the page's own. */
export function inView(script: string, size?: { width: number; height: number }, body = ''): Promise<any> {
  return inPage({
    // The stylesheets are STYLES; what a view imports of its own (KaTeX's fonts) has no part in a test.
    entry: { stdin: { contents: VIEWS, resolveDir: process.cwd(), loader: 'tsx' }, loader: { '.css': 'empty' } },
    body,
    css: STYLES,
    size,
    script: `${HELPERS}\n${script}`,
  });
}
