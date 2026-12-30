import { MobileNav } from '@astryxdesign/core/MobileNav';
import { SideNav, SideNavRenderContext, SideNavSection } from '@astryxdesign/core/SideNav';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSidebar, marksPage, type NavPage } from '../web/src/sidebar';
import {
  isKeyboardFold,
  KEYBOARD_GAP_PX,
  keyboardFold,
  SHORT_VIEWPORT_PX,
  trackViewport,
  type ViewportReading,
  viewportHeight,
  watchKeyboardFold,
} from '../web/src/viewport';
import {
  closesRecentPanel,
  closingFirst,
  RecentList,
  type RecentMenu,
  Shell,
  ShellFoot,
  ShellHeading,
  ShellNav,
  type ShellNavProps,
} from '../web/src/views/Shell';
import { declaredAtTop } from './css';

/** The shell as a wide window draws it: the pages in the icon rail beside the page. */
const render = (props: Partial<Parameters<typeof Shell>[0]> & { current: Parameters<typeof Shell>[0]['current'] }) =>
  renderToStaticMarkup(
    createElement(Shell, props as Parameters<typeof Shell>[0], createElement('div', { className: 'page' }, 'body')),
  );

/**
 * The nav as the phone's drawer lists it: SideNav's drawer-content mode, which draws the list and the foot as the
 * drawer does, outside the rail. Astryx loads the drawer itself only in a browser.
 */
const drawer = (props: ShellNavProps) =>
  renderToStaticMarkup(
    createElement(SideNavRenderContext, { value: 'drawer-content' }, createElement(ShellNav, props)),
  );

/** The elements open around the first `needle` in some markup, outermost first, each by where its tag starts. */
function around(html: string, needle: string): number[] {
  const open: number[] = [];
  for (const m of html.slice(0, html.indexOf(needle)).matchAll(/<(\/?)([a-z][\w-]*)[^>]*?(\/?)>/gi)) {
    if (m[1]) open.pop();
    else if (!m[3] && !/^(?:input|img|br|hr|link|meta)$/i.test(m[2])) open.push(m.index);
  }
  return open;
}

/** Recent's panel, as the rail's Conversations opens it over the chat. */
const panel = (props: Parameters<typeof RecentList>[0]) => renderToStaticMarkup(createElement(RecentList, props));

/** The rail's Conversations button, which opens Recent's panel. */
const conversationsButton = (html: string) =>
  html.match(/<button[^>]*aria-label="Conversations"[^>]*>[\s\S]*?<\/button>/)?.[0];

/** The sidebar's item links with what is inside them: the icon and the label. */
const navItems = (html: string) =>
  [...html.matchAll(/<a ([^>]*)>([\s\S]*?)<\/a>/g)]
    .filter((m) => /class="astryx-side-nav-item\b/.test(m[1]))
    .map((m) => ({ href: m[1].match(/href="([^"]*)"/)?.[1], inner: m[2], tag: m[0] }));

/** The stored state the sidebar starts from, as this browser would have it. */
const stored = (values: Record<string, string>) => loadSidebar({ getItem: (key: string) => values[key] ?? null });

/**
 * The first day label in the wide sidebar and the drawer (Today, or the first group there is): the button that opens
 * and closes Recent's list.
 */
const recentLabel = (html: string) =>
  [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)]
    .map((m) => m[0])
    .find((b) => /^[^>]*shell-recent-label/.test(b));

/** What the first day label controls, and everything in the drawer after it up to the foot (Recent is listed last). */
const recentList = (html: string) => {
  const id = recentLabel(html)?.match(/aria-controls="([^"]+)"/)?.[1];
  if (!id) return undefined;
  return html.slice(html.indexOf(`id="${id}"`) - '<div '.length, html.indexOf('<div class="shell-foot'));
};

const DAY = 86_400_000;
/** Noon on a fixed day: Recent groups by the clock, so a run that crossed midnight would move a row between groups. */
const NOW = new Date(2026, 11, 12, 12).getTime();

const links = (html: string) =>
  [...html.matchAll(/<a [^>]*?href="([^"]*)"[^>]*>/g)].map((m) => ({
    href: m[1],
    current: /aria-current="page"/.test(m[0]),
    tag: m[0],
  }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  loadSidebar(undefined);
});

describe('the main area beside the sidebar', () => {
  // The stylesheet knows it by `[role="main"]:is(.astryx-app-shell-sidenav ~ * *)`: this is Astryx's own nesting.
  it('is inside an element that follows the sidebar, as the rules for a wide window expect', () => {
    const html = render({ current: 'home' });
    const shared = around(html, 'astryx-app-shell-sidenav');
    const main = around(html, 'role="main"');
    expect(html.indexOf('astryx-app-shell-sidenav')).toBeLessThan(html.indexOf('role="main"'));
    // Main has at least one element of its own around it, in the box the sidebar is directly in.
    expect(main.slice(0, shared.length)).toEqual(shared);
    expect(main.length).toBeGreaterThan(shared.length);
  });
});

