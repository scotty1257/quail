import { Card } from '@astryxdesign/core/Card';
import { Text } from '@astryxdesign/core/Text';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { Announcer } from './announcer';
import { allowFromMenu, allowHeld, keepHeldAllowFromMenu, subscribeAllowHeld } from './approval';
import { challengeFrom } from './appsignin';
import './astryx.css';
import './palettes.css';
import './app.css';
import { watchAttention } from './attention';
import { composerAsks } from './composerask';
import { Connection, type ConnectionState, readSignedIn } from './connection';
import {
  type CommandView,
  type DesktopCommand,
  desktopBridge,
  markTitleBar,
  menuPressTime,
  recordsFolder,
  runCommand,
  stateTeller,
  type WindowDeed,
  windowCwd,
  windowView,
} from './desktop';
import { sendWaitingFor } from './draft';
import { catchDroppedFiles } from './filedrop';
import { keepHeldEnter } from './focus';
import { leave } from './foot';
import { watchSidebarGlass } from './glass';
import { rememberHomeStart } from './homestart';
import { appBridge, tellAppSignedOut } from './iosapp';
import { lastList } from './lastlist';
import { type Activities, liveActivity } from './live';
import { endMorph, morphPage, type PageContent, pageTurn } from './morph';
import { tabHistory } from './pagehistory';
import { PicturesStore } from './pictures';
import { portSocket } from './portsocket';
import { nothingFocused } from './questionfocus';
import { canQuoteAt, quoteInMessage } from './quote';
import { neighbours, openTitle, RECENT_LIMIT, recentItems, withActivity } from './recent';
import { followAssistive } from './resting';
import { desktopRoute, parseRoute, type Route, routePath, scrollKey, webRoute } from './router';
import { savedStore, useSaved } from './saved';
import { watchSeen } from './seen';
import { ENGINE_SECTION, sectionId } from './settingspage';
import { askShortcuts } from './shortcuts';
import { getCollapsed, noteAssistant, setCollapsed, useCollapsible } from './sidebar';
import { type Client, StartWatch, startWords } from './starting';
import { stopOf } from './stop';
import { Conversations, isWorking } from './store';
import { pageName, TabTitle } from './tabtitle';
import { homeFolder, noteReported, subscribeHomeFolder } from './terminal/home';
import { browserStorage, startTheme } from './theme';
import { forgetUnsentOnSignOut } from './unsent';
import { usePicturesOffered } from './usepictures';
import { trackViewport } from './viewport';
import { ActionSearch, dialogHolds } from './views/ActionSearch';
import { Announcements } from './views/Announcements';
import { ApprovePage } from './views/Approve';
import { AppSignInPage } from './views/AppSignIn';
import { AssistantPage } from './views/Assistant';
import { Conversation } from './views/Conversation';
import { DocumentPage } from './views/Document';
import { ExtensionsPage } from './views/Extensions';
import { FindBar } from './views/Find';
import { HealthPage } from './views/Health';
import { type Handover, HomePage, type StartOptions, startConversation } from './views/Home';
import { MemoryPage } from './views/Memory';
import { MoneyPage } from './views/Money';
import { PicturesRoute } from './views/PicturesRoute';
import { LocalProjectsPage, ProjectsPage } from './views/Projects';
import { NoPage } from './views/page';
import { useRecentMenu } from './views/RecentMenu';
import { Root } from './views/Root';
import { SessionsPage } from './views/Sessions';
import { SettingsPage } from './views/Settings';
import { Shell } from './views/Shell';
import { ShortcutsSheet } from './views/Shortcuts';
import { Enroll, SignIn } from './views/SignIn';
import { type StartContext, StartQuailProvider } from './views/StartQuail';
import { useVoiceAvailable } from './voice/available';

/** Defined only in the desktop app, where the page reaches the engine over a port and there is no sign-in. */
const bridge = desktopBridge();

/** A route from an address; the app has no sign-in pages. */
const routeFor = (address: string): Route =>
  bridge ? desktopRoute(parseRoute(address)) : webRoute(parseRoute(address));

