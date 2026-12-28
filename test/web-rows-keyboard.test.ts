import { createElement, useState } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { extensionsList, serverRow, skillRow } from './fake-extensions';
import { fakePage } from './mounted-page';
import { chatIn, folderAt, projectsWorld, refusal } from './projects-support';

/*
 * The other pages with rows that open a form or can be removed, used from the keyboard as Memory is
 * (web-memory-keyboard.test.ts): Projects on the web and in the app, Extensions, and the app's keys.
 */

vi.mock('@astryxdesign/core/DropdownMenu', () => import('./fake-menu'));

const page = fakePage();
let Projects: typeof import('../web/src/views/Projects');
let Settings: typeof import('../web/src/views/Settings');
let Extensions: typeof import('../web/src/views/Extensions');
beforeAll(async () => {
  Projects = await import('../web/src/views/Projects');
  Settings = await import('../web/src/views/Settings');
  Extensions = await import('../web/src/views/Extensions');
});
afterEach(() => page.close());
afterAll(() => vi.unstubAllGlobals());

/** Chooses an item of the ⋯ menu on this project's card. */
async function choose(project: string, item: string) {
  await page.press(`More for ${project}`);
  await page.press(item);
}

describe('Remove on the Projects page', () => {
  /** The page with these clones; `why` is why the engine won't remove one. */
  const show = async (clones: string[], why?: string) => {
    const before = {
      'projects.remove': () => {
        if (why) throw refusal(why);
      },
    };
    await page.show(projectsWorld({ clones, before }).web(Projects));
  };

  it('asks with the focus on Keep it, and Escape or Keep it gives it back to the card’s menu button', async () => {
    await show(['one', 'two']);
    for (const back of [() => page.key('Escape'), () => page.press('Keep it')]) {
      await choose('two', 'Remove');
      expect(page.focused()).toBe('Keep it');
      await back();
      expect(page.controls('Keep it')).toHaveLength(0);
      expect(page.focused()).toBe('More for two');
    }
  });

  it('gives it back from the question’s own Remove too', async () => {
    await show(['one', 'two']);
    await choose('two', 'Remove');
    page.controls('Remove')[0].focus();
    await page.key('Escape');
    expect(page.controls('Keep it')).toHaveLength(0);
    expect(page.focused()).toBe('More for two');
  });

  it('moves the focus to the next project, and to the egg after the last one', async () => {
    await show(['one', 'two']);
    await choose('one', 'Remove');
    await page.press('Remove');
    expect(page.focused()).toBe('More for two');
    await choose('two', 'Remove');
    await page.press('Remove');
    expect(page.win.document.activeElement?.className).toContain('nest-button');
  });

  it('keeps the question and the focus when the engine refuses', async () => {
    await show(['one', 'two'], 'A conversation is working in one.');
    await choose('one', 'Remove');
    await page.press('Remove');
    expect(page.text()).toContain('A conversation is working in one.');
    expect(page.focused()).toBe('Remove');
  });

  it('goes to the main button when the refusal is dismissed, or to the address while the clone form is open', async () => {
    await show(['one', 'two'], 'A conversation is working in one.');
    const refused = async () => {
      await choose('one', 'Remove');
      await page.press('Remove');
      await page.press('Keep it');
      await page.press('Dismiss');
    };
    await refused();
    expect(page.focused()).toBe('Clone a repository');
    await page.press('Clone a repository');
    await refused();
    expect(page.focused()).toBe('Repository address');
  });
});

