import { EmptyState } from '@astryxdesign/core/EmptyState';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import './astryx.css';
import './app.css';
import { Attention } from './attention';
import { sendLine } from './composer';
import { Connection, type ConnectionState, readSignedIn } from './connection';
import { loadRecent, recentItems } from './recent';
import { parseRoute, type Route, routePath, scrollKey } from './router';
import { Conversations } from './store';
import { applyTheme, readTheme } from './theme';
import { trackViewport } from './viewport';
import { ApprovePage } from './views/Approve';
import { Conversation } from './views/Conversation';
import { HealthPage } from './views/Health';
import { type FirstMessage, HomePage, type StartOptions, startConversation } from './views/Home';
import { MemoryPage } from './views/Memory';
import { ProjectsPage } from './views/Projects';
import { Page } from './views/page';
import { Root } from './views/Root';
import { SessionsPage } from './views/Sessions';
import { SettingsPage } from './views/Settings';
import { Shell } from './views/Shell';
import { Enroll, SignIn } from './views/SignIn';

/** The one connection the page keeps, to the server that served it. */
function makeConnection(): Connection {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return new Connection({
    url: `${scheme}://${location.host}/ws`,
    probeSignedIn: async () => readSignedIn(await fetch('/auth/me', { credentials: 'same-origin' })),
  });
}

const connection = makeConnection();
const conversations = new Conversations(connection);
const request = connection.request.bind(connection) as Connection['request'];

/** The terminal's default for ui.notifyAfter, until a conversation's open reply says otherwise. */
const NOTIFY_AFTER_S = 20;

const attention = new Attention({
  hidden: () => document.hidden,
  now: () => Date.now(),
  notify: ({ title, body }) => {
    if ('Notification' in window && Notification.permission === 'granted') new Notification(title, { body });
  },
  setTitle: (title) => {
    document.title = title;
  },
  baseTitle: document.title,
  notifyAfterMs: (id) => (conversations.get(id)?.status.notifyAfter ?? NOTIFY_AFTER_S) * 1000,
  wants: (id) => conversations.get(id)?.status.notify !== false,
});
connection.onEvent((f) => attention.onFrame(f, conversations.get(f.sessionId)?.status.cwd ?? ''));

/** Browsers only let a page ask to notify from something the owner did, so ask on the first click. */
addEventListener(
  'pointerdown',
  () => {
    if ('Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
  },
  { once: true },
);

const STATE_TEXT: Record<ConnectionState, string> = {
  connecting: 'Connecting…',
  ready: '',
  offline: 'Offline. Reconnecting…',
  signedOut: '',
};

function App() {
  const [state, setState] = useState<ConnectionState>('connecting');
  const [route, setRoute] = useState<Route>(parseRoute(location.pathname + location.search));
  const [error, setError] = useState<string>();
  useEffect(() => connection.onState(setState), []);

  // The rail's list. The open conversation's live title is read from the store so a rename shows at once.
  const openId = route.page === 'conversation' ? route.id : undefined;
  const liveTitle = useSyncExternalStore(
    (fn) => conversations.subscribe(fn),
    () => (openId ? conversations.get(openId)?.status.title : undefined),
  );
  const [saved, setSaved] = useState<{ id: string; title: string | null }[]>([]);
  const loads = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page, conversation or title is the trigger
  useEffect(() => {
    if (state !== 'ready') return;
    const mine = ++loads.current;
    loadRecent(request)
      .then((rows) => {
        if (mine === loads.current) setSaved(rows);
      })
      .catch(() => {});
  }, [state, route.page, openId, liveTitle]);

  const go = useCallback((next: Route) => {
    history.pushState(null, '', routePath(next));
    setRoute(next);
  }, []);

  // AppShell's main area is the scroller and outlives the route, so a new page or conversation starts at its top.
  // A conversation then follows its own end through ChatLayout.
  const pageKey = scrollKey(route);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key is the trigger, not a value the effect reads
  useEffect(() => {
    document.querySelector('[role="main"]')?.scrollTo(0, 0);
  }, [pageKey]);

  // A search updates the address in place as the owner types, so Back leaves the page rather than undoing letters.
  const search = useCallback((next: Route) => {
    history.replaceState(null, '', routePath(next));
    setRoute(next);
  }, []);

  // Links inside the app change the page without a reload; the server serves index.html for every path anyway.
  useEffect(() => {
    const onPop = () => setRoute(parseRoute(location.pathname + location.search));
    const onClick = (e: MouseEvent) => {
      const link = (e.target as HTMLElement).closest?.('a');
      const href = link?.getAttribute('href');
      if (!href?.startsWith('/') || link?.target || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      go(parseRoute(href));
    };
    addEventListener('popstate', onPop);
    document.addEventListener('click', onClick);
    return () => {
      removeEventListener('popstate', onPop);
      document.removeEventListener('click', onClick);
    };
  }, [go]);

  useEffect(() => {
    if (route.page === 'conversation' && !conversations.get(route.id)) {
      conversations.attach(route.id).catch((e: Error) => setError(e.message));
    }
  }, [route]);

  // A conversation opens, shows, and then takes the first line typed on home; a failed first send is reported here,
  // since home has gone by then, and its text waits in the new conversation's composer.
  const open = useCallback(
    (o: StartOptions, first?: FirstMessage) =>
      startConversation(
        {
          open: (params) => conversations.open(params),
          show: (id) => go({ page: 'conversation', id }),
          send: (id, text, images) => sendLine(connection, id, text, { images }),
          fail: setError,
        },
        o,
        first,
      ),
    [go],
  );
  const signedIn = () => {
    connection.connect();
    go({ page: 'home' });
  };

  if (route.page === 'enroll') return <Enroll onSignedIn={signedIn} />;
  if (state === 'signedOut') return <SignIn onSignedIn={signedIn} />;

  return (
    <Shell
      current={route.page}
      notice={STATE_TEXT[state] || undefined}
      error={error}
      recent={recentItems(saved, openId ? { id: openId, title: liveTitle } : undefined)}
      currentId={openId}
      title={openId ? liveTitle?.trim() || 'Untitled conversation' : undefined}
    >
      <Body route={route} open={open} go={go} search={search} />
    </Shell>
  );
}

function Body({
  route,
  open,
  go,
  search,
}: {
  route: Route;
  open: (o: StartOptions, first?: FirstMessage) => Promise<void>;
  go: (route: Route) => void;
  search: (route: Route) => void;
}) {
  switch (route.page) {
    case 'conversation':
      return <Conversation connection={connection} conversations={conversations} sessionId={route.id} onGo={go} />;
    case 'sessions':
      return <SessionsPage request={request} query={route.q ?? ''} onQuery={(q) => search({ page: 'sessions', q })} />;
    case 'projects':
      return <ProjectsPage request={request} onOpen={(cwd) => open({ cwd, mode: 'code' })} />;
    case 'memory':
      return <MemoryPage request={request} query={route.q ?? ''} onQuery={(q) => search({ page: 'memory', q })} />;
    case 'settings':
      return <SettingsPage request={request} />;
    case 'health':
      return <HealthPage request={request} version={connection.engineVersion} />;
    case 'approve':
      return <ApprovePage />;
    case 'notFound':
      return (
        <Page title="Not found">
          <EmptyState title="There is no page here." headingLevel={2} />
        </Page>
      );
    default:
      return <HomePage request={request} onStart={open} />;
  }
}

connection.connect();
trackViewport();
try {
  applyTheme(readTheme(localStorage));
} catch {
  applyTheme('dark');
}
const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <Root>
      <App />
    </Root>,
  );
