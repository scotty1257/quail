import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Composer } from '../web/src/views/Composer';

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
