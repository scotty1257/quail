import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { codeBlockText } from '../web/src/views/CodeBlock';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';
import { inView } from './page-view';

/*
 * Wrap on a code block: a running page on the fake document for when it is offered and what it leaves alone, and a
 * real layout engine for which lines run past the edge and what the block looks like wrapped.
 */

const CODE = 'const a = 1;\nconst b = "a line that runs past the edge";\n';

describe('Wrap beside Copy', () => {
  let win = installFakeWindow();
  let createRoot: typeof import('react-dom/client').createRoot;
  let CodeBlock: typeof import('../web/src/views/CodeBlock').CodeBlock;
  const mounted: Root[] = [];
  /** What the page watches for a change of size, by element. */
  let watched = new Map<unknown, () => void>();
  /** How often the widths of a box were read. */
  let reads = 0;

  beforeAll(async () => {
    ({ createRoot } = await import('react-dom/client'));
    ({ CodeBlock } = await import('../web/src/views/CodeBlock'));
  });

  beforeEach(() => {
    win = installFakeWindow();
    watched = new Map();
    reads = 0;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly seen: unknown[] = [];
        constructor(private readonly fire: () => void) {}
        observe(el: unknown) {
          this.seen.push(el);
          watched.set(el, this.fire);
        }
        disconnect() {
          for (const el of this.seen) watched.delete(el);
        }
      },
    );
  });

  afterEach(async () => {
    for (const root of mounted.splice(0)) await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  async function block(text = CODE) {
    const node = win.document.createElement('div');
    win.document.body.appendChild(node);
    const root = createRoot(node as unknown as Element);
    mounted.push(root);
    const draw = (code: string) => act(async () => root.render(createElement(CodeBlock, { text: code, lang: 'ts' })));
    await draw(text);
    const pre = node.querySelector('pre') as FakeNode;
    const button = (name: string) => node.querySelector(`[aria-label="${name}"]`);
    return {
      node,
      draw,
      pre,
      wrap: () => button('Wrap lines'),
      copy: () => button('Copy code'),
      press: (at: FakeNode | null) => act(async () => void at?.dispatchEvent(new FakeEvent('click'))),
      /** Lays the block out with its longest line this wide in a box of 300, and tells whoever watches it. */
      layOut: (longest: number, changed: FakeNode | null = pre) => {
        Object.defineProperties(pre, {
          scrollWidth: { configurable: true, get: () => ++reads && Math.max(longest, 300) },
          clientWidth: { configurable: true, get: () => 300 },
        });
        return act(async () => watched.get(changed)?.());
      },
    };
  }

  it('is offered once a line runs past the edge, and goes when none does', async () => {
    const b = await block();
    expect(b.wrap()).toBeNull();
    await b.layOut(300);
    expect(b.wrap()).toBeNull();
    await b.layOut(420);
    expect(b.wrap()?.getAttribute('aria-pressed')).toBe('false');
    // The browser rounds the two widths apart by a fraction.
    await b.layOut(301);
    expect(b.wrap()).toBeNull();
    // The code's own box is watched too: a longer line in a box that stays as it is changes only that.
    await b.layOut(420, b.pre.querySelector('code'));
    expect(b.wrap()).not.toBeNull();
  });

  it('takes the line numbers away while it wraps, and brings them back', async () => {
    const b = await block();
    await b.layOut(420);
    expect(b.node.querySelector('.code-lines')).not.toBeNull();
    await b.press(b.wrap());
    expect(b.wrap()?.getAttribute('aria-pressed')).toBe('true');
    expect(b.node.querySelector('.code-block')?.hasAttribute('data-wrapped')).toBe(true);
    expect(b.node.querySelector('.code-lines')).toBeNull();
    await b.press(b.wrap());
    expect(b.wrap()?.getAttribute('aria-pressed')).toBe('false');
    expect(b.node.querySelector('.code-block')?.hasAttribute('data-wrapped')).toBe(false);
    expect(b.node.querySelector('.code-lines')).not.toBeNull();
  });

  it('stays while the code is wrapped, though no line runs past the edge then, as the same button', async () => {
    const b = await block();
    await b.layOut(420);
    const button = b.wrap();
    expect(button).not.toBeNull();
    await b.press(button);
    await b.layOut(300);
    expect(b.wrap()).toBe(button);
    // Pressed off, it is there until the page has been laid out again and says whether a line runs over.
    await b.press(button);
    expect(b.wrap()).toBe(button);
    await b.layOut(300);
    expect(b.wrap()).toBeNull();
  });

  it('gives the focus to Copy when it goes holding it, and leaves it with whoever else has it', async () => {
    const b = await block();
    const focused = () => win.document.activeElement?.getAttribute('aria-label');
    const other = win.document.createElement('button');
    other.setAttribute('aria-label', 'Other');
    win.document.body.appendChild(other);
    for (const [holder, next] of [
      ['Wrap lines', 'Copy code'],
      ['Other', 'Other'],
    ]) {
      await b.layOut(420);
      await b.press(b.wrap());
      // The window is widened until every line fits, and the lines are unwrapped.
      await b.layOut(300);
      win.document.querySelector(`[aria-label="${holder}"]`)?.focus();
      await b.press(b.wrap());
      expect(focused()).toBe(holder);
      await b.layOut(300);
      expect(b.wrap()).toBeNull();
      expect(focused()).toBe(next);
    }
  });

  it('copies the same text wrapped as not', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const b = await block();
    await b.layOut(420);
    await b.press(b.wrap());
    await b.press(b.copy());
    expect(writeText).toHaveBeenCalledExactlyOnceWith(CODE);
  });

  it("adds no text to the block's, which a streaming answer's cuts are measured on", async () => {
    const b = await block();
    await b.layOut(420);
    expect(b.node.textContent).toBe(codeBlockText(CODE, 'ts'));
    await b.press(b.wrap());
    expect(b.node.textContent).toBe(codeBlockText(CODE, 'ts'));
  });

  it('measures nothing as the code streams on, only when the browser says that a size changed', async () => {
    const b = await block();
    await b.layOut(420);
    const measured = reads;
    for (let i = 1; i < 20; i++) await b.draw(`${CODE}${'x'.repeat(i)}`);
    expect(reads).toBe(measured);
    expect(b.wrap()).not.toBeNull();
    // Nor while it is wrapped, when nothing it could read would change what is offered.
    await b.press(b.wrap());
    await b.layOut(300);
    expect(reads).toBe(measured);
  });

  it('is named in a tooltip, as Copy is, in words the stylesheet draws', async () => {
    const b = await block();
    await b.layOut(420);
    const words = b.node.querySelectorAll('.drawn-words').map((at) => at.getAttribute('data-words'));
    expect(words).toEqual(['Wrap lines', 'Copy code']);
  });
});

