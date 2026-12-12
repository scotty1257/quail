import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { viewportHeight } from '../web/src/viewport';
import { Shell } from '../web/src/views/Shell';

const render = (props: { current: Parameters<typeof Shell>[0]['current']; notice?: string; error?: string }) =>
  renderToStaticMarkup(
    createElement(Shell, props as Parameters<typeof Shell>[0], createElement('main', { className: 'page' }, 'body')),
  );

describe('the app shell', () => {
  it('lists the six pages in order and marks only the current one', () => {
    const html = render({ current: 'memory' });
    expect(html).toMatch(/<nav id="pages" class="nav" aria-label="Pages">/);
    const links = [...html.matchAll(/<a href="([^"]*)"( aria-current="page")?>([^<]*)<\/a>/g)].map((m) => [
      m[1],
      m[3],
      Boolean(m[2]),
    ]);
    expect(links).toEqual([
      ['/', 'New', false],
      ['/sessions', 'Conversations', false],
      ['/projects', 'Projects', false],
      ['/memory', 'Memory', true],
      ['/settings', 'Settings', false],
      ['/health', 'Health', false],
    ]);
  });

  it('puts the pixel quail and wordmark in the brand link', () => {
    const brand = render({ current: 'home' }).match(/<a class="brand scale-2"[^>]*>([\s\S]*?)<\/a>/);
    expect(brand?.[0]).toContain('aria-label="quail home"');
    expect(brand?.[1].match(/class="pixel-sprite"/g)).toHaveLength(1);
    expect(brand?.[1].match(/class="pixel-wordmark"/g)).toHaveLength(1);
  });

  it('starts with the drawer closed and the toggle wired to the nav', () => {
    const html = render({ current: 'home' });
    expect(html).toContain('<aside class="rail glass">');
    expect(html).toMatch(
      /<button[^>]*aria-expanded="false"[^>]*aria-controls="pages"|<button[^>]*aria-controls="pages"[^>]*aria-expanded="false"/,
    );
  });

  it('shows a notice and an error with their classes and the alert role', () => {
    const html = render({ current: 'home', notice: 'Offline. Reconnecting…', error: 'It broke' });
    expect(html).toContain('<p class="connection">Offline. Reconnecting…</p>');
    expect(html).toContain('<p class="error" role="alert">It broke</p>');
    expect(render({ current: 'home' })).not.toMatch(/class="(connection|error)"/);
  });

  it('draws no inline style, which the CSP forbids', () => {
    expect(render({ current: 'home', notice: 'n', error: 'e' })).not.toMatch(/\sstyle=/);
  });
});

describe('the visual viewport', () => {
  it('turns a height into a CSS length', () => {
    expect(viewportHeight(undefined)).toBeUndefined();
    expect(viewportHeight(612.5)).toBe('612.5px');
  });
});