/** The one connection the page keeps: to the app's engine over a port, or to the server that served it. */
function makeConnection(): Connection {
  if (bridge)
    return new Connection({ url: 'quail://engine', socket: () => portSocket(bridge), probeSignedIn: async () => true });
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return new Connection({
    url: `${scheme}://${location.host}/ws`,
    probeSignedIn: async () => readSignedIn(await fetch('/auth/me', { credentials: 'same-origin' })),
  });
}

const connection = makeConnection();
const conversations = new Conversations(connection);
forgetUnsentOnSignOut(connection);
const request = connection.request.bind(connection) as Connection['request'];
/** The saved conversations, which the sidebar's Recent list and the Conversations page both show and change. */
const saved = savedStore(request);
connection.onSaved(() => saved.changedElsewhere());
/** The sidebar's list as it last was, drawn while the app's engine starts; a browser keeps none (lastlist.ts). */
const lastRows = bridge
  ? lastList({ storage: browserStorage(), saved, onSaved: (fn) => connection.onSaved(fn) })
  : () => [];
/** Which conversations run, wait for an answer or have a new reply, for the marks in the lists. */
const live = liveActivity(connection);
/** Says which conversation its owner sees, so that its reply is marked as new nowhere. */
const seen = watchSeen({
  conversations,
  live,
  visible: () => document.visibilityState === 'visible',
  // A lost answer costs a mark that goes the next time the conversation is on screen, and is nothing to tell the owner.
  say: (sessionId, turnId) =>
    void connection.request('sessions.seen', { sessionId, ...(turnId ? { turnId } : {}) }).catch(() => {}),
});
document.addEventListener('visibilitychange', seen.check);
/** The pictures drawn on this Mac, which only the app has. The terminal adds to them, so coming back reads them again. */
const pictures = bridge && new PicturesStore(connection);
if (pictures) addEventListener('focus', pictures.refresh);
/** Tells a screen reader what happens in the conversation on screen, and when the page is offline. */
const announcer = new Announcer(conversations);

const client: Client = bridge ? 'desktop' : 'browser';

/** What the page says while quail starts, and when it stopped. */
const startWatch = new StartWatch(
  bridge ? { failed: async () => (await bridge.engineInfo()).failure !== undefined } : undefined,
);
connection.onState((state) => startWatch.heard(state));

/** The next try waits up to half a minute for its turn; the network or the owner coming back is reason enough not to. */
const tryNow = () => connection.retryNow();
addEventListener('online', tryNow);
addEventListener('focus', tryNow);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') tryNow();
});

/** How long after a turn starts its first message is saved, so a new conversation is in the list by then. */
const FIRST_SAVE_MS = 1500;

const tabTitle = new TabTitle((title) => {
  document.title = title;
});

/** The app's menu bar, Dock and notifications do this job in the desktop app, so the page does not. */
if (!bridge) {
  watchAttention({
    connection,
    live,
    hidden: () => document.hidden,
    now: () => Date.now(),
    cwdOf: (id) => conversations.get(id)?.status.cwd ?? '',
    caughtUp: (id) => conversations.caughtUp(id),
    show: ({ title, body, tag }) => {
      if (!('Notification' in window) || Notification.permission !== 'granted') return () => {};
      const notification = new Notification(title, { body, tag });
      return () => notification.close();
    },
    onWaiting: (count) => tabTitle.waits(count),
  });
  askToNotify();
}

