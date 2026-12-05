import { stripVTControlCharacters } from 'node:util';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import type { Session } from '../src/agent/session';
import { useItemRenderer } from '../src/ui/items';

const session = { mode: 'code', model: 'ornith-1.5:9b', cwd: '/tmp/project' } as unknown as Session;

/** One transcript item rendered the way the app does, with the options the layout passes in as props. */
function Item(opts: Record<string, unknown>) {
  const render = useItemRenderer({ session, version: '1.2.0', columns: 100, width: 100, expanded: false, ...opts });
  return render({ kind: 'banner', id: 'b' } as never);
}

const renderBanner = (opts: Record<string, unknown>) =>
  stripVTControlCharacters(renderToString(createElement(Item, opts), { columns: 100 }));

describe('the banner in fullscreen', () => {
  // The title bar once replaced the bird and wordmark with a one-line summary; people missed the big banner.
  it('is the full banner, as in inline mode', () => {
    // Fullscreen animates the egg; its first frame is the still banner inline mode prints.
    const full = renderBanner({ fullscreen: true, animate: true });
    expect(full.split('\n').length).toBeGreaterThan(3);
    expect(full).toBe(renderBanner({}));
  });
});
