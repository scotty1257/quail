import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { attachmentFrom } from '../web/src/attachment';
import { createComposer } from '../web/src/composing';
import { Attachments, Composer, ThumbnailFace, takeFiles, thumbnailKey } from '../web/src/views/Composer';
import { declared } from './css';

const render = (props: Partial<Parameters<typeof Composer>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(Composer, {
      connection: { request: (() => new Promise(() => {})) as never },
      onError: () => {},
      ...props,
    }),
  );

/** Every button that attaches an image, as its opening tag. */
const attachButtons = (html: string) => html.match(/<button\b[^>]*aria-label="Attach an image"[^>]*>/g) ?? [];

describe("the composer's attach button", () => {
  it('is a plus at the start of the row under the box, before the footer, and the only one', () => {
    const footer = createElement('span', { className: 'test-footer' }, 'footer');
    const html = render({ footer });
    expect(attachButtons(html)).toHaveLength(1);
    // The box has the whole first line to itself.
    const row = html.match(/<div class="composer-row">[\s\S]*?<\/textarea>/)?.[0] ?? '';
    expect(row).not.toContain('Attach an image');
    const under = html.slice(html.indexOf('</textarea>'));
    expect(under).toContain('iconoir-plus');
    expect(under.indexOf('aria-label="Attach an image"')).toBeGreaterThan(-1);
    expect(under.indexOf('aria-label="Attach an image"')).toBeLessThan(under.indexOf('class="test-footer"'));
  });

  it('opens the same hidden picker: images only, several at once', () => {
    const picker = render().match(/<input\b[^>]*type="file"[^>]*>/)?.[0] ?? '';
    expect(picker).toContain('accept="image/*"');
    expect(picker).toContain('multiple=""');
    expect(picker).toContain('hidden=""');
  });

  it('is disabled while home holds the box, and not otherwise', () => {
    expect(attachButtons(render())[0]).not.toMatch(/\bdisabled=""|aria-disabled="true"/);
    expect(attachButtons(render({ held: true }))[0]).toMatch(/\bdisabled=""|aria-disabled="true"/);
  });
});

describe("the composer's Stop button", () => {
  it('is there while quail works, and not while files go back, when it would stop nothing (#492)', () => {
    const stop = /<button\b[^>]*aria-label="Stop"/;
    expect(render({ sessionId: 's1', busy: true })).toMatch(stop);
    expect(render({ sessionId: 's1', busy: true, canStop: false })).not.toMatch(stop);
  });
});

describe("the composer's attached images", () => {
  const shot = attachmentFrom('iVBORw0KGgo=', 0, 'shot.png');
  const photo = attachmentFrom('/9j/4AAQSkZJRg==', 1, 'holiday "24".jpg');
  const list = (attachments = [shot, photo]) =>
    renderToStaticMarkup(createElement(Attachments, { attachments, onOpen: () => {}, onRemove: () => {} }));
  const buttons = (html: string) => html.match(/<button\b[^>]*>/g) ?? [];

  it('draws nothing when there are none', () => {
    expect(list([])).toBe('');
  });

  it('gives each image two buttons: the thumbnail opens it, a separate small one removes it', () => {
    const html = list();
    expect(html).toMatch(/^<ul class="attachments" aria-label="Attached images">/);
    expect(html.match(/<li class="attachment">/g)).toHaveLength(2);
    const [open, remove] = buttons(html);
    expect(open).toContain('class="attachment-open"');
    expect(open).toContain('aria-label="Open shot.png"');
    expect(remove).toContain('class="attachment-remove"');
    expect(remove).toContain('aria-label="Remove shot.png"');
    for (const button of buttons(html)) expect(button).toContain('type="button"');
    // Removing is its own button after the thumbnail, never a button inside it.
    const first = html.slice(html.indexOf('<li'), html.indexOf('</li>'));
    expect(first.indexOf('</button>')).toBeLessThan(first.indexOf('class="attachment-remove"'));
    expect(first).toContain('iconoir-xmark');
  });

  it('names both buttons after the file, with its name escaped', () => {
    const html = list();
    expect(html).toContain('aria-label="Open holiday &quot;24&quot;.jpg"');
    expect(html).toContain('aria-label="Remove holiday &quot;24&quot;.jpg"');
  });

  it('marks an edited image with a small "Edited" that the thumbnail is described by, and only an edited one', () => {
    const html = list([{ ...shot, edited: true }, photo]);
    expect(html.match(/class="attachment-edited"/g)).toHaveLength(1);
    expect(html).toContain(`<span id="${shot.id}-edited" class="attachment-edited">Edited</span>`);
    expect(buttons(html)[0]).toContain(`aria-describedby="${shot.id}-edited"`);
    expect(buttons(html)[2]).not.toContain('aria-describedby');
  });

  it("shows the thumbnail from the image's own bytes, with no words of its own: the button names it", () => {
    const html = list([shot]);
    expect(html).toContain('<img src="data:image/png;base64,iVBORw0KGgo=" alt=""/>');
    expect(html).not.toContain('select to remove');
  });
});