describe('the app shell', () => {
  it("has exactly one main landmark, the shell's own", () => {
    const html = render({ current: 'home' });
    expect(html.match(/<main\b|role="main"/g)).toHaveLength(1);
  });

  it('marks its root so the stylesheet can size it to the visual viewport', () => {
    expect(render({ current: 'home' })).toMatch(/<div[^>]*class="[^"]*\bastryx-app-shell\b/);
  });

  it('names its page on each row, for the page colour, in the rail and in the drawer', () => {
    const pages = ['home', 'sessions', 'projects', 'assistant', 'pictures', 'extensions'];
    for (const html of [render({ current: 'home', pictures: true }), drawer({ current: 'home', pictures: true })]) {
      const named = [...html.matchAll(/<(?:a|button)\b[^>]*\bastryx-side-nav-item\b[^>]*>/g)]
        .map((m) => m[0].match(/data-page="([^"]*)"/)?.[1])
        .filter(Boolean);
      expect(named).toEqual(expect.arrayContaining(pages));
      // The stylesheet finds the icon by Astryx's class, straight inside the row.
      expect(html).toMatch(/<a [^>]*data-page="home"[^>]*><svg[^>]*class="[^"]*\bastryx-icon\b/);
    }
    expect(panel({ recent: [], current: 'home' })).toMatch(/<a [^>]*data-page="sessions"/);
  });

  it('has no Money entry in a browser, in the rail or in the drawer', () => {
    for (const html of [render({ current: 'home' }), drawer({ current: 'home' })]) expect(html).not.toMatch(/money/i);
    expect(render({ current: 'money', client: 'desktop' })).toMatch(
      /<a [^>]*data-page="money"[^>]*aria-current="page"/,
    );
  });

  it('lists Pictures after Projects, and only where pictures are drawn', () => {
    const rows = (html: string) =>
      links(html)
        .map((l) => l.href)
        .filter((href) => ['/projects', '/pictures', '/extensions'].includes(href));
    for (const draw of [render, drawer]) {
      expect(rows(draw({ current: 'home', pictures: true }))).toEqual(['/projects', '/pictures', '/extensions']);
      expect(rows(draw({ current: 'home', pictures: false }))).toEqual(['/projects', '/extensions']);
      expect(rows(draw({ current: 'home' }))).toEqual(['/projects', '/extensions']);
    }
  });

  it("marks a running and a waiting conversation in Recent with different shapes, named after the row's title", () => {
    const recent = [
      { id: 'a', title: 'Alpha', updated: NOW, activity: 'running' as const },
      { id: 'b', title: 'Beta', updated: NOW, activity: 'waiting' as const },
      { id: 'c', title: 'Gamma', updated: NOW },
    ];
    for (const html of [drawer({ current: 'home', recent }), panel({ current: 'home', recent })]) {
      const words = (id: string) =>
        html
          .match(new RegExp(`<a [^>]*href="/c/${id}"[^>]*>([\\s\\S]*?)</a>`))?.[1]
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
      expect(words('a')).toBe('Alpha Running');
      expect(words('b')).toBe('Beta Waiting for you');
      expect(words('c')).toBe('Gamma');
    }
    // The mode is in the row's name, which is read in place of what the row holds: it says the mark too.
    const named = drawer({ current: 'home', recent: [{ ...recent[1], mode: 'code' as const }] });
    expect(named).toContain('aria-label="Beta, Code, Waiting for you"');
    // A ring open on one side, and a diamond: told apart with no colour and nothing moving, and neither is the
    // filled circle in the row's mode colour that every row starts with.
    const mark = (activity: string) => `.shell-recent-mark[data-activity="${activity}"]`;
    expect(declaredAtTop(mark('running'), 'border-block-end-color')).toBe('transparent');
    expect(declaredAtTop(mark('running'), 'background-color')).toBeUndefined();
    expect(declaredAtTop('.shell-recent-mark', 'border-radius')).toBeUndefined();
    expect(declaredAtTop(mark('waiting'), 'border-radius')).toBeUndefined();
    expect(declaredAtTop(mark('waiting'), 'rotate')).toBe('45deg');
    // No mode's colour: ink, where chat's dot is the accent.
    expect(declaredAtTop(mark('waiting'), 'background-color')).toBe('var(--color-text-primary)');
  });

  it('marks a conversation with a new reply by a dot and a bold title, and says so', () => {
    const recent = [
      { id: 'a', title: 'Alpha', updated: NOW, mode: 'chat' as const, activity: 'unseen' as const },
      { id: 'b', title: 'Beta', updated: NOW, mode: 'chat' as const },
    ];
    for (const html of [drawer({ current: 'home', recent }), panel({ current: 'home', recent })]) {
      expect(html).toContain('aria-label="Alpha, Chat, New reply"');
      expect(html).toContain('aria-label="Beta, Chat"');
      expect(html.match(/data-activity="unseen" title="New reply"/g)).toHaveLength(1);
      expect(html.match(/<div class="shell-recent-row" data-unseen="true"/g)).toHaveLength(1);
      // The link is what the rule makes bold, and Astryx's label inside it takes the weight.
      expect(html).toMatch(/<a [^>]*class="[^"]*\bshell-recent-title\b[^>]*>(?:<span[^>]*><\/span>)*<span[^>]*>Alpha</);
    }
    expect(declaredAtTop('.shell-recent-row[data-unseen] .shell-recent-title', 'font-weight')).toBe(
      'var(--font-weight-semibold)',
    );
    // Round and filled, in the accent: neither the open ring nor the diamond.
    const mark = '.shell-recent-mark[data-activity="unseen"]';
    expect(declaredAtTop(mark, 'border-radius')).toBe('50%');
    expect(declaredAtTop(mark, 'background-color')).toBe('var(--color-accent)');
  });

  describe('on a wide window, the icon rail', () => {
    it('lists New, Conversations, Projects, Assistant and Extensions, each an icon named by its label, its tooltip', () => {
      const html = render({ current: 'extensions' });
      const items = navItems(html);
      expect(items.map((i) => i.href)).toEqual(['/', '/projects', '/assistant', '/extensions']);
      for (const item of items) {
        expect(item.tag).toMatch(/aria-label="(New|Projects|Assistant|Extensions)"/);
        expect(item.inner).toMatch(/^<svg\b[\s\S]*<\/svg>$/);
      }
      const button = conversationsButton(html) ?? '';
      expect(button).toMatch(/^<button\b[^>]*class="astryx-side-nav-item\b/);
      expect(button).toMatch(/>(<svg\b[\s\S]*<\/svg>)<\/button>$/);
      // In the page's order, and each icon's label is also its tooltip, as Astryx draws a rail row's.
      const at = (label: string) => html.indexOf(`aria-label="${label}"`);
      expect(at('New')).toBeLessThan(at('Conversations'));
      expect(at('Conversations')).toBeLessThan(at('Projects'));
      expect(at('Projects')).toBeLessThan(at('Extensions'));
      for (const label of ['New', 'Conversations', 'Projects', 'Extensions']) {
        expect(html, label).toMatch(new RegExp(`data-astryx-tooltip-description="">${label}<`));
      }
      // Settings, Memory and Health are the gear's, at the rail's foot.
      expect(links(html).map((l) => l.href)).not.toContain('/settings');
      expect(links(html).map((l) => l.href)).not.toContain('/memory');
      expect(links(html).map((l) => l.href)).not.toContain('/health');
    });

    it('is the only sidebar a wide window has: it has no control to widen it, whatever this browser stored', () => {
      for (const collapsed of [undefined, 'false', 'true']) {
        stored(collapsed === undefined ? {} : { 'quail.sidebar.collapsed': collapsed });
        const html = render({ current: 'home', recent: [{ id: 'a', title: 'Alpha', updated: NOW }] });
        expect(html, String(collapsed)).not.toMatch(/aria-label="(Collapse|Expand) sidebar"/);
        expect(
          navItems(html).every((i) => /aria-label=/.test(i.tag)),
          String(collapsed),
        ).toBe(true);
      }
    });

    it('opens Recent from Conversations: a button for a dialog, not the link to its page', () => {
      const button = conversationsButton(render({ current: 'home' })) ?? '';
      expect(button).toContain('aria-haspopup="dialog"');
      expect(button).toContain('aria-expanded="false"');
      expect(button).toMatch(/aria-controls="[^"]+"/);
      expect(button).toContain('iconoir-multi-bubble');
      expect(links(render({ current: 'home' })).map((l) => l.href)).not.toContain('/sessions');
    });

    it('leaves the conversations out of the rail itself: they open over the chat', () => {
      const html = render({
        current: 'conversation',
        currentId: 'a',
        recent: [{ id: 'a', title: 'Alpha', updated: NOW }],
      });
      expect(links(html).filter((l) => l.href.startsWith('/c/'))).toEqual([]);
      expect(html).not.toContain('shell-recent');
      expect(html).not.toContain('shell-divider');
      expect(html).not.toContain('Alpha');
    });

    it('marks the open page: Conversations stands for its page and for an open conversation, out of sight here', () => {
      const marked = (current: Parameters<typeof render>[0]['current']) => {
        const html = render({ current, currentId: 'a', recent: [{ id: 'a', title: 'Alpha', updated: NOW }] });
        expect(html.match(/aria-current="page"/g), current).toHaveLength(1);
        return html.match(/<(?:a|button)\b[^>]*aria-current="page"[^>]*>/)?.[0].match(/aria-label="([^"]+)"/)?.[1];
      };
      expect(marked('home')).toBe('New');
      expect(marked('sessions')).toBe('Conversations');
      expect(marked('conversation')).toBe('Conversations');
      expect(marked('projects')).toBe('Projects');
      expect(marked('extensions')).toBe('Extensions');
    });

    it('heads the rail with the logo alone, linking home and named Quail', () => {
      const html = render({ current: 'memory' });
      const heading = html.match(/<a [^>]*class="astryx-side-nav-heading[^"]*"[^>]*>[\s\S]*?<\/a>/)?.[0] ?? '';
      expect(heading).toContain('aria-label="Quail"');
      expect(heading).toContain('href="/"');
      expect(heading).toContain('class="logo logo-sm"');
      expect(heading).not.toContain('>Quail<');
      expect(html).toMatch(/data-astryx-tooltip-description="">Quail</);
    });
  });

  describe('on a wide window in the desktop app, the full sidebar', () => {
    const recent = [{ id: 'a', title: 'Alpha', updated: NOW }];
    const html = () => render({ current: 'conversation', client: 'desktop', recent, currentId: 'a' });

    it('names each page beside its icon, Conversations linking to its page, with no rail and no button to fold it', () => {
      const out = html();
      expect(out).not.toMatch(/astryx-side-nav-collapsed|aria-label="(Collapse|Expand)/i);
      expect(conversationsButton(out)).toBeUndefined();
      const items = navItems(out);
      expect(items.map((i) => i.href).slice(0, 6)).toEqual([
        '/',
        '/sessions',
        '/projects',
        '/money',
        '/assistant',
        '/extensions',
      ]);
      for (const label of ['New', 'Conversations', 'Projects', 'Money', 'Assistant', 'Extensions'])
        expect(out, label).toContain(`>${label}<`);
    });

    it("lists Recent under the pages, the open conversation's row marked", () => {
      const out = html();
      expect(recentLabel(out)).toBeDefined();
      const row = navItems(out).find((i) => i.href === '/c/a');
      expect(row?.tag).toMatch(/aria-current="page"/);
    });

    it("has no logo: its head is the window's top row, with a button that hides the sidebar", () => {
      const out = html();
      expect(out).not.toMatch(/class="logo[ "]/);
      expect(out).not.toContain('astryx-side-nav-heading');
      const head = out.match(/<div class="shell-desktop-head">[\s\S]*?<\/div>/)?.[0] ?? '';
      expect(head).toContain('aria-label="Hide sidebar"');
      expect(head).toContain('iconoir-sidebar');
      expect(head).toContain('shell-sidebar-toggle');
    });

    it('is taken away whole once hidden, leaving a button on the top row to bring it back', () => {
      loadSidebar({ getItem: (key: string) => (key === 'quail.sidebar.hidden' ? 'true' : null) });
      const out = html();
      expect(out).not.toContain('astryx-app-shell-sidenav');
      expect(out).not.toContain('shell-desktop-head');
      const reveal = out.match(/<span class="shell-sidebar-toggle shell-reveal">[\s\S]*?<\/span>/)?.[0] ?? '';
      expect(reveal).toContain('aria-label="Show sidebar"');
      expect(reveal).toContain('iconoir-sidebar');
    });

    it('stays in a browser however it was left, since only the app can hide it', () => {
      loadSidebar({ getItem: (key: string) => (key === 'quail.sidebar.hidden' ? 'true' : null) });
      const out = render({ current: 'home' });
      expect(out).toContain('astryx-app-shell-sidenav');
      expect(out).not.toContain('shell-reveal');
    });

    it('keeps the logo in the drawer of a narrow desktop window', () => {
      const out = renderToStaticMarkup(
        createElement(SideNavRenderContext, { value: 'drawer' }, createElement(ShellHeading, { desktop: true })),
      );
      expect(out).toMatch(/class="[^"]*\blogo-md\b/);
      expect(out).not.toContain('shell-desktop-head');
    });

    it('is not hideable in a browser, which keeps its rail and its logo', () => {
      expect(render({ current: 'home' })).not.toContain('shell-desktop-head');
    });

    it('keeps the icon rail in a browser', () => {
      expect(conversationsButton(render({ current: 'home', recent }))).toBeDefined();
    });
  });

  describe("in the phone's drawer", () => {
    it('lists the five pages as links with their labels, the open one marked', () => {
      const html = drawer({ current: 'sessions' });
      const items = navItems(html);
      expect(items.map((i) => i.href)).toEqual(['/', '/sessions', '/projects', '/assistant', '/extensions']);
      const labels = ['New', 'Conversations', 'Projects', 'Assistant', 'Extensions'];
      items.forEach((item, i) => {
        expect(item.inner, item.href).toMatch(/<svg\b[^>]*aria-hidden="true"/);
        expect(item.inner, item.href).toContain(`>${labels[i]}<`);
        expect(item.tag, item.href).not.toContain('aria-label');
      });
      expect(
        links(html)
          .filter((l) => l.current)
          .map((l) => l.href),
      ).toEqual(['/sessions']);
      expect(html).not.toContain('aria-haspopup="dialog"');
    });

    it("marks an open conversation's own row, under Recent, and no page", () => {
      const html = drawer({
        current: 'conversation',
        currentId: 'a',
        recent: [{ id: 'a', title: 'Alpha', updated: NOW }],
      });
      expect(
        links(html)
          .filter((l) => l.current)
          .map((l) => l.href),
      ).toEqual(['/c/a']);
    });
  });

  describe('the page marked current', () => {
    it('is the page itself, and in the rail Conversations for an open conversation too', () => {
      const pages: NavPage[] = ['home', 'sessions', 'projects', 'money', 'assistant', 'pictures', 'extensions'];
      for (const isRail of [true, false]) {
        for (const page of pages) {
          expect(marksPage(page, page, isRail), `${page} ${isRail}`).toBe(true);
          expect(marksPage(page, 'settings', isRail), `${page} ${isRail}`).toBe(false);
        }
      }
      expect(marksPage('sessions', 'conversation', true)).toBe(true);
      expect(marksPage('sessions', 'conversation', false)).toBe(false);
      expect(marksPage('home', 'conversation', true)).toBe(false);
    });
  });

  describe('the heading logo', () => {
    /** The size class of the logo in the sidebar heading's link. */
    const headingLogo = (html: string) =>
      html
        .match(/<a [^>]*class="astryx-side-nav-heading[^"]*"[^>]*>[\s\S]*?<\/a>/)?.[0]
        .match(/class="logo (logo-(?:sm|md))\b/)?.[1];
    const inMode = (mode: 'topbar' | 'drawer') =>
      renderToStaticMarkup(createElement(SideNavRenderContext, { value: mode }, createElement(ShellHeading, {})));

    it('is the md logo (26px) in the phone drawer, which has room for the name', () => {
      expect(headingLogo(inMode('drawer'))).toBe('logo-md');
    });

    it('is 32px in the rail and on the phone bar', () => {
      expect(headingLogo(render({ current: 'home' }))).toBe('logo-sm');
      expect(headingLogo(inMode('topbar'))).toBe('logo-sm');
    });

    it('spells the whole name wherever the heading has its name, and is the letter alone in the rail', () => {
      /** Whether the heading's logo carries the rest of the word. */
      const spells = (html: string) =>
        /class="logo [^"]*logo-word"/.test(
          html.match(/<a [^>]*class="astryx-side-nav-heading[^"]*"[^>]*>[\s\S]*?<\/a>/)?.[0] ?? '',
        );
      expect(spells(inMode('drawer'))).toBe(true);
      expect(spells(inMode('topbar'))).toBe(true);
      expect(spells(render({ current: 'home' }))).toBe(false);
    });

    it('spells Quail with the logo as its Q in the drawer, linking home and named Quail', () => {
      const html = inMode('drawer');
      expect(html.match(/class="logo[ "]/g)).toHaveLength(1);
      const heading = html.match(/<a [^>]*class="astryx-side-nav-heading[^"]*"[^>]*>[\s\S]*?<\/a>/)?.[0] ?? '';
      expect(heading).toContain('href="/"');
      expect(heading).toContain('class="logo logo-md logo-word"');
      // The drawing is hidden from screen readers; the name is still the link's text (the stylesheet hides it).
      expect(heading).toContain('>Quail<');
      expect(html).not.toContain('>quail<');
    });

    it("has taken the pixel bird's place, with no egg beside it", () => {
      expect(render({ current: 'home' })).not.toContain('pixel-sprite');
      expect(render({ current: 'home' })).not.toContain('pixel-egg');
      expect(inMode('drawer')).not.toContain('pixel-egg');
    });
  });

  it('marks the heading so the stylesheet can hide the name the logo spells', () => {
    expect(render({ current: 'home' })).toMatch(/<a [^>]*class="astryx-side-nav-heading[^"]*\bshell-heading\b/);
  });

  it('shows the connection notice and an error as banners', () => {
    const html = render({ current: 'home', notice: 'Offline. Reconnecting…', error: 'It broke' });
    expect(html).toContain('Offline. Reconnecting…');
    expect(html).toContain('It broke');
    expect(html).toContain('role="alert"');
    const quiet = render({ current: 'home' });
    expect(quiet).not.toContain('astryx-banner');
    expect(quiet).not.toContain('role="alert"');
  });

  describe("Recent in the phone's drawer", () => {
    const conversation = {
      current: 'conversation' as const,
      currentId: 'b',
      recent: [
        { id: 'a', title: 'Alpha', updated: NOW },
        { id: 'b', title: 'Beta', updated: NOW - 3 * DAY },
        { id: 'c', title: 'Gamma', updated: NOW - 30 * DAY },
      ],
    };

    it('has no Recent heading: the first day label heads the list, and is the button that folds it', () => {
      const html = drawer(conversation);
      expect(html).not.toMatch(/>Recent</);
      const label = recentLabel(html);
      expect(label).toBeDefined();
      expect(label).toMatch(/^<button type="button"/);
      expect(label).toContain('aria-expanded="true"');
      expect(label).toMatch(/aria-controls="[^"]+"/);
      // Its words are the day's; to a screen reader its name also says whose list it folds.
      expect(label).toMatch(/^<button[^>]*>Today<span class="sr-only">, recent conversations<\/span><svg/);
      expect(label).not.toContain('aria-label');
      expect(label).not.toContain('astryx-side-nav-item');
      expect(label).not.toContain('aria-current');
    });

    it('names the first group it heads, whichever day that is', () => {
      const older = drawer({ current: 'home', recent: [{ id: 'a', title: 'Alpha', updated: NOW - 3 * DAY }] });
      expect(recentLabel(older)).toMatch(/^<button[^>]*>Last 7 days<span class="sr-only">/);
      const unsaved = drawer({ current: 'home', recent: [{ id: 'a', title: 'Alpha' }] });
      expect(recentLabel(unsaved)).toMatch(/^<button[^>]*>Today<span class="sr-only">/);
    });

    it("shows each day label once: the first group's own header is hidden under the button, the rest show", () => {
      const list = recentList(drawer(conversation)) ?? '';
      /** The class of a section header as Astryx draws it shown, and hidden for screen readers alone. */
      const headerClass = (isHeaderHidden: boolean) =>
        renderToStaticMarkup(
          createElement(SideNavSection, { title: 'T', isHeaderHidden } as Parameters<typeof SideNavSection>[0], 'x'),
        ).match(/role="group"[^>]*><div class="([^"]+)"/)?.[1];
      const headers = [...list.matchAll(/role="group" aria-labelledby="[^"]+"><div class="([^"]+)"/g)].map((m) => m[1]);
      expect(headerClass(true)).not.toBe(headerClass(false));
      expect(headers).toEqual([headerClass(true), headerClass(false), headerClass(false)]);
    });

    it('lists the conversations under date labels, each its title alone, with no icon before it', () => {
      const list = recentList(drawer(conversation)) ?? '';
      // Each date group is one of Astryx's sections, named by its label, which is plain text, not a link.
      const groups = [...list.matchAll(/role="group" aria-labelledby="([^"]+)"/g)].map((m) => m[1]);
      const labels = groups.map((id) => list.split(`id="${id}"`)[1]?.match(/^[^>]*>([^<]*)</)?.[1]);
      expect(labels).toEqual(['Today', 'Last 7 days', 'Older']);
      expect(list).not.toMatch(/<a [^>]*>(Today|Last 7 days|Older)</);
      const titles = navItems(list);
      expect(titles.map((t) => t.href)).toEqual(['/c/a', '/c/b', '/c/c']);
      for (const title of titles) {
        expect(title.inner).not.toContain('<svg');
        expect(title.tag).not.toContain('aria-label');
        expect(title.tag).toMatch(/class="astryx-side-nav-item[^"]*\bshell-recent-title\b/);
      }
      expect(titles.map((t) => t.inner.replace(/<[^>]*>/g, ''))).toEqual(conversation.recent.map((c) => c.title));
      expect(
        links(list)
          .filter((l) => l.current)
          .map((l) => l.href),
      ).toEqual(['/c/b']);
      // Text order follows the groups: Today's title comes before the next label.
      expect(list.indexOf('Alpha')).toBeLessThan(list.indexOf('Last 7 days'));
      expect(list.indexOf('Beta')).toBeLessThan(list.indexOf('Older'));
    });

    it("starts each row with a dot in its mode's colour and says the mode in its name; no mode, an empty dot", () => {
      const recent = [
        { id: 'a', title: 'Alpha', updated: NOW, mode: 'code' as const },
        { id: 'b', title: 'Beta', updated: NOW },
      ];
      for (const html of [drawer({ current: 'home', recent }), panel({ recent, current: 'home' })]) {
        const [alpha, beta] = navItems(html).filter((i) => i.href?.startsWith('/c/'));
        expect(alpha.inner).toMatch(/^<span class="shell-recent-dot" data-mode="code" aria-hidden="true"><\/span>/);
        expect(alpha.tag).toContain('aria-label="Alpha, Code"');
        // The dot keeps its room, so the titles stay on one line down the list.
        expect(beta.inner).toMatch(/^<span class="shell-recent-dot" aria-hidden="true"><\/span>/);
        expect(beta.tag).not.toContain('aria-label');
      }
    });

    describe("a row's ⋯ menu", () => {
      const menu: RecentMenu = { rename: async () => {}, pin() {}, remove() {}, preview() {}, deleting: false };
      /** The ⋯ buttons in Recent's list, by the name each gives. */
      const moreButtons = (html: string) =>
        [...(recentList(html) ?? '').matchAll(/<button\b[^>]*\bshell-recent-more\b[^>]*>/g)].map(
          (m) => m[0].match(/aria-label="([^"]*)"/)?.[1],
        );

      it('follows each saved conversation, named for it, as the Conversations page has one', () => {
        const html = drawer({ ...conversation, recentMenu: menu });
        expect(moreButtons(html)).toEqual(['More for Alpha', 'More for Beta', 'More for Gamma']);
        const list = recentList(html) ?? '';
        // It comes after its row's link, outside it: the link stays the title alone.
        expect(list.indexOf('More for Alpha')).toBeGreaterThan(list.indexOf('href="/c/a"'));
        expect(list.indexOf('More for Alpha')).toBeLessThan(list.indexOf('href="/c/b"'));
        expect(list).toMatch(/aria-label="More for Alpha"[^>]*>[\s\S]*?iconoir-more-horiz/);
      });

      it('is left off a conversation not saved yet, which has nothing to rename, pin or delete', () => {
        const html = drawer({
          current: 'conversation',
          currentId: 'new',
          recent: [{ id: 'new', title: 'Untitled conversation' }, ...conversation.recent],
          recentMenu: menu,
        });
        expect(moreButtons(html)).toEqual(['More for Alpha', 'More for Beta', 'More for Gamma']);
      });

      it('is not drawn when the app passes no menu', () => {
        expect(moreButtons(drawer(conversation))).toEqual([]);
      });
    });

    it('leaves out a date group with no conversations', () => {
      const list = recentList(drawer({ current: 'home', recent: [{ id: 'a', title: 'Alpha', updated: NOW }] }));
      expect(list).toContain('>Today<');
      expect(list).not.toContain('Last 7 days');
      expect(list).not.toContain('Older');
    });

    it('when folded, keeps only the open conversation in view under the label', () => {
      stored({ 'quail.sidebar.recentCollapsed': 'true' });
      const html = drawer(conversation);
      const label = recentLabel(html);
      expect(label).toContain('aria-expanded="false"');
      expect(label).not.toContain('aria-current');
      // The list it controls is hidden and empty; the open conversation's own row stays, marked as the page.
      expect(recentList(html)).toMatch(/^<div id="[^"]+"[^>]*hidden=""[^>]*><\/div>/);
      const conversations = links(html).filter((l) => l.href.startsWith('/c/'));
      expect(conversations.map((l) => [l.href, l.current])).toEqual([['/c/b', true]]);
      // It is drawn as every conversation's row is: its title alone, with no icon.
      const row = navItems(html).find((i) => i.href === '/c/b');
      expect(row?.inner.replace(/<[^>]*>/g, '')).toBe('Beta');
      expect(row?.inner).not.toContain('<svg');
    });

    it('when folded on a conversation from another day, names that day over its row, as plain text', () => {
      const open = drawer(conversation);
      expect(open).not.toContain('shell-recent-day');
      stored({ 'quail.sidebar.recentCollapsed': 'true' });
      const html = drawer(conversation);
      // The button still reads the list's first day; Beta's own day stands between it and Beta's row.
      expect(recentLabel(html)).toMatch(/^<button[^>]*>Today<span/);
      const day = html.match(/<p class="shell-recent-day">([^<]*)<\/p>/);
      expect(day?.[1]).toBe('Last 7 days');
      const at = html.indexOf(day?.[0] ?? '');
      expect(at).toBeGreaterThan(html.indexOf('>Today<span'));
      expect(at).toBeLessThan(html.indexOf('href="/c/b"'));
      // Today's conversation sits under the button's own day, so nothing is added.
      expect(drawer({ ...conversation, currentId: 'a' })).not.toContain('shell-recent-day');
    });

    it('when folded on another page, shows no conversation at all', () => {
      stored({ 'quail.sidebar.recentCollapsed': 'true' });
      const html = drawer({ ...conversation, current: 'memory', currentId: undefined });
      expect(recentLabel(html)).toContain('aria-expanded="false"');
      expect(links(html).filter((l) => l.href.startsWith('/c/'))).toEqual([]);
    });

    it('is marked so the stylesheet can set it apart, and ruled off from the pages above it', () => {
      const html = drawer({ current: 'home', recent: [{ id: 'a', title: 'Alpha', updated: NOW }] });
      expect(html).toMatch(/<hr class="shell-divider"\/><div class="shell-recent"/);
      expect(html.match(/<hr class="shell-divider"\/>/g)).toHaveLength(1);
      expect(html.indexOf('shell-divider')).toBeGreaterThan(html.indexOf('href="/memory"'));
    });

    it('is left out, line and all, when there are none', () => {
      for (const recent of [undefined, []]) {
        const html = drawer({ current: 'home', recent });
        expect(html).not.toContain('shell-recent');
        expect(html).not.toContain('shell-divider');
      }
    });
  });

  describe("Recent's panel, opened over the chat from the rail", () => {
    const recent = [
      { id: 'a', title: 'Alpha', updated: NOW },
      { id: 'b', title: 'Beta', updated: NOW - 3 * DAY },
      { id: 'c', title: 'Gamma', updated: NOW - 30 * DAY },
    ];
    const menu: RecentMenu = { rename: async () => {}, pin() {}, remove() {}, preview() {}, deleting: false };

    it('lists the conversations under their day labels, every label shown, the open one marked', () => {
      const html = panel({ recent, currentId: 'b', current: 'conversation' });
      const groups = [...html.matchAll(/role="group" aria-labelledby="([^"]+)"/g)].map((m) => m[1]);
      const labels = groups.map((id) => html.split(`id="${id}"`)[1]?.match(/^[^>]*>([^<]*)</)?.[1]);
      expect(labels).toEqual(['Today', 'Last 7 days', 'Older']);
      /** The class of a section header as Astryx draws it shown. */
      const shown = renderToStaticMarkup(
        createElement(SideNavSection, { title: 'T' } as Parameters<typeof SideNavSection>[0], 'x'),
      ).match(/role="group"[^>]*><div class="([^"]+)"/)?.[1];
      const headers = [...html.matchAll(/role="group" aria-labelledby="[^"]+"><div class="([^"]+)"/g)].map((m) => m[1]);
      expect(headers).toEqual([shown, shown, shown]);
      // No fold button: the panel is the list, and its button opens and closes it.
      expect(recentLabel(html)).toBeUndefined();
      const rows = navItems(html).filter((i) => i.href?.startsWith('/c/'));
      expect(rows.map((r) => r.href)).toEqual(['/c/a', '/c/b', '/c/c']);
      expect(rows.map((r) => r.inner.replace(/<[^>]*>/g, ''))).toEqual(['Alpha', 'Beta', 'Gamma']);
      for (const row of rows) expect(row.tag).toMatch(/class="astryx-side-nav-item[^"]*\bshell-recent-title\b/);
      expect(
        links(html)
          .filter((l) => l.current)
          .map((l) => l.href),
      ).toEqual(['/c/b']);
    });

    it("gives each saved conversation the Conversations page's ⋯ menu, as the drawer does", () => {
      const html = panel({ recent: [{ id: 'new', title: 'Untitled conversation' }, ...recent], current: 'home', menu });
      const more = [...html.matchAll(/<button\b[^>]*\bshell-recent-more\b[^>]*>/g)].map(
        (m) => m[0].match(/aria-label="([^"]*)"/)?.[1],
      );
      expect(more).toEqual(['More for Alpha', 'More for Beta', 'More for Gamma']);
    });

    it('ends with a link to the Conversations page, marked while that page is open', () => {
      const html = panel({ recent, current: 'home' });
      const last = navItems(html).at(-1);
      expect(last?.href).toBe('/sessions');
      expect(last?.inner).toMatch(/^<svg\b[\s\S]*>All conversations<\/span>$/);
      expect(html.indexOf('href="/sessions"')).toBeGreaterThan(html.indexOf('href="/c/c"'));
      expect(html.indexOf('<hr class="shell-divider"/>')).toBeLessThan(html.indexOf('href="/sessions"'));
      expect(links(html).find((l) => l.href === '/sessions')?.current).toBe(false);
      expect(links(panel({ recent, current: 'sessions' })).find((l) => l.href === '/sessions')?.current).toBe(true);
    });

    it('says when there are no conversations yet, and still links to the page', () => {
      const html = panel({ recent: [], current: 'home' });
      expect(html).toContain('<p class="shell-recent-empty">No conversations yet.</p>');
      expect(links(html).map((l) => l.href)).toEqual(['/sessions']);
    });

    it('closes before Delete or Preview opens its dialog, and stays open to rename or pin', async () => {
      const calls: string[] = [];
      const item = { id: 'a', title: 'Alpha', updated: NOW };
      const wrapped = closingFirst(
        {
          rename: async (id, title) => void calls.push(`rename ${id} ${title}`),
          pin: (id, pinned) => void calls.push(`pin ${id} ${pinned}`),
          remove: (c) => void calls.push(`remove ${c.id}`),
          preview: (c) => void calls.push(`preview ${c.id}`),
          deleting: true,
        },
        () => calls.push('close'),
      );
      wrapped.remove(item);
      wrapped.preview(item);
      await wrapped.rename('a', 'New title');
      wrapped.pin('a', true);
      expect(calls).toEqual(['close', 'remove a', 'close', 'preview a', 'rename a New title', 'pin a true']);
      expect(wrapped.deleting).toBe(true);
    });

    it('closes on the way to another page or conversation, however the owner got there', () => {
      const chat = { page: 'conversation', id: 'a', isMobile: false } as const;
      expect(closesRecentPanel(chat, chat)).toBe(false);
      expect(closesRecentPanel(chat, { ...chat, id: 'b' })).toBe(true);
      expect(closesRecentPanel(chat, { page: 'memory', isMobile: false })).toBe(true);
      expect(closesRecentPanel({ page: 'home', isMobile: false }, { page: 'home', isMobile: false })).toBe(false);
    });

    it("closes when the window narrows to a phone's, which has no rail to open it from", () => {
      expect(closesRecentPanel({ page: 'home', isMobile: false }, { page: 'home', isMobile: true })).toBe(true);
    });
  });

  it("shows the open conversation's title for the phone bar, and nothing on other pages", () => {
    const phoneBar = (props: Parameters<typeof ShellHeading>[0]) =>
      renderToStaticMarkup(
        createElement(SideNavRenderContext, { value: 'topbar' }, createElement(ShellHeading, props)),
      );
    expect(phoneBar({ title: 'Fix the build' })).toContain('Fix the build');
    expect(phoneBar({})).not.toContain('Fix the build');
    // The rail and the drawer never carry it.
    expect(render({ current: 'conversation', title: 'Fix the build' })).not.toContain('Fix the build');
    expect(drawer({ current: 'conversation', title: 'Fix the build' })).not.toContain('Fix the build');
  });

  it('keeps a 200-character title to one line', () => {
    const title = 'x'.repeat(200);
    const html = renderToStaticMarkup(
      createElement(SideNavRenderContext, { value: 'topbar' }, createElement(ShellHeading, { title })),
    );
    expect(html).toContain(title);
    expect(html).toContain('class="shell-title"');
  });
});

