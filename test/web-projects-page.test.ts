import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEvent } from './fake-dom';
import { fakePage } from './mounted-page';
import { chatIn, type Facts, folderAt, projectsWorld, refusal } from './projects-support';

/*
 * The Projects page as its owner uses it, in the app and on the web: the cards and when they are filled in, the search
 * and the mode chips, the ⋯ menu, and an engine that is older or can't answer. Which control has the focus after each
 * is in web-rows-keyboard.test.ts.
 */

vi.mock('@astryxdesign/core/DropdownMenu', () => import('./fake-menu'));

const page = fakePage();
let views: typeof import('../web/src/views/Projects');
let act: typeof import('react').act;
beforeAll(async () => {
  views = await import('../web/src/views/Projects');
  ({ act } = await import('react'));
});
afterEach(async () => {
  vi.useRealTimers();
  await page.close();
});
afterAll(() => vi.unstubAllGlobals());

const SITE = '/Users/me/src/site';
const NOTES = '/Users/me/notes';
const PARSER = '/Users/me/src/parser';

/** The words on each card, in the page's order. */
const cards = () => page.win.document.querySelectorAll('.project-card').map((card) => card.textContent);
/** The names on the cards, in order. */
const names = () => page.win.document.querySelectorAll('.project-title').map((title) => title.textContent);
/** The conversations on the cards, in order. */
const chats = () => page.win.document.querySelectorAll('.project-chat-title').map((title) => title.textContent);
/** The names of the open menu's items. */
const items = () => page.win.document.querySelectorAll('[role="menuitem"]').map((item) => item.textContent);

/** Lets what the page asked for be answered, and drawn. */
const settle = async () => {
  for (let tick = 0; tick < 6; tick++) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
};
/** A promise a test keeps open until it says so. */
function held() {
  let go = () => {};
  const until = new Promise<void>((resolve) => {
    go = resolve;
  });
  return { until, go };
}

/** Types into the search box, and waits until the engine has been asked and has answered. */
async function search(words: string, wait = 400) {
  const [box] = page.controls('Search projects');
  Object.assign(box, { value: words });
  await act(async () => void box.dispatchEvent(new FakeEvent('input')));
  await act(async () => void (await new Promise((r) => setTimeout(r, wait))));
  await settle();
}