/** Browsers only let a page ask to notify from something the owner did, so ask on the first click. */
function askToNotify(): void {
  addEventListener(
    'pointerdown',
    () => {
      if ('Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
    },
    { once: true },
  );
}

/**
 * What a page turn waits for before the new page fades in: a conversation's transcript, and the first message when
 * home handed it one, so neither pops in halfway through the move. A conversation in memory has it already, so going to
 * it from another one takes no time (morphPage). Any other page comes in as it is drawn.
 */
function contentOf(route: Route): PageContent | undefined {
  if (route.page !== 'conversation') return undefined;
  const { id } = route;
  // Asked now: the composer takes the message as soon as the conversation is drawn.
  const awaitsMessage = sendWaitingFor(id);
  const here = () => {
    const state = conversations.get(id);
    return state?.caughtUp === true && (!awaitsMessage || state.transcript.blocks.length > 0);
  };
  return { here, subscribe: (fn) => conversations.subscribe(fn) };
}

function App() {
  const [state, setState] = useState<ConnectionState>('connecting');
  const [route, setRoute] = useState<Route>(routeFor(location.pathname + location.search));
  const [error, setError] = useState<string>();
  useEffect(() => connection.onState(setState), []);
  // The iPhone app's challenge, kept from the address the page opened on: signing in replaces it, fragment and all.
  const appChallenge = useRef(route.page === 'app-signin' ? challengeFrom(location.hash) : undefined);
  const appTold = useAppToldSignedOut(state === 'signedOut');
  const startView = useSyncExternalStore(startWatch.subscribe, startWatch.view);

  // The rail's list. The open conversation's live title is read from the store so a rename shows at once.
  const openId = route.page === 'conversation' ? route.id : undefined;
  const liveTitle = useSyncExternalStore(
    (fn) => conversations.subscribe(fn),
    () => (openId ? conversations.get(openId)?.status.title : undefined),
  );
  const savedRows = useSaved(saved, RECENT_LIMIT).rows ?? lastRows();
  // Until the engine has said what an opened address holds, the tab must not call it untitled.
  const conversation = openId ? openTitle(savedRows, { id: openId, title: liveTitle }) : undefined;
  const title = openId ? (conversation ?? 'Untitled conversation') : undefined;
  const name = pageName(route, { conversation, signedOut: state === 'signedOut' });
  useEffect(() => tabTitle.shows(name), [name]);
  // Its live mode too: `/code` recolours its dot at once, and a new conversation has one before its first save.
  const liveMode = useSyncExternalStore(
    (fn) => conversations.subscribe(fn),
    () => (openId ? conversations.get(openId)?.status.mode : undefined),
  );
  // And how many messages wait in it, which the question before a delete names.
  const liveWaiting = useSyncExternalStore(
    (fn) => conversations.subscribe(fn),
    () => (openId ? conversations.get(openId)?.queue.length : undefined),
  );
  // The heading's bird pecks while quail works on the conversation on screen; it rests while an approval waits on the
  // owner, and with no conversation open.
  const working = useSyncExternalStore(
    (fn) => conversations.subscribe(fn),
    () => (openId ? isWorking(conversations.get(openId)) : false),
  );
  // One that was deleted, here or elsewhere, stays on screen and leaves Recent.
  const gone = useSyncExternalStore(
    (fn) => conversations.subscribe(fn),
    () => (openId ? conversations.stopped(openId)?.gone : undefined),
  );
  // Each Recent row's ⋯ menu, the Conversations page's own, with its Delete question and Preview beside the page.
  const recentMenu = useRecentMenu({ saved, request, onError: setError });
  // The engine says when a page renames, pins or deletes a conversation, and nothing when one is saved or titled, so
  // the list is also read again whenever that may have happened: on reconnecting, on a new page or conversation, and
  // when the open conversation's title changes. A change made through the store reads it again by itself.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page, conversation or title is the trigger
  useEffect(() => {
    saved.onScreen(openId);
    if (state === 'ready') saved.refresh();
  }, [state, route.page, openId, liveTitle]);

  // A conversation that starts, stops, waits or has a new reply is marked, whichever window it is open in, and its row
  // is brought up to date. A new one is saved a moment after its turn starts, so the list is read once more then.
  const activities = useSyncExternalStore(live.subscribe, live.view);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a change of the marks is the trigger
  useEffect(() => {
    if (state !== 'ready') return;
    saved.refresh();
    const again = setTimeout(() => saved.refresh(), FIRST_SAVE_MS);
    return () => clearTimeout(again);
  }, [state, activities]);

  useEffect(() => announcer.show(openId), [openId]);
  useEffect(() => seen.show(openId), [openId]);
  useEffect(() => {
    const words = startWords(startView, client);
    if (words && (startView === 'again' || startView === 'failed'))
      announcer.offline([words.line, words.more].filter(Boolean).join(' '));
    if (state === 'ready') announcer.online();
    if (state === 'signedOut') announcer.clear();
  }, [state, startView]);

  // Every other page comes in through here, so each glides in the same way (morph.ts); flushSync draws the new page
  // inside the transition's update, where the browser looks for it.
  const shown = useRef(route);
  const show = useCallback(async (next: Route, move?: PopStateEvent) => {
    const morph = pageTurn(shown.current, next, move);
    shown.current = next;
    if (morph) return morphPage(morph, () => flushSync(() => setRoute(next)), contentOf(next));
    // Safari's swipe back shows the page already. A search typed into its page leaves that page's fade alone.
    if (move?.hasUAVisualTransition) endMorph();
    setRoute(next);
  }, []);

  const go = useCallback(
    (next: Route) => {
      tabHistory().push(routePath(next));
      return show(next);
    },
    [show],
  );

  // AppShell's main area is the scroller and outlives the route, so a new page or conversation starts at its top.
  // A conversation then follows its own end through ChatLayout.
  const pageKey = scrollKey(route);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key is the trigger, not a value the effect reads
  useEffect(() => {
    document.querySelector('[role="main"]')?.scrollTo(0, 0);
  }, [pageKey]);

  // A search updates the address in place as the owner types, so Back leaves the page rather than undoing letters.
  const search = useCallback(
    (next: Route) => {
      tabHistory().replace(routePath(next));
      void show(next);
    },
    [show],
  );

  // Links inside the app change the page without a reload; the server serves index.html for every path anyway.
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      tabHistory().popped();
      void show(routeFor(location.pathname + location.search), e);
    };
    const onClick = (e: MouseEvent) => {
      const link = (e.target as HTMLElement).closest?.('a');
      const href = link?.getAttribute('href');
      if (!href?.startsWith('/') || link?.target || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      go(routeFor(href));
    };
    addEventListener('popstate', onPop);
    document.addEventListener('click', onClick);
    return () => {
      removeEventListener('popstate', onPop);
      document.removeEventListener('click', onClick);
    };
  }, [go, show]);

  // An error belongs to the page it happened on (a refused folder). A conversation that didn't attach says so on its own
  // page, from the store: the answer to an attach made offline comes when the owner may be somewhere else. One the page
  // stopped hearing from is asked for again when the owner comes back to it.
  useEffect(() => {
    setError(undefined);
    if (route.page !== 'conversation') return;
    if (!conversations.get(route.id) || conversations.stopped(route.id)) conversations.attach(route.id).catch(() => {});
  }, [route]);

  // A conversation opens and shows; what home hands it (its first message) waits for its composer, which sends it.
  const open = useCallback(
    (o: StartOptions, handover?: Handover) =>
      startConversation(
        {
          open: async ({ fromRoot, ...params }) => {
            const id = await conversations.open(params);
            const mode = conversations.get(id)?.status.mode ?? params.mode;
            if (bridge && recordsFolder({ fromRoot })) bridge.opened({ path: params.cwd, mode });
            rememberHomeStart(browserStorage(), { ...params, mode, fromRoot });
            return id;
          },
          show: (id) => go({ page: 'conversation', id }),
        },
        o,
        handover,
      ),
    [go],
  );
  const recent = withActivity(
    recentItems(
      savedRows,
      openId ? { id: openId, title: liveTitle, mode: liveMode, waiting: liveWaiting, gone } : undefined,
    ),
    activities,
    openId,
  );
  // Beside the page last asked for, not the one drawn: a key pressed again while that page comes in goes on from it.
  const beside = () => {
    const { current } = shown;
    return neighbours(recent, current.page === 'conversation' ? current.id : undefined, Date.now());
  };
  const menu = useDesktopWindow({ route, go, open, fail: setError, beside });
  const drawsPictures = usePicturesOffered(connection) === true;
  const startContext = useMemo<StartContext>(
    () => ({
      watch: startWatch,
      client,
      tryNow,
      ...(bridge
        ? {
            startAgain: async () => {
              await bridge.startEngine();
              startWatch.startedAgain();
              connection.retryNow();
            },
            showLog: () => {
              // Settings on screen already has the log; going there again would not move it.
              const log = document.getElementById(sectionId(ENGINE_SECTION));
              if (log) log.scrollIntoView({ block: 'start', behavior: 'instant' });
              else void go({ page: 'settings', section: ENGINE_SECTION });
            },
          }
        : {}),
    }),
    [go],
  );
  const signedIn = () => {
    connection.connect();
    go(appChallenge.current ? { page: 'app-signin' } : { page: 'home' });
  };

  // The server ends the session and clears the cookie; then the socket goes and the document is replaced, so the
  // sign-in page starts with nothing of the session in memory. A refusal leaves the page signed in and says why.
  const signOutAndLeave = () =>
    void leave({
      post: (url, init) => fetch(url, init),
      close: () => connection.signedOut(),
      replace: (url) => location.replace(url),
    }).catch((e: Error) => setError(e.message));

  if (route.page === 'enroll') return <Enroll onSignedIn={signedIn} />;
  if (state === 'signedOut') {
    if (!appTold) return <SignIn onSignedIn={signedIn} />;
    return (
      <main className="sign-in">
        {/* The card's margin is what centres the line. */}
        <Card className="sign-in-card" padding={6}>
          <Text>Signed out. Sign in from the Quail app.</Text>
        </Card>
      </main>
    );
  }

  return (
    <StartQuailProvider value={startContext}>
      <Shell
        current={route.page}
        error={error}
        recent={recent}
        currentId={openId}
        recentMenu={recentMenu.menu}
        working={working}
        title={title}
        client={client}
        pictures={drawsPictures}
        onSignOut={signOutAndLeave}
      >
        <Body
          route={route}
          open={open}
          go={go}
          search={search}
          activities={activities}
          appChallenge={appChallenge.current}
        />
        {recentMenu.dialogs}
        <ActionSearch
          route={route}
          connection={connection}
          conversations={conversations}
          saved={saved}
          desktop={bridge}
          go={go}
          menu={menu}
          fail={setError}
        />
        <ShortcutsSheet app={bridge !== undefined} route={route} />
      </Shell>
    </StartQuailProvider>
  );
}