describe("the sidebar's foot", () => {
  /** The foot as the rail or the drawer holds it: everything from its wrapper to the end of the nav or the drawer. */
  const foot = (html: string) => {
    const end = html.indexOf('</nav>');
    return html.slice(html.indexOf('<div class="shell-foot'), end < 0 ? undefined : end);
  };
  const button = (html: string, mark: RegExp) =>
    [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]).find((b) => mark.test(b));
  const account = (html: string) => button(html, /^<button[^>]*class="[^"]*\bshell-account\b/);
  const gear = (html: string) => button(html, /^<button[^>]*aria-label="Settings, Memory and Health"/);
  /** The words of the tooltips Astryx renders for a foot, as their hidden descriptions. */
  const tips = (html: string) => [...html.matchAll(/data-astryx-tooltip-description="">([^<]*)</g)].map((m) => m[1]);

  it('sits at the bottom of the rail, after the pages', () => {
    const html = render({ current: 'home', recent: [{ id: 'a', title: 'Alpha', updated: NOW }] });
    expect(foot(html)).toContain('shell-account');
    expect(html.indexOf('shell-foot')).toBeGreaterThan(html.indexOf('href="/extensions"'));
  });

  it('is parted from the list above by a hairline, in the full sidebar, the rail and the drawer alike', () => {
    expect(declaredAtTop('.shell-foot::before', 'block-size')).toBe('1px');
    expect(declaredAtTop('.shell-foot::before', 'background-color')).toBe('var(--color-border)');
    // As wide as the divider above Recent, so the drawer's two lines start and end together.
    expect(declaredAtTop('.shell-foot::before', 'inset-inline')).toBe(declaredAtTop('.shell-divider', 'margin-inline'));
  });

  it('has an account row in the drawer: the initial in a circle and the name, opening a menu', () => {
    const row = account(foot(drawer({ current: 'home' })));
    expect(row).toBeDefined();
    expect(row).toMatch(/^<button type="button"/);
    expect(row).toContain('aria-haspopup="menu"');
    expect(row).toContain('aria-expanded="false"');
    expect(row).toContain('aria-label="Account: Owner"');
    // A person in the circle: the initial of "Owner" would read as an empty ring.
    expect(row).toMatch(
      /<span class="shell-avatar" aria-hidden="true"><svg[^>]*\biconoir-user\b[^>]*\bshell-avatar-icon\b/,
    );
    expect(row).not.toContain('>O<');
    expect(row).toMatch(/<span class="shell-account-name">Owner<\/span>/);
  });

  it('has a gear that opens a menu, named for what is in it', () => {
    const cog = gear(foot(render({ current: 'home' })));
    expect(cog).toBeDefined();
    expect(cog).toContain('aria-haspopup="menu"');
    expect(cog).toContain('iconoir-settings');
    expect(cog).not.toContain('aria-current');
  });

  it('marks the gear as the current page on Settings, Memory and Health, and nothing else is marked', () => {
    for (const current of ['settings', 'memory', 'health'] as const) {
      const html = render({ current });
      expect(gear(html), current).toContain('aria-current="page"');
      expect(html.match(/aria-current="page"/g), current).toHaveLength(1);
    }
    expect(render({ current: 'extensions' }).match(/aria-current="page"/g)).toHaveLength(1);
  });

  it('says This Mac in the desktop app, with no menu and no Sign out, and keeps the gear', () => {
    const html = foot(drawer({ current: 'home', client: 'desktop' }));
    expect(account(html)).toBeUndefined();
    expect(html).toMatch(/<div class="shell-account">/);
    expect(html).toMatch(
      /<span class="shell-avatar" aria-hidden="true"><svg[^>]*\biconoir-laptop\b[^>]*\bshell-avatar-icon\b/,
    );
    expect(html).toMatch(/<span class="shell-account-name">This Mac<\/span>/);
    expect(html).not.toContain('Sign out');
    expect(html).not.toContain('Owner');
    expect(gear(html)).toBeDefined();
  });

  it('shows both as icons in the rail: the avatar alone and the gear, each named and with a tooltip', () => {
    const html = foot(render({ current: 'settings' }));
    expect(html).toMatch(/^<div class="shell-foot shell-foot-rail"/);
    const row = account(html);
    expect(row).toContain('aria-label="Account: Owner"');
    expect(row).toContain('iconoir-user');
    expect(row).not.toContain('shell-account-name');
    expect(gear(html)).toContain('aria-current="page"');
    // Each tooltip says what the icon's name says, so it adds no second description.
    expect(tips(html)).toEqual(['Account: Owner', 'Settings, Memory and Health']);
    expect(row).not.toContain('aria-describedby');
  });

  it("writes This Mac beside its icon in the desktop app's full sidebar, with no tooltips", () => {
    const mac = foot(render({ current: 'home', client: 'desktop' }));
    expect(mac).toMatch(/^<div class="shell-foot"/);
    expect(mac).toMatch(/<span class="shell-account-name">This Mac<\/span>/);
    expect(tips(mac)).toEqual([]);
  });

  it('has no tooltips in the drawer, where each name is written beside its icon or the screen is touched', () => {
    expect(tips(foot(drawer({ current: 'home' })))).toEqual([]);
  });

  it("shows both in the phone drawer, name and all, and neither on the phone's top bar", () => {
    const inMode = (mode: 'topbar' | 'drawer') =>
      renderToStaticMarkup(
        createElement(
          SideNavRenderContext,
          { value: mode },
          createElement(ShellFoot, { current: 'health', client: 'browser' }),
        ),
      );
    const drawer = inMode('drawer');
    expect(account(drawer)).toContain('shell-account-name');
    expect(gear(drawer)).toContain('aria-current="page"');
    expect(drawer).not.toContain('shell-foot-rail');
    expect(inMode('topbar')).toBe('');
  });

  it("is held by a direct child of the drawer's nav, which the stylesheet's rule for the drawer relies on", () => {
    // app.css pins the foot with `.astryx-mobile-nav-drawer nav > :has(> .shell-foot)`: Astryx's wrapper has no
    // class, so an upgrade that nests it differently must fail here and not silently unpin the foot.
    // Astryx loads the drawer only in a browser, so a static render cannot go through AppShell. This composes
    // the same two parts: MobileNav, the drawer itself, around what SideNav hands a drawer (its `drawer-content`
    // mode, which lists the same children as its `drawer` mode).
    // createElement's types want Astryx's required `children` in the props object; they are passed as arguments.
    const h = createElement as (type: unknown, props: object, ...children: ReactNode[]) => ReactElement;
    const foot = createElement(ShellFoot, { current: 'home', client: 'browser' });
    const sideNav = h(SideNav, { footer: foot }, h(SideNavSection, { title: 'Pages', isHeaderHidden: true }));
    const html = renderToStaticMarkup(
      h(
        MobileNav,
        { isOpen: true, onOpenChange: () => {}, header: 'Quail' },
        h(SideNavRenderContext, { value: 'drawer-content' }, sideNav),
      ),
    );
    expect(html).toMatch(/class="[^"]*\bastryx-mobile-nav-drawer\b/);
    const nav = html.slice(html.indexOf('<nav'));
    const footAt = nav.indexOf('<div class="shell-foot');
    expect(footAt).toBeGreaterThan(-1);
    // The tags still open where the foot starts, from the nav inwards.
    const open: string[] = [];
    for (const tag of nav.slice(0, footAt).matchAll(/<(\/?)([a-z][\w-]*)[^>]*?(\/?)>/g)) {
      if (tag[3]) continue;
      if (tag[1]) open.pop();
      else open.push(tag[2]);
    }
    expect(open).toEqual(['nav', 'div']);
    // And the wrapper opens right before the foot: the foot is its child, not a deeper descendant.
    expect(nav.slice(0, footAt)).toMatch(/<div[^>]*>$/);
  });
});

