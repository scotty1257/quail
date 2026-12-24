import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type FakeNode, installFakeWindow } from './fake-dom';

/*
 * Math in the web and desktop client: the Markdown renderer hands math tokens to MathView, which typesets them with
 * KaTeX into an element it owns (a running page, on the fake document) and shows the source as code when KaTeX can't
 * read it.
 */

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let Markdown: typeof import('../web/src/markdown').Markdown;
let mathLength: typeof import('../web/src/math').mathLength;
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Markdown } = await import('../web/src/markdown'));
  ({ mathLength } = await import('../web/src/math'));
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

async function mount(text: string): Promise<FakeNode> {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as HTMLElement);
  mounted.push({ root, node });
  await act(async () => root.render(createElement(Markdown, { text })));
  return node;
}

/** Every element under `node` with `cls` among its classes. */
function byClass(node: FakeNode, cls: string): FakeNode[] {
  const found: FakeNode[] = [];
  const visit = (n: FakeNode) => {
    if (n.nodeType === 1 && n.className.split(/\s+/).includes(cls)) found.push(n);
    for (const child of n.childNodes) visit(child);
  };
  visit(node);
  return found;
}

describe('math in the web client', () => {
  it('draws math tokens as the math component, with no source left in the text', () => {
    const out = html('Area $\\pi r^2$ and \\(a_i\\).');
    expect(out).toBe(
      '<div class="md"><p dir="auto">Area <span class="math" dir="ltr"></span> and <span class="math" dir="ltr"></span>.</p></div>',
    );
  });

  it('draws a display block as a block, and $$ in a sentence as display math in place', () => {
    expect(html('$$\nE = mc^2\n$$')).toBe('<div class="md"><div class="math math-display" dir="ltr"></div></div>');
    expect(html('so $$x$$ holds')).toBe(
      '<div class="md"><p dir="auto">so <span class="math math-display" dir="ltr"></span> holds</p></div>',
    );
  });

  it('leaves prices, escaped dollars and code untouched', () => {
    expect(html('It costs $5 and $10.')).toBe('<div class="md"><p dir="auto">It costs $5 and $10.</p></div>');
    expect(html('Pay \\$5 now.')).toBe('<div class="md"><p dir="auto">Pay $5 now.</p></div>');
    expect(html('Run `echo $x$`.')).toBe(
      '<div class="md"><p dir="auto">Run <code dir="ltr">echo $x$</code>.</p></div>',
    );
  });

  it('typesets math with KaTeX in a running page', async () => {
    const node = await mount('Take $x^2$ now.');
    const [math] = byClass(node, 'math');
    expect(byClass(math, 'katex')).toHaveLength(1);
    // KaTeX's MathML copy carries the source, for screen readers and copying.
    expect(math.textContent).toContain('x^2');
    expect(byClass(node, 'math-source')).toEqual([]);
  });

  it('typesets a display block in display mode', async () => {
    const node = await mount('$$\n\\sum_{i=1}^n i\n$$');
    const [math] = byClass(node, 'math-display');
    expect(byClass(math, 'katex-display')).toHaveLength(1);
  });

  it('shows TeX KaTeX cannot read as its source, in code', async () => {
    const node = await mount('Broken $\\frac{1}{$ and $\\notacommand{x}$ here.');
    const sources = byClass(node, 'math-source');
    expect(sources.map((s) => s.textContent)).toEqual(['\\frac{1}{', '\\notacommand{x}']);
    expect(sources.every((s) => s.localName === 'code')).toBe(true);
    expect(byClass(node, 'katex')).toEqual([]);
  });

  it('typesets a formula with bars whole in a table cell, and a starred operator', async () => {
    const node = await mount('| f | g |\n|---|---|\n| $|x|$ | $\\operatorname*{argmax}_x f$ |');
    const cells: FakeNode[] = [];
    const visit = (n: FakeNode) => {
      if (n.localName === 'td') cells.push(n);
      for (const child of n.childNodes) visit(child);
    };
    visit(node);
    expect(cells.map((cell) => byClass(cell, 'katex').length)).toEqual([1, 1]);
    expect(cells[1].textContent).toContain('argmax');
    expect(byClass(node, 'math-source')).toEqual([]);
  });

  it('refuses commands that would link somewhere', async () => {
    const node = await mount('$\\href{https://evil.example}{x}$ and $\\url{https://evil.example}$');
    const all: FakeNode[] = [];
    const visit = (n: FakeNode) => {
      all.push(n);
      for (const child of n.childNodes) visit(child);
    };
    visit(node);
    expect(all.filter((n) => n.localName === 'a' || n.getAttribute('href') !== null)).toEqual([]);
  });

  it('counts typeset math by the text it put on the page, so the streaming fade lines up after it', async () => {
    expect(mathLength('y_{k+1}', false)).toBe('y_{k+1}'.length);
    const node = await mount('$y_{k+1}$');
    const [math] = byClass(node, 'math');
    expect(mathLength('y_{k+1}', false)).toBe(math.textContent.length);
    expect(node.textContent.length).toBe(mathLength('y_{k+1}', false));
  });
});