/**
 * Tells the iPhone app, once each time the page is signed out, and says whether it heard. A layout effect, so the
 * app never shows a frame of the passkey button.
 */
function useAppToldSignedOut(signedOut: boolean): boolean {
  const [told, setTold] = useState(false);
  useLayoutEffect(() => setTold(signedOut && tellAppSignedOut(appBridge())), [signedOut]);
  return told;
}

/** What the window does itself for a menu command. */
const WINDOW_DEEDS: Record<WindowDeed, () => void> = {
  back: () => tabHistory().back(),
  forward: () => tabHistory().forward(),
  toggleSidebar: () => setCollapsed('hidden', !getCollapsed('hidden')),
  shortcuts: () => askShortcuts('toggle'),
  showShortcuts: () => askShortcuts('show'),
  quote: () => quoteInMessage(),
};

/** What tells the app of this window; none in a browser. */
const teller = bridge && stateTeller((state) => bridge.state(state));

/** The commands that go to the conversation beside this one. */
const BESIDE = new Set<DesktopCommand['kind']>(['previousConversation', 'nextConversation']);

/**
 * Gives the message box of the conversation that came in the keyboard, when the one that had it left with its page. A
 * question that took it, or a row of the sidebar that had it all along, keeps it.
 */
function keepTyping(): void {
  if (nothingFocused()) composerAsks.ask('focus');
}

