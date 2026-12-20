import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ExtensionActions } from '../web/src/extensionsactions';
import { CHANGES_APPLY_TEXT, EDIT_IN_APP_TEXT, MCP_IN_APP_TEXT, PLUGINS_OFF_TEXT } from '../web/src/extensionspage';
import { ExtensionsPage, ExtensionsView } from '../web/src/views/Extensions';
import type { Request } from '../web/src/views/page';
import { extensionsList, pluginRow, serverRow, skillRow } from './fake-extensions';

/*
 * The Extensions page drawn once, as the server renders it: what the desktop app (the operator) and a browser on
 * quail web each see. The mounted tests (web-extensions-mounted.test.ts) press its switches and buttons.
 */

const never = new Promise<never>(() => {});
const actions = new Proxy({}, { get: () => () => never }) as ExtensionActions;
const html = (list = extensionsList(), changed = false) =>
  renderToStaticMarkup(createElement(ExtensionsView, { list, actions, changed }));

/** The accessible names of the switches: their labels, which name the item. */
const switches = (out: string) =>
  [...out.matchAll(/<input id="([^"]+)" type="checkbox" role="switch"/g)].map(
    (m) => new RegExp(`<label for="${m[1]}"[^>]*>([^<]+)</label>`).exec(out)?.[1],
  );

/** The words of every button. */
const buttons = (out: string) =>
  [...out.matchAll(/<button\b[^>]*>(.*?)<\/button>/gs)].map((m) => m[1].replace(/<[^>]+>/g, ''));

describe('the Extensions page in the desktop app', () => {
  it('has a switch for every skill, server and plugin, named for the item, and Restart servers', () => {
    const out = html();
    expect(switches(out)).toEqual(['Use the pdf skill', 'Use the github server', 'Use the superpowers plugin']);
    expect(buttons(out)).toContain('Restart servers');
    expect(out).not.toContain(EDIT_IN_APP_TEXT);
  });

  it('shows the three sections, the skills under the folder they come from', () => {
    const out = html(
      extensionsList({ skills: [skillRow(), skillRow({ name: 'tdd', origin: 'claude', editable: false })] }),
    );
    const at = (text: string) => out.indexOf(text);
    expect(at('>Skills</h2>')).toBeGreaterThan(-1);
    expect(at('>Your skills (~/.config/quail/skills)</h3>')).toBeLessThan(at('>~/.claude/skills</h3>'));
    expect(at('>~/.claude/skills</h3>')).toBeLessThan(at('>MCP servers</h2>'));
    expect(at('>MCP servers</h2>')).toBeLessThan(at('>Plugins</h2>'));
    expect(out).toContain(PLUGINS_OFF_TEXT);
  });

  it('says what each row is: a note, a running server, a trusted server, what a plugin brings', () => {
    const out = html(
      extensionsList({
        skills: [skillRow({ note: 'skipped: no description in its frontmatter' })],
        servers: [serverRow({ state: 'running', tools: 4, trust: true }), serverRow({ name: 'off', enabled: false })],
        plugins: [pluginRow({ problems: ['hooks are ignored'] })],
      }),
    );
    expect(out).toContain('Read PDFs · Skipped: no description in its frontmatter');
    expect(out).toContain('npx · 2 arguments · Running · 4 tools');
    expect(out).toContain('Runs tools without asking');
    expect(out).toContain('npx · 2 arguments · Off');
    expect(out).toContain('Skills for working well · 2 skills · 1 command · v1.0.0');
    expect(out).toContain('Hooks are ignored');
  });

  it('lists the plugins quail skipped, with why', () => {
    const skippedPlugins = [{ id: 'odd@m', reason: 'its folder is outside ~/.claude/plugins' }];
    expect(html(extensionsList({ skippedPlugins }))).toContain('odd@m: its folder is outside ~/.claude/plugins');
  });

  it('shows the banner after a change, and a broken extensions.json in its own words', () => {
    expect(html()).not.toContain(CHANGES_APPLY_TEXT);
    expect(html(extensionsList(), true)).toContain(CHANGES_APPLY_TEXT);
    const broken = 'extensions.json is not valid JSON; fix or delete it, then reload.';
    expect(html(extensionsList({ broken }))).toContain(broken);
  });

  it('says each section is empty, and what to do', () => {
    const out = html(extensionsList({ skills: [], servers: [], plugins: [] }));
    expect(out).toContain('No skills yet. Add one here');
    expect(out).toContain('No MCP servers yet. Add one to give Quail more tools.');
    expect(out).toContain('No Claude Code plugins are installed.');
  });
});

describe('the Extensions page in a browser', () => {
  it('has no switch and no button, and says where editing happens', () => {
    const out = html(extensionsList({ canEdit: false, mcpAvailable: false }));
    expect(switches(out)).toEqual([]);
    expect(buttons(out)).toEqual([]);
    expect(out).toContain(EDIT_IN_APP_TEXT);
    expect(out).toContain(MCP_IN_APP_TEXT);
    // The lists themselves still show.
    expect(out).toContain('>pdf<');
    expect(out).toContain('>github');
  });

  it('keeps Restart servers to an engine that runs servers', () => {
    const out = html(extensionsList({ mcpAvailable: false }));
    expect(buttons(out)).not.toContain('Restart servers');
    expect(out).toContain(MCP_IN_APP_TEXT);
  });
});

describe('the page while it loads', () => {
  it('says what it is loading', () => {
    const out = renderToStaticMarkup(createElement(ExtensionsPage, { request: (() => never) as unknown as Request }));
    expect(out).toContain('aria-label="Loading extensions…"');
    expect(out).toContain('>Extensions</h1>');
  });
});

describe('the editors, opened', () => {
  const opened = (kind: 'skill' | 'server') =>
    renderToStaticMarkup(
      createElement(ExtensionsView, { list: extensionsList(), actions, startEditing: { kind, key: 'new' } }),
    );
  const labels = (out: string) =>
    [...out.matchAll(/<label for="[^"]+"[^>]*>(?:<span[^>]*>)?([^<]+)</g)].map((m) => m[1]);

  it('asks a new skill for its name, description and instructions', () => {
    expect(labels(opened('skill'))).toEqual(expect.arrayContaining(['Name', 'Description', 'Instructions']));
  });

  it("asks a new server for a program's fields first, with the whole-environment warning", () => {
    const out = opened('server');
    expect(labels(out)).toEqual(
      expect.arrayContaining(['Name', 'Command', 'Arguments', 'Environment', 'Run its tools without asking']),
    );
    expect(out).toContain('Runs a program');
    expect(out).toContain('Reaches a URL');
    expect(out).toContain('The server gets every key and token in quail&#x27;s environment');
  });
});
