/** The pages, as the address bar names them. */
export type Route =
  | { page: 'home' }
  | { page: 'conversation'; id: string }
  | { page: 'sessions' }
  | { page: 'projects' }
  | { page: 'memory' }
  | { page: 'settings' }
  | { page: 'health' }
  | { page: 'signin' }
  | { page: 'enroll' }
  | { page: 'approve' }
  | { page: 'notFound' };

const PAGES = ['sessions', 'projects', 'memory', 'settings', 'health', 'signin', 'enroll', 'approve'] as const;

/** A conversation id as the engine makes them: letters, digits, dashes and underscores. */
const ID = /^[\w-]{1,128}$/;

/** The route for a path. Anything it does not know, including a conversation id of another shape, is notFound. */
export function parseRoute(pathname: string): Route {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (path === '/' || path === '') return { page: 'home' };
  const conversation = /^\/c\/([^/]+)$/.exec(path);
  if (conversation)
    return ID.test(conversation[1]) ? { page: 'conversation', id: conversation[1] } : { page: 'notFound' };
  const page = PAGES.find((p) => path === `/${p}`);
  return page ? { page } : { page: 'notFound' };
}

/** The path for a route; the inverse of parseRoute. */
export function routePath(route: Route): string {
  switch (route.page) {
    case 'home':
    case 'notFound':
      return '/';
    case 'conversation':
      return `/c/${route.id}`;
    default:
      return `/${route.page}`;
  }
}
