import { isMonth } from '../../src/money/dates';
import { UNCATEGORISED } from '../../src/money/figures';
import { CATEGORIES } from '../../src/money/types';

/** The Money page's tabs beside its Overview, which has no name in the address. */
export const MONEY_TABS = ['transactions', 'budgets', 'investments'] as const;
export type MoneyTab = (typeof MONEY_TABS)[number];

/** The Money page: its tab, and the month and category it shows. Without a month it is this one. */
export interface MoneyRoute {
  page: 'money';
  tab?: MoneyTab;
  category?: string;
  month?: string;
}

/**
 * The pages, as the address bar names them. A search page keeps its query in `q`, so a refresh or Back keeps it, and
 * Conversations the project it shows in `folder`, by the folder's path.
 */
export type Route =
  | { page: 'home' }
  | { page: 'conversation'; id: string }
  | { page: 'sessions'; q?: string; folder?: string }
  | { page: 'projects' }
  | MoneyRoute
  /** What quail waits for, sends and did for the owner. */
  | { page: 'assistant' }
  /** `show` is the picture to go to and `edit` the one to edit, by id; neither is in the address, as for settings. */
  | { page: 'pictures'; show?: string; edit?: string }
  | { page: 'memory'; q?: string }
  /** `section` is the section to open it at, by its title; it is not in the address, so a reload starts at the top. */
  | { page: 'settings'; section?: string }
  | { page: 'extensions' }
  | { page: 'health' }
  | { page: 'signin' }
  | { page: 'enroll' }
  | { page: 'approve' }
  | { page: 'app-signin' }
  | { page: 'document'; path: string }
  | { page: 'notFound' };

const PAGES = [
  'sessions',
  'projects',
  'assistant',
  'pictures',
  'memory',
  'settings',
  'extensions',
  'health',
  'signin',
  'enroll',
  'approve',
  'app-signin',
] as const;

/** The pages with a search box whose query lives in the address as ?q=. */
const SEARCHABLE = new Set<Route['page']>(['sessions', 'memory']);

/** A conversation id as the engine makes them: letters, digits, dashes and underscores. */
const ID = /^[\w-]{1,128}$/;

/**
 * The route for an address: a path, with or without its ?query. Anything it does not know, including a conversation
 * id of another shape, is notFound. Only the search pages read the query: its q, and Conversations its folder.
 */
export function parseRoute(address: string): Route {
  const [pathname, search = ''] = address.split('?', 2);
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (path === '/' || path === '') return { page: 'home' };
  if (path === '/doc') return documentRoute(new URLSearchParams(search).get('path'));
  const conversation = /^\/c\/([^/]+)$/.exec(path);
  if (conversation)
    return ID.test(conversation[1]) ? { page: 'conversation', id: conversation[1] } : { page: 'notFound' };
  const money = /^\/money(?:\/([^/]+))?$/.exec(path);
  if (money) return moneyRoute(money[1], new URLSearchParams(search));
  const page = PAGES.find((p) => path === `/${p}`);
  if (!page) return { page: 'notFound' };
  if (!SEARCHABLE.has(page)) return { page };
  const query = new URLSearchParams(search);
  const [q, folder] = [query.get('q'), page === 'sessions' ? query.get('folder') : null];
  return { page, ...(q ? { q } : {}), ...(folder?.startsWith('/') ? { folder } : {}) } as Route;
}

/** The address for a route, with a search page's query and project when it has them; the inverse of parseRoute. */
export function routePath(route: Route): string {
  switch (route.page) {
    case 'home':
    case 'notFound':
      return '/';
    case 'conversation':
      return `/c/${route.id}`;
    case 'document':
      return `/doc?${new URLSearchParams({ path: route.path })}`;
    case 'sessions':
      return withQuery('/sessions', { q: route.q, folder: route.folder });
    case 'money':
      return withQuery(route.tab ? `/money/${route.tab}` : '/money', { category: route.category, month: route.month });
    case 'memory':
      return withQuery('/memory', { q: route.q });
    default:
      return `/${route.page}`;
  }
}

/** `path` with the ones of `params` that say something as its ?query. */
function withQuery(path: string, params: Record<string, string | undefined>): string {
  const said = Object.entries(params).filter((param): param is [string, string] => Boolean(param[1]));
  return said.length > 0 ? `${path}?${new URLSearchParams(said)}` : path;
}

/** The Money page for the rest of its address. A month or category there is not is left out; such a tab is no page. */
function moneyRoute(name: string | undefined, query: URLSearchParams): Route {
  const tab = MONEY_TABS.find((t) => t === name);
  if (name !== undefined && !tab) return { page: 'notFound' };
  const category = [...CATEGORIES, UNCATEGORISED].find((c) => c === query.get('category'));
  const month = query.get('month');
  return {
    page: 'money',
    ...(tab && { tab }),
    ...(category && { category }),
    ...(month && isMonth(month) && { month }),
  };
}

/**
 * A Markdown document the desktop app opened, by its absolute path. The page can only show what the app granted its
 * window (electron/documents.ts), so the path here decides nothing on its own.
 */
function documentRoute(path: string | null): Route {
  return path?.startsWith('/') ? { page: 'document', path } : { page: 'notFound' };
}

/**
 * What makes a route a different page to look at: the page, the open conversation and the Money page's tab. The shell's
 * main area is one scroller that lives across routes, so it goes back to the top when this changes. A search page's `q`
 * and `folder` are left out, since typing in the search box or choosing a project must not jump the page.
 */
export function scrollKey(route: Route): string {
  if (route.page === 'conversation') return `conversation:${route.id}`;
  if (route.page === 'money') return `money:${route.tab ?? ''}`;
  return route.page === 'document' ? `document:${route.path}` : route.page;
}

/**
 * The pages only the desktop app has: quail web can't open a file on the server's disk and draws no pictures, and the
 * engine tells a browser nothing about money, since a stolen sign-in would be enough to read it.
 */
const DESKTOP_ONLY = new Set<Route['page']>(['document', 'money', 'pictures']);

/** The pages only quail web has: the desktop app has no sign-in, enrolment or device approval, and signs no app in. */
const WEB_ONLY = new Set<Route['page']>(['signin', 'enroll', 'approve', 'app-signin']);

/** The route in the desktop app, where the web's sign-in pages are not pages. */
export function desktopRoute(route: Route): Route {
  return WEB_ONLY.has(route.page) ? { page: 'notFound' } : route;
}

/** The route in quail web, where the app's own pages are not pages. */
export function webRoute(route: Route): Route {
  return DESKTOP_ONLY.has(route.page) ? { page: 'notFound' } : route;
}
