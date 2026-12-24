/** The pages, as the address bar names them. A search page keeps its query in `q`, so a refresh or Back keeps it. */
export type Route =
  | { page: 'home' }
  | { page: 'conversation'; id: string }
  | { page: 'sessions'; q?: string }
  | { page: 'projects' }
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
 * id of another shape, is notFound. Only the search pages read the query, and only its q.
 */
export function parseRoute(address: string): Route {
  const [pathname, search = ''] = address.split('?', 2);
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (path === '/' || path === '') return { page: 'home' };
  if (path === '/doc') return documentRoute(new URLSearchParams(search).get('path'));
  const conversation = /^\/c\/([^/]+)$/.exec(path);
  if (conversation)
    return ID.test(conversation[1]) ? { page: 'conversation', id: conversation[1] } : { page: 'notFound' };
  const page = PAGES.find((p) => path === `/${p}`);
  if (!page) return { page: 'notFound' };
  const q = SEARCHABLE.has(page) ? new URLSearchParams(search).get('q') : null;
  return q ? ({ page, q } as Route) : { page };
}

/** The address for a route, with ?q= when a search page has a query; the inverse of parseRoute. */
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
    case 'memory':
      return route.q ? `/${route.page}?${new URLSearchParams({ q: route.q })}` : `/${route.page}`;
    default:
      return `/${route.page}`;
  }
}

/**
 * A Markdown document the desktop app opened, by its absolute path. The page can only show what the app granted its
 * window (electron/documents.ts), so the path here decides nothing on its own.
 */
function documentRoute(path: string | null): Route {
  return path?.startsWith('/') ? { page: 'document', path } : { page: 'notFound' };
}

/**
 * What makes a route a different page to look at: the page, and the open conversation. The shell's main area is one
 * scroller that lives across routes, so it goes back to the top when this changes. A search page's `q` is left out,
 * since typing in the search box must not jump the page.
 */
export function scrollKey(route: Route): string {
  if (route.page === 'conversation') return `conversation:${route.id}`;
  return route.page === 'document' ? `document:${route.path}` : route.page;
}

/** The pages only the desktop app has: quail web can't open a file on the server's disk. */
const DESKTOP_ONLY = new Set<Route['page']>(['document']);

/** The pages only quail web has: the desktop app has no sign-in, enrolment or device approval, and signs no app in. */
const WEB_ONLY = new Set<Route['page']>(['signin', 'enroll', 'approve', 'app-signin']);

/** The route in the desktop app, where the web's sign-in pages are not pages. */
export function desktopRoute(route: Route): Route {
  return WEB_ONLY.has(route.page) ? { page: 'notFound' } : route;
}

/** The route in quail web, where the app's document pages are not pages. */
export function webRoute(route: Route): Route {
  return DESKTOP_ONLY.has(route.page) ? { page: 'notFound' } : route;
}
