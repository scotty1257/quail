import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { List } from '@astryxdesign/core/List';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MODES as ENGINE_MODES } from '../src/config';
import { modeSchema } from '../src/desktop/protocol/intents';
import type { Connection, EventFrame } from '../web/src/connection';
import { commandAction } from '../web/src/desktop';
import { MODES, pickMode, projectFor, showsProject } from '../web/src/pickers';
import { applyFrame, Conversations, emptyConversation } from '../web/src/store';
import {
  CODE_SUGGESTIONS,
  EmptyConversation,
  SUGGESTIONS,
  Suggestions,
  WORK_SUGGESTIONS,
} from '../web/src/views/Brand';
import { folderChoices, HomePage } from '../web/src/views/Home';
import {
  chosenFolderStart,
  folderStart,
  LocalProjectsView,
  ProjectItem,
  projectOpenActions,
} from '../web/src/views/Projects';
import { SessionItem } from '../web/src/views/Sessions';
import { StatusBar } from '../web/src/views/StatusBar';

/**
 * Work mode in the page (issue #167): a mode with a project, like Code, for documents and research. Each place the
 * page lists, names or branches on a mode is checked here for Work.
 */

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const never = (() => new Promise(() => {})) as never;

describe("home's pickers, for Work", () => {
  it('lists Work in the Mode picker, between Code and Ask', () => {
    expect(MODES.map(({ value, label }) => ({ value, label }))).toEqual([
      { value: 'chat', label: 'Chat' },
      { value: 'code', label: 'Code' },
      { value: 'work', label: 'Work' },
      { value: 'ask', label: 'Ask' },
    ]);
  });

  it('lists exactly the modes the engine opens, so a new mode cannot be left out of the picker', () => {
    const offered = MODES.map((m) => m.value).sort();
    expect(offered).toEqual([...modeSchema.options].sort());
    expect(offered).toEqual([...ENGINE_MODES].sort());
  });

  it('offers a project for Work, as for Code', () => {
    expect(showsProject('work')).toBe(true);
    expect(projectFor({ mode: 'work', project: '/srv/notes' })).toBe('/srv/notes');
  });

  it('keeps the chosen project between Code and Work, and drops it on the way to Chat or Ask', () => {
    expect(pickMode({ mode: 'code', project: '/srv/notes' }, 'work')).toEqual({ mode: 'work', project: '/srv/notes' });
    expect(pickMode({ mode: 'work', project: '/srv/notes' }, 'code')).toEqual({ mode: 'code', project: '/srv/notes' });
    expect(pickMode({ mode: 'work', project: '/srv/notes' }, 'chat')).toEqual({ mode: 'chat', project: '' });
    expect(pickMode({ mode: 'work', project: '/srv/notes' }, 'ask')).toEqual({ mode: 'ask', project: '' });
  });

  it('shows the Project picker beside Mode when Work is chosen, starting with no project', () => {
    const page = html(createElement(HomePage, { request: never, onStart: async () => {}, startMode: 'work' }));
    for (const chosen of ['Work', 'No project']) expect(page).toContain(`>${chosen}</span>`);
    expect(page).toContain('Project</label>');
  });

  it("lists the app's recent folders for Work whatever mode each was opened in", () => {
    const recent = [{ path: '/Users/me/notes' }, { path: '/Users/me/src/site' }];
    expect(folderChoices(recent).map((c) => c.label)).toEqual(['notes', 'site', 'Choose folder…']);
  });
});