describe('Dismiss on a refused clone', () => {
  /** Opens the clone form on an engine that refuses with `sentence`, sends it, and dismisses the error. */
  async function refused(sentence: string) {
    const clone = () => {
      throw refusal(sentence);
    };
    await page.show(projectsWorld({ before: { 'projects.clone': clone } }).web(Projects));
    await page.key('Tab');
    page.win.document.querySelector('.nest-button')?.focus();
    const { act } = await import('react');
    const { FakeEvent } = await import('./fake-dom');
    await act(async () => void page.win.document.activeElement?.dispatchEvent(new FakeEvent('click')));
    expect(page.focused()).toBe('Repository address');
    await page.submit();
    expect(page.text()).toContain(sentence);
    await page.press('Dismiss');
  }

  /** The engine's own sentences, so a change of words there fails here. */
  const nameRefusals = async (): Promise<[string, string][]> => {
    const { decodeFrame } = await import('../src/engine/protocol/frames');
    const { cloneProject } = await import('../src/engine/workspace');
    const { projectsDir } = await import('../src/paths');
    const { mkdirSync } = await import('node:fs');
    const url = 'https://example.test/r.git';
    const params = { url, name: 'x'.repeat(65) };
    const long = decodeFrame(JSON.stringify({ kind: 'request', requestId: 'r1', method: 'projects.clone', params }));
    const why = (e: Error) => e.message;
    mkdirSync(`${projectsDir()}/taken`, { recursive: true });
    return [
      ['too long', long.ok ? '' : long.message],
      ['not a name', await cloneProject(url, '..').then(String, why)],
      ['taken', await cloneProject(url, 'taken').then(String, why)],
    ];
  };

  it('goes to the folder name when that is what was refused', async () => {
    for (const [what, sentence] of await nameRefusals()) {
      await refused(sentence);
      expect(page.focused(), `${what}: ${sentence}`).toBe('Folder name (optional)');
      await page.close();
    }
  });

  it.each([
    'fatal: repository not found. Check the repository address, and that GITHUB_TOKEN may see it if it is private.',
    'A repository address can be at most 2,000 characters. Shorten it and try again.',
  ])('goes to the address otherwise: %s', async (sentence) => {
    await refused(sentence);
    expect(page.focused()).toBe('Repository address');
  });
});

describe('a folder in the app that leaves the list', () => {
  it('hands the focus to the next one when it is forgotten, and to the egg after the last one', async () => {
    await page.show(projectsWorld({ folders: [folderAt('/a/one', 2), folderAt('/a/two', 1)] }).app(Projects));
    await choose('one', 'Forget');
    expect(page.focused()).toBe('More for two');
    await choose('two', 'Forget');
    expect(page.win.document.activeElement?.className).toContain('nest-button');
  });

  it('does so too when it is unpinned with twenty opened since, and keeps it on a card that only moves', async () => {
    const o = projectsWorld({ folders: [folderAt('/a/one', 1, { pinnedAt: 1 }), folderAt('/a/two', 2)] });
    await page.show(o.app(Projects));
    await choose('two', 'Pin to top');
    expect(page.focused()).toBe('More for two');
    // The app keeps the twenty opened last, and the pinned ones.
    o.world.before.pinFolder = () => {
      o.world.folders = o.world.folders.filter((f) => f.path !== '/a/one');
    };
    await choose('one', 'Unpin');
    expect(page.controls('More for one')).toHaveLength(0);
    expect(page.focused()).toBe('More for two');
  });
});

describe('the last card a mode shows', () => {
  it('hands the focus to Show all when it leaves that mode', async () => {
    const o = projectsWorld({ folders: [folderAt('/a/one', 2, { mode: 'work' }), folderAt('/a/two', 1)] });
    await page.show(o.app(Projects));
    await page.press('Work 1');
    page.controls('More for one')[0].focus();
    // Opened in code mode elsewhere, and the window comes back into view.
    o.world.folders = [folderAt('/a/one', 3), folderAt('/a/two', 1)];
    const { act } = await import('react');
    const { FakeEvent } = await import('./fake-dom');
    Object.assign(page.win.document, { visibilityState: 'visible' });
    await act(async () => void page.win.document.dispatchEvent(new FakeEvent('visibilitychange')));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    expect(page.text()).toContain('No projects are in this mode.');
    expect(page.focused()).toBe('Show all');
  });
});