/** Whether the app menu's Allow Once may allow the call that waits. */
const menuMayAllow = allowFromMenu();

/**
 * The desktop app's window: tells the app what this window shows (for its menus, Dock and notifications) and carries
 * out the menu commands, showing through `fail` what the engine refused. Returns what carries one out, for the action
 * search, which is all it does in a browser.
 */
function useDesktopWindow({
  route,
  go,
  open,
  fail,
  beside,
}: {
  route: Route;
  go: (route: Route) => Promise<void>;
  open: (o: StartOptions) => Promise<void>;
  fail: (message: string) => void;
  /** The conversations above and below in the sidebar, as they are when it is called. */
  beside: () => { previous?: string; next?: string };
}): (command: DesktopCommand) => void {
  const sessionId = route.page === 'conversation' ? route.id : undefined;
  // Select primitives and the approval's own reference, so a streamed frame doesn't re-render the page. A browser
  // subscribes to nothing.
  const subscribe = useCallback((fn: () => void) => (bridge ? conversations.subscribe(fn) : () => {}), []);
  const view0 = () => windowView(sessionId, sessionId ? conversations.get(sessionId) : undefined);
  const cwd = useSyncExternalStore(subscribe, () => view0().state.cwd);
  const canStop = useSyncExternalStore(subscribe, () => view0().state.canStop);
  const waiting = useSyncExternalStore(subscribe, () => view0().pending);
  const approvalWaiting = waiting !== undefined;
  const questionWaiting = useSyncExternalStore(subscribe, () => view0().state.questionWaiting === true);
  const held = useSyncExternalStore(subscribeAllowHeld, allowHeld);
  // On home the folder is the one its terminal opens in, so the app lets a terminal open there (never a recent folder).
  const homeCwd = useSyncExternalStore(subscribeHomeFolder, homeFolder);
  const reported = windowCwd(route.page, cwd, homeCwd);
  const sidebarHidden = useCollapsible('hidden').isCollapsed;
  const { canGoBack, canGoForward } = useSyncExternalStore(tabHistory().subscribe, tabHistory().get);
  const { previous, next } = beside();
  const [hasPrevious, hasNext] = [previous !== undefined, next !== undefined];
  useEffect(() => {
    if (!teller) return;
    const moves = { sidebarHidden, canGoBack, canGoForward, hasPrevious, hasNext };
    teller.say({ sessionId, cwd: reported, canStop, approvalWaiting, allowHeld: held, questionWaiting, ...moves });
    if (reported !== undefined) noteReported(reported);
  }, [
    sessionId,
    reported,
    canStop,
    approvalWaiting,
    held,
    questionWaiting,
    sidebarHidden,
    canGoBack,
    canGoForward,
    hasPrevious,
    hasNext,
  ]);

  useEffect(() => (bridge ? keepHeldAllowFromMenu(window) : undefined), []);
  useEffect(() => {
    if (!teller) return undefined;
    const onRightClick = (e: PointerEvent) => teller.canQuote(canQuoteAt(e));
    window.addEventListener('contextmenu', onRightClick, true);
    return () => window.removeEventListener('contextmenu', onRightClick, true);
  }, []);

  // The commands read the latest view through a ref, so one listener serves the whole life of the window.
  const view = useRef<CommandView>({});
  view.current = { page: route.page, sessionId, cwd, pending: waiting, questionWaiting };
  const latest = useRef({ go, open, fail, beside });
  latest.current = { go, open, fail, beside };
  const run = useCallback(
    (command: DesktopCommand) =>
      runCommand(
        command,
        {
          ...commandView(view.current),
          ...latest.current.beside(),
          tooSoon:
            command.kind === 'allowOnce' &&
            !menuMayAllow(
              view.current.pending?.decisionId,
              menuPressTime(command.at, { page: performance.now(), wall: Date.now() }),
            ),
        },
        {
          request: request as (m: string, p: Record<string, unknown>) => Promise<unknown>,
          go: (next) => {
            const drawn = latest.current.go(next);
            if (BESIDE.has(command.kind)) void drawn.then(keepTyping);
          },
          reveal: (path) => bridge?.reveal(path),
          open: (o) => latest.current.open({ cwd: o.cwd, mode: o.mode as StartOptions['mode'] }),
          composer: (ask) => composerAsks.ask(ask),
          deed: (deed) => WINDOW_DEEDS[deed](),
          fail: (message) => latest.current.fail(message),
          stopNow: () => commandView(view.current).stop,
        },
      ),
    [],
  );
  useEffect(() => bridge?.onCommand(run), [run]);
  return run;
}