/** Every element in a tree of React elements, depth first: Attachments uses no hooks, so it can be called directly. */
function elements(node: unknown): { props: Record<string, unknown> }[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const el = node as { props: Record<string, unknown> };
  return [el, ...elements(el.props.children)];
}

describe('a key on a focused thumbnail', () => {
  it('removes that image when the key is Delete or Backspace, and nothing else', () => {
    const shot = attachmentFrom('iVBORw0KGgo=', 0, 'shot.png');
    const removed: string[] = [];
    const tree = Attachments({ attachments: [shot], onOpen: () => {}, onRemove: (id) => removed.push(id) });
    const thumbnail = elements(tree).find((e) => e.props['data-attachment'] === shot.id);
    expect(thumbnail).toBeDefined();
    const press = (key: string) => {
      let prevented = false;
      ((thumbnail as { props: Record<string, unknown> }).props.onKeyDown as (e: unknown) => void)({
        key,
        preventDefault: () => (prevented = true),
      });
      return prevented;
    };
    expect(press('Delete')).toBe(true);
    expect(press('Backspace')).toBe(true);
    expect(press('Enter')).toBe(false);
    expect(removed).toEqual([shot.id, shot.id]);
  });

  it('removes the image with Delete or Backspace, and leaves other keys to the button', () => {
    expect(thumbnailKey('Delete')).toBe('remove');
    expect(thumbnailKey('Backspace')).toBe('remove');
    expect(thumbnailKey('Enter')).toBeUndefined();
    expect(thumbnailKey(' ')).toBeUndefined();
  });
});

describe('a thumbnail the browser cannot draw', () => {
  // A HEIC photo from an iPhone attaches in Chrome, which cannot decode it: an <img> with no words of its own
  // would collapse to nothing, leaving a remove button floating over an empty space.
  const heic = { name: 'IMG_0412.HEIC', src: 'data:image/heic;base64,AAAAGGZ0eXBoZWlj' };

  it('shows the file name in a small tile in its place, inside the button that opens the viewer', () => {
    const html = renderToStaticMarkup(createElement(ThumbnailFace, { ...heic, failed: heic.src, onBroken: () => {} }));
    expect(html).toBe('<span class="attachment-name">IMG_0412.HEIC</span>');
  });

  it('tries new bytes again: an image an edit replaced is drawn, not left a tile for the bytes that failed', () => {
    const edited = 'data:image/png;base64,iVBORw0KGgo=';
    const html = renderToStaticMarkup(
      createElement(ThumbnailFace, { ...heic, src: edited, failed: heic.src, onBroken: () => {} }),
    );
    expect(html).toBe(`<img src="${edited}" alt=""/>`);
  });

  it('is found out by the image failing to load', () => {
    const onBroken = () => {};
    const face = ThumbnailFace({ ...heic, failed: undefined, onBroken }) as {
      type: string;
      props: Record<string, unknown>;
    };
    expect(face.type).toBe('img');
    expect(face.props.onError).toBe(onBroken);
    expect(face.props.src).toBe(heic.src);
  });
});

describe("the picker's files", () => {
  it('are taken out of the picker, so the same file can be picked again', () => {
    const file = new File(['x'], 'shot.png', { type: 'image/png' });
    const input = { files: [file], value: 'C:\\fakepath\\shot.png' };
    expect(takeFiles(input)).toEqual([file]);
    expect(input.value).toBe('');
    expect(takeFiles({ files: null, value: '' })).toEqual([]);
  });
});

describe("the field's key caps", () => {
  /** The caps' box, as its markup, or '' when it is not drawn. */
  const caps = (html: string) =>
    /<span class="composer-keys"[^>]*>(?:<span class="composer-key">.*?<\/span>)*<\/span>/.exec(html)?.[0] ?? '';

  it('sit after the field in its row while it is empty and idle, as key caps hidden from a screen reader', () => {
    const html = render({ sessionId: 's1' });
    const row = /<div class="composer-row">.*?<\/div>/.exec(html)?.[0] ?? '';
    const keys = caps(row);
    expect(row.indexOf('</textarea>')).toBeLessThan(row.indexOf('class="composer-keys"'));
    expect(keys).toMatch(/^<span class="composer-keys" aria-hidden="true">/);
    expect([...keys.matchAll(/<kbd>(.)<\/kbd>/g)].map((m) => m[1])).toEqual(['/', '@']);
    expect(keys).toContain('commands');
    expect(keys).toContain('files');
  });

  it('are read once, as a sentence the field is described by', () => {
    const html = render({ sessionId: 's1' });
    const by = /<textarea[^>]*aria-describedby="([^"]+)"/.exec(html)?.[1];
    expect(by).toBeTruthy();
    expect(html).toContain(`<span id="${by}" class="sr-only">Type / for commands or @ for files.</span>`);
  });

  it('offer no @ before a conversation exists, with no folder to complete paths in', () => {
    const keys = caps(render());
    expect(keys).toContain('<kbd>/</kbd>');
    expect(keys).not.toContain('<kbd>@</kbd>');
  });

  it('go while something is typed, while quail works and while home holds the field, and the description with them', () => {
    const typed = createComposer({
      connection: { request: (() => new Promise(() => {})) as never },
      onError: () => {},
    });
    typed.type('hello');
    for (const html of [
      render({ sessionId: 's1', controller: typed }),
      render({ sessionId: 's1', busy: true }),
      render({ held: true }),
      render({ sessionId: 's1', approvalWaiting: true }),
    ]) {
      expect(html).not.toContain('composer-keys');
      expect(html).not.toMatch(/<textarea[^>]*aria-describedby/);
    }
  });
});