describe.runIf(process.platform === 'darwin')('a code block laid out', { timeout: 60_000 }, () => {
  /** In a phone's width: `text` in a box, and what the block looks like there now. */
  const LAID_OUT = `
    const draw = async (text) => {
      const box = T.draw('Markdown', { text });
      await wait();
      return box;
    };
    const named = (box, name) => box.querySelector('[aria-label="' + name + '"]');
    const look = (box) => {
      const pre = box.querySelector('pre');
      const copy = named(box, 'Copy code').getBoundingClientRect();
      const wrap = named(box, 'Wrap lines');
      return {
        wrap: wrap ? wrap.getAttribute('aria-pressed') : null,
        over: pre.scrollWidth > pre.clientWidth,
        height: Math.round(pre.getBoundingClientRect().height),
        head: Math.round(box.querySelector('.code-head').getBoundingClientRect().height),
        copy: [Math.round(copy.left), Math.round(copy.top - box.getBoundingClientRect().top)],
        inks: new Set([...box.querySelectorAll('.code-tools svg')].map((icon) => getComputedStyle(icon).color)).size,
      };
    };
  `;
  const PHONE = { width: 375, height: 700 };
  const LONG = 'const spelled = "a line of code that is a good deal longer than a phone is wide";';

  it('offers Wrap where a line runs past the edge, with the head as it was, and wraps every line inside it', async () => {
    const got = await inView(
      `${LAID_OUT}
      const short = await draw('\`\`\`ts\\nconst a = 1;\\nconst b = 2;\\n\`\`\`');
      const long = await draw('\`\`\`ts\\nconst a = 1;\\n${LONG}\\n\`\`\`');
      const unbroken = await draw('\`\`\`\\n${'x'.repeat(200)}\\n\`\`\`');
      const before = [look(short), look(long), look(unbroken)];
      for (const box of [long, unbroken]) named(box, 'Wrap lines').click();
      await wait();
      const after = [look(long), look(unbroken)];
      named(long, 'Wrap lines').click();
      await wait();
      return { before, after, back: look(long), wide: document.documentElement.scrollWidth };`,
      PHONE,
    );
    const [short, long, unbroken] = got.before;
    expect(short).toMatchObject({ wrap: null, over: false });
    expect(long).toMatchObject({ wrap: 'false', over: true });
    expect(unbroken).toMatchObject({ wrap: 'false', over: true });
    // Copy stands where it does in a block without Wrap, and the head is as tall.
    for (const block of [long, unbroken]) expect([block.head, block.copy]).toEqual([short.head, short.copy]);
    for (const [i, block] of got.after.entries()) {
      expect(block, `block ${i}`).toMatchObject({ wrap: 'true', over: false, inks: 1 });
      expect(block.height, `block ${i}`).toBeGreaterThan(got.before[i + 1].height);
      expect([block.head, block.copy]).toEqual([short.head, short.copy]);
    }
    expect(got.back).toEqual(long);
    expect(got.wide).toBe(PHONE.width);
  });

  it('follows a change of width, of font size and of the code as it streams in', async () => {
    const got = await inView(
      `${LAID_OUT}
      const said = [];
      const say = async (box) => {
        await wait();
        said.push(look(box).wrap);
      };
      const box = await draw('\`\`\`ts\\n${LONG}\\n\`\`\`');
      box.style.width = '1200px';
      await say(box);
      box.style.width = '320px';
      await say(box);
      const fits = await draw('\`\`\`ts\\nconst fits = "in here";\\n\`\`\`');
      await say(fits);
      fits.style.setProperty('--text-code-size', '40px');
      await say(fits);
      const streaming = await draw('\`\`\`ts\\nlet a;\\nconst');
      // Beside its numbers the code is as wide as the block from the first word on, so only the line itself grows.
      // A scroll bar that takes room would tell of the longer line by itself; most Macs draw none until it scrolls.
      streaming.querySelector('pre').style.scrollbarWidth = 'none';
      for (const more of [' spelled = "a line', ' of code that is a good deal longer than', ' a phone is wide";\\n']) {
        streaming.words = (streaming.words ?? '\`\`\`ts\\nlet a;\\nconst') + more;
        T.redraw(streaming, 'Markdown', { text: streaming.words, cuts: [] });
        await say(streaming);
      }
      return said;`,
      PHONE,
    );
    expect(got).toEqual([null, 'false', null, 'false', null, 'false', 'false']);
  });

  it('stays under the pointer when it is wrapped at the end of a conversation, which follows its end', async () => {
    const got = await inView(
      `${LAID_OUT}
      const scroller = document.createElement('div');
      scroller.style.cssText = 'height: 400px; overflow: auto';
      const content = document.createElement('div');
      content.innerHTML = '<div style="height: 600px"></div>';
      document.body.append(scroller);
      scroller.append(content);
      content.append(await draw('\`\`\`ts\\n' + '${LONG}\\n'.repeat(6) + '\`\`\`'));
      const { stop } = T.followEnd(scroller, content);
      await wait();
      const said = [];
      const say = () => {
        const left = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
        said.push({ button: Math.round(named(content, 'Wrap lines').getBoundingClientRect().top), atEnd: left <= 1 });
      };
      say();
      for (let i = 0; i < 2; i++) {
        named(content, 'Wrap lines').click();
        await wait();
        say();
      }
      stop();
      return said;`,
      PHONE,
    );
    const [before, wrapped, back] = got;
    expect(before.atEnd).toBe(true);
    expect(wrapped).toEqual({ button: before.button, atEnd: false });
    expect(back).toEqual(before);
  });

  // The words after the slash are what a screen reader hears of them: nothing, since they are the button's name already.
  it('keeps Copy table in reach while a wide table scrolls, on the side the table reads from', async () => {
    const wide = (cell: string) => `| ${Array(12).fill(cell).join(' | ')} |\\n|${'---|'.repeat(12)}\\n`;
    const got = await inView(
      `${LAID_OUT}
      const at = async (text) => {
        const box = await draw(text);
        // An answer stands clear of the page's edges.
        box.style.margin = '0 12px';
        const scroller = box.querySelector('.table-scroll');
        const button = () => box.querySelector('.copy-table').getBoundingClientRect();
        const before = button();
        scroller.scrollLeft = getComputedStyle(scroller).direction === 'rtl' ? -200 : 200;
        await wait();
        return {
          moved: button().left - before.left,
          scrolled: Math.abs(scroller.scrollLeft),
          fromLeft: Math.round(before.left - box.getBoundingClientRect().left),
          fromRight: Math.round(box.getBoundingClientRect().right - before.right),
          words: getComputedStyle(box.querySelector('.drawn-words'), '::before').content,
        };
      };
      return [await at('${wide('Heading')}'), await at('${wide('כותרת')}'), document.documentElement.scrollWidth];`,
      PHONE,
    );
    const [ltr, rtl, page] = got;
    for (const table of [ltr, rtl])
      expect(table).toMatchObject({ moved: 0, scrolled: 200, words: '"Copy table" / ""' });
    expect(ltr.fromLeft).toBeLessThan(ltr.fromRight);
    expect(rtl.fromRight).toBeLessThan(rtl.fromLeft);
    expect(page).toBe(PHONE.width);
  });
});
