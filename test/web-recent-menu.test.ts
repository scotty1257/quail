import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DeleteOutcome } from '../web/src/sessions';
import { recentDeleteError, useRecentMenu } from '../web/src/views/RecentMenu';
import type { RecentMenu } from '../web/src/views/Shell';

type Saved = Parameters<typeof useRecentMenu>[0]['saved'];

/** Renders the hook once with `props`, handing back what it returns through `got`. */
function Probe({ props, got }: { props: Parameters<typeof useRecentMenu>[0]; got: (menu: RecentMenu) => void }) {
  got(useRecentMenu(props).menu);
  return null;
}

/** The menu actions the hook gives the Shell, from one render, with every error it reported. */
function menuFor(saved: Partial<Saved>): { menu: RecentMenu; errors: (string | undefined)[] } {
  const errors: (string | undefined)[] = [];
  let menu: RecentMenu | undefined;
  const props = {
    saved: { rename: async () => {}, pin: async () => {}, remove: async () => NOTHING, ...saved },
    request: (async () => undefined) as never,
    onError: (e: string | undefined) => errors.push(e),
  };
  renderToStaticMarkup(createElement(Probe, { props, got: (m) => (menu = m) }));
  if (!menu) throw new Error('no menu');
  return { menu, errors };
}

const NOTHING: DeleteOutcome = { deleted: [], gone: [], failed: [] };

describe("the sidebar's Recent menu", () => {
  it('renames through the saved store, and rejects with the error shown when the engine refuses', async () => {
    const asked: [string, string][] = [];
    const ok = menuFor({ rename: async (id, title) => void asked.push([id, title]) });
    await ok.menu.rename('a', 'Lisbon trip');
    expect(asked).toEqual([['a', 'Lisbon trip']]);
    expect(ok.errors).toEqual([]);

    const refused = menuFor({ rename: async () => Promise.reject(new Error('That title is too long.')) });
    // The rename field stays open with what was typed, so the promise rejects too.
    await expect(refused.menu.rename('a', 'x')).rejects.toThrow('That title is too long.');
    expect(refused.errors).toEqual(['That title is too long.']);
  });

  it('pins and unpins through the saved store, showing a refusal', async () => {
    const asked: [string, boolean][] = [];
    const ok = menuFor({ pin: async (id, pinned) => void asked.push([id, pinned]) });
    ok.menu.pin('a', true);
    ok.menu.pin('b', false);
    expect(asked).toEqual([
      ['a', true],
      ['b', false],
    ]);

    const refused = menuFor({ pin: async () => Promise.reject(new Error('The engine is offline.')) });
    refused.menu.pin('a', true);
    await new Promise((r) => setTimeout(r, 0));
    expect(refused.errors).toEqual(['The engine is offline.']);
  });

  it('starts with no delete running', () => {
    expect(menuFor({}).menu.deleting).toBe(false);
  });
});

describe('a refused delete from Recent', () => {
  it("says the engine's own reason, and nothing when the conversation went", () => {
    expect(recentDeleteError({ ...NOTHING, deleted: ['a'] })).toBeUndefined();
    expect(recentDeleteError({ ...NOTHING, gone: ['a'] })).toBeUndefined();
    expect(
      recentDeleteError({ ...NOTHING, failed: [{ id: 'a', reason: 'Close the conversation first.', code: 'busy' }] }),
    ).toBe('Close the conversation first.');
  });
});