describe('the cards', () => {
  it('stand at once from the list of folders, and are filled in when the engine has looked', async () => {
    const glance = held();
    const facts: Record<string, Facts> = {
      [SITE]: { git: { branch: 'fix/feed', changed: 2 }, total: 9, conversations: [chatIn(SITE, 'a')] },
    };
    const o = projectsWorld({ folders: [folderAt(SITE, 2)], facts, before: { 'projects.glance': () => glance.until } });
    await page.show(o.app(views));
    expect(names()).toEqual(['site']);
    expect(page.controls('New conversation')).toHaveLength(1);
    // Nothing is said of what is in it that is not known yet.
    expect(page.text()).not.toMatch(/No conversations|detached|changed/);
    glance.go();
    await settle();
    for (const said of ['fix/feed', '2 files changed', 'About a']) expect(page.text()).toContain(said);
  });

  it('say the branch and what changed in a repository, and nothing of git outside one', async () => {
    const [one, clean, none] = ['/w/one', '/w/clean', '/w/none'];
    const facts: Record<string, Facts> = {
      [SITE]: { git: { branch: 'main', changed: 5 } },
      [one]: { git: { branch: 'dev', changed: 1 } },
      [clean]: { git: { changed: 0 } },
    };
    const folders = [SITE, one, clean, none].map((path, i) => folderAt(path, 9 - i));
    await page.show(projectsWorld({ folders, facts }).app(views));
    const lines = page.win.document.querySelectorAll('.project-facts').map((line) => line.textContent);
    expect(lines).toEqual(['Codemain 5 files changed', 'Codedev 1 file changed', 'Codedetached', 'Code']);
    expect(cards()[3]).toContain('No conversations yet.');
  });

  it('list the latest three conversations as links, each with its mark and when it was', async () => {
    const at = new Date(2026, 11, 3, 9, 30).getTime();
    const conversations = ['a', 'b', 'c'].map((id, i) => chatIn(SITE, id, { updated: at - i }));
    const o = projectsWorld({ folders: [folderAt(SITE)], facts: { [SITE]: { total: 41, conversations } } });
    const activities = new Map([
      ['a', 'running'],
      ['b', 'unseen'],
    ]);
    await page.show(o.app(views, { activities }));
    expect(chats()).toEqual(['About a', 'About b', 'About c']);
    const links = page.win.document.querySelectorAll('.project-chat').map((chat) => chat.querySelector('a'));
    expect(links.map((link) => link?.getAttribute('href'))).toEqual(['/c/a', '/c/b', '/c/c']);
    expect(links.map((link) => link?.querySelector('[data-activity]')?.getAttribute('data-activity'))).toEqual([
      'running',
      'unseen',
      undefined,
    ]);
    expect(links[0]?.textContent).toMatch(/3 Dec/);
  });

  it('are in order of pin, then use, and a clone was last used when its latest conversation was', async () => {
    const saved = [chatIn('/p/old', 'a', { updated: 5 }), chatIn('/p/new', 'b', { updated: 9, mode: 'work' })];
    const o = projectsWorld({ clones: ['never', 'old', 'new'], saved });
    await page.show(o.web(views));
    expect(names()).toEqual(['new', 'old', 'never']);
    // The mode of its latest conversation, which New conversation starts.
    expect(page.win.document.querySelectorAll('.session-mode').map((tag) => tag.textContent)).toEqual([
      'Work',
      'Code',
      'Code',
    ]);
    await page.press('More for never');
    await page.press('Pin to top');
    expect(o.askedFor('projects.pin')).toEqual([{ name: 'never', pinned: true }]);
    expect(names()).toEqual(['never', 'new', 'old']);
    expect(page.win.document.querySelector('.project-name')?.textContent).toBe('never, pinned');
  });

  it('of clones stand in their order and with their tags before the engine has said anything of conversations', async () => {
    const answer = held();
    // Older than every conversation the page could list.
    const facts = {
      '/p/older': { total: 1, conversations: [chatIn('/p/older', 'a', { updated: 3, mode: 'work' })] },
      '/p/old': { total: 1, conversations: [chatIn('/p/old', 'b', { updated: 4 })] },
    };
    const before = { 'sessions.list': () => answer.until, 'projects.glance': () => answer.until };
    await page.show(projectsWorld({ clones: ['never', 'older', 'old'], facts, before }).web(views));
    const stand = () => [names(), page.win.document.querySelectorAll('.session-mode').map((tag) => tag.textContent)];
    const first = stand();
    expect(first).toEqual([
      ['old', 'older', 'never'],
      ['Code', 'Work', 'Code'],
    ]);
    answer.go();
    await settle();
    expect(chats()).toEqual(['About b', 'About a']);
    expect(stand()).toEqual(first);
  });

  it('show a path in the app, and not where a clone lies on the server', async () => {
    await page.show(projectsWorld({ folders: [folderAt(SITE)] }).app(views));
    expect(page.text()).toContain('~/src/site');
    await page.close();
    await page.show(projectsWorld({ clones: ['site'] }).web(views));
    expect(page.text()).not.toContain('/p/site');
  });
});

describe('New conversation', () => {
  it('starts in the mode on the card, says Opening…, and starts one only', async () => {
    const opening = held();
    const folders = [folderAt(NOTES, 2, { mode: 'work' })];
    const o = projectsWorld({ folders, before: { open: () => opening.until } });
    await page.show(o.app(views));
    await page.press('New conversation');
    expect(page.controls('Opening…')).toHaveLength(1);
    await page.press('Opening…');
    expect(o.askedFor('open')).toEqual([{ cwd: NOTES, mode: 'work' }]);
    opening.go();
    await settle();
    expect(page.controls('New conversation')).toHaveLength(1);
  });

  it('starts in the other mode from the menu, for a clone too', async () => {
    const o = projectsWorld({ clones: ['site'] });
    await page.show(o.web(views));
    await page.press('More for site');
    await page.press('Open in work mode');
    expect(o.askedFor('open')).toEqual([['/p/site', 'work']]);
  });
});

