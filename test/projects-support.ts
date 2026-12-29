import { createElement, type ReactElement } from 'react';
import type { SessionRow } from '../src/engine/protocol/results';
import { savedStore } from '../web/src/saved';
import type * as ProjectsModule from '../web/src/views/Projects';

/*
 * The Projects page over an engine and an app of its own, for the tests that use it as its owner does. What they
 * answer is in plain objects a test may change, and `asked` is what the page asked for.
 */

type Bridge = Parameters<typeof ProjectsModule.LocalProjectsPage>[0]['desktop'];
type Folder = Awaited<ReturnType<Bridge['recentFolders']>>[number];
/** What the engine says of one folder (projects.glance), without its path. */
export type Facts = { git?: { branch?: string; changed: number }; total?: number; conversations?: SessionRow[] };

/** A saved conversation in `cwd`. */
export const chatIn = (cwd: string, id: string, o: Partial<SessionRow> = {}): SessionRow => ({
  id,
  mode: 'code',
  model: 'm',
  title: `About ${id}`,
  cwd,
  created: 1,
  updated: 1,
  ...o,
});

/** An error as the engine sends one: its code and its sentence. */
export const refusal = (message: string, code = 'failed'): Error => Object.assign(new Error(message), { code });

interface World {
  /** The clones on the server, by name; each lies at /p/<name>. */
  clones?: string[];
  /** The app's recent list. */
  folders?: Folder[];
  /** What is in each folder, by its path. */
  facts?: Record<string, Facts>;
  /** The saved conversations the engine lists, and searches. */
  saved?: SessionRow[];
  /** What a method, of the engine's or the app's, does before it answers: it may take its time, or throw a refusal. */
  before?: Record<string, (params: never) => unknown>;
}

/** The engine and the app a Projects page talks to. */
export function projectsWorld(o: World = {}) {
  const world = { clones: [], folders: [], facts: {}, saved: [], before: {}, ...o } as Required<World>;
  const pins = new Map<string, number>();
  const eggs = new Map<string, unknown>();
  const asked: [method: string, params: unknown][] = [];
  const heard = async (method: string, params: unknown) => {
    asked.push([method, params]);
    await world.before[method]?.(params as never);
  };
  const glance = (path: string) => ({
    total: world.facts[path]?.conversations?.length ?? 0,
    conversations: [],
    ...world.facts[path],
    path,
  });
  /** What projects.list says of a clone's conversations, however old: the latest use, and the latest mode of work. */
  const lastUse = (path: string) => {
    const all = [...world.saved, ...(world.facts[path]?.conversations ?? [])].filter((s) => s.cwd === path);
    const newest = all.sort((a, b) => b.updated - a.updated);
    return { used: newest[0]?.updated, mode: newest.find((s) => s.mode === 'code' || s.mode === 'work')?.mode };
  };
  const answers: Record<string, (params: never) => unknown> = {
    'projects.list': () => ({
      projects: world.clones.map((name) => ({
        name,
        path: `/p/${name}`,
        branch: 'main',
        dirty: false,
        pinnedAt: pins.get(name),
        egg: eggs.get(name),
        ...lastUse(`/p/${name}`),
      })),
    }),
    'projects.glance': (p: { paths: string[] }) => ({ projects: p.paths.map(glance) }),
    'projects.pin': (p: { name: string; pinned: boolean }) => {
      if (p.pinned) pins.set(p.name, pins.size + 1);
      else pins.delete(p.name);
      return { pinned: p.pinned };
    },
    'projects.egg': (p: { name: string; egg: unknown }) => {
      eggs.set(p.name, p.egg ?? undefined);
      return { egg: p.egg };
    },
    'projects.remove': (p: { name: string }) => {
      world.clones = world.clones.filter((name) => name !== p.name);
      return {};
    },
    'projects.clone': (p: { url: string; name?: string }) => {
      world.clones = [...world.clones, p.name ?? p.url.replace(/^.*\/|\.git$/g, '')];
      return {};
    },
    'sessions.list': (p: { query?: string }) => ({
      sessions: world.saved.filter((s) => !p.query || s.title?.toLowerCase().includes(p.query.toLowerCase())),
    }),
  };
  const request = (async (method: string, params: unknown) => {
    await heard(method, params);
    return answers[method]?.(params as never);
  }) as never;
  const desktop: Bridge = {
    recentFolders: async () => {
      await heard('recentFolders', undefined);
      return world.folders;
    },
    forgetFolder: async (path) => {
      await heard('forgetFolder', path);
      world.folders = world.folders.filter((f) => f.path !== path);
    },
    pinFolder: async (path, pinned) => {
      await heard('pinFolder', [path, pinned]);
      world.folders = world.folders.map((f) => (f.path === path ? { ...f, pinnedAt: pinned ? 1 : undefined } : f));
    },
    setFolderEgg: async (path, egg) => {
      await heard('setFolderEgg', [path, egg]);
      const isListed = world.folders.some((f) => f.path === path);
      world.folders = world.folders.map((f) => (f.path === path ? { ...f, egg: egg ?? undefined } : f));
      return isListed;
    },
    chooseFolder: async () => {
      await heard('chooseFolder', undefined);
      return undefined;
    },
    reveal: (path) => void asked.push(['reveal', path]),
  };
  const saved = savedStore(request);
  const onOpen = (...start: unknown[]) => heard('open', start.length === 1 ? start[0] : start);
  return {
    world,
    asked,
    /** What was asked by this name, in turn. */
    askedFor: (method: string) => asked.filter(([name]) => name === method).map(([, params]) => params),
    saved,
    desktop,
    /** The page in the browser, over the clones. */
    web: (views: typeof ProjectsModule, more: object = {}): ReactElement =>
      createElement(views.ProjectsPage, { request, saved, onOpen, ...more }),
    /** The page in the app, over the recent folders. */
    app: (views: typeof ProjectsModule, more: object = {}): ReactElement =>
      createElement(views.LocalProjectsPage, { request, saved, desktop, onOpen, ...more }),
  };
}

/** A folder of the app's recent list. */
export const folderAt = (path: string, openedAt = 1, o: Partial<Folder> = {}): Folder => ({
  path,
  mode: 'code',
  openedAt,
  ...o,
});
