import { SideNavRenderContext } from '@astryxdesign/core/SideNav';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { viewportHeight } from '../web/src/viewport';
import { Shell, ShellHeading } from '../web/src/views/Shell';

const render = (props: Partial<Parameters<typeof Shell>[0]> & { current: Parameters<typeof Shell>[0]['current'] }) =>
  renderToStaticMarkup(
    createElement(Shell, props as Parameters<typeof Shell>[0], createElement('div', { className: 'page' }, 'body')),
  );

const links = (html: string) =>
  [...html.matchAll(/<a [^>]*?href="([^"]*)"[^>]*>/g)].map((m) => ({
    href: m[1],
    current: /aria-current="page"/.test(m[0]),
    tag: m[0],
  }));

describe('the app shell', () => {
  it('has exactly one main landmark, the shell\'s own', () => {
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

  it('puts the bird and the name quail in the sidebar heading, linking home', () => {
    const html = render({ current: 'home' });
    expect(html.match(/class="pixel-sprite[ "]/g)).toHaveLength(1);
    expect(html).toContain('quail');
    expect(links(html).some((l) => l.href === '/')).toBe(true);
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

  it('lists recent conversations under Recent, the open one selected', () => {
    const html = render({
      current: 'conversation',
      currentId: 'b',
      recent: [
        { id: 'a', title: 'Alpha' },
        { id: 'b', title: 'Beta' },
      ],
    });
    expect(html).toContain('Recent');
    const recent = links(html).filter((l) => l.href.startsWith('/c/'));
    expect(recent.map((l) => [l.href, l.current])).toEqual([
      ['/c/a', false],
      ['/c/b', true],
    ]);
    expect(html).toContain('Alpha');
    expect(html).toContain('Beta');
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