describe('a conversation on a card', () => {
  const chats = (...ids: string[]) => ids.map((id, i) => chatIn('/a/one', id, { updated: 90 - i }));
  const shown = async (...ids: string[]) => {
    const facts = { '/a/one': { total: 9, conversations: chats(...ids) }, '/a/two': { total: 1 } };
    const o = projectsWorld({ folders: [folderAt('/a/one', 2), folderAt('/a/two', 1)], facts, saved: chats(...ids) });
    await page.show(o.app(Projects));
    const { act } = await import('react');
    const now = async (...next: string[]) => {
      o.world.saved = chats(...next).map((s) => ({ ...s, updated: s.updated + 100 }));
      o.world.facts['/a/one'] = { total: 9, conversations: chats(...next) };
      o.saved.refresh();
      for (let tick = 0; tick < 6; tick++) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    };
    return { now };
  };
  /** The title of the conversation whose link has the focus. */
  const focusedChat = () => {
    const link = page.win.document.activeElement;
    return link?.className === 'row-title' ? link.querySelector('.project-chat-title')?.textContent : page.focused();
  };
  const focusOn = (nth: number) => page.win.document.querySelectorAll('.row-title')[nth].focus();

  it('keeps the focus on the card when a newer one pushes it off, and its own while it is there', async () => {
    const { now } = await shown('a', 'b', 'c');
    focusOn(2);
    await now('d', 'a', 'b');
    expect(focusedChat()).toBe('About b');
    await now('e', 'd', 'b');
    expect(focusedChat()).toBe('About b');
  });

  it('gives it to the card’s menu button when no conversation is left', async () => {
    const { now } = await shown('a');
    focusOn(0);
    await now();
    expect(page.focused()).toBe('More for one');
  });
});

describe('a second try on a Projects page', () => {
  /** An action that is refused the first time only. */
  const refusedOnce = () => {
    let tries = 0;
    return () => {
      if (++tries === 1) throw refusal('No access.');
    };
  };

  it('clears the error of the first, for a clone that is opened, pinned or removed', async () => {
    const before = { open: refusedOnce(), 'projects.pin': refusedOnce(), 'projects.remove': refusedOnce() };
    await page.show(projectsWorld({ clones: ['one'], before }).web(Projects));
    const tries: [string, () => Promise<void>][] = [
      ['open', () => page.press('New conversation')],
      ['pin', () => choose('one', 'Pin to top')],
      // The menu's Remove only asks; the question's own does it.
      ['remove', () => (page.controls('Remove').length ? page.press('Remove') : choose('one', 'Remove'))],
    ];
    for (const [what, again] of tries) {
      if (what === 'remove') await again();
      await again();
      expect(page.text(), what).toContain('No access.');
      await again();
      expect(page.text(), what).not.toContain('No access.');
    }
  });

  it('clears it for a folder in the app too', async () => {
    const before = {
      chooseFolder: refusedOnce(),
      open: refusedOnce(),
      pinFolder: refusedOnce(),
      forgetFolder: refusedOnce(),
    };
    await page.show(projectsWorld({ folders: [folderAt('/a/one')], before }).app(Projects));
    const tries: [string, () => Promise<void>][] = [
      ['choose', () => page.press('Open a folder')],
      ['open', () => page.press('New conversation')],
      ['pin', () => choose('one', 'Pin to top')],
      ['forget', () => choose('one', 'Forget')],
    ];
    for (const [what, again] of tries) {
      await again();
      expect(page.text(), what).toContain('No access.');
      await again();
      expect(page.text(), what).not.toContain('No access.');
    }
  });
});

it('Dismiss on the app’s Projects page goes to the main button', async () => {
  const chooseFolder = () => {
    throw refusal('No access.');
  };
  await page.show(projectsWorld({ folders: [folderAt('/a/one')], before: { chooseFolder } }).app(Projects));
  await page.press('Open a folder');
  await page.press('Dismiss');
  expect(page.text()).not.toContain('No access.');
  expect(page.focused()).toBe('Open a folder');
});

/** The row over a Keychain that Remove empties. */
function Key({ source }: { source: string }) {
  const [now, setNow] = useState(source);
  const bridge = { setKey: async () => ({ ok: true }), removeKey: async () => ({ ok: true }) };
  return createElement(Settings.KeyRow, {
    status: { name: 'TAVILY_API_KEY', source: now } as never,
    bridge: bridge as never,
    onChanged: () => setNow('none'),
  });
}
describe('a key in the app’s Settings', () => {
  const show = (source: string) => page.show(createElement(Key, { source }));

  it('gives the focus back to Set when its form closes, and Escape closes it', async () => {
    await show('none');
    for (const back of [() => page.key('Escape'), () => page.press('Cancel')]) {
      await page.press('Set');
      expect(page.focused()).toBe('New value for TAVILY_API_KEY');
      await back();
      expect(page.focused()).toBe('Set');
    }
  });

  it('gives it to Set when the key is removed', async () => {
    await show('keychain');
    await page.press('Remove');
    expect(page.controls('Remove')).toHaveLength(0);
    expect(page.focused()).toBe('Set');
  });
});

