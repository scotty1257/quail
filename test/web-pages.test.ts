import { EmptyState } from '@astryxdesign/core/EmptyState';
import { List } from '@astryxdesign/core/List';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { RequestCost } from '../src/util/cost';
import { takeDraft } from '../web/src/draft';
import { GREETINGS, greeting } from '../web/src/greeting';
import { folderProject } from '../web/src/projects';
import { desktopRoute, parseRoute, routePath, scrollKey, webRoute } from '../web/src/router';
import { savedStore } from '../web/src/saved';
import { dayGroups, NO_FILTER, pageState, type SessionRow, timeOfDay } from '../web/src/sessions';
import { unsentStore } from '../web/src/unsent';
import { ApproveView, approveDevice, pendingDevice } from '../web/src/views/Approve';
import { SUGGESTIONS } from '../web/src/views/Brand';
import { ExtensionsPage, ExtensionsView } from '../web/src/views/Extensions';
import { HealthPage, HealthStats, lastCheckedText } from '../web/src/views/Health';
import {
  CHOOSE_FOLDER,
  folderChoices,
  HomePage,
  leftover,
  loadHome,
  type StartSteps,
  startConversation,
  startFolder,
  talkHandover,
} from '../web/src/views/Home';
import {
  Fact,
  MemoryPage,
  MemoryView,
  memoryActions,
  memoryMenuItems,
  memoryStatus,
  profileButtonLabel,
  rebuildProfile,
} from '../web/src/views/Memory';
import { NothingYet } from '../web/src/views/Nest';
import { ProjectCard } from '../web/src/views/ProjectCard';
import { CloneForm, cloneParams, LocalProjectsPage, ProjectsPage } from '../web/src/views/Projects';
import { PromptDialog } from '../web/src/views/PromptDialog';
import { ErrorLine, guardPending, LoadError, Loading, Page, saveAndClose } from '../web/src/views/page';
import {
  DeleteResult,
  SelectionBar,
  SessionFilters,
  SessionGlanceView,
  SessionItem,
  SessionList,
  SessionsEmpty,
  SessionsPage,
  sessionActions,
} from '../web/src/views/Sessions';
import {
  EngineSection,
  entryErrorAfterKey,
  numberEntryMessage,
  SettingsPage,
  SettingsView,
  valueToSave,
} from '../web/src/views/Settings';
import { Enroll, SignIn } from '../web/src/views/SignIn';
import { takeTalkStart } from '../web/src/voice/talkstart';
import { creationOptions, credentialJSON, fromB64url, toB64url } from '../web/src/webauthn';
import { extensionsList } from './fake-extensions';

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe('the router', () => {
  it('resets the main scroller for another page or conversation, not for a search', () => {
    const key = (address: string) => scrollKey(parseRoute(address));
    expect(key('/sessions?q=a')).toBe(key('/sessions?q=ab'));
    expect(key('/sessions?q=a')).toBe(key('/sessions'));
    expect(key('/memory')).not.toBe(key('/sessions'));
    expect(key('/c/one')).not.toBe(key('/c/two'));
    expect(key('/c/one')).toBe(key('/c/one'));
    expect(key('/c/sessions')).not.toBe(key('/sessions'));
  });

  it('routes parse and build', () => {
    const cases: [string, ReturnType<typeof parseRoute>][] = [
      ['/', { page: 'home' }],
      ['/c/abc-123', { page: 'conversation', id: 'abc-123' }],
      ['/sessions', { page: 'sessions' }],
      ['/projects', { page: 'projects' }],
      ['/pictures', { page: 'pictures' }],
      ['/memory', { page: 'memory' }],
      ['/settings', { page: 'settings' }],
      ['/extensions', { page: 'extensions' }],
      ['/health', { page: 'health' }],
      ['/signin', { page: 'signin' }],
      ['/enroll', { page: 'enroll' }],
      ['/approve', { page: 'approve' }],
      ['/app-signin', { page: 'app-signin' }],
    ];
    for (const [path, route] of cases) {
      expect(parseRoute(path)).toEqual(route);
      expect(routePath(route)).toBe(path);
    }
    expect(parseRoute('/memory/')).toEqual({ page: 'memory' });
    expect(parseRoute('/c/../etc')).toEqual({ page: 'notFound' });
    expect(parseRoute('/nowhere')).toEqual({ page: 'notFound' });
  });

  it('keeps the tab, category and month of the Money page in the address', () => {
    const cases: [string, ReturnType<typeof parseRoute>][] = [
      ['/money', { page: 'money' }],
      ['/money/transactions', { page: 'money', tab: 'transactions' }],
      ['/money?month=2026-11', { page: 'money', month: '2026-11' }],
      [
        '/money/transactions?category=Eating+out&month=2026-11',
        { page: 'money', tab: 'transactions', category: 'Eating out', month: '2026-11' },
      ],
      ['/money/transactions?category=Uncategorised', { page: 'money', tab: 'transactions', category: 'Uncategorised' }],
    ];
    for (const [path, route] of cases) {
      expect(parseRoute(path)).toEqual(route);
      expect(routePath(route)).toBe(path);
    }
    // What it does not know is left out, and a tab there is not is no page.
    expect(parseRoute('/money?month=2026-13&category=Nonsense')).toEqual({ page: 'money' });
    expect(parseRoute('/money/loans')).toEqual({ page: 'notFound' });
    // Another tab starts at the top; another month stays where it is.
    const key = (address: string) => scrollKey(parseRoute(address));
    expect(key('/money/budgets')).not.toBe(key('/money'));
    expect(key('/money?month=2026-11')).toBe(key('/money'));
  });

  it('has a Money page in the Mac app and none in a browser', () => {
    for (const address of ['/money', '/money/budgets?month=2026-11']) {
      expect(webRoute(parseRoute(address))).toEqual({ page: 'notFound' });
      expect(desktopRoute(parseRoute(address))).toEqual(parseRoute(address));
    }
  });

  it('has Pictures in the app alone, and keeps the picture a conversation names out of the address', () => {
    expect(desktopRoute({ page: 'pictures' })).toEqual({ page: 'pictures' });
    expect(webRoute({ page: 'pictures' })).toEqual({ page: 'notFound' });
    expect(routePath({ page: 'pictures', show: 'a', edit: 'b' })).toBe('/pictures');
  });

  it('keeps the search on Conversations and Memory in the address, so it survives a refresh and back', () => {
    const cases: [string, ReturnType<typeof parseRoute>][] = [
      ['/sessions?q=parser', { page: 'sessions', q: 'parser' }],
      ['/memory?q=tea+time', { page: 'memory', q: 'tea time' }],
      ['/sessions?q=50%25+%26+more', { page: 'sessions', q: '50% & more' }],
    ];
    for (const [path, route] of cases) {
      expect(parseRoute(path)).toEqual(route);
      expect(routePath(route)).toBe(path);
    }
    expect(parseRoute('/sessions?q=')).toEqual({ page: 'sessions' });
    expect(routePath({ page: 'memory', q: '' })).toBe('/memory');
    expect(parseRoute('/sessions/?q=x&other=1')).toEqual({ page: 'sessions', q: 'x' });
    expect(parseRoute('/c/abc?q=x')).toEqual({ page: 'conversation', id: 'abc' });
    expect(parseRoute('/settings?q=x')).toEqual({ page: 'settings' });
  });
});

/** A request that never answers: the page stays in its loading state, which is what a static render shows. */
const never = (() => new Promise(() => {})) as never;
/** The saved-conversations store over a request that never answers. */
const neverSaved = savedStore(never);

/**
 * Every input, select and textarea in `out` is named by a label element or `aria-labelledby`, not a bare `aria-label`:
 * it sits inside `<label class="field-inline">`, or a `<label for="ID">` names its id (how Astryx fields are
 * labelled), or `aria-labelledby` points at one. This proves a label element exists in the markup, not that it is
 * visible: Astryx can hide a label (`isLabelHidden`) and `<label for>` still counts. An input with the `hidden`
 * attribute (the composer's file picker, opened by its labelled button) is not a field anyone sees or reaches.
 */
function unlabelledFields(out: string): string[] {
  const outside = out.replace(/<label class="field-inline">.*?<\/label>/gs, '');
  const labelled = new Set([...outside.matchAll(/<label\b[^>]*\bfor="([^"]+)"/g)].map((m) => m[1]));
  return [...outside.matchAll(/<(input|select|textarea)\b[^>]*>/g)]
    .map((m) => m[0])
    .filter((tag) => !/\shidden(=""|\s|>|\/)/.test(tag))
    .filter((tag) => {
      const id = /\sid="([^"]+)"/.exec(tag)?.[1];
      return !(id && labelled.has(id)) && !/\saria-labelledby="[^"]+"/.test(tag);
    });
}