describe('the ⋯ menu', () => {
  const menuOf = async (name: string) => {
    await page.press(`More for ${name}`);
    const listed = items();
    await page.press(`More for ${name}`);
    return listed;
  };

  it('in the app reveals, pins and forgets the folder, and leads to all its conversations', async () => {
    const facts = { [SITE]: { total: 41, conversations: [chatIn(SITE, 'a')] }, [PARSER]: { total: 1 } };
    const folders = [
      folderAt(SITE, 5, { pinnedAt: 1 }),
      folderAt(NOTES, 4, { mode: 'work' }),
      folderAt(PARSER, 3, { mode: 'chat' }),
    ];
    const o = projectsWorld({ folders, facts });
    await page.show(o.app(views));
    expect(await menuOf('site')).toEqual([
      'Open in work mode',
      'All 41 conversations',
      'Reveal in Finder',
      'Unpin',
      'Customize egg…',
      'Forget',
    ]);
    // Nothing to list, and nothing that would lead to an empty page.
    expect(await menuOf('notes')).toEqual([
      'Open in code mode',
      'Reveal in Finder',
      'Pin to top',
      'Customize egg…',
      'Forget',
    ]);
    expect(await menuOf('parser')).toEqual([
      'Open in code mode',
      'Open in work mode',
      'All conversations',
      'Reveal in Finder',
      'Pin to top',
      'Customize egg…',
      'Forget',
    ]);
    await page.press('More for site');
    const all = page.controls('All 41 conversations')[0];
    expect(all.getAttribute('href')).toBe('/sessions?folder=%2FUsers%2Fme%2Fsrc%2Fsite');
    await page.press('Reveal in Finder');
    expect(o.askedFor('reveal')).toEqual([SITE]);
  });

  it('on the web removes the clone, once the card has asked', async () => {
    const o = projectsWorld({ clones: ['one', 'two'] });
    await page.show(o.web(views));
    expect(await menuOf('one')).toEqual(['Open in work mode', 'Pin to top', 'Customize egg…', 'Remove']);
    await page.press('More for one');
    await page.press('Remove');
    expect(page.text()).toContain('Remove the clone from the server?');
    expect(o.askedFor('projects.remove')).toEqual([]);
    await page.press('Remove');
    expect(o.askedFor('projects.remove')).toEqual([{ name: 'one' }]);
    expect(names()).toEqual(['two']);
  });

  it('has no Pin or egg in an app that can’t keep one', async () => {
    const o = projectsWorld({ folders: [folderAt(SITE)] });
    const { pinFolder: _, setFolderEgg: _egg, ...desktop } = o.desktop;
    await page.show(o.app(views, { desktop }));
    expect(await menuOf('site')).toEqual(['Open in work mode', 'Reveal in Finder', 'Forget']);
  });
});