describe('code typed between fences in the box', () => {
  /** The composer rendered holding `text`. */
  const holding = (text: string) => {
    const controller = createComposer({
      connection: { request: (() => new Promise(() => {})) as never },
      onError: () => {},
    });
    controller.type(text);
    return render({ sessionId: 's1', controller });
  };
  const row = (html: string) => /<div class="composer-row">[\s\S]*?<\/textarea>/.exec(html)?.[0] ?? '';
  const mirror = (html: string) => /<div class="composer-mirror"[^>]*>[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';

  it('draws a copy behind the field, hidden from a screen reader, with the code coloured', () => {
    const html = holding('see\n```ts\nconst a = 1\n```');
    const inRow = row(html);
    expect(inRow).toMatch(/<div class="composer-mirror" dir="auto" aria-hidden="true">/);
    expect(inRow.indexOf('composer-mirror')).toBeLessThan(inRow.indexOf('<textarea'));
    expect(inRow).toMatch(/<textarea[^>]*data-code="true"/);
    const copy = mirror(html);
    expect(copy).toContain('class="composer-code"');
    expect(copy).toContain('<span class="tok-keyword">const</span>');
    expect(copy.startsWith('<div class="composer-mirror" dir="auto" aria-hidden="true">see\n')).toBe(true);
  });

  it('gives a final empty line its height, as the field does, on the code fill while its block is open', () => {
    expect(mirror(holding('```\nx\n'))).toMatch(/x\n <\/span><\/div>$/);
    expect(mirror(holding('```ts\n'))).toMatch(/```ts\n<\/span> <\/span><\/div>$/);
    expect(mirror(holding('```\nx\n```\n'))).toMatch(/```\n<\/span><\/span> <\/div>$/);
    expect(mirror(holding('```\nx'))).toMatch(/x(<\/span>)*<\/div>$/);
  });

  it('draws no copy and keeps the field as it was while the text holds no fence', () => {
    for (const text of ['plain words', 'use ``` here']) {
      const html = holding(text);
      expect(html).not.toContain('composer-mirror');
      expect(html).not.toContain('data-code');
    }
  });
});

describe("the copy's styles", () => {
  it("turn the field's words see-through while it holds code, and keep its caret", () => {
    expect(declared('.composer-text[data-code]', 'color')).toBe('transparent');
    expect(declared('.composer-text[data-code]', 'caret-color')).toBe('var(--color-text-primary)');
  });

  it('lay the copy out as the field is laid out, so each line wraps at the same place', () => {
    for (const property of ['white-space', 'overflow-wrap', 'padding', 'scrollbar-gutter', 'box-sizing']) {
      expect(declared('.composer-mirror', property), property).toBeDefined();
      expect(declared('.composer-mirror', property), property).toBe(declared('.composer-text', property));
    }
  });

  it("sets the copy in the field's face while it holds code", () => {
    expect(declared('.composer-mirror', 'font-family')).toBe(declared('.composer-text[data-code]', 'font-family'));
    expect(declared('.composer-mirror', 'font-family')).toBe('var(--font-family-code)');
  });

  it("follows the rules that size the field's words: home's and a finger's", () => {
    expect(declared('.home .composer-mirror', 'font-size')).toBe(declared('.home .composer-text', 'font-size'));
    expect(declared('.composer-row > .composer-mirror', 'font-size')).toBe(
      declared('textarea.composer-text', 'font-size'),
    );
  });

  it('stands over the field, takes no press, and scrolls only with it', () => {
    expect(declared('.composer-row', 'position')).toBe('relative');
    expect(declared('.composer-mirror', 'position')).toBe('absolute');
    expect(declared('.composer-mirror', 'pointer-events')).toBe('none');
    expect(declared('.composer-mirror', 'overflow')).toBe('hidden');
  });
});
