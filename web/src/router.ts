/** The pages, as the address bar names them. A search page keeps its query in `q`, so a refresh or Back keeps it. */
export type Route =
  | { page: 'home' }
  | { page: 'conversation'; id: string }
  | { page: 'sessions'; q?: string }
  | { page: 'projects' }
  | { page: 'memory'; q?: string }
  | { page: 'settings' }
  | { page: 'health' }
  | { page: 'signin' }
  | { page: 'enroll' }
  | { page: 'approve' }
  | { page: 'notFound' };

const PAGES = ['sessions', 'projects', 'memory', 'settings', 'health', 'signin', 'enroll', 'approve'] as const;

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
    case 'sessions':
    case 'memory':
      return route.q ? `/${route.page}?${new URLSearchParams({ q: route.q })}` : `/${route.page}`;
    default:
      return `/${route.page}`;
  }
}

/**
 * What makes a route a different page to look at: the page, and the open conversation. The shell's main area is one
 * scroller that lives across routes, so it goes back to the top when this changes. A search page's `q` is left out,
 * since typing in the search box must not jump the page.
 */
export function scrollKey(route: Route): string {
  return route.page === 'conversation' ? `conversation:${route.id}` : route.page;
}

/** The route in the desktop app, which has no sign-in, enrolment or device approval: those addresses are not pages. */
export function desktopRoute(route: Route): Route {
  return route.page === 'signin' || route.page === 'enroll' || route.page === 'approve' ? { page: 'notFound' } : route;
}