describe('the search and the chips', () => {
  const three = () =>
    projectsWorld({
      folders: [folderAt(SITE, 3), folderAt(NOTES, 2, { mode: 'work' }), folderAt(PARSER, 1)],
      facts: {
        [SITE]: { total: 9, conversations: [chatIn(SITE, 'feed', { title: 'Broken feed', updated: 5 })] },
        [PARSER]: { git: { branch: 'recover', changed: 0 } },
      },
      saved: [
        chatIn(SITE, 'feed', { title: 'Broken feed', updated: 5 }),
        chatIn(NOTES, 'old', { title: 'Feed the birds', updated: 2 }),
      ],
    });

  it('are there from two projects up', async () => {
    await page.show(projectsWorld({ folders: [folderAt(SITE)] }).app(views));
    expect(page.controls('Search projects')).toHaveLength(0);
    expect(page.win.document.querySelectorAll('.chip')).toHaveLength(0);
    await page.close();
    await page.show(three().app(views));
    expect(page.controls('Search projects')).toHaveLength(1);
    expect(page.win.document.querySelectorAll('.chip').map((chip) => chip.getAttribute('aria-label'))).toEqual([
      'All 3',
      'Code 2',
      'Work 1',
    ]);
  });

  it('narrow the cards to a mode, and to every one again', async () => {
    await page.show(three().app(views));
    await page.press('Work 1');
    expect(names()).toEqual(['notes']);
    expect(page.win.document.querySelector('.page-count')?.textContent).toContain('1 of 3');
    await page.press('Work 1');
    expect(names()).toHaveLength(3);
    await page.press('Code 2');
    await page.press('All 3');
    expect(names()).toHaveLength(3);
  });

  it('find a project by its branch, and by a conversation no card shows, which its card shows then', async () => {
    const o = three();
    await page.show(o.app(views));
    await search('recover');
    expect(names()).toEqual(['parser']);
    await search('feed');
    expect(names()).toEqual(['site', 'notes']);
    expect(chats()).toEqual(['Broken feed', 'Feed the birds']);
    // The titles alone, as many as the engine gives.
    expect(o.askedFor('sessions.list').at(-1)).toEqual({ query: 'feed', titles: true, limit: 500 });
  });

  it('say so when nothing matches, once the engine has looked, and Show all brings every card back', async () => {
    const answer = held();
    const o = three();
    o.world.before['sessions.list'] = (p: { query?: string }) => p.query && answer.until;
    await page.show(o.app(views));
    await search('kitchen');
    expect(names()).toEqual([]);
    expect(page.text()).not.toContain('No projects match');
    answer.go();
    await settle();
    expect(page.text()).toContain('No projects match “kitchen”.');
    await page.press('Show all');
    expect(names()).toHaveLength(3);
    expect(page.focused()).toBe('Search projects');
  });

  it('find a conversation that is saved while the words stand in the box', async () => {
    const o = three();
    await page.show(o.app(views));
    await search('birds');
    expect(names()).toEqual(['notes']);
    o.world.saved = [chatIn(PARSER, 'new', { title: 'Birds in the parser', updated: 9 }), ...o.world.saved];
    o.saved.refresh();
    await settle();
    expect(names()).toEqual(['notes', 'parser']);
  });

  it('keep to the words in the box when the answer to older ones comes late', async () => {
    const slow = held();
    const o = three();
    // On no card: only the engine's search finds it, so the late answer in its place would empty the page.
    o.world.saved = [...o.world.saved, chatIn(PARSER, 'tokens', { title: 'Lost tokens' })];
    o.world.before['sessions.list'] = (p: { query?: string }) => p.query === 'birds' && slow.until;
    await page.show(o.app(views));
    await search('birds');
    await search('tokens');
    expect(names()).toEqual(['parser']);
    slow.go();
    await settle();
    expect(names()).toEqual(['parser']);
    expect(chats()).toEqual(['Lost tokens']);
  });

  it('say that the conversations are searched when that takes a while, once, and not for a fast answer', async () => {
    let answer = held();
    const o = three();
    o.world.before['sessions.list'] = (p: { query?: string }) => p.query && answer.until;
    await page.show(o.app(views));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const later = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    const type = async (words: string, ms: number) => {
      const [box] = page.controls('Search projects');
      Object.assign(box, { value: words });
      await act(async () => void box.dispatchEvent(new FakeEvent('input')));
      await later(ms);
    };
    // A screen reader hears what changes in an element it knows, so the line is there before it has words.
    const line = page.win.document.querySelector('.project-searching');
    expect([line?.getAttribute('role'), line?.textContent]).toEqual(['status', '']);
    await type('kit', 400);
    expect(line?.textContent).toBe('');
    await type('kitc', 200);
    expect(line?.textContent).toBe('Searching your conversations…');
    const said = line?.childNodes[0];
    await type('kitchen', 1000);
    expect(line?.childNodes[0] === said).toBe(true);
    answer.go();
    await later(0);
    expect(line?.textContent).toBe('');
    expect(page.text()).toContain('No projects match “kitchen”.');
    // Other words wait anew, and those that find a project by its name say nothing of the rest.
    answer = held();
    await type('kitchens', 400);
    expect(line?.textContent).toBe('');
    await type('notes', 1000);
    expect(names()).toEqual(['notes']);
    expect(line?.textContent).toBe('');
    answer.go();
    await later(0);
  });

  it('take the keyboard at /, and Escape empties the box', async () => {
    await page.show(three().app(views));
    page.controls('New conversation')[0].focus();
    await page.key('/');
    expect(page.focused()).toBe('Search projects');
    await search('notes');
    expect(names()).toEqual(['notes']);
    await page.key('Escape');
    expect(names()).toHaveLength(3);
    expect(page.focused()).toBe('Search projects');
  });

  it('still find projects by name when the conversations can’t be searched, and say why', async () => {
    const o = three();
    o.world.before['sessions.list'] = (p: { query?: string }) => {
      if (p.query) throw refusal('The history is locked.');
    };
    await page.show(o.app(views));
    await search('notes');
    expect(names()).toEqual(['notes']);
    expect(page.text()).toContain("Couldn't load the search of your conversations: The history is locked.");
  });
});