describe('an editor on the Extensions page', () => {
  /** `refusal` is why the engine won't switch an extension on or off; `saving` holds up its answer to a save. */
  const show = async (refusal?: string, saving = async () => {}) => {
    let list = extensionsList({
      servers: [serverRow({ name: 'one' }), serverRow({ name: 'two' })],
      skills: [skillRow()],
    });
    const request = (async (method: string, p: { name: string }) => {
      // Answers on a later tick, as an engine does: the editor closes before the list without its server is here.
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (method === 'extensions.list') return list;
      if (method.endsWith('.save')) await saving();
      if (method === 'extensions.enable' && refusal) throw new Error(refusal);
      if (method === 'extensions.get')
        return {
          kind: 'server',
          server: { name: p.name, command: 'npx', args: [], env: {}, enabled: true, trust: false },
        };
      if (method === 'extensions.mcp.remove') list = { ...list, servers: [serverRow({ name: 'two' })] };
      return {};
    }) as never;
    await page.show(createElement(Extensions.ExtensionsPage, { request }));
  };

  it('gives the focus back to the button that opened it', async () => {
    await show();
    await page.press('Add a skill');
    expect(page.focused()).toBe('Name');
    await page.press('Cancel');
    expect(page.focused()).toBe('Add a skill');
    await page.press('Edit the two server');
    await page.press('Cancel');
    // The page's Edits: the pdf skill's, then each server's.
    expect(page.focused()).toBe('Edit #3');
  });

  it.each(['Add a skill', 'Add a server'])('goes to the first field when an error is dismissed: %s', async (open) => {
    await show();
    await page.press(open);
    await page.submit();
    await page.press('Dismiss');
    expect(page.controls('Dismiss')).toHaveLength(0);
    expect(page.focused()).toBe('Name');
  });

  it('goes to the search box when the page’s own error is dismissed', async () => {
    await show('config.toml could not be written.');
    await page.press('Use the pdf skill');
    expect(page.text()).toContain('config.toml could not be written.');
    await page.press('Dismiss');
    expect(page.focused()).toBe('Search extensions');
  });

  it('moves the focus to the next server when one is removed', async () => {
    await show();
    await page.press('Edit the one server');
    await page.press('Remove');
    await page.press('Remove');
    expect(page.controls('Edit the one server')).toHaveLength(0);
    expect(page.focused()).toBe('Edit #2');
  });

  it.each([
    ['Add a skill', 'Instructions', { Name: 'tidy', Description: 'Tidies up', Instructions: 'Tidy.' }],
    ['Edit the two server', 'Command', {}],
  ])('keeps the words typed while it saves: %s', async (open, field, filled) => {
    const { act } = await import('react');
    const { FakeEvent } = await import('./fake-dom');
    const type = async (name: string, text: string) => {
      const box = page.controls(name)[0];
      box.focus();
      Object.assign(box, { value: text });
      await act(async () => void box.dispatchEvent(new FakeEvent('input')));
    };
    let answer = () => {};
    await show(undefined, () => new Promise((done) => (answer = done)));
    await page.press(open);
    page.controls(field)[0].focus();
    for (const [name, text] of Object.entries(filled)) await type(name, text);
    await page.submit();
    expect(page.controls('Saving…')).toHaveLength(1);
    const box = page.controls(field)[0] as unknown as { value: string };
    const before = field === 'Command' ? 'npx' : 'Tidy.';
    await type(field, `${before} And more.`);
    expect(box.value).toBe(`${before} And more.`);
    await act(async () => answer());
    expect(page.controls('Save')).toHaveLength(1);
    expect((page.controls(field)[0] as unknown as { value: string }).value).toBe(`${before} And more.`);
  });
});