describe('a work conversation in the page', () => {
  /** A connection whose session.open and session.attach answer as the engine does for a work conversation. */
  const connection = (reply: Record<string, unknown>) =>
    ({ onEvent: () => {}, follow: () => {}, request: async () => reply }) as unknown as Connection;

  it('keeps the mode the open reply names, which the status line shows and the app records for Open Recent', async () => {
    const conversations = new Conversations(connection({ sessionId: 's1', mode: 'work', model: 'm', auto: false }));
    const id = await conversations.open({ cwd: '/srv/notes', mode: 'work' });
    expect(conversations.get(id)?.status.mode).toBe('work');
  });

  it('keeps it from an attach reply too (a reload, or a conversation opened from a link)', async () => {
    const conversations = new Conversations(connection({ mode: 'work', model: 'm' }));
    await conversations.attach('s1');
    expect(conversations.get('s1')?.status.mode).toBe('work');
  });

  it('still ignores a mode it does not know, rather than showing it', async () => {
    const conversations = new Conversations(connection({ sessionId: 's1', mode: 'plan', model: 'm' }));
    const id = await conversations.open({ cwd: '/srv/notes', mode: 'work' });
    expect(conversations.get(id)?.status.mode).toBe('chat');
  });

  it('follows /work in a conversation, and keeps the mode it had when a status event names one it does not know', () => {
    const changed = (seq: number, mode: string) =>
      ({
        kind: 'event',
        sessionId: 's1',
        seq,
        controller: { kind: 'status.changed', mode, auto: true, planMode: false, model: 'm2', think: false },
      }) as unknown as EventFrame;
    const work = applyFrame(emptyConversation({ mode: 'code' }), changed(1, 'work'));
    expect(work.status).toMatchObject({ mode: 'work', auto: true, model: 'm2' });
    // The rest of the event still applies: only the mode the page cannot name is left as it was.
    const unknown = applyFrame(work, changed(2, 'plan'));
    expect(unknown.status).toMatchObject({ mode: 'work', auto: true, model: 'm2' });
  });

  it("names the mode in the status line's badge, with the auto switch code mode has", () => {
    const status = { mode: 'work' as const, model: 'm', auto: false, planMode: false, busy: false };
    const line = html(createElement(StatusBar, { status, onToggleAuto: () => {} }));
    expect(line).toMatch(/class="[^"]*mode-badge[^"]*"[^>]*>(<[^>]*>)*work</);
    expect(line).toMatch(/<input[^>]*type="checkbox" role="switch"/);
    expect(line).toContain('>Auto-approve<');
  });

  it('names the mode on its row on the Conversations page', () => {
    const session = {
      id: 's1',
      mode: 'work',
      model: 'm',
      title: 'Trip notes',
      cwd: '/srv/notes',
      created: 1,
      updated: 2,
    };
    const row = html(
      createElement(
        List,
        null,
        createElement(SessionItem, {
          session,
          selected: false,
          actions: {} as never,
          onSelect() {},
          onDelete() {},
          onInspect() {},
        }),
      ),
    );
    expect(row).toMatch(/<span class="session-mode pix-s" data-mode="work">Work<\/span>/);
  });
});

describe('an empty work conversation', () => {
  const facts = { version: '0.4.0', mode: 'work', model: 'ornith', cwd: '/srv/notes' };
  const card = html(createElement(EmptyConversation, { ...facts, onPick: () => {} }));

  it('names the mode and says what work mode is for: writing, editing and research', () => {
    expect(card).toMatch(/>work · <span[^>]*>Ornith<\/span>/);
    expect(card).toContain('Ask Quail to write, edit or research something, or type / for commands.');
  });

  it('suggests prompts about documents and research, not about code', () => {
    for (const text of WORK_SUGGESTIONS) expect(card).toContain(text);
    expect(card).not.toContain('failing test');
    expect(WORK_SUGGESTIONS).toHaveLength(CODE_SUGGESTIONS.length);
    expect(WORK_SUGGESTIONS.join(' ')).toMatch(/document|notes/);
    expect(WORK_SUGGESTIONS.join(' ')).toMatch(/research/);
  });

  it('leaves the other modes their prompts and their line', () => {
    for (const mode of ['chat', 'code', 'ask', undefined]) {
      const other = html(createElement(EmptyConversation, { mode, onPick: () => {} }));
      expect(other, mode).toContain('Ask Quail something, or type / for commands.');
      for (const text of mode === 'code' ? CODE_SUGGESTIONS : SUGGESTIONS) expect(other, mode).toContain(text);
    }
  });

  it('keeps every work prompt as short as the general ones, which fit a phone on one line', () => {
    const longest = (prompts: string[]) => Math.max(...prompts.map((p) => p.length));
    expect(longest(WORK_SUGGESTIONS)).toBeLessThanOrEqual(longest(SUGGESTIONS));
  });

  it("home's prompts follow the Mode picker to Work", () => {
    const labels = (out: string) =>
      [...out.matchAll(/<button[^>]*><span[^>]*>([^<]*)<\/span><\/button>/g)].map((m) => m[1]);
    expect(labels(html(createElement(Suggestions, { mode: 'work', onPick: () => {} })))).toEqual(WORK_SUGGESTIONS);
    expect(labels(html(createElement(Suggestions, { mode: 'code', onPick: () => {} })))).toEqual(CODE_SUGGESTIONS);
    const home = html(createElement(HomePage, { request: never, onStart: async () => {}, startMode: 'work' }));
    for (const text of WORK_SUGGESTIONS) expect(home).toContain(text);
  });
});