describe('what the cards say is read again', () => {
  it('when the saved conversations change, and not when their list is only read again', async () => {
    const o = projectsWorld({ folders: [folderAt(SITE)], saved: [chatIn(SITE, 'a', { updated: 5 })] });
    await page.show(o.app(views));
    expect(o.askedFor('projects.glance')).toHaveLength(1);
    o.saved.refresh();
    await settle();
    expect(o.askedFor('projects.glance')).toHaveLength(1);
    o.world.saved = [chatIn(SITE, 'b', { updated: 9 }), ...o.world.saved];
    o.world.facts[SITE] = { total: 2, conversations: [chatIn(SITE, 'b', { updated: 9 })] };
    o.saved.refresh();
    await settle();
    expect(o.askedFor('projects.glance')).toHaveLength(2);
    expect(chats()).toEqual(['About b']);
  });

  it('of a clone too, which goes first once it is the last used', async () => {
    const o = projectsWorld({ clones: ['one', 'two'], saved: [chatIn('/p/two', 'a', { updated: 5 })] });
    await page.show(o.web(views));
    expect(names()).toEqual(['two', 'one']);
    o.world.saved = [chatIn('/p/one', 'b', { updated: 9, mode: 'work' }), ...o.world.saved];
    o.saved.refresh();
    await settle();
    expect(names()).toEqual(['one', 'two']);
    expect(page.win.document.querySelector('.session-mode')?.textContent).toBe('Work');
    expect(o.askedFor('projects.list')).toHaveLength(2);
  });

  it('when one that is not the newest is renamed, once', async () => {
    const chatsNow = (title: string) => [
      chatIn(SITE, 'new', { updated: 9 }),
      chatIn(SITE, 'old', { updated: 5, title }),
    ];
    const o = projectsWorld({
      folders: [folderAt(SITE)],
      saved: chatsNow('Before'),
      facts: { [SITE]: { total: 2, conversations: chatsNow('Before') } },
    });
    await page.show(o.app(views));
    const rename = (title: string) => {
      o.world.saved = chatsNow(title);
      o.world.facts[SITE] = { total: 2, conversations: chatsNow(title) };
    };
    // The engine names a conversation itself after its first reply, and says so to nobody.
    rename('Named by quail');
    o.saved.refresh();
    await settle();
    expect(chats()).toEqual(['About new', 'Named by quail']);
    expect(o.askedFor('projects.glance')).toHaveLength(2);
    // Renamed on another device: the engine says that something changed, and the list says what.
    rename('Named by hand');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    o.saved.changedElsewhere();
    await act(async () => void (await vi.runAllTimersAsync()));
    vi.useRealTimers();
    await settle();
    expect(chats()).toEqual(['About new', 'Named by hand']);
    expect(o.askedFor('projects.glance')).toHaveLength(3);
  });

  it('when the window comes back into view, with the list', async () => {
    const o = projectsWorld({ folders: [folderAt(SITE)] });
    await page.show(o.app(views));
    o.world.folders = [folderAt(NOTES, 9), ...o.world.folders];
    for (const visibilityState of ['hidden', 'visible']) {
      Object.assign(page.win.document, { visibilityState });
      await act(async () => void page.win.document.dispatchEvent(new FakeEvent('visibilitychange')));
      await settle();
      expect(names()).toEqual(visibilityState === 'hidden' ? ['site'] : ['notes', 'site']);
    }
    expect(o.askedFor('projects.glance').at(-1)).toEqual({ paths: [NOTES, SITE] });
  });

  it('in requests of a hundred folders', async () => {
    const folders = Array.from({ length: 130 }, (_, i) => folderAt(`/w/${String(i).padStart(3, '0')}`, 200 - i));
    const o = projectsWorld({ folders, facts: { '/w/129': { git: { branch: 'last', changed: 0 } } } });
    await page.show(o.app(views));
    expect(o.askedFor('projects.glance').map((p) => (p as { paths: string[] }).paths.length)).toEqual([100, 30]);
    expect(cards()[129]).toContain('last');
  });
});

