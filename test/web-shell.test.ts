import { SideNavRenderContext } from '@astryxdesign/core/SideNav';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { loadSidebar } from '../web/src/sidebar';
import { viewportHeight } from '../web/src/viewport';
import { Shell, ShellHeading } from '../web/src/views/Shell';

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

/** Recent's own row in the wide sidebar: the button that opens and closes its list. */
const recentRow = (html: string) =>
  html.match(/<button\b[^>]*aria-controls="[^"]+"[^>]*>(?:(?!<\/button>)[\s\S])*?>Recent<\/span>/)?.[0];

const links = (html: string) =>
  [...html.matchAll(/<a [^>]*?href="([^"]*)"[^>]*>/g)].map((m) => ({
    href: m[1],
    current: /aria-current="page"/.test(m[0]),
    tag: m[0],
  }));

afterEach(() => loadSidebar(undefined));

describe('the app shell', () => {
  it("has exactly one main landmark, the shell's own", () => {
    const html = render({ current: 'home' });
    expect(html.match(/<main\b|role="main"/g)).toHaveLength(1);
  });

  it('marks its root so the stylesheet can size it to the visual viewport', () => {
    expect(render({ current: 'home' })).toMatch(/<div[^>]*class="[^"]*\bastryx-app-shell\b/);
  });

  it('lists the six pages as links, the current one selected', () => {
    const html = render({ current: 'memory' });
    const pages = links(html).filter((l) =>
      ['/', '/sessions', '/projects', '/memory', '/settings', '/health'].includes(l.href),
    );
    expect(pages.filter((l) => l.href !== '/' || l.tag.includes('astryx-side-nav-item')).map((l) => l.href)).toEqual([
      '/',
      '/sessions',
      '/projects',
      '/memory',
      '/settings',
      '/health',
    ]);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(links(html).find((l) => l.current)?.href).toBe('/memory');
    for (const label of ['New', 'Conversations', 'Projects', 'Memory', 'Settings', 'Health']) {
      expect(html).toContain(label);
    }
  });

  it('gives every page an icon beside its label', () => {
    const items = navItems(render({ current: 'home' }));
    const labels: Record<string, string> = {
      '/': 'New',
      '/sessions': 'Conversations',
      '/projects': 'Projects',
      '/memory': 'Memory',
      '/settings': 'Settings',
      '/health': 'Health',
    };
    for (const [href, label] of Object.entries(labels)) {
      const item = items.find((i) => i.href === href);
      expect(item, href).toBeDefined();
      expect(item?.inner, href).toMatch(/<svg\b[^>]*aria-hidden="true"/);
      expect(item?.inner, href).toContain(`>${label}<`);
    }
  });

  it('puts the bird and the name Quail in the sidebar heading, linking home', () => {
    const html = render({ current: 'home' });
    expect(html.match(/class="pixel-sprite[ "]/g)).toHaveLength(1);
    const heading = html.match(/<a [^>]*class="astryx-side-nav-heading[^"]*"[^>]*>[\s\S]*?<\/a>/)?.[0] ?? '';
    expect(heading).toContain('href="/"');
    expect(heading).toContain('pixel-sprite');
    expect(heading).toContain('>Quail<');
    expect(html).not.toContain('>quail<');
  });

  it('marks the heading so the stylesheet can set the name on the bird', () => {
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
    expect(items).toHaveLength(6);
    for (const item of items) {
      expect(item.tag).toMatch(/aria-label="(New|Conversations|Projects|Memory|Settings|Health)"/);
      expect(item.inner).toMatch(/^<svg\b[\s\S]*<\/svg>$/);
    }
    expect(links(html).find((l) => l.current)?.href).toBe('/memory');
    // The heading is the bird alone, linking home.
    const heading = html.match(/<a [^>]*class="astryx-side-nav-heading[^"]*"[^>]*>[\s\S]*?<\/a>/)?.[0] ?? '';
    expect(heading).toContain('aria-label="Quail"');
    expect(heading).toContain('href="/"');
    expect(heading).toContain('pixel-sprite');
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

  it('lists recent conversations under Recent, which opens and closes, the open one selected', () => {
    const html = render({
      current: 'conversation',
      currentId: 'b',
      recent: [
        { id: 'a', title: 'Alpha' },
        { id: 'b', title: 'Beta' },
      ],
    });
    const row = recentRow(html);
    expect(row).toBeDefined();
    expect(row).toContain('aria-expanded="true"');
    expect(row).toMatch(/<svg\b/);
    expect(row).not.toContain('href=');
    // The conversations are in the group Recent controls.
    const group = row?.match(/aria-controls="([^"]+)"/)?.[1] ?? '';
    const inside = html.slice(html.indexOf(`id="${group}"`));
    expect(inside).toContain('href="/c/a"');
    expect(inside).toContain('href="/c/b"');
    const recent = links(html).filter((l) => l.href.startsWith('/c/'));
    expect(recent.map((l) => [l.href, l.current])).toEqual([
      ['/c/a', false],
      ['/c/b', true],
    ]);
    expect(html).toContain('Alpha');
    expect(html).toContain('Beta');
  });

  it('renders Recent closed when this browser left it closed', () => {
    stored({ 'quail.sidebar.recentCollapsed': 'true' });
    const html = render({ current: 'home', recent: [{ id: 'a', title: 'Alpha' }] });
    expect(recentRow(html)).toContain('aria-expanded="false"');
    const group = recentRow(html)?.match(/aria-controls="([^"]+)"/)?.[1] ?? '';
    expect(html).toMatch(new RegExp(`id="${group}"[^>]*inert`));
  });

  describe('while the open conversation is hidden under Recent', () => {
    const conversation = {
      current: 'conversation' as const,
      currentId: 'b',
      recent: [
        { id: 'a', title: 'Alpha' },
        { id: 'b', title: 'Beta' },
      ],
    };
    /** The rail's Recent button, which opens the list beside it. */
    const railRecent = (html: string) => html.match(/<button[^>]*aria-label="Recent"[^>]*>/)?.[0];

    it('marks Recent as the current page when the list is folded', () => {
      stored({ 'quail.sidebar.recentCollapsed': 'true' });
      const row = recentRow(render(conversation));
      expect(row).toContain('aria-expanded="false"');
      expect(row).toContain('data-selected="selected"');
      expect(row).toContain('aria-current="page"');
    });

    it('marks Recent as the current page in the rail', () => {
      stored({ 'quail.sidebar.collapsed': 'true' });
      const button = railRecent(render(conversation));
      expect(button).toContain('data-selected="selected"');
      expect(button).toContain('aria-current="page"');
    });

    it('leaves Recent unmarked while its list shows the open conversation', () => {
      const html = render(conversation);
      const row = recentRow(html);
      expect(row).toContain('aria-expanded="true"');
      expect(row).not.toContain('data-selected');
      expect(row).not.toContain('aria-current');
      expect(html.match(/aria-current="page"/g)).toHaveLength(1);
      expect(links(html).find((l) => l.current)?.href).toBe('/c/b');
    });

    it('leaves Recent unmarked when the open page is not one of its conversations', () => {
      stored({ 'quail.sidebar.collapsed': 'true' });
      const elsewhere = railRecent(render({ ...conversation, current: 'memory', currentId: undefined }));
      expect(elsewhere).not.toContain('data-selected');
      expect(elsewhere).not.toContain('aria-current');
      stored({ 'quail.sidebar.recentCollapsed': 'true' });
      const notListed = recentRow(render({ ...conversation, currentId: 'zzz' }));
      expect(notListed).not.toContain('data-selected');
      expect(notListed).not.toContain('aria-current');
    });
  });

  it('marks Recent so the stylesheet can set it apart from the pages, in the sidebar and the rail', () => {
    const recent = [{ id: 'a', title: 'Alpha' }];
    expect(recentRow(render({ current: 'home', recent }))).toMatch(/class="[^"]*\bshell-recent\b/);
    stored({ 'quail.sidebar.collapsed': 'true' });
    const rail = render({ current: 'home', recent }).match(/<button[^>]*aria-label="Recent"[^>]*>/)?.[0];
    expect(rail).toMatch(/class="[^"]*\bshell-recent\b/);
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

describe('the visual viewport', () => {
  it('turns a height into a CSS length', () => {
    expect(viewportHeight(undefined)).toBeUndefined();
    expect(viewportHeight(612.5)).toBe('612.5px');
  });
});