describe('opening a project in work mode', () => {
  it('a cloned project offers Open in work mode beside Open in code mode', () => {
    const project = { name: 'notes', path: '/srv/notes', branch: 'main', dirty: false };
    const row = html(
      createElement(
        List,
        null,
        createElement(ProjectItem, { project, onOpen: async () => {}, onRemove: async () => {} }),
      ),
    );
    expect(row).toContain('Open in code mode');
    expect(row).toContain('Open in work mode');
    expect(row.indexOf('Open in code mode')).toBeLessThan(row.indexOf('Open in work mode'));
  });

  it('each open button starts the mode its label names, and the one pressed says Opening…', () => {
    expect(projectOpenActions()).toEqual([
      { mode: 'code', label: 'Open in code mode' },
      { mode: 'work', label: 'Open in work mode' },
    ]);
    expect(projectOpenActions('work')).toEqual([
      { mode: 'code', label: 'Open in code mode' },
      { mode: 'work', label: 'Opening…' },
    ]);
    expect(projectOpenActions('code').map((a) => a.label)).toEqual(['Opening…', 'Open in work mode']);
  });

  it('wraps that row on a phone, where its three actions are wider than the screen, so the name stays readable', () => {
    const project = { name: 'notes', path: '/srv/notes', branch: 'main', dirty: false };
    const row = html(
      createElement(
        List,
        null,
        createElement(ProjectItem, { project, onOpen: async () => {}, onRemove: async () => {} }),
      ),
    );
    expect(row).toMatch(/<li[^>]*class="[^"]*\bproject-row\b/);
    const css = readFileSync(join(__dirname, '..', 'web', 'src', 'app.css'), 'utf8');
    const rule = (selector: string) => css.match(new RegExp(`\\n${selector} \\{([^}]*)\\}`))?.[1] ?? '';
    expect(rule('\\.project-row')).toContain('flex-wrap: wrap');
    // The name keeps a share of the line, which is what sends the actions under it when both do not fit.
    expect(rule('\\.project-row > :first-child')).toMatch(/min-width: \d+%/);
    // The actions may be narrower than their buttons side by side, so they wrap among themselves.
    expect(rule('\\.project-row > :last-child')).toContain('flex-shrink: 1');
    expect(rule('\\.project-row > :last-child')).toContain('max-width: 100%');
  });

  it("the app's Projects page opens and continues a folder last opened in work mode in work mode", () => {
    const folder = { path: '/Users/me/notes', mode: 'work' as const, openedAt: 1 };
    expect(folderStart(folder, {})).toEqual({ cwd: '/Users/me/notes', mode: 'work' });
    expect(folderStart(folder, { continue: true })).toEqual({ cwd: '/Users/me/notes', mode: 'work', continue: true });
  });

  it("the app's Open Recent opens a work folder in work mode", () => {
    expect(commandAction({ kind: 'openFolder', path: '/Users/me/notes', mode: 'work' }, {})).toEqual({
      open: { cwd: '/Users/me/notes', mode: 'work' },
    });
  });

  describe("the app's Projects page", () => {
    const recent = [
      { path: '/Users/me/notes', mode: 'work' as const, openedAt: 2 },
      { path: '/Users/me/src/site', mode: 'code' as const, openedAt: 1 },
    ];
    const bridge = (chosen: string | undefined) => ({
      chooseFolder: async () => chosen,
      recentFolders: async () => recent,
    });

    it('Open a folder opens a folder it knows in the mode it was last opened in, not always code', async () => {
      expect(await chosenFolderStart(bridge('/Users/me/notes'))).toEqual({ cwd: '/Users/me/notes', mode: 'work' });
      expect(await chosenFolderStart(bridge('/Users/me/src/site'))).toEqual({
        cwd: '/Users/me/src/site',
        mode: 'code',
      });
    });

    it('Open a folder opens a folder new to the list in code mode, and nothing when the dialog is cancelled', async () => {
      expect(await chosenFolderStart(bridge('/Users/me/essays'))).toEqual({ cwd: '/Users/me/essays', mode: 'code' });
      expect(await chosenFolderStart(bridge(undefined))).toBeUndefined();
    });

    it('says on each row which mode Open and Continue use, before the path', () => {
      const noop = async () => {};
      const page = html(
        createElement(LocalProjectsView, {
          folders: recent,
          onOpen: noop,
          onChoose: noop,
          onReveal: () => {},
          onForget: noop,
        }),
      );
      expect(page).toContain('work · /Users/me/notes');
      expect(page).toContain('code · /Users/me/src/site');
    });
  });
});