describe('an engine that says nothing of the projects', () => {
  const unread = () => {
    throw refusal('The page sent a request the engine could not read.', 'invalid');
  };

  it('older than the page: cards without facts, no error, no pin of a clone, and it is not asked again', async () => {
    const o = projectsWorld({
      clones: ['one'],
      saved: [chatIn('/p/one', 'a')],
      before: { 'projects.glance': unread, 'projects.pin': unread },
    });
    await page.show(o.web(views));
    expect(names()).toEqual(['one']);
    expect(page.controls('Retry')).toHaveLength(0);
    expect(page.text()).not.toMatch(/could not read|No conversations yet/);
    await page.press('More for one');
    expect(items()).toEqual(['Open in work mode', 'All conversations', 'Remove']);
    o.world.saved = [chatIn('/p/one', 'b', { updated: 9 })];
    o.saved.refresh();
    await settle();
    expect(o.askedFor('projects.glance')).toHaveLength(1);
  });

  it('older than the page, asked for a pin before that was known: the item goes, without an error', async () => {
    const glance = held();
    const slow = () => glance.until.then(unread);
    const o = projectsWorld({ clones: ['one'], before: { 'projects.glance': slow, 'projects.pin': unread } });
    await page.show(o.web(views));
    await page.press('More for one');
    await page.press('Pin to top');
    glance.go();
    await settle();
    expect(page.text()).not.toContain('could not read');
    await page.press('More for one');
    expect(items()).not.toContain('Pin to top');
  });

  it('for now: the cards stand, and Retry fills them in', async () => {
    let tries = 0;
    const once = () => {
      if (++tries === 1) throw refusal('The history is locked.');
    };
    const o = projectsWorld({
      folders: [folderAt(SITE)],
      facts: { [SITE]: { conversations: [chatIn(SITE, 'a')] } },
      before: { 'projects.glance': once },
    });
    await page.show(o.app(views));
    expect(names()).toEqual(['site']);
    expect(page.text()).toContain("Couldn't load what's in your projects: The history is locked.");
    await page.press('Retry');
    expect(page.text()).not.toContain('The history is locked.');
    expect(chats()).toEqual(['About a']);
  });

  it('nor of the saved conversations: the clones are listed all the same', async () => {
    const locked = () => {
      throw refusal('The history is locked.');
    };
    await page.show(projectsWorld({ clones: ['one', 'two'], before: { 'sessions.list': locked } }).web(views));
    expect(names()).toEqual(['one', 'two']);
  });
});

it('a branch, a folder and a title someone else wrote stand on one line as they are written', async () => {
  const name = 'a\u202Egpj.exe\nb';
  const shown = 'a\\u202egpj.exe\\nb';
  const path = `/Users/me/${name}`;
  const facts = { [path]: { git: { branch: name, changed: 1 }, conversations: [chatIn(path, 'c', { title: name })] } };
  await page.show(projectsWorld({ folders: [folderAt(path)], facts }).app(views));
  expect(page.text().split(shown)).toHaveLength(5); // The name, the path, the branch and the title.
  const said = page.win.document
    .querySelectorAll('*')
    .flatMap((n) => [n.getAttribute('title'), n.getAttribute('aria-label')])
    .concat(page.text());
  expect(said.filter((words) => words?.includes('\u202E') || words?.includes('exe\nb'))).toEqual([]);
});
