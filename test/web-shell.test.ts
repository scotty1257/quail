import { MobileNav } from '@astryxdesign/core/MobileNav';
import { SideNav, SideNavRenderContext, SideNavSection } from '@astryxdesign/core/SideNav';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSidebar } from '../web/src/sidebar';
import { viewportHeight } from '../web/src/viewport';
import { type RecentMenu, Shell, ShellFoot, ShellHeading } from '../web/src/views/Shell';

const render = (props: Partial<Parameters<typeof Shell>[0]> & { current: Parameters<typeof Shell>[0]['current'] }) =>
  renderToStaticMarkup(
    createElement(Shell, props as Parameters<typeof Shell>[0], createElement('div', { className: 'page' }, 'body')),
  );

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

/** What the first day label controls, and everything in the sidebar after it (Recent is the last thing listed). */
const recentList = (html: string) => {
  const id = recentLabel(html)?.match(/aria-controls="([^"]+)"/)?.[1];
  if (!id) return undefined;
  return html.slice(html.indexOf(`id="${id}"`) - '<div '.length, html.indexOf('</nav>'));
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

describe('the app shell', () => {
  it("has exactly one main landmark, the shell's own", () => {
    const html = render({ current: 'home' });
    expect(html.match(/<main\b|role="main"/g)).toHaveLength(1);
  });

  it('marks its root so the stylesheet can size it to the visual viewport', () => {
    expect(render({ current: 'home' })).toMatch(/<div[^>]*class="[^"]*\bastryx-app-shell\b/);
  });

  it('lists the four pages as links, the current one selected, with Settings and Health left to the gear', () => {
    const html = render({ current: 'memory' });
    expect(navItems(html).map((i) => i.href)).toEqual(['/', '/sessions', '/projects', '/memory']);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(links(html).find((l) => l.current)?.href).toBe('/memory');
    for (const label of ['New', 'Conversations', 'Projects', 'Memory']) {
      expect(html).toContain(`>${label}<`);
    }
    expect(links(html).map((l) => l.href)).not.toContain('/settings');
    expect(links(html).map((l) => l.href)).not.toContain('/health');
  });

  it('gives every page an icon beside its label', () => {
    const items = navItems(render({ current: 'home' }));
    const labels: Record<string, string> = {
      '/': 'New',
      '/sessions': 'Conversations',
      '/projects': 'Projects',
      '/memory': 'Memory',
    };
    for (const [href, label] of Object.entries(labels)) {
      const item = items.find((i) => i.href === href);
      expect(item, href).toBeDefined();
      expect(item?.inner, href).toMatch(/<svg\b[^>]*aria-hidden="true"/);
      expect(item?.inner, href).toContain(`>${label}<`);
    }
  });

  it('spells Quail in the sidebar heading with the logo as its Q, linking home and named Quail', () => {
    const html = render({ current: 'home' });
    expect(html.match(/class="logo[ "]/g)).toHaveLength(1);
    const heading = html.match(/<a [^>]*class="astryx-side-nav-heading[^"]*"[^>]*>[\s\S]*?<\/a>/)?.[0] ?? '';
    expect(heading).toContain('href="/"');
    expect(heading).toContain('class="logo logo-md logo-word"');
    // The drawing is hidden from screen readers; the name is still the link's text (the stylesheet hides it).
    expect(heading).toContain('>Quail<');
    expect(html).not.toContain('>quail<');
  });

  describe('the heading logo', () => {
    /** The size class of the logo in the sidebar heading's link. */
    const headingLogo = (html: string) =>
      html
        .match(/<a [^>]*class="astryx-side-nav-heading[^"]*"[^>]*>[\s\S]*?<\/a>/)?.[0]
        .match(/class="logo (logo-(?:sm|md))\b/)?.[1];
    const inMode = (mode: 'topbar' | 'drawer') =>
      renderToStaticMarkup(createElement(SideNavRenderContext, { value: mode }, createElement(ShellHeading, {})));

    it('is the md logo (26px) where the sidebar has room: the wide sidebar and the phone drawer', () => {
      expect(headingLogo(render({ current: 'home' }))).toBe('logo-md');
      expect(headingLogo(inMode('drawer'))).toBe('logo-md');
    });

    it('is 32px in the 48px rail and on the phone bar', () => {
      stored({ 'quail.sidebar.collapsed': 'true' });
      expect(headingLogo(render({ current: 'home' }))).toBe('logo-sm');
      expect(headingLogo(inMode('topbar'))).toBe('logo-sm');
    });

    it('spells the whole name wherever the heading has its name, and is the letter alone in the rail', () => {
      /** Whether the heading's logo carries the rest of the word. */
      const spells = (html: string) =>
        /class="logo [^"]*logo-word"/.test(
          html.match(/<a [^>]*class="astryx-side-nav-heading[^"]*"[^>]*>[\s\S]*?<\/a>/)?.[0] ?? '',
        );
      expect(spells(render({ current: 'home' }))).toBe(true);
      expect(spells(inMode('drawer'))).toBe(true);
      expect(spells(inMode('topbar'))).toBe(true);
      stored({ 'quail.sidebar.collapsed': 'true' });
      expect(spells(render({ current: 'home' }))).toBe(false);
    });

    it("has taken the pixel bird's place", () => {
      expect(render({ current: 'home' })).not.toContain('pixel-sprite');
    });

    it('has no egg beside it, open or collapsed', () => {
      expect(render({ current: 'home' })).not.toContain('pixel-egg');
      stored({ 'quail.sidebar.collapsed': 'true' });
      expect(render({ current: 'home' })).not.toContain('pixel-egg');
    });
  });

  it('marks the heading so the stylesheet can hide the name the logo spells', () => {
    expect(render({ current: 'home' })).toMatch(/<a [^>]*class="astryx-side-nav-heading[^"]*\bshell-heading\b/);
  });

  it('has a toggle that collapses the sidebar, starting open', () => {
    const html = render({ current: 'home' });
    const toggle = html.match(/<button[^>]*aria-label="Collapse sidebar"[^>]*>/)?.[0];
    expect(toggle).toBeDefined();
    expect(toggle).toContain('aria-expanded="true"');
  });

  it('renders the icon rail when this browser left the sidebar collapsed', () => {
    stored({ 'quail.sidebar.collapsed': 'true' });
    const html = render({ current: 'memory', recent: [{ id: 'a', title: 'Alpha' }], currentId: 'a' });
    const toggle = html.match(/<button[^>]*aria-label="Expand sidebar"[^>]*>/)?.[0];
    expect(toggle).toContain('aria-expanded="false"');
    // Each page is its icon alone, named by its label (which Astryx shows as a tooltip); the open page is still marked.
    const items = navItems(html);
    expect(items).toHaveLength(4);
    for (const item of items) {
      expect(item.tag).toMatch(/aria-label="(New|Conversations|Projects|Memory)"/);
      expect(item.inner).toMatch(/^<svg\b[\s\S]*<\/svg>$/);
    }
    expect(links(html).find((l) => l.current)?.href).toBe('/memory');
    // The heading is the logo alone, linking home.
    const heading = html.match(/<a [^>]*class="astryx-side-nav-heading[^"]*"[^>]*>[\s\S]*?<\/a>/)?.[0] ?? '';
    expect(heading).toContain('aria-label="Quail"');
    expect(heading).toContain('href="/"');
    expect(heading).toContain('class="logo ');
    expect(heading).not.toContain('>Quail<');
    // Recent is a button that opens its conversations beside the rail.
    expect(html).toMatch(/<button[^>]*aria-label="Recent"/);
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

  describe('Recent in the wide sidebar', () => {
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
      const html = render(conversation);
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
      const older = render({ current: 'home', recent: [{ id: 'a', title: 'Alpha', updated: NOW - 3 * DAY }] });
      expect(recentLabel(older)).toMatch(/^<button[^>]*>Last 7 days<span class="sr-only">/);
      const unsaved = render({ current: 'home', recent: [{ id: 'a', title: 'Alpha' }] });
      expect(recentLabel(unsaved)).toMatch(/^<button[^>]*>Today<span class="sr-only">/);
    });

    it("shows each day label once: the first group's own header is hidden under the button, the rest show", () => {
      const list = recentList(render(conversation)) ?? '';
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
      const list = recentList(render(conversation)) ?? '';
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

    describe("a row's ⋯ menu", () => {
      const menu: RecentMenu = { rename: async () => {}, pin() {}, remove() {}, preview() {}, deleting: false };
      /** The ⋯ buttons in Recent's list, by the name each gives. */
      const moreButtons = (html: string) =>
        [...(recentList(html) ?? '').matchAll(/<button\b[^>]*\bshell-recent-more\b[^>]*>/g)].map(
          (m) => m[0].match(/aria-label="([^"]*)"/)?.[1],
        );

      it('follows each saved conversation, named for it, as the Conversations page has one', () => {
        const html = render({ ...conversation, recentMenu: menu });
        expect(moreButtons(html)).toEqual(['More for Alpha', 'More for Beta', 'More for Gamma']);
        const list = recentList(html) ?? '';
        // It comes after its row's link, outside it: the link stays the title alone.
        expect(list.indexOf('More for Alpha')).toBeGreaterThan(list.indexOf('href="/c/a"'));
        expect(list.indexOf('More for Alpha')).toBeLessThan(list.indexOf('href="/c/b"'));
        expect(list).toMatch(/aria-label="More for Alpha"[^>]*>[\s\S]*?iconoir-more-horiz/);
      });

      it('is left off a conversation not saved yet, which has nothing to rename, pin or delete', () => {
        const html = render({
          current: 'conversation',
          currentId: 'new',
          recent: [{ id: 'new', title: 'Untitled conversation' }, ...conversation.recent],
          recentMenu: menu,
        });
        expect(moreButtons(html)).toEqual(['More for Alpha', 'More for Beta', 'More for Gamma']);
      });

      it('is not drawn when the app passes no menu', () => {
        expect(moreButtons(render(conversation))).toEqual([]);
      });
    });

    it('leaves out a date group with no conversations', () => {
      const list = recentList(render({ current: 'home', recent: [{ id: 'a', title: 'Alpha', updated: NOW }] }));
      expect(list).toContain('>Today<');
      expect(list).not.toContain('Last 7 days');
      expect(list).not.toContain('Older');
    });

    it('when folded, keeps only the open conversation in view under the label', () => {
      stored({ 'quail.sidebar.recentCollapsed': 'true' });
      const html = render(conversation);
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
      const open = render(conversation);
      expect(open).not.toContain('shell-recent-day');
      stored({ 'quail.sidebar.recentCollapsed': 'true' });
      const html = render(conversation);
      // The button still reads the list's first day; Beta's own day stands between it and Beta's row.
      expect(recentLabel(html)).toMatch(/^<button[^>]*>Today<span/);
      const day = html.match(/<p class="shell-recent-day">([^<]*)<\/p>/);
      expect(day?.[1]).toBe('Last 7 days');
      const at = html.indexOf(day?.[0] ?? '');
      expect(at).toBeGreaterThan(html.indexOf('>Today<span'));
      expect(at).toBeLessThan(html.indexOf('href="/c/b"'));
      // Today's conversation sits under the button's own day, so nothing is added.
      expect(render({ ...conversation, currentId: 'a' })).not.toContain('shell-recent-day');
    });

    it('when folded on another page, shows no conversation at all', () => {
      stored({ 'quail.sidebar.recentCollapsed': 'true' });
      const html = render({ ...conversation, current: 'memory', currentId: undefined });
      expect(recentLabel(html)).toContain('aria-expanded="false"');
      expect(links(html).filter((l) => l.href.startsWith('/c/'))).toEqual([]);
    });
  });

  describe('Recent in the rail', () => {
    const conversation = {
      current: 'conversation' as const,
      currentId: 'b',
      recent: [
        { id: 'a', title: 'Alpha', updated: NOW },
        { id: 'b', title: 'Beta', updated: NOW },
      ],
    };
    /** The rail's Recent button, which opens the list beside it. */
    const railRecent = (html: string) => html.match(/<button[^>]*aria-label="Recent"[^>]*>[\s\S]*?<\/button>/)?.[0];

    it('is the History icon, opening the conversations beside the rail', () => {
      stored({ 'quail.sidebar.collapsed': 'true' });
      const html = render(conversation);
      const button = railRecent(html);
      expect(button).toContain('aria-haspopup="dialog"');
      expect(button).toContain('iconoir-clock-rotate-right');
      expect(recentLabel(html)).toBeUndefined();
    });

    it('is marked as the current page when the open conversation is in it', () => {
      stored({ 'quail.sidebar.collapsed': 'true' });
      const button = railRecent(render(conversation));
      expect(button).toContain('data-selected="selected"');
      expect(button).toContain('aria-current="page"');
    });

    it('is unmarked when the open page is not one of its conversations', () => {
      stored({ 'quail.sidebar.collapsed': 'true' });
      const elsewhere = railRecent(render({ ...conversation, current: 'memory', currentId: undefined }));
      expect(elsewhere).not.toContain('data-selected');
      expect(elsewhere).not.toContain('aria-current');
    });
  });

  it('marks Recent so the stylesheet can set it apart from the pages, in the sidebar and the rail', () => {
    const recent = [{ id: 'a', title: 'Alpha', updated: NOW }];
    expect(render({ current: 'home', recent })).toMatch(/<div class="shell-recent"/);
    stored({ 'quail.sidebar.collapsed': 'true' });
    const rail = render({ current: 'home', recent }).match(/<button[^>]*aria-label="Recent"[^>]*>/)?.[0];
    expect(rail).toMatch(/class="[^"]*\bshell-recent\b/);
  });

  it('rules a line above Recent, in the sidebar and the rail, so it does not run on from the pages', () => {
    const recent = [{ id: 'a', title: 'Alpha', updated: NOW }];
    const wide = render({ current: 'home', recent });
    expect(wide).toMatch(/<hr class="shell-divider"\/><div class="shell-recent"/);
    stored({ 'quail.sidebar.collapsed': 'true' });
    const rail = render({ current: 'home', recent });
    expect(rail.match(/<hr class="shell-divider"\/>/g)).toHaveLength(1);
    expect(rail.indexOf('shell-divider')).toBeLessThan(rail.indexOf('aria-label="Recent"'));
    expect(rail.indexOf('shell-divider')).toBeGreaterThan(rail.indexOf('href="/memory"'));
    // No conversations, no line.
    expect(render({ current: 'home' })).not.toContain('shell-divider');
  });

  it('leaves Recent out when there are none', () => {
    expect(render({ current: 'home' })).not.toContain('Recent');
    expect(render({ current: 'home', recent: [] })).not.toContain('Recent');
  });

  it("shows the open conversation's title for the phone bar, and nothing on other pages", () => {
    const phoneBar = (props: Parameters<typeof ShellHeading>[0]) =>
      renderToStaticMarkup(
        createElement(SideNavRenderContext, { value: 'topbar' }, createElement(ShellHeading, props)),
      );
    expect(phoneBar({ title: 'Fix the build' })).toContain('Fix the build');
    expect(phoneBar({})).not.toContain('Fix the build');
    // The wide sidebar and the drawer never carry it.
    expect(render({ current: 'conversation', title: 'Fix the build' })).not.toContain('Fix the build');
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
  /** The foot as the sidebar holds it: everything from its wrapper to the end of the nav. */
  const foot = (html: string) => html.slice(html.indexOf('<div class="shell-foot'), html.indexOf('</nav>'));
  const button = (html: string, mark: RegExp) =>
    [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]).find((b) => mark.test(b));
  const account = (html: string) => button(html, /^<button[^>]*class="[^"]*\bshell-account\b/);
  const gear = (html: string) => button(html, /^<button[^>]*aria-label="Settings and Health"/);

  it('sits at the bottom of the sidebar, after the pages and Recent', () => {
    const html = render({ current: 'home', recent: [{ id: 'a', title: 'Alpha', updated: NOW }] });
    expect(foot(html)).toContain('shell-account');
    expect(html.indexOf('shell-foot')).toBeGreaterThan(html.indexOf('shell-recent'));
  });

  it('has an account row: the initial in a circle and the name, opening a menu', () => {
    const row = account(foot(render({ current: 'home' })));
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

  it('marks the gear as the current page on Settings and on Health, and nothing else is marked', () => {
    for (const current of ['settings', 'health'] as const) {
      const html = render({ current });
      expect(gear(html), current).toContain('aria-current="page"');
      expect(html.match(/aria-current="page"/g), current).toHaveLength(1);
    }
    expect(render({ current: 'memory' }).match(/aria-current="page"/g)).toHaveLength(1);
  });

  it('says This Mac in the desktop app, with no menu and no Sign out, and keeps the gear', () => {
    const html = foot(render({ current: 'home', client: 'desktop' }));
    expect(account(html)).toBeUndefined();
    expect(html).toMatch(/<div class="shell-account"[^>]*>/);
    expect(html).toMatch(
      /<span class="shell-avatar" aria-hidden="true"><svg[^>]*\biconoir-laptop\b[^>]*\bshell-avatar-icon\b/,
    );
    expect(html).toMatch(/<span class="shell-account-name">This Mac<\/span>/);
    expect(html).not.toContain('Sign out');
    expect(html).not.toContain('Owner');
    expect(gear(html)).toBeDefined();
  });

  it('shows both as icons in the collapsed rail: the avatar alone, still named, and the gear', () => {
    stored({ 'quail.sidebar.collapsed': 'true' });
    const html = foot(render({ current: 'settings' }));
    expect(html).toMatch(/^<div class="shell-foot shell-foot-rail"/);
    const row = account(html);
    expect(row).toContain('aria-label="Account: Owner"');
    expect(row).toContain('iconoir-user');
    expect(row).not.toContain('shell-account-name');
    expect(gear(html)).toContain('aria-current="page"');
    // The app's row is not a button, so the name is kept for a screen reader.
    const mac = foot(render({ current: 'home', client: 'desktop' }));
    expect(mac).toMatch(/<span class="sr-only">This Mac<\/span>/);
    expect(mac).not.toContain('shell-account-name');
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
    // Whatever the wide window chose, the drawer never shows the rail.
    stored({ 'quail.sidebar.collapsed': 'true' });
    expect(inMode('drawer')).not.toContain('shell-foot-rail');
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
});
