import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { attachmentFrom } from '../web/src/attachment';
import { Attachments, Composer } from '../web/src/views/Composer';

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
  it('is a plus at the left edge of the message row, before the box, and the only one', () => {
    const html = render();
    expect(attachButtons(html)).toHaveLength(1);
    const row = html.match(/<div class="composer-row">[\s\S]*?<\/textarea>/)?.[0] ?? '';
    expect(row).toContain('lucide-plus');
    expect(row.indexOf('aria-label="Attach an image"')).toBeGreaterThan(-1);
    expect(row.indexOf('aria-label="Attach an image"')).toBeLessThan(row.indexOf('<textarea'));
    // Nothing beside Send uploads any more.
    expect(html.slice(html.indexOf('</textarea>'))).not.toContain('Attach an image');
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
    expect(first).toContain('lucide-x');
  });

  it('names both buttons after the file, with its name escaped', () => {
    const html = list();
    expect(html).toContain('aria-label="Open holiday &quot;24&quot;.jpg"');
    expect(html).toContain('aria-label="Remove holiday &quot;24&quot;.jpg"');
  });

  it("shows the thumbnail from the image's own bytes, with no words of its own: the button names it", () => {
    const html = list([shot]);
    expect(html).toContain('<img src="data:image/png;base64,iVBORw0KGgo=" alt=""/>');
    expect(html).not.toContain('select to remove');
  });
});