describe('the visual viewport', () => {
  it('turns a height into a CSS length', () => {
    expect(viewportHeight(undefined)).toBeUndefined();
    expect(viewportHeight(612.5)).toBe('612.5px');
  });

  /** A phone at rest under a finger, its layout viewport `layout` tall and its visual one `visual`. */
  const phone = (layout: number, visual: number, over: Partial<ViewportReading> = {}): ViewportReading => ({
    layoutHeight: layout,
    visualHeight: visual,
    scale: 1,
    coarse: true,
    ...over,
  });

  it("folds the composer with a phone's keyboard up, upright or on its side", () => {
    // A 390×844 phone with its keyboard up shows about 420px of 844; the smallest, 360 of 667.
    expect(keyboardFold(phone(844, 420))).toBe(true);
    expect(keyboardFold(phone(667, 360))).toBe(true);
    // On its side the keyboard leaves about 190px of 390.
    expect(keyboardFold(phone(390, 190))).toBe(true);
  });

  it('keeps it unfolded in a short window with no keyboard: a phone on its side, a small phone in Safari', () => {
    // Short, but the visual viewport is the whole layout one: nothing has taken the room.
    expect(keyboardFold(phone(330, 330))).toBe(false);
    expect(keyboardFold(phone(548, 548))).toBe(false);
    // A toolbar that hides as the page scrolls is not a keyboard.
    expect(keyboardFold(phone(548, 548 - 80))).toBe(false);
    expect(keyboardFold(phone(500, 500 - KEYBOARD_GAP_PX))).toBe(false);
    expect(keyboardFold(phone(500, 500 - KEYBOARD_GAP_PX - 1))).toBe(true);
  });

  it('keeps it unfolded while pinch-zoomed in, which shrinks the visual viewport as a keyboard does', () => {
    expect(keyboardFold(phone(844, 422, { scale: 2 }))).toBe(false);
    expect(keyboardFold(phone(844, 420, { scale: 1.5 }))).toBe(false);
    // Rounding at rest is not a zoom.
    expect(keyboardFold(phone(844, 420, { scale: 1.000_000_1 }))).toBe(true);
  });

  it('keeps it unfolded under a mouse, and on a tablet whose keyboard leaves room for the status row', () => {
    expect(keyboardFold(phone(844, 420, { coarse: false }))).toBe(false);
    // An iPad upright with its keyboard up still shows about 780px.
    expect(keyboardFold(phone(1180, 780))).toBe(false);
    expect(keyboardFold(phone(1180, SHORT_VIEWPORT_PX - 1))).toBe(true);
    expect(keyboardFold(phone(1180, SHORT_VIEWPORT_PX))).toBe(false);
  });

  it('marks the page while the keyboard is up, and follows it as the keyboard comes and goes', () => {
    const listeners: (() => void)[] = [];
    const view = {
      height: 844,
      scale: 1,
      addEventListener: (_: string, fn: () => void) => listeners.push(fn),
      removeEventListener() {},
    };
    const marks = new Map<string, boolean>();
    const props = new Map<string, string>();
    const root = {
      style: { setProperty: (name: string, value: string) => props.set(name, value) },
      toggleAttribute: (name: string, on: boolean) => marks.set(name, on),
    };
    const media = { coarse: true };
    vi.stubGlobal('window', {
      visualViewport: view,
      innerHeight: 844,
      matchMedia: (query: string) => ({ matches: query === '(pointer: coarse)' && media.coarse }),
    });
    vi.stubGlobal('document', { documentElement: root });
    const changes = vi.fn();
    const stop = watchKeyboardFold(changes);
    const move = (height: number, scale = 1) => {
      Object.assign(view, { height, scale });
      for (const fn of listeners) fn();
    };
    try {
      trackViewport();
      expect(props.get('--viewport-height')).toBe('844px');
      expect(marks.get('data-keyboard-up')).toBe(false);
      move(420);
      expect(props.get('--viewport-height')).toBe('420px');
      expect(marks.get('data-keyboard-up')).toBe(true);
      expect(isKeyboardFold()).toBe(true);
      expect(changes).toHaveBeenCalledTimes(1);
      // Zooming in with the keyboard up unfolds it; at rest again it folds.
      move(300, 1.4);
      expect(marks.get('data-keyboard-up')).toBe(false);
      move(420);
      expect(marks.get('data-keyboard-up')).toBe(true);
      move(844);
      expect(marks.get('data-keyboard-up')).toBe(false);
      expect(isKeyboardFold()).toBe(false);
      expect(changes).toHaveBeenCalledTimes(4);
      // The same size again changes nothing.
      move(844);
      expect(changes).toHaveBeenCalledTimes(4);
      // A mouse never folds it.
      media.coarse = false;
      move(420);
      expect(marks.get('data-keyboard-up')).toBe(false);
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });
});