/** The view with what is read as a command arrives (CommandView says why). */
function commandView(view: CommandView): CommandView {
  const { sessionId } = view;
  const stop = sessionId ? stopOf(sessionId, conversations.get(sessionId)) : undefined;
  return { ...view, allowHeld: allowHeld(), dialogHolds: dialogHolds(), stop };
}

/** A conversation's page, with why the page does not hear from it when it does not, and what it cannot say arrived. */
function OpenConversation({ sessionId, onGo }: { sessionId: string; onGo: (route: Route) => void }) {
  const stopped = useSyncExternalStore(
    (fn) => conversations.subscribe(fn),
    () => conversations.stopped(sessionId),
  );
  const unsure = useSyncExternalStore(
    (fn) => connection.onUnsure(fn),
    () => connection.unsure(sessionId),
  );
  return (
    <Conversation
      connection={connection}
      conversations={conversations}
      sessionId={sessionId}
      stopped={stopped}
      unsure={unsure}
      onGo={onGo}
      pictures={pictures}
    />
  );
}

function Body({
  route,
  open,
  go,
  search,
  activities,
  appChallenge,
}: {
  route: Route;
  open: (o: StartOptions, handover?: Handover) => Promise<void>;
  go: (route: Route) => void;
  search: (route: Route) => void;
  activities: Activities;
  appChallenge: string | undefined;
}) {
  const voice = useVoiceAvailable(connection);
  switch (route.page) {
    case 'conversation':
      return <OpenConversation sessionId={route.id} onGo={go} />;
    case 'sessions':
      return (
        <SessionsPage
          request={request}
          saved={saved}
          activities={activities}
          query={route.q ?? ''}
          onQuery={(q) => search({ ...route, q })}
          folder={route.folder}
          onFolder={(folder) => search({ ...route, folder })}
        />
      );
    case 'projects':
      return bridge ? (
        <LocalProjectsPage desktop={bridge} request={request} saved={saved} activities={activities} onOpen={open} />
      ) : (
        <ProjectsPage
          request={request}
          saved={saved}
          activities={activities}
          onOpen={(cwd, mode) => open({ cwd, mode })}
        />
      );
    case 'money':
      return <MoneyPage request={request} connection={connection} route={route} onGo={go} onReplace={search} />;
    case 'pictures':
      return <PicturesRoute store={pictures} connection={connection} route={route} bridge={bridge} />;
    case 'memory':
      return <MemoryPage request={request} query={route.q ?? ''} onQuery={(q) => search({ page: 'memory', q })} />;
    case 'settings':
      return (
        <SettingsPage
          request={request}
          connection={connection}
          desktop={bridge}
          voice={voice}
          section={route.section}
        />
      );
    case 'assistant':
      return <AssistantPage request={request} connection={connection} atTheMac={bridge !== undefined} />;
    case 'extensions':
      return <ExtensionsPage request={request} connection={connection} />;
    case 'health':
      return <HealthPage request={request} version={connection.engineVersion} />;
    case 'approve':
      return <ApprovePage />;
    case 'app-signin':
      return <AppSignInPage challenge={appChallenge} />;
    // A document opens only as its own window's first page (the root render), never inside the app's shell.
    case 'document':
    case 'notFound':
      return <NoPage />;
    default:
      return (
        <HomePage
          request={request}
          onStart={open}
          desktop={bridge}
          voice={voice}
          titleOf={(id) => conversations.get(id)?.status.title}
        />
      );
  }
}

/** A Markdown document the app opened shows in a window of its own, with no sidebar and no engine. */
const startRoute = routeFor(location.pathname + location.search);
const documentPath = bridge && startRoute.page === 'document' ? startRoute.path : undefined;

if (documentPath === undefined) connection.connect();
// The sidebar's number beside Assistant, on every page: what an assistant frame says waits.
connection.onAssistant((frame) => noteAssistant(frame.rev, frame.waiting));
trackViewport();
keepHeldEnter(window);
catchDroppedFiles(window, { app: bridge !== undefined, holds: dialogHolds });
startTheme();
markTitleBar(document.documentElement, bridge);
followAssistive(document.documentElement, bridge);
// The window draws Liquid Glass behind the sidebar: tell it where the sidebar is (glass.ts).
if (bridge?.liquidGlass && bridge.glass && documentPath === undefined) watchSidebarGlass(document, bridge.glass);
const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <Root>
      {/* First, since it is out of the flow where it stands: after the app it would lengthen the page by a line. */}
      <Announcements announcer={announcer} />
      {bridge && documentPath !== undefined ? <DocumentPage path={documentPath} desktop={bridge} /> : <App />}
      {bridge && <FindBar desktop={bridge} />}
    </Root>,
  );