describe('labels, loading and empty states', () => {
  it('every field on the data pages has a visible label, not just a placeholder', () => {
    const pages = [
      createElement(HomePage, { request: never, onStart: async () => {}, startMode: 'code' }),
      createElement(SessionsPage, { request: never, saved: neverSaved, query: '', onQuery: () => {} }),
      createElement(MemoryPage, { request: never, query: '', onQuery: () => {} }),
      // The clone form is shut until the page's main button is pressed.
      createElement(CloneForm, { cloning: false, onClone: async () => {}, underNest: true }),
      createElement(Enroll, { onSignedIn: () => {}, token: 'abc' }),
      // The Extensions page, and its new-skill and new-server forms, opened.
      createElement(ExtensionsView, { list: extensionsList(), actions: { enable: never, restart: never } as never }),
      createElement(ExtensionsView, {
        list: extensionsList(),
        actions: {} as never,
        startEditing: { kind: 'skill', key: 'new' },
      }),
      createElement(ExtensionsView, {
        list: extensionsList(),
        actions: {} as never,
        startEditing: { kind: 'server', key: 'new' },
      }),
    ];
    for (const page of pages) expect(unlabelledFields(html(page))).toEqual([]);
    const home = html(pages[0]);
    // The pickers sit in the composer's footer with their labels hidden; the message box's label is hidden too.
    expect(home).toMatch(/<label for="[^"]+"[^>]*>Mode<\/label>/);
    expect(home).toMatch(/<label for="[^"]+"[^>]*>Project<\/label>/);
    expect(home).toMatch(/<label for="[^"]+"[^>]*>Message<\/label>/);
    // Conversations' search box is a magnifier and a placeholder, as Settings' is; its label is for a screen reader.
    expect(html(pages[1])).toMatch(/<label for="[^"]+"[^>]*>Search conversations<\/label>/);
    expect(html(pages[2])).toMatch(/>Add a fact<\/span><\/label>/);
    expect(html(pages[2])).toMatch(/>Search memory<\/span><\/label>/);
    expect(html(pages[3])).toMatch(/>Repository address<\/span><\/label>/);
    expect(html(pages[3])).toMatch(/>Folder name \(optional\)<\/span><\/label>/);
    expect(html(pages[4])).toMatch(/>Device name<\/span><\/label>/);
  });

  it("a long pick's search box has a visible label", () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ value: `m${i}`, label: `Model ${i}` }));
    const out = html(
      createElement(PromptDialog, { prompt: { type: 'pick', title: 'Model', items } as never, onAnswer: () => {} }),
    );
    expect(unlabelledFields(out)).toEqual([]);
  });

  it('says what each page is loading', () => {
    const loading = (el: Parameters<typeof html>[0]) => /role="progressbar" aria-label="([^"]+)"/.exec(html(el))?.[1];
    expect(loading(createElement(HomePage, { request: never, onStart: async () => {}, startMode: 'code' }))).toBe(
      'Loading projects…',
    );
    // A chat has no Project picker, so it has no projects to wait for.
    expect(loading(createElement(HomePage, { request: never, onStart: async () => {} }))).toBeUndefined();
    expect(
      loading(createElement(SessionsPage, { request: never, saved: neverSaved, query: '', onQuery: () => {} })),
    ).toBe('Loading conversations…');
    expect(loading(createElement(MemoryPage, { request: never, query: '', onQuery: () => {} }))).toBe(
      'Loading memory…',
    );
    expect(loading(createElement(ProjectsPage, { request: never, saved: neverSaved, onOpen: async () => {} }))).toBe(
      'Loading projects…',
    );
    expect(loading(createElement(SettingsPage, { request: never }))).toBe('Loading settings…');
    expect(loading(createElement(ExtensionsPage, { request: never }))).toBe('Loading extensions…');
    expect(loading(createElement(HealthPage, { request: never }))).toBe('Running checks…');
  });

  it('sign-in pages show the bird once with the spinning egg beside it, over the Quail heading', () => {
    const pages = [
      createElement(Enroll, { onSignedIn: () => {}, token: 'abc' }),
      createElement(SignIn, { onSignedIn: () => {} }),
    ];
    for (const page of pages) {
      const out = html(page);
      expect(out).toMatch(/<h1[^>]*>Quail<\/h1>/);
      // The large quail, as on the start screens, not the sidebar's small sprite scaled up.
      expect(out).not.toContain('pixel-sprite');
      expect(out.match(/class="pixel-art pixel-quail /g)).toHaveLength(1);
      expect(out.match(/class="pixel-egg /g)).toHaveLength(1);
      expect(out).toMatch(
        /<div class="bird-and-egg"><svg class="pixel-art pixel-quail quail-lg"[^>]*>[\s\S]*?<\/svg><canvas class="pixel-egg egg-md"/,
      );
      expect(out.indexOf('pixel-egg')).toBeLessThan(out.search(/<h1/));
      expect(badNesting(out)).toEqual([]);
    }
  });

  it('the approve view shows the large quail alone, with no egg', () => {
    const out = html(
      createElement(ApproveView, { link: { device: 'studio mac', check: 'A1B2C3' }, onApprove: () => {} }),
    );
    expect(out.match(/class="pixel-art pixel-quail quail-lg"/g)).toHaveLength(1);
    expect(out).not.toContain('pixel-sprite');
    expect(out).not.toContain('pixel-egg');
  });

  it('SignIn and Enroll are the page, so each has one main landmark; the approve view sits in the shell and has none', () => {
    for (const page of [
      createElement(Enroll, { onSignedIn: () => {}, token: 'abc' }),
      createElement(Enroll, { onSignedIn: () => {}, token: '' }),
      createElement(SignIn, { onSignedIn: () => {} }),
    ])
      expect(html(page).match(/<main\b/g)).toHaveLength(1);
    const link = { device: 'studio mac', check: 'A1B2C3' };
    const approve = html(createElement(ApproveView, { link, onApprove: () => {} }));
    expect(approve).not.toMatch(/<main\b/);
    expect(badNesting(approve)).toEqual([]);
  });

  it('an empty list says what belongs there, and an empty search or filter says what found nothing', () => {
    const empty = (over: Record<string, unknown>) =>
      html(createElement(SessionList, { ...listProps([]), ...over } as never));
    expect(empty({})).toContain('No conversations yet. Start one from New.');
    expect(empty({ query: ' tea ' })).toContain('No conversations match “tea”.');
    expect(empty({ filter: { modes: ['code'], project: '' } })).toContain('No conversations match these filters.');
    expect(empty({ query: 'tea', filter: { modes: ['code'], project: '' } })).toContain(
      'No conversations match “tea” with these filters.',
    );
  });

  it('a load error says what failed and offers to try again', () => {
    const out = html(
      createElement(LoadError, { what: 'conversations', error: 'The connection dropped.', onRetry() {} }),
    );
    expect(out).toContain('Couldn&#x27;t load conversations: The connection dropped.');
    expect(out).toContain('Retry');
    expect(out).toContain('<button');
    expect(out).toContain('role="alert"');
    expect(html(createElement(LoadError, { what: 'x', onRetry() {} }))).toBe('');
  });
});

/** `text` as a pattern that matches it literally. */
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('the home page', () => {
  const home = html(createElement(HomePage, { request: never, onStart: async () => {} }));

  it('is one column: the bird, a greeting, the composer, the briefing, then the prompts', () => {
    // The column is the whole page: no egg in the corner, and the bird stands alone.
    expect(home).toMatch(/^<div class="home-stage"><canvas[^>]*><\/canvas><div class="home" data-mode="chat">/);
    expect(home).not.toContain('page-frame');
    expect(home.match(/class="pixel-art pixel-quail quail-lg"/g)).toHaveLength(1);
    expect(home).not.toContain('pixel-sprite');
    expect(home).not.toContain('pixel-egg');
    expect(home).not.toContain('bird-and-egg');
    const order = [
      home.indexOf('pixel-quail'),
      home.indexOf('home-greeting'),
      home.indexOf('<textarea'),
      home.search(/Today&#x27;s briefing/),
      home.indexOf(SUGGESTIONS[0]),
    ];
    for (const at of order) expect(at).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(badNesting(home)).toEqual([]);
  });

  it('greets the owner with a line for the hour, under the hidden heading that names the page as the nav does', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const shown = (out: string) =>
        /<p class="[^"]*\bhome-greeting\b[^"]*"[^>]*>([^<]*)<\/p>/.exec(out)?.[1].replace(/&#x27;/g, "'");
      // A local time, so the hour is 9 in any time zone.
      vi.setSystemTime(new Date(2026, 11, 12, 9, 30));
      const morning = html(createElement(HomePage, { request: never, onStart: async () => {} }));
      expect(morning.match(/<h1\b/g)).toHaveLength(1);
      expect(morning).toMatch(/<h1 class="sr-only">New conversation<\/h1>/);
      // The line is the one greeting() picks for that moment: a morning line or one for any hour.
      const line = GREETINGS.find((g) => g.text === shown(morning));
      expect(line).toBeDefined();
      expect([undefined, 'morning']).toContain(line?.when);
      expect(shown(morning)).toBe(greeting(new Date()).text);
      // The product's name is in the sidebar; the pane no longer repeats it as a title.
      expect(morning).not.toMatch(/>Quail</);
      vi.setSystemTime(new Date(2026, 11, 12, 23, 5));
      const late = GREETINGS.find(
        (g) => g.text === shown(html(createElement(HomePage, { request: never, onStart: async () => {} }))),
      );
      expect([undefined, 'late']).toContain(late?.when);
    } finally {
      vi.useRealTimers();
    }
  });

  /** The quiet pickers in the composer's footer. */
  const pickers = (page: string) => page.match(/class="astryx-selector [^"]*" data-variant="ghost" data-size="sm"/g);
  /** Where a picker's label is, when it sits between the message box and Send; -1 when the picker is not there. */
  const inFooter = (page: string, label: string) => {
    const at = page.search(new RegExp(`<label[^>]*>${label}</label>`));
    return at > page.indexOf('<textarea') && at < page.search(/aria-label="Send/) ? at : -1;
  };

  it('writes in the real composer, with no @ for files and the Mode picker in its footer', () => {
    expect(home.match(/class="composer"/g)).toHaveLength(1);
    expect(home).toContain('placeholder="Message Quail"');
    expect(inFooter(home, 'Mode')).toBeGreaterThan(-1);
    expect(home).toContain('>Chat</span>');
  });

  it('offers no project for a chat or a question, which have none', () => {
    for (const startMode of ['chat', 'ask'] as const) {
      const page = html(createElement(HomePage, { request: never, onStart: async () => {}, startMode }));
      expect(pickers(page), startMode).toHaveLength(1);
      expect(page, startMode).not.toContain('Project</label>');
      expect(page, startMode).not.toContain('No project');
    }
  });

  it('offers the Project picker beside Mode for Code, starting with no project', () => {
    const code = html(createElement(HomePage, { request: never, onStart: async () => {}, startMode: 'code' }));
    expect(pickers(code)).toHaveLength(2);
    expect(inFooter(code, 'Project')).toBeGreaterThan(inFooter(code, 'Mode'));
    for (const option of ['Code', 'No project']) expect(code).toContain(`>${option}</span>`);
  });

  it('shows the briefing and the suggestions as one row of chips, disabled while it loads', () => {
    const row = home.match(/<ul aria-label="Suggestions" class="suggestion-chips">.*?<\/ul>/)?.[0] ?? '';
    const chip = (text: string) =>
      new RegExp(`<li><button[^>]*aria-disabled="true"[^>]*>(?:(?!</button>).)*>${literal(text)}<`);
    for (const text of ['Today&#x27;s briefing', ...SUGGESTIONS]) expect(row).toMatch(chip(text));
    // No button over a list: the briefing is the row's first chip.
    expect(row.indexOf('Today&#x27;s briefing')).toBeLessThan(row.indexOf(SUGGESTIONS[0]));
    expect(home.match(/Today&#x27;s briefing/g)).toHaveLength(1);
    expect(home).not.toContain('aria-label="Suggested prompts"');
  });

  it('lists no conversations: the sidebar and the Conversations page do that', () => {
    for (const gone of ['Running now', '>Recent<', 'All conversations', 'Start a conversation'])
      expect(home).not.toContain(gone);
  });

  it('loads only the folders and the projects', async () => {
    const asked: string[] = [];
    const request = async (method: string) => {
      asked.push(method);
      if (method === 'session.live') return { roots: ['/srv/p'], sessions: [{ sessionId: 'old' }], userName: 'Scotty' };
      return { projects: [{ name: 'site', path: '/srv/p/site' }] };
    };
    expect(await loadHome(request as never)).toEqual({
      roots: ['/srv/p'],
      projects: [{ name: 'site', path: '/srv/p/site' }],
      userName: 'Scotty',
    });
    expect(asked.sort()).toEqual(['projects.list', 'session.live']);
  });
});

describe('starting a conversation from home', () => {
  /** Steps that write down what happens and, at the moment it is shown, what the new conversation's composer finds. */
  const record = (over: Partial<StartSteps> = {}) => {
    const log: string[] = [];
    const steps: StartSteps = {
      open: async (o) => {
        log.push(`open ${o.mode}${o.today ? ' today' : ''} in ${o.cwd}`);
        return 's1';
      },
      show: (id) => {
        const draft = takeDraft(id);
        log.push(`show ${id}${draft ? ` with ${JSON.stringify(draft)}` : ''}`);
      },
      ...over,
    };
    return { log, steps };
  };

  it("opens in the chosen project, else the server's first folder", () => {
    expect(startFolder('/srv/p/site', ['/srv/p'])).toEqual({ cwd: '/srv/p/site' });
    expect(startFolder('', ['/srv/p', '/srv/q'])).toEqual({ cwd: '/srv/p' });
    expect(startFolder('', [])).toEqual({ error: 'The server has no folder to work in. Check QUAIL_PROJECTS_DIR.' });
  });

  it('says what to do when the folders have not loaded yet, or failed to', () => {
    expect(startFolder('', undefined)).toEqual({ error: 'Quail is still loading. Send again in a moment.' });
    expect(startFolder('/srv/p/site', undefined, true)).toEqual({
      error: "The page didn't finish loading. Press Retry, then send again.",
    });
  });

  it("sends nothing itself: it hands the first message to the new conversation's composer, then shows it", async () => {
    takeDraft('s1');
    const { log, steps } = record();
    await startConversation(
      steps,
      { cwd: '/srv/p', mode: 'code' },
      { text: 'fix the test', images: ['aGk='], send: true },
    );
    expect(log).toEqual(['open code in /srv/p', 'show s1 with {"text":"fix the test","images":["aGk="],"send":true}']);
  });

  it("drops what home's box kept once it went with the conversation, and keeps it when the opening fails", async () => {
    const box = unsentStore.live(undefined, { add: () => {}, error: () => {} });
    const start = (open: () => Promise<string>) =>
      startConversation(
        { open, show: () => {} },
        { cwd: '/srv/p', mode: 'chat' },
        { text: 'half', images: [], send: false },
      );
    unsentStore.keep(undefined, { text: 'half', attached: [] });
    await expect(start(() => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(unsentStore.get()?.text).toBe('half');
    await start(async () => 's9');
    expect(unsentStore.get()).toBeUndefined();
    takeDraft('s9');
    box();
  });

  it.each([
    ['a sent message', true],
    ['what was left in the box', false],
  ])('keeps a new draft typed on home while the conversation for %s was opening', async (_what, send) => {
    const box = unsentStore.live(undefined, { add: () => {}, error: () => {} });
    let opened: (id: string) => void = () => {};
    const started = startConversation(
      { open: () => new Promise((resolve) => (opened = resolve)), show: () => {} },
      { cwd: '/srv/p', mode: 'chat' },
      { text: 'the first', images: [], send },
    );
    unsentStore.keep(undefined, { text: 'a new idea', attached: [] });
    opened('s9');
    await started;
    expect(unsentStore.get()?.text).toBe('a new idea');
    takeDraft('s9');
    unsentStore.keep(undefined, { text: '', attached: [] });
    box();
  });

  it('is not done until home has left the screen, so its composer stays held', async () => {
    let left = () => {};
    let done = false;
    const steps = { open: async () => 's1', show: () => new Promise<void>((resolve) => (left = resolve)) };
    const started = startConversation(steps, { cwd: '/srv/p', mode: 'chat' }).then(() => (done = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    left();
    await started;
    expect(done).toBe(true);
  });

  it("carries what was left in home's box into today's briefing, unsent", async () => {
    const { log, steps } = record();
    await startConversation(steps, { cwd: '/srv/p', mode: 'chat', today: true }, leftover('half a thought', []));
    expect(log).toEqual([
      'open chat today in /srv/p',
      'show s1 with {"text":"half a thought","images":[],"send":false}',
    ]);
    const bare = record();
    await startConversation(bare.steps, { cwd: '/srv/p', mode: 'chat', today: true }, leftover('  ', []));
    expect(bare.log).toEqual(['open chat today in /srv/p', 'show s1']);
  });

  it('keeps an empty box out of the handover, and attached images in it', () => {
    expect(leftover('', [])).toBeUndefined();
    expect(leftover(' \n ', [])).toBeUndefined();
    expect(leftover('', ['aGk='])).toEqual({ text: '', images: ['aGk='], send: false });
    expect(leftover('note', [])).toEqual({ text: 'note', images: [], send: false });
  });

  it("turns Talk on in the conversation home's Talk button opens, carrying the box's text unsent", async () => {
    const { log, steps } = record();
    await startConversation(steps, { cwd: '/srv/p', mode: 'chat' }, { ...talkHandover(leftover('half', [])) });
    expect(log).toEqual(['open chat in /srv/p', 'show s1 with {"text":"half","images":[],"send":false}']);
    expect(takeTalkStart('s2')).toBe(false);
    expect(takeTalkStart('s1')).toBe(true);
    expect(takeTalkStart('s1')).toBe(false);
    const bare = record();
    await startConversation(bare.steps, { cwd: '/srv/p', mode: 'chat' }, talkHandover(undefined));
    expect(bare.log).toEqual(['open chat in /srv/p', 'show s1']);
    expect(takeTalkStart('s1')).toBe(true);
  });

  it('leaves Talk off in a conversation opened by sending', async () => {
    const { steps } = record();
    await startConversation(steps, { cwd: '/srv/p', mode: 'chat' }, { text: 'hi', images: [], send: true });
    expect(takeTalkStart('s1')).toBe(false);
  });

  it('rejects when the conversation does not open, and hands nothing over, so home keeps the text', async () => {
    takeDraft();
    const { log, steps } = record({
      open: async () => {
        throw new Error('No such folder.');
      },
    });
    const first = { text: 'hi', images: [], send: true };
    await expect(startConversation(steps, { cwd: '/srv/p', mode: 'chat' }, first)).rejects.toThrow('No such folder.');
    expect(log).toEqual([]);
    expect(takeDraft()).toBeUndefined();
  });
});

type PageProps = Parameters<typeof Page>[0];

describe('the page frame', () => {
  it('says a page is not here, inside the frame', () => {
    const out = html(
      createElement(
        Page,
        { title: 'Not found' } as PageProps,
        createElement(EmptyState, { title: 'There is no page here.' }),
      ),
    );
    expect(out).toContain('There is no page here.');
    expect(out).toMatch(/<h1[^>]*>Not found<\/h1>/);
  });

  it('is a reading column by default and a wider one on request', () => {
    expect(html(createElement(Page, { title: 'T' } as PageProps, 'x'))).toContain('page-frame-form');
    expect(html(createElement(Page, { title: 'T', width: 'wide' } as PageProps, 'x'))).toContain('page-frame-wide');
  });

  it('shows a dismissable error line, and nothing without text', () => {
    const out = html(createElement(ErrorLine, { text: 'It broke', onDismiss() {} }));
    expect(out).toContain('It broke');
    expect(out).toContain('Dismiss');
    expect(html(createElement(ErrorLine, {}))).toBe('');
  });

  it('names what it waits for with a status', () => {
    expect(html(createElement(Loading, { text: 'Loading things…' }))).toContain('Loading things…');
  });
});

describe('pending actions', () => {
  it('shows pending while an action runs and ignores a second press until it is done', async () => {
    const seen: boolean[] = [];
    const run = guardPending({ current: false }, (p) => seen.push(p));
    let finish = () => {};
    let calls = 0;
    const action = () =>
      new Promise<void>((resolve) => {
        calls += 1;
        finish = resolve;
      });
    const first = run(action);
    await run(action);
    expect(calls).toBe(1);
    finish();
    await first;
    expect(seen).toEqual([true, false]);
    await expect(run(async () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(seen.at(-1)).toBe(false);
    void run(action);
    expect(calls).toBe(2);
  });
});

const memory = (over: Record<string, unknown>) => ({
  id: 1,
  uid: 'u1',
  text: 'Lives in Leeds',
  kind: 'identity',
  source: 'auto',
  sessionId: null,
  sensitive: false,
  status: 'active',
  supersededBy: null,
  created: Date.UTC(2026, 10, 3),
  updated: Date.UTC(2026, 10, 3),
  lastUsed: null,
  uses: 0,
  ...over,
});

describe('the memory page', () => {
  it("keeps Undo last change and Export in one menu at the end of the title's line", () => {
    const page = html(createElement(MemoryPage, { request: never, query: '', onQuery: () => {} }));
    const head = page.match(/<header class="([^"]+)">.*?<\/header>/)?.[0] ?? '';
    // The head is as wide as the fields under it, so the menu at its end lines up with their end.
    expect(head).toMatch(/^<header class="page-head page-head-form">/);
    const actions = head.match(/<div class="page-actions">.*<\/div>/)?.[0] ?? '';
    expect(actions.match(/<button\b/g)).toHaveLength(1);
    expect(actions).toMatch(/<button[^>]*aria-haspopup="menu"/);
    expect(actions).toContain('aria-label="Memory actions"');
    expect(actions).toContain('iconoir-more-horiz');
    for (const gone of ['Undo last change', 'Rebuild profile', 'Export']) expect(page).not.toContain(gone);
  });

  it("names the menu's items as the buttons were, each pending and disabled as it was", () => {
    const items = (state: Parameters<typeof memoryMenuItems>[0]) =>
      memoryMenuItems(state).map(({ id, label, isDisabled }) => [id, label, isDisabled]);
    // Rebuilding the profile is the Profile section's own button, so the menu has no second way to it.
    expect(items({ undoing: false, loaded: true })).toEqual([
      ['undo', 'Undo last change', false],
      ['export', 'Export', false],
    ]);
    // While Undo runs it says so and takes no second press; Export waits for what it exports.
    expect(items({ undoing: true, loaded: false })).toEqual([
      ['undo', 'Undoing…', true],
      ['export', 'Export', true],
    ]);
  });

  it("announces a rebuild on the page's status line while it runs", () => {
    expect(memoryStatus({ undoing: false, rebuilding: false })).toBe('');
    expect(memoryStatus({ undoing: false, rebuilding: true })).toBe('Rebuilding profile…');
  });

  const built = { sections: { identity: 'A developer in Leeds.' }, builtAt: 1, fromEvents: 1 } as never;
  const memoryWith = (profile: unknown, pending = false) =>
    html(
      createElement(MemoryView, {
        memories: [],
        profile: profile as never,
        actions: {} as never,
        rebuild: { pending, onPress: () => {} },
      }),
    );

  it('puts a Rebuild button on the Profile heading, busy and disabled while it runs', () => {
    const out = memoryWith(built);
    expect(out).toMatch(/<div class="profile-head"><h2[^>]*>Profile<\/h2><button/);
    const button = out.match(/<button[^>]*>.*?<\/button>/)?.[0] ?? '';
    expect(button).toContain('Rebuild');
    expect(button).toContain('iconoir-refresh-double');
    expect(button).not.toMatch(/disabled/);
    expect(out).toContain('A developer in Leeds.');
    const busy = memoryWith(built, true).match(/<button[^>]*>.*?<\/button>/)?.[0] ?? '';
    expect(busy).toContain('Rebuilding…');
    expect(busy).toContain('aria-disabled="true"');
  });

  it('shows the Profile section with a Build profile button before there is a profile, or when it is empty', () => {
    for (const profile of [null, { sections: { identity: ' ', work: '' }, builtAt: 1, fromEvents: 0 }]) {
      const out = memoryWith(profile);
      expect(out).toMatch(/<h2[^>]*>Profile<\/h2>/);
      expect(out).toContain('Build profile');
      expect(out).toContain('No profile yet. Quail builds one from what it remembers about you.');
      expect(out).not.toContain('<dl');
    }
  });

  it('labels the profile button by whether there is a profile and whether it is rebuilding', () => {
    expect(profileButtonLabel({ built: true, rebuilding: false })).toBe('Rebuild');
    expect(profileButtonLabel({ built: false, rebuilding: false })).toBe('Build profile');
    expect(profileButtonLabel({ built: true, rebuilding: true })).toBe('Rebuilding…');
  });

  it('a rebuild asks the engine, and says so when the new profile is empty', async () => {
    const calls: unknown[] = [];
    const answering = (profile: unknown) =>
      (async (method: string, params: unknown) => {
        calls.push([method, params]);
        return { profile };
      }) as never;
    expect(await rebuildProfile(answering(built))).toBeUndefined();
    expect(calls).toEqual([['memory.profile', { rebuild: true }]]);
    const empty = { sections: { identity: '', work: '' }, builtAt: 1, fromEvents: 0 };
    expect(await rebuildProfile(answering(empty))).toBe(
      'The profile is empty: Quail found nothing about you in what it remembers. Add a few facts, or just talk to Quail, then build it again.',
    );
  });

  it("a rebuild that fails rejects with the engine's sentence, for the page's error line", async () => {
    const failing = (async () => {
      throw new Error("The fast model (small) couldn't build the profile. Check models.fast in config.toml.");
    }) as never;
    await expect(rebuildProfile(failing)).rejects.toThrow(/Check models\.fast/);
  });

  it('the memory page groups by kind and shows the source conversation', () => {
    const out = html(
      createElement(MemoryView, {
        memories: [
          memory({ uid: 'a', text: 'Prefers tea', kind: 'preference', sessionId: 's-42' }),
          memory({ uid: 'b', text: 'Lives in Leeds', kind: 'identity', source: 'user' }),
          memory({ uid: 'c', text: 'Has a bank PIN', kind: 'fact', sensitive: true }),
        ] as never,
        profile: { sections: { identity: 'A developer in Leeds.' }, builtAt: 1, fromEvents: 1 } as never,
        actions: {} as never,
        rebuild: { pending: false, onPress: () => {} },
      }),
    );
    const headings = [...out.matchAll(/<h2[^>]*>([^<]+)<\/h2>/g)].map((m) => m[1]);
    expect(headings).toEqual(['Profile', 'Who you are', 'Preferences', 'Facts']);
    expect(out).toContain('href="/c/s-42"');
    expect(out).toContain('Saved automatically');
    expect(out).toContain('You added this');
    expect(out).not.toContain('class="badge sensitive"');
    expect(out.match(/>Sensitive</g)).toHaveLength(1);
    expect(out).toContain('A developer in Leeds.');
  });
});

/** Block elements found inside an inline or paragraph one: the nesting browsers reject. */
function badNesting(markup: string): string[] {
  const inline = new Set(['p', 'span', 'label', 'a', 'button']);
  const block = new Set(['form', 'ol', 'ul', 'div', 'section', 'h2', 'h3', 'textarea']);
  const stack: string[] = [];
  const bad: string[] = [];
  for (const m of markup.matchAll(/<(\/?)([a-z0-9]+)\b[^>]*?(\/?)>/g)) {
    const [, close, tag, selfClose] = m;
    if (['input', 'br', 'img', 'hr'].includes(tag) || selfClose) continue;
    if (close) {
      stack.length = Math.max(0, stack.lastIndexOf(tag));
      continue;
    }
    const parent = stack.find((t) => inline.has(t));
    if (parent && block.has(tag)) bad.push(`<${tag}> in <${parent}>`);
    stack.push(tag);
  }
  return bad;
}

describe('a fact row', () => {
  const row = (start: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
    html(
      createElement(List, null, createElement(Fact, { memory: memory(over) as never, actions: {} as never, start })),
    );

  it('puts the sensitive badge on the sensitive fact only', () => {
    expect(row({}, { sensitive: true })).toContain('>Sensitive<');
    expect(row({}, { sensitive: false })).not.toContain('Sensitive');
  });

  it('keeps its action buttons valid inside the row (a span wrapper)', () => {
    expect(badNesting(row())).toEqual([]);
  });

  it('is marked as a fact, so a phone can put its buttons under it', () => {
    expect(row()).toMatch(/<li[^>]*class="[^"]*\bfact-row\b/);
  });

  it('shows the edit form in its own row, labelled, with valid nesting', () => {
    const out = row({ editing: true });
    expect(out).toMatch(/<li class="fact-more"[^>]*><form/);
    expect(out).toMatch(/>Fact<\/span><\/label>|>Fact<\/label>/);
    expect(out).toContain('Save');
    expect(badNesting(out)).toEqual([]);
  });

  it('shows the history and an error in their own row, with valid nesting', () => {
    const events = [{ uid: 'e1', op: 'edit', at: 1, origin: 'laptop', record: { text: 'Lives in Leeds' } }];
    const out = row({ history: events, error: 'No connection' });
    expect(out).toContain('<ol class="history" aria-label="History"');
    expect(out).not.toMatch(/<h3[^>]*>History</);
    expect(out).toContain('Edited');
    expect(out).toContain('No connection');
    expect(out.indexOf('fact-more')).toBeGreaterThan(out.indexOf('Saved automatically'));
    expect(badNesting(out)).toEqual([]);
  });

  it('keeps the wide pages search and add fields at the form width', () => {
    const memoryPage = html(createElement(MemoryPage, { request: never, query: '', onQuery: () => {} }));
    const sessions = html(
      createElement(SessionsPage, { request: never, saved: neverSaved, query: '', onQuery: () => {} }),
    );
    expect(memoryPage).toContain('<div class="field-row">');
    // The Conversations page is a reading width itself, and its search box spans the list it filters.
    expect(sessions).toContain('Search conversations');
    expect(sessions).not.toContain('<div class="field-row">');
    expect(memoryPage).toContain('class="inline-form"');
  });
});

describe('rows on the Conversations and Projects pages', () => {
  const session: SessionRow = {
    id: 's1',
    mode: 'code',
    model: 'm',
    title: 'Fix the parser',
    cwd: '/p/site',
    created: 1,
    updated: new Date(2026, 11, 12, 9, 5).getTime(),
    description: 'The last token was dropped at the end of the file.',
  };
  const inList = (child: ReturnType<typeof createElement>) => html(createElement(List, null, child));
  const item = (over: Record<string, unknown> = {}) =>
    inList(
      createElement(SessionItem, {
        session,
        selected: false,
        actions: {} as never,
        onSelect() {},
        onDelete() {},
        onInspect() {},
        ...over,
      }),
    );

  it('nest validly in every state of a conversation row', () => {
    for (const over of [{}, { startRenaming: true }, { selected: true }, { session: { ...session, inMessages: true } }])
      expect(badNesting(item(over))).toEqual([]);
    // Renaming is in place: the field is in the row itself, not in a second item under it.
    expect(item({ startRenaming: true })).toMatch(
      /^<ul[^>]*><li class="session-row"[^>]*>.*<form class="session-rename"/s,
    );
    expect(item({ startRenaming: true }).match(/<li\b/g)).toHaveLength(1);
  });

  it('show the title as a link, the sentence about it, and where and when, with no number', () => {
    const out = item();
    expect(out).not.toContain('session-number');
    expect(out).toContain('<a class="row-title" href="/c/s1">Fix the parser</a>');
    expect(out).toContain('The last token was dropped at the end of the file.');
    expect(out).toContain(
      `<span class="session-mode" data-mode="code">Code</span><span>site, ${timeOfDay(session.updated)}</span>`,
    );
    expect(item({ session: { ...session, description: undefined } })).not.toContain('session-description');
    expect(item({ session: { ...session, inMessages: true } })).toContain('Found in its messages.');
  });

  it('have a checkbox named for the conversation and a menu button, each with its own name', () => {
    const out = item();
    expect(out).toMatch(/<input[^>]*type="checkbox"/);
    expect(out).toContain('Select Fix the parser');
    const more = /<button[^>]*aria-label="More for Fix the parser"[^>]*>/.exec(out)?.[0];
    expect(more).toContain('aria-haspopup="menu"');
    // Rename and Delete are in the menu (rowMenu): the row has no trash can and no text buttons.
    expect(out).not.toMatch(/aria-label="Delete Fix the parser"/);
    expect(out).not.toMatch(/>Rename<|>Delete</);
    expect(item({ selected: true })).toMatch(/<input[^>]*type="checkbox"[^>]*checked=""/);
  });

  it('are memoised, so a tick or a keystroke redraws the rows it changes and not all two hundred', () => {
    expect((SessionItem as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
  });

  it('nest validly in both states of a project’s card', () => {
    const conversations = [{ id: 'a', mode: 'code', model: 'm', title: 'A', cwd: '/p/site', created: 1, updated: 1 }];
    const glance = { path: '/p/site', git: { branch: 'main', changed: 3 }, total: 1, conversations };
    const project = folderProject({ path: '/p/site', mode: 'code', openedAt: 1, pinnedAt: 1 }, glance);
    const acts = { open: async () => {}, remove: async () => {} };
    const activities = new Map([['a', 'running' as const]]);
    for (const startConfirming of [false, true]) {
      const card = { project, subject: 'site', activities, now: 1, acts, startConfirming };
      const out = html(createElement('ul', null, createElement(ProjectCard, card)));
      expect(badNesting(out)).toEqual([]);
      expect(out.includes('row-actions')).toBe(startConfirming);
    }
  });
});

describe('the settings page', () => {
  it('settings shows a machine-only key as read-only', () => {
    const out = html(
      createElement(SettingsView, {
        fields: [
          {
            key: 'maxSteps',
            section: 'Agent',
            label: 'Max steps',
            help: 'Steps per turn.',
            kind: 'number',
            applies: 'now',
            value: 40,
            editable: true,
          },
          {
            key: 'autoApprove',
            section: 'Agent',
            label: 'Auto-approve',
            help: 'Approve without asking.',
            kind: 'bool',
            applies: 'now',
            value: false,
            editable: false,
          },
        ],
        onSet: async () => undefined,
      }),
    );
    expect(out).toMatch(/<input(?![^>]*(disabled|aria-disabled))[^>]*value="40"[^>]*>/);
    // Astryx keeps a disabled control focusable and says so with aria-disabled, not the disabled attribute.
    expect(out).toMatch(/<input[^>]*aria-disabled="true"[^>]*>/);
    expect(out).toContain('Set in config.toml on the machine');
    expect(out).toContain('Steps per turn.');
  });

  it('settings nests validly and labels every field, for each kind', () => {
    const base = { section: 'Agent', help: 'Some help.', applies: 'restart' as const, editable: true };
    const out = html(
      createElement(SettingsView, {
        fields: [
          { ...base, key: 'a', label: 'Text one', kind: 'text', value: 'x' },
          { ...base, key: 'b', label: 'Number one', kind: 'number', value: 3 },
          { ...base, key: 'c', label: 'Switch one', kind: 'bool', value: true },
          { ...base, key: 'd', label: 'Choice one', kind: 'choice', choices: ['x', 'y'], value: 'x' },
          { ...base, key: 'e', label: 'Locked', kind: 'bool', value: false, editable: false },
        ],
        onSet: async () => undefined,
      }),
    );
    expect(badNesting(out)).toEqual([]);
    expect(unlabelledFields(out)).toEqual([]);
    for (const label of ['Text one', 'Number one', 'Switch one', 'Choice one', 'Locked']) expect(out).toContain(label);
  });

  it('the settings page nests validly and labels its fields', () => {
    const out = html(createElement(SettingsPage, { request: never }));
    expect(badNesting(out)).toEqual([]);
    expect(unlabelledFields(out)).toEqual([]);
  });
});

describe('what a settings field saves', () => {
  const base = { section: 'Agent', label: 'L', help: 'h', applies: 'now' as const, editable: true };
  const num = { ...base, key: 'maxSteps', kind: 'number' as const, min: 1, max: 1000, value: 40 };

  it('text saves the new text, and nothing when it is unchanged', () => {
    const text = { ...base, key: 'name', kind: 'text' as const, value: 'a' };
    expect(valueToSave(text, 'b', 'a')).toBe('b');
    expect(valueToSave(text, 'a', 'a')).toBeUndefined();
    expect(valueToSave({ ...text, value: undefined }, '', undefined)).toBeUndefined();
  });

  it('a number saves as a number, clamped to the field bounds', () => {
    expect(valueToSave(num, 31, 40)).toBe(31);
    expect(valueToSave(num, 99999, 40)).toBe(1000);
    expect(valueToSave(num, -5, 40)).toBe(1);
    expect(valueToSave(num, 40, 40)).toBeUndefined();
    expect(valueToSave(num, Number.NaN, 40)).toBeUndefined();
    expect(valueToSave(num, '12', 40)).toBeUndefined();
    expect(valueToSave(num, null, 40)).toBeUndefined();
  });

  it('a switch saves its boolean and a selector its string', () => {
    const bool = { ...base, key: 'flag', kind: 'bool' as const, value: false };
    expect(valueToSave(bool, true, false)).toBe(true);
    expect(valueToSave(bool, false, true)).toBe(false);
    const choice = { ...base, key: 'mode', kind: 'choice' as const, choices: ['a', 'b'], value: 'a' };
    expect(valueToSave(choice, 'b', 'a')).toBe('b');
    expect(valueToSave(choice, null, 'a')).toBeUndefined();
  });

  it('text that is not a number is reported, not left silently unsaved', () => {
    expect(numberEntryMessage({ kind: 'unreadable' })).toBe('Enter a number.');
    expect(numberEntryMessage(null)).toBeUndefined();
  });

  it('the error follows the entry: typing clears it even when the new number equals the saved one', () => {
    const error = numberEntryMessage({ kind: 'unreadable' });
    // "abc", Tab: the error stays. Then the owner types "30", the saved value.
    expect(entryErrorAfterKey(error, 'Tab')).toBe('Enter a number.');
    expect(entryErrorAfterKey(error, '3')).toBeUndefined();
    expect(entryErrorAfterKey(error, 'Backspace')).toBeUndefined();
    // Committing 30, equal to what is saved, sends nothing.
    expect(valueToSave({ ...num, value: 30 }, 30, 30)).toBeUndefined();
  });
});

/** The props SessionList needs to draw `rows` with nothing selected and no filter. */
function listProps(rows: SessionRow[], now = Date.now()) {
  return {
    groups: dayGroups(rows, now),
    selected: new Set<string>(),
    actions: {} as never,
    query: '',
    filter: NO_FILTER,
    onSelect() {},
    onDelete() {},
    onInspect() {},
  };
}

describe('the sessions page', () => {
  const now = new Date(2026, 11, 12, 15, 0).getTime();
  const saved = (id: string, day: number, over: Partial<SessionRow> = {}): SessionRow => ({
    id,
    mode: 'chat',
    model: 'm',
    title: `Title ${id}`,
    cwd: '/p/site',
    created: 1,
    updated: new Date(2026, 11, day, 10, 0).getTime(),
    ...over,
  });

  it('sessions search sends the query and renders the hits', async () => {
    const sent: [string, unknown][] = [];
    const request = async (method: string, params: unknown) => {
      sent.push([method, params]);
      return {
        sessions: [
          { id: 's1', mode: 'code', model: 'm', title: 'Fix the parser', cwd: '/p/site', created: 1, updated: 2 },
        ],
      };
    };
    const hits = await savedStore(request as never).search('  parser ');
    expect(sent).toEqual([['sessions.list', { query: 'parser', limit: 200 }]]);
    const out = html(createElement(SessionList, listProps(hits)));
    expect(out).toContain('href="/c/s1"');
    expect(out).toContain('Fix the parser');
    expect(out).toContain('site');
  });

  it('lists the conversations under a heading for each day', () => {
    const rows = [saved('a', 12), saved('b', 12), saved('c', 11), saved('d', 3)];
    const out = html(createElement(SessionList, listProps(rows, now)));
    const headings = [...out.matchAll(/<h2 class="session-day"[^>]*>([^<]+)<\/h2>/g)].map((m) => m[1]);
    expect(headings).toEqual(['Today', 'Yesterday', 'Thursday 3 December']);
    expect(out).not.toContain('session-number');
    // Each day is its own list, named by its heading, in the order of the page.
    expect(out.match(/<ul\b/g)).toHaveLength(3);
    expect(out.indexOf('Title c')).toBeGreaterThan(out.indexOf('Yesterday'));
    expect(out.indexOf('Title c')).toBeLessThan(out.indexOf('Thursday 3 December'));
    const labelled = [...out.matchAll(/<ul[^>]*aria-labelledby="([^"]+)"/g)].map((m) => m[1]);
    for (const id of labelled) expect(out).toContain(`id="${id}"`);
    expect(labelled).toHaveLength(3);
    // Safari stops calling a <ul> a list once its markers are styled away; the role keeps "list, 2 items".
    expect(out.match(/<ul[^>]*role="list"/g)).toHaveLength(3);
    expect(badNesting(out)).toEqual([]);
  });

  it('marks the list for the narrow layout when the shell is a phone', () => {
    const rows = [saved('a', 12)];
    expect(html(createElement(SessionList, { ...listProps(rows, now), narrow: true }))).toMatch(
      /class="session-days"[^>]*data-narrow="true"/,
    );
    expect(html(createElement(SessionList, listProps(rows, now)))).not.toContain('data-narrow');
  });

  it('ticks the selected rows only', () => {
    const rows = [saved('a', 12), saved('b', 12)];
    const out = html(createElement(SessionList, { ...listProps(rows, now), selected: new Set(['b']) }));
    const boxes = [...out.matchAll(/<input[^>]*type="checkbox"[^>]*>/g)].map((m) => m[0].includes('checked=""'));
    expect(boxes).toEqual([false, true]);
  });

  it('filters with a labelled box, a chip per mode the list has, and the projects when there are two', () => {
    const rows = [saved('a', 12, { mode: 'work' }), saved('b', 12, { mode: 'code', cwd: '/p/docs' })];
    const out = html(
      createElement(SessionFilters, {
        rows,
        query: 'tea',
        filter: { modes: ['work'], project: '' },
        onQuery() {},
        onFilter() {},
      }),
    );
    expect(out).toMatch(/<label[^>]*>.*Search conversations/s);
    expect(out).toMatch(/<input[^>]*type="search"[^>]*value="tea"/);
    const chips = [...out.matchAll(/<button[^>]*aria-pressed="(true|false)"[^>]*>(?:<[^>]+>)*([A-Z][a-z]+)/g)];
    expect(chips.map((m) => [m[2], m[1]])).toEqual([
      ['All', 'false'],
      ['Code', 'false'],
      ['Work', 'true'],
    ]);
    expect(out).toContain('Project');
    expect(out).toContain('Clear filters');
    expect(badNesting(out)).toEqual([]);
    // A toggle chip carries the chip class, which its fill hangs on.
    expect(out.match(/<button[^>]*class="[^"]*\bchip\b[^"]*"[^>]*aria-pressed=/g)).toHaveLength(3);
    // One mode, one folder and nothing pressed: only the box.
    const plain = html(
      createElement(SessionFilters, {
        rows: [saved('a', 12)],
        query: '',
        filter: NO_FILTER,
        onQuery() {},
        onFilter() {},
      }),
    );
    expect(plain).not.toMatch(/aria-pressed|Project|Clear filters/);
  });

  it('never strands the list behind a filter: the way to clear it stays when its choices are gone', () => {
    // Two projects, the list filtered to /p/docs, everything shown selected and deleted: what is left is one mode
    // in one folder, so there are no chips and no choice of project to draw, yet the filter still holds.
    const filters = (filter: { modes: string[]; project: string }) =>
      html(
        createElement(SessionFilters, {
          rows: [saved('a', 12), saved('b', 11)],
          query: '',
          filter,
          onQuery() {},
          onFilter() {},
        }),
      );
    const byProject = filters({ modes: [], project: '/p/docs' });
    expect(byProject).toContain('Clear filters');
    // The selector still shows which project is filtering, by its folder name.
    expect(byProject).toContain('Project');
    expect(byProject).toContain('docs');
    const byMode = filters({ modes: ['work'], project: '' });
    expect(byMode).toContain('Clear filters');
    expect(byMode).toMatch(/<button[^>]*aria-pressed="true"[^>]*>(?:<[^>]+>)*Work/);
    // With no conversations left at all, the filter can still be let go.
    const none = html(
      createElement(SessionFilters, {
        rows: [],
        query: '',
        filter: { modes: [], project: '/p/docs' },
        onQuery() {},
        onFilter() {},
      }),
    );
    expect(none).toContain('Clear filters');
  });

  it('the selection bar counts what is selected, offers Select all, and only deletes once something is selected', () => {
    const bar = (over: Record<string, unknown>) =>
      html(
        createElement(SelectionBar, {
          selected: 0,
          shown: 40,
          state: false,
          onSelectAll() {},
          onDelete() {},
          ...over,
        } as never),
      );
    const none = bar({});
    expect(none).toContain('Select all');
    // The list's own count is beside the page's title; this row speaks only of the selection.
    expect(none).toMatch(/<span class="session-count" aria-live="polite"><\/span>/);
    // Astryx keeps a disabled button focusable and says so with aria-disabled.
    expect(none).toMatch(/<button[^>]*aria-disabled="true"[^>]*>(?:<[^>]+>)*Delete selected/);
    const some = bar({ selected: 3, state: 'indeterminate' });
    expect(some).toContain('3 of 40 selected');
    expect(some).toMatch(/<button(?![^>]*aria-disabled="true")[^>]*>(?:<[^>]+>)*Delete selected/);
    // Red only once it would delete something: a disabled red button reads as an alarm on an untouched list.
    const variant = (markup: string) => markup.match(/<button[^>]*session-delete[^>]*data-variant="(\w+)"/)?.[1];
    expect(variant(none)).toBe('ghost');
    expect(variant(some)).toBe('destructive');
    expect(badNesting(none)).toEqual([]);
  });

  it('the selection bar counts through a delete in the count, and cannot start a second one', () => {
    const out = html(
      createElement(SelectionBar, {
        selected: 3,
        shown: 40,
        state: 'indeterminate',
        deleting: { done: 2, total: 8 },
        onSelectAll() {},
        onDelete() {},
      }),
    );
    expect(out).toContain('Deleting 3 of 8…');
    expect(out).toMatch(/<button[^>]*session-delete[^>]*aria-disabled="true"/);
  });

  it('the selection bar shortens its button on a phone, and keeps the whole name for a screen reader', () => {
    const out = html(
      createElement(SelectionBar, {
        selected: 3,
        shown: 40,
        state: 'indeterminate',
        narrow: true,
        onSelectAll() {},
        onDelete() {},
      }),
    );
    const button = /<button[^>]*session-delete[^>]*>.*?<\/button>/s.exec(out)?.[0] ?? '';
    expect(button).toContain('aria-label="Delete selected"');
    expect(button).toMatch(/>Delete</);
    expect(button).not.toMatch(/>Delete selected</);
  });

  it('the result of a delete has the count as its title and the reason under it', () => {
    const next = () => null;
    const outcome = {
      deleted: ['a', 'b'],
      gone: [],
      failed: [{ id: 'c', reason: 'That conversation is open. Close it, then delete it.', code: 'busy' }],
    };
    const out = html(createElement(DeleteResult, { result: { outcome, stillSelected: true }, onDismiss() {}, next }));
    expect(out).toContain('Deleted 2. 1 could not be deleted.');
    expect(out).toContain('That conversation is open. Close it, then delete it. It is still selected.');
    // Title and reason are separate elements, so a narrow screen does not set the reason in the title's weight.
    expect(out).not.toContain('could not be deleted. That conversation');
    expect(out).toContain('role="alert"');
    // The banner can take the focus, which goes to it when a delete ends.
    expect(out).toMatch(/<div[^>]*tabindex="-1"/);
    const fine = html(
      createElement(DeleteResult, {
        result: { outcome: { deleted: ['a'], gone: ['b'], failed: [] }, stillSelected: false },
        onDismiss() {},
        next,
      }),
    );
    expect(fine).toContain('Deleted 1. 1 was already gone.');
    expect(fine).toContain('role="status"');
    expect(html(createElement(DeleteResult, { onDismiss() {}, next }))).toBe('');
  });

  it('with nothing saved shows the one empty state, and no box to search nothing with', () => {
    expect(pageState(undefined)).toBe('loading');
    expect(pageState([])).toBe('empty');
    expect(pageState([saved('a', 12)])).toBe('list');
    const empty = html(createElement(SessionsEmpty));
    // The empty nest over the sentence, as every page with nothing yet shows it.
    expect(empty).toBe(html(createElement(NothingYet, { text: 'No conversations yet. Start one from New.' })));
    expect(empty).toMatch(/^<div class="empty-state"><svg class="pixel-art pixel-nest nest-sm"/);
    // The list's own empty case is the same component, not a second wording.
    expect(html(createElement(SessionList, listProps([])))).toBe(empty);
  });

  it('Preview shows the sentence, the facts, and the first and last messages', () => {
    const out = html(
      createElement(SessionGlanceView, {
        glance: {
          session: saved('a', 11, {
            mode: 'code',
            model: 'local/ornith',
            title: 'Fix the parser',
            description: 'The last token was dropped.',
          }),
          messages: 14,
          first: 'Why does the parser drop the last token?',
          last: { role: 'assistant', text: 'Fixed: the loop runs to the end.' },
        },
        now,
      }),
    );
    for (const text of [
      'The last token was dropped.',
      'Mode',
      'code',
      'Model',
      'local/ornith',
      'Project',
      'site',
      'Messages',
      '14',
      'Last active',
      `Yesterday, ${timeOfDay(new Date(2026, 11, 11, 10, 0).getTime())}`,
      'First message',
      'Why does the parser drop the last token?',
      'Last message, from quail',
      'Fixed: the loop runs to the end.',
    ])
      expect(out, text).toContain(text);
    expect(out).toMatch(/href="\/c\/a"[^>]*>(?:<[^>]+>)*Continue conversation/);
    expect(badNesting(out)).toEqual([]);
    // Read-only: nothing in it edits or deletes.
    expect(out).not.toMatch(/<input|<textarea|Delete|Rename/);
    const short = html(
      createElement(SessionGlanceView, {
        glance: { session: saved('b', 12), messages: 1, first: 'Hi', last: { role: 'user', text: 'Hi' } },
        now,
      }),
    );
    // One message is shown once.
    expect(short).not.toContain('Last message');
    expect(short).toContain('1');
  });
});

describe('the passkey ceremony in the page', () => {
  it("turns the server's JSON options into the browser's buffers and a credential back into JSON", () => {
    const bytes = new Uint8Array([0, 1, 250, 255, 62, 63]);
    expect([...fromB64url(toB64url(bytes))]).toEqual([...bytes]);
    expect(toB64url(bytes)).not.toMatch(/[+/=]/);

    const create = creationOptions({
      challenge: toB64url(new Uint8Array([9, 9])),
      user: { id: toB64url(new Uint8Array([1])), name: 'owner', displayName: 'owner' },
      excludeCredentials: [{ id: toB64url(new Uint8Array([7])), type: 'public-key' }],
      rp: { name: 'quail', id: 'quail.example' },
      pubKeyCredParams: [],
    });
    expect([...new Uint8Array(create.challenge as ArrayBuffer)]).toEqual([9, 9]);
    expect([...new Uint8Array(create.user.id as ArrayBuffer)]).toEqual([1]);
    expect([...new Uint8Array(create.excludeCredentials?.[0].id as ArrayBuffer)]).toEqual([7]);

    const json = credentialJSON({
      id: 'abc',
      rawId: new Uint8Array([1, 2]).buffer,
      type: 'public-key',
      response: { clientDataJSON: new Uint8Array([3]).buffer, attestationObject: new Uint8Array([4]).buffer },
      getClientExtensionResults: () => ({}),
    } as never);
    expect(json).toMatchObject({
      id: 'abc',
      rawId: 'AQI',
      response: { clientDataJSON: 'Aw', attestationObject: 'BA' },
    });
  });
});

describe('the health page', () => {
  it('names the engine version, as quail --version does', () => {
    const out = html(createElement(HealthPage, { request: (async () => ({})) as never, version: '0.42.0' }));
    expect(out).toContain('Quail 0.42.0');
    expect(badNesting(out)).toEqual([]);
  });

  it("says when the checks last ran to the second, so two presses in a minute read apart, on the reader's clock", () => {
    const at = new Date(2026, 11, 24, 14, 32, 5).getTime();
    expect(lastCheckedText(at, 'en-GB')).toBe('Last checked at 14:32:05.');
    expect(lastCheckedText(at, 'en-US')).toMatch(/^Last checked at 2:32:05\sPM\.$/);
  });

  it('shows the usage numbers as a stats list and a table', () => {
    const out = html(
      createElement(HealthStats, {
        models: [{ model: 'ornith', backend: 'llama', requests: 12, reuse: 0.874, decodeTps: 41.26 }],
      }),
    );
    expect(out).toContain('<table');
    for (const text of ['Model', 'Requests', 'Cache reuse', 'Tokens a second', 'ornith', '12', '87%', '41.3'])
      expect(out).toContain(text);
    expect(badNesting(out)).toEqual([]);
    expect(html(createElement(HealthStats, { models: [] }))).toContain('No requests in the last 7 days.');
  });

  it('says that a model’s provider doesn’t report its cache, rather than 0%', () => {
    const models = [{ model: 'corp/big', backend: 'corp', requests: 3, decodeTps: 20 }];
    const out = html(createElement(HealthStats, { models } as never));
    expect(out).toContain('Not reported');
    expect(out).not.toMatch(/0%|NaN/);
  });

  it('shows a model that wrote no replies, such as one that draws, by its cost alone', () => {
    const cells = (cost: RequestCost) => {
      const model = { model: 'openrouter/draws', backend: 'openai', requests: 0, decodeTps: 0, ...cost };
      const out = html(createElement(HealthStats, { models: [model] }));
      return [...out.matchAll(/<td.*?<\/td>/g)].map(([cell]) => cell.replace(/<[^>]+>/g, ''));
    };
    expect(cells({ costUsd: 0.25 })).toEqual(['openrouter/draws', '', '', '', '$0.25']);
    expect(cells({ costUnknown: true })).toEqual(['openrouter/draws', '', '', '', 'Not reported']);
  });

  it('gives what each model cost once a provider reported any, and no such column on local models alone', () => {
    const row = { backend: 'openai', requests: 3, reuse: 0.5, decodeTps: 20 };
    const local = { ...row, model: 'ornith' };
    const paid = { ...row, model: 'openrouter/m', costUsd: 1.254 };
    const partly = { ...row, model: 'openrouter/n', costUsd: 0.0042, costUnknown: true as const };
    const out = html(createElement(HealthStats, { models: [local, paid, partly] }));
    for (const text of ['Cost', '$1.25', 'at least $0.0042']) expect(out).toContain(text);
    expect(badNesting(out)).toEqual([]);
    expect(html(createElement(HealthStats, { models: [local] }))).not.toContain('Cost');
  });
});

describe('the projects page', () => {
  it('clones with an optional name, so a second working copy can sit beside the first', () => {
    expect(cloneParams(' https://github.com/me/site.git ', '')).toEqual({ url: 'https://github.com/me/site.git' });
    expect(cloneParams('https://github.com/me/site.git', ' site-2 ')).toEqual({
      url: 'https://github.com/me/site.git',
      name: 'site-2',
    });
  });
});

describe('the device approval page', () => {
  it('names the device and its check letters, and approves with the code from the link', async () => {
    const out = html(
      createElement(ApproveView, { link: { device: 'studio mac', check: 'A1B2C3' }, onApprove: () => {} }),
    );
    expect(out).toContain('studio mac');
    expect(out).toContain('A1B2C3');
    expect(out).toContain('Approve studio mac');

    const calls: [string, RequestInit | undefined][] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return new Response(
        JSON.stringify(init ? { approved: 'studio mac' } : { device: 'studio mac', check: 'A1B2C3' }),
      );
    }) as typeof fetch;
    expect(await pendingDevice('abc_DEF-123', fetchFn)).toEqual({ device: 'studio mac', check: 'A1B2C3' });
    expect(calls[0][0]).toBe('/api/device/pending?code=abc_DEF-123');
    await approveDevice('abc_DEF-123', fetchFn);
    expect(calls[1]).toEqual([
      '/api/device/approve',
      expect.objectContaining({ method: 'POST', body: '{"code":"abc_DEF-123"}' }),
    ]);
  });

  it("says what to do when the link has expired, in the server's words", async () => {
    const gone = (async () =>
      new Response(JSON.stringify({ error: 'That link has expired or was used. Run quail remote login again.' }), {
        status: 404,
      })) as unknown as typeof fetch;
    await expect(pendingDevice('abc_DEF-123', gone)).rejects.toThrow(/Run quail remote login again/);
  });
});

describe('a failed save keeps the form open', () => {
  const refuse = (async () => {
    throw new Error('The engine is busy.');
  }) as never;

  it('closes a rename or edit form only when the save worked, and ignores a second press', async () => {
    const run = guardPending({ current: false }, () => {});
    let closed = 0;
    const close = () => {
      closed += 1;
    };
    await expect(saveAndClose(run, async () => Promise.reject(new Error('no')), close)).rejects.toThrow('no');
    expect(closed).toBe(0);
    let finish = () => {};
    const first = saveAndClose(run, () => new Promise<void>((r) => (finish = r)), close);
    await saveAndClose(run, async () => {}, close);
    expect(closed).toBe(0);
    finish();
    await first;
    expect(closed).toBe(1);
  });

  it("a conversation rename that fails rejects, so the row keeps its form and says the engine's sentence", async () => {
    const errors: (string | undefined)[] = [];
    const actions = sessionActions(savedStore(refuse), (e) => errors.push(e));
    await expect(actions.rename('s1', 'New title')).rejects.toThrow('The engine is busy.');
    // Not on the page's error line too.
    expect(errors).toEqual([]);
    const ok = sessionActions(savedStore((async () => ({})) as never), (e) => errors.push(e));
    await ok.rename('s1', 'New title');
  });

  it('a fact edit or forget that fails rejects, so the fact shows the error and keeps the text', async () => {
    let reloads = 0;
    const actions = memoryActions(refuse, () => reloads++);
    await expect(actions.edit('u1', 'Prefers coffee', 'Prefers tea')).rejects.toThrow('The engine is busy.');
    await expect(actions.forget('u1')).rejects.toThrow('The engine is busy.');
    expect(reloads).toBe(0);
  });
});

describe("the desktop app's pages", () => {
  const configPath = '/Users/me/.config/quail/config.toml';
  const recents = [
    { path: '/Users/me/My Projects/site', mode: 'code' as const, openedAt: 2 },
    { path: '/Users/me/notes', mode: 'chat' as const, openedAt: 1 },
  ];
  const bridge = {
    recentFolders: async () => recents,
    forgetFolder: async () => {},
    chooseFolder: async () => undefined,
    reveal: () => {},
  };

  it('Home in the app offers recent folders and Choose folder…', () => {
    const choices = folderChoices(recents);
    expect(choices.map((c) => c.label)).toEqual(['site', 'notes', 'Choose folder…']);
    expect(choices[0]).toMatchObject({
      value: '/Users/me/My Projects/site',
    });
    // The home folder is ~, as the terminal's bar writes it; the whole path is the hint's title.
    const hint = choices[0] as { description?: ReactNode };
    expect(html(createElement('p', null, hint.description))).toBe(
      '<p><span title="/Users/me/My Projects/site">~/My Projects/site</span></p>',
    );
    expect(choices[2].value).toBe(CHOOSE_FOLDER);
    // Home still starts without a folder, which falls back to the home folder.
    const out = html(
      createElement(HomePage, { request: never, onStart: async () => {}, desktop: bridge, startMode: 'code' }),
    );
    expect(out).toContain('No project');
    expect(unlabelledFields(out)).toEqual([]);
  });

  it('LocalProjectsPage begins with its title and the button that opens a folder', () => {
    // Its cards are tested mounted, with its loads run (test/web-projects-page.test.ts).
    const o = { desktop: bridge, request: never, saved: neverSaved, onOpen: async () => {} };
    const page = html(createElement(LocalProjectsPage, o));
    expect(page).toMatch(/<h1[^>]*>Projects/);
    expect(page).toContain('Open a folder');
    expect(badNesting(page)).toEqual([]);
  });

  it('Settings in the app shows the engine section and no devices', () => {
    // What each asks /auth for is tested mounted, with its effects run (test/web-pages-mounted.test.ts).
    const desktop = {
      openSettingsFile: () => {},
      engineInfo: async () => ({ appVersion: '1.2.3', configPath, log: '' }),
    };
    const app = html(createElement(SettingsPage, { request: never, desktop }));
    expect(app).toContain('Engine');
    expect(app).toContain('Open config.toml');
    expect(app).not.toContain('Passkeys');
    expect(app).not.toContain('Signed-in devices');
    const web = html(createElement(SettingsPage, { request: never }));
    expect(web).toContain('Passkeys');
    expect(web).not.toContain('Open config.toml');
  });

  it('the engine section shows the version, and the failure and log when the engine stopped', () => {
    const info = { appVersion: '1.2.3', configPath, log: 'hi' };
    const ok = html(createElement(EngineSection, { info, onOpenConfig: () => {} }));
    expect(ok).toContain('1.2.3');
    expect(ok).not.toContain('<pre');
    const failed = html(
      createElement(EngineSection, {
        info: { ...info, log: 'line one\nline two', failure: 'The engine stopped: bad config.' },
        onOpenConfig: () => {},
      }),
    );
    expect(failed).toContain('The engine stopped: bad config.');
    expect(failed).toMatch(/<pre[^>]*><code[^>]*>line one\nline two/);
  });

  it('the engine section shows the last output after a stop Quail restarted from, as its notice says', () => {
    const restarted = html(
      createElement(EngineSection, {
        info: { appVersion: '1.2.3', configPath, log: 'TypeError: boom', lastExit: { code: 1, at: Date.now() } },
        onOpenConfig: () => {},
      }),
    );
    expect(restarted).toMatch(/stopped unexpectedly/);
    expect(restarted).toMatch(/exit code 1/);
    expect(restarted).toMatch(/restarted it/);
    expect(restarted).toMatch(/<pre[^>]*><code[^>]*>TypeError: boom/);
  });

  it('the engine section shows where config.toml is, beside the button that opens it', () => {
    const out = html(
      createElement(EngineSection, { info: { appVersion: '1.2.3', configPath, log: '' }, onOpenConfig: () => {} }),
    );
    expect(out).toContain('Open config.toml');
    expect(out).toContain(configPath);
    expect(out).toContain('applies when Quail restarts');
    expect(out).toContain('[providers]');
  });

  it('operator-only settings render editable when config.fields says so', () => {
    const field = {
      key: 'autoApprove',
      section: 'Agent',
      label: 'Auto-approve',
      help: 'Approve without asking.',
      kind: 'bool' as const,
      applies: 'now' as const,
      value: false,
    };
    const open = html(
      createElement(SettingsView, { fields: [{ ...field, editable: true }], onSet: async () => undefined }),
    );
    expect(open).not.toContain('Set in config.toml on the machine');
    expect(open).not.toMatch(/aria-disabled="true"/);
    const locked = html(
      createElement(SettingsView, { fields: [{ ...field, editable: false }], onSet: async () => undefined }),
    );
    expect(locked).toContain('Set in config.toml on the machine');
  });
});
