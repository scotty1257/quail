import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DeleteOutcome } from '../web/src/sessions';
import { recentDeleteError, useRecentMenu } from '../web/src/views/RecentMenu';
import type { RecentMenu } from '../web/src/views/Shell';
import { inPage } from './terminal-harness';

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
    saved: { ...UNCHANGED, ...saved },
    request: (async () => undefined) as never,
    onError: (e: string | undefined) => errors.push(e),
  };
  renderToStaticMarkup(createElement(Probe, { props, got: (m) => (menu = m) }));
  if (!menu) throw new Error('no menu');
  return { menu, errors };
}

const NOTHING: DeleteOutcome = { deleted: [], gone: [], failed: [] };
const UNCHANGED: Saved = {
  rename: async () => {},
  pin: async () => {},
  remove: async () => NOTHING,
  view: () => ({ limit: 0, edits: 0 }),
};

describe("the sidebar's Recent menu", () => {
  it('renames through the saved store, and rejects when the engine refuses, for the field to say why', async () => {
    const asked: [string, string][] = [];
    const ok = menuFor({ rename: async (id, title) => void asked.push([id, title]) });
    await ok.menu.rename('a', 'Lisbon trip');
    expect(asked).toEqual([['a', 'Lisbon trip']]);
    expect(ok.errors).toEqual([]);

    const refused = menuFor({ rename: async () => Promise.reject(new Error('That title is too long.')) });
    await expect(refused.menu.rename('a', 'x')).rejects.toThrow('That title is too long.');
    // Not on the app's error line, which the phone's drawer covers.
    expect(refused.errors).toEqual([]);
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

/** The hook with its dialogs in a real page, with a terminal in conversation `a` that runs a command. */
const MENU_PAGE = {
  stdin: {
    contents: `
      import { createElement } from 'react';
      import { createRoot } from 'react-dom/client';
      import { liveTerminals } from './web/src/terminal/live';
      import { useRecentMenu } from './web/src/views/RecentMenu';
      export const start = (at) => {
        const got = { removed: [] };
        liveTerminals.acquire('a', () => ({ cwd: '/w', phase: { kind: 'running' }, commands: async () => ['npm run dev'], end() {} }));
        const saved = { remove: async (ids) => { got.removed.push(...ids); return { deleted: ids, gone: [], failed: [] }; } };
        const request = () => new Promise(() => {});
        const Probe = () => {
          const { menu, dialogs } = useRecentMenu({ saved, request, onError() {} });
          got.menu = menu;
          return dialogs;
        };
        createRoot(at).render(createElement(Probe));
        return got;
      };`,
    resolveDir: process.cwd(),
    loader: 'tsx' as const,
  },
  external: ['*.woff2', '*.woff', '*.ttf'],
};

describe.runIf(process.platform === 'darwin')('deleting a conversation from Recent', () => {
  it('names the command that runs in its terminal, and deletes only after Delete', async () => {
    const got = await inPage({
      entry: MENU_PAGE,
      body: '<div id="root"></div>',
      script: `
        const got = T.start(document.getElementById('root'));
        await wait();
        const question = async (item) => {
          got.menu.remove(item);
          await wait();
          return document.querySelector('[role=alertdialog]')?.textContent ?? '';
        };
        const press = async (label) => {
          [...document.querySelectorAll('[role=alertdialog] button')].find((b) => b.textContent === label).click();
          await wait();
        };
        const quiet = await question({ id: 'b', title: 'Lisbon' });
        await press('Keep it');
        const busy = await question({ id: 'a', title: 'Fix the parser' });
        const before = [...got.removed];
        await press('Delete');
        return { quiet, busy, before, after: got.removed };`,
    });
    expect(got.quiet).toContain('“Lisbon” cannot be brought back.');
    expect(got.quiet).not.toContain('terminal');
    expect(got.busy).toContain('Deleting it also ends what runs in its terminal: npm run dev.');
    expect(got.before).toEqual([]);
    expect(got.after).toEqual(['a']);
  }, 60_000);
});
