import { Dialog } from '@astryxdesign/core/Dialog';
import { TextInput } from '@astryxdesign/core/TextInput';
import { isImeKeyEvent } from '@astryxdesign/core/utils';
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { flushSync } from 'react-dom';
import type { SessionRow } from '../../../src/engine/protocol/results';
import { looksForTitles } from '../../../src/interaction/actionsearch';
import {
  type ActionView,
  actionSections,
  answersTitles,
  conversationRows,
  isFindActionKey,
  namesAction,
  offersActions,
  type PaletteAction,
  paletteActions,
  type TitleAnswer,
  type WindowCommand,
} from '../actions';
import { holdAllow, isAllowKey } from '../approval';
import { holdFocus } from '../composer';
import { composerAsks } from '../composerask';
import { askForCommands } from '../composing';
import type { Connection } from '../connection';
import { type DesktopBridge, type DesktopCommand, windowView } from '../desktop';
import { toggleDiff } from '../diffpane';
import { openFind } from '../find';
import { messageBox } from '../focus';
import { Search } from '../icons';
import { isMode } from '../pickers';
import { dropSecondPress, nextAnswer, notePick, noteTaken } from '../questionfocus';
import type { Route } from '../router';
import type { SavedStore } from '../saved';
import { findDefaultFolders } from '../sessions';
import { BUILT_IN_COMMANDS } from '../slashmenu';
import type { Conversations } from '../store';
import { HOME_TERMINAL } from '../terminal/home';
import { toggleTerminal } from '../terminal/live';
import { coarsePointer } from '../viewport';
import { menuList, optionId, showSelected } from './menulist';
import { chosenFolderStart } from './Projects';

/** What the search needs from the page it opens over. */
export interface ActionSearchProps {
  route: Route;
  connection: Pick<Connection, 'request'>;
  conversations: Pick<Conversations, 'get' | 'stopped' | 'subscribe'>;
  /** Where the saved conversations are found by title. */
  saved: Pick<SavedStore, 'titles'>;
  /** The app's bridge, whose menu has the search's key; none in a browser. */
  desktop?: Pick<DesktopBridge, 'onCommand' | 'chooseFolder' | 'recentFolders'>;
  go: (route: Route) => void;
  /** Carries out a command as the app's menu would. */
  menu: (command: DesktopCommand) => void;
  /** Says on the page why something did not happen. */
  fail: (message: string) => void;
}

const LABEL = 'Find an action or a conversation';
const NO_BOX = 'The command did not run, because this conversation is not open.';

/**
 * How long the words typed wait for the engine before the first action is highlighted without its conversations. It
 * answers in a few ms, or within the network's delay in quail web; one that is away must not keep the keyboard from
 * the actions.
 */
const TITLES_WAIT_MS = 500;

/** Which page the search opened over, to the conversation: a search typed on a page changes its route and not this. */
const placeOf = (route: Route): string => (route.page === 'conversation' ? `conversation ${route.id}` : route.page);

/** Whether something else is open over the page, which the search must not cover. */
const dialogOpen = (): boolean => document.querySelector('dialog[open], .mockup-compare') !== null;

/**
 * The action search (⌘P): a box over the page that finds a page, a slash command or something the window does by its
 * name, or a conversation by its title, and does it or goes there. In the app the key is its menu's (View ▸ Find
 * Action…); in a browser the page takes it, where it would print.
 *
 * It opens over an approval or a question that waits, and leaves it as it is: while it is open no key reaches the page
 * (SearchBox), and the press that picks an action or closes it does nothing more once it has (dropSecondPress).
 */
export function ActionSearch(props: ActionSearchProps): ReactNode {
  const { route, desktop } = props;
  const place = placeOf(route);
  const offered = offersActions(route.page);
  const [openAt, setOpenAt] = useState<string>();
  const open = offered && openAt === place;
  const nothingFocused = useRef(false);

  // Drawn at once, so the dialog has given the focus back before what was picked runs.
  const close = useCallback(() => {
    flushSync(() => setOpenAt(undefined));
    if (nothingFocused.current && !coarsePointer()) messageBox()?.focus();
  }, []);
  const toggle = useRef(() => {});
  toggle.current = () => {
    if (open) return close();
    if (!offered || dialogOpen()) return;
    nothingFocused.current = !document.activeElement || document.activeElement === document.body;
    setOpenAt(place);
  };

  /** The conversation that was picked, until the page has come to it. */
  const goingTo = useRef<string>(undefined);
  // Another page has come up under it, whose actions are others: it does not open again on the way back. A conversation
  // picked here has the keyboard in its message box: the box that had it before went away with its page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the page is the trigger
  useEffect(() => {
    setOpenAt(undefined);
    if (goingTo.current === place && !coarsePointer()) composerAsks.ask('focus');
    goingTo.current = undefined;
  }, [place]);
  useEffect(() => dropSecondPress(window), []);
  useEffect(() => desktop?.onCommand((c) => c.kind === 'findAction' && toggle.current()), [desktop]);
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!isFindActionKey(e, navigator.platform)) return;
      // The app's menu has the key. Its repeats, while it is held, would open and close the search over and over.
      if (desktop ? e.repeat : offered) e.preventDefault();
      if (!desktop && offered && !e.repeat) toggle.current();
    };
    addEventListener('keydown', onKey, true);
    return () => removeEventListener('keydown', onKey, true);
  }, [desktop, offered]);

  const closeBy = (by: Parameters<typeof noteTaken>[0]) => {
    noteTaken(by);
    close();
  };
  const pick = (action: PaletteAction, words?: string) => {
    notePick();
    close();
    const { does } = action;
    goingTo.current = 'go' in does && does.go.page === 'conversation' ? placeOf(does.go) : undefined;
    carryOut(action, words, props);
  };
  return (
    <Dialog
      className="action-search"
      aria-label={LABEL}
      isOpen={open}
      // A press beside it: Escape is taken before the dialog hears it (SearchBox).
      onOpenChange={(isOpen) => !isOpen && closeBy('pointer')}
      purpose="info"
      width={600}
      padding={0}
    >
      {open && <SearchBox {...props} onPick={pick} onEscape={() => closeBy('Escape')} />}
    </Dialog>
  );
}

/** Does what was picked: `words` are what the action asked for. */
function carryOut({ does }: PaletteAction, words: string | undefined, page: ActionSearchProps): void {
  if ('go' in does) goTo(does.go, page);
  else if ('command' in does) windowCommand(does.command, page);
  else if (!composerAsks.ask({ run: words ? `${does.line} ${words}` : does.line })) page.fail(NO_BOX);
}

/** Goes to a page, unless it is the conversation on screen already: closing the search has shown that. */
function goTo(to: Route, { route, go }: ActionSearchProps): void {
  if (to.page !== 'conversation' || placeOf(to) !== placeOf(route)) go(to);
}

function windowCommand(command: WindowCommand, { route, desktop, menu, fail }: ActionSearchProps): void {
  const sessionId = route.page === 'conversation' ? route.id : undefined;
  switch (command) {
    case 'stop':
    case 'reveal':
      menu({ kind: command });
      break;
    case 'toggleTerminal':
      void toggleTerminal(sessionId ?? HOME_TERMINAL);
      break;
    case 'toggleDiff':
      if (sessionId) toggleDiff(sessionId);
      break;
    case 'find':
      openFind();
      break;
    case 'chooseFolder':
      if (desktop) void openFolder(desktop, menu).catch((e: Error) => fail(e.message));
  }
}

/** File ▸ Open Folder…: the folder's dialog, then the command that opens what was chosen. */
async function openFolder(
  desktop: NonNullable<ActionSearchProps['desktop']>,
  menu: ActionSearchProps['menu'],
): Promise<void> {
  const start = await chosenFolderStart(desktop);
  if (start) menu({ kind: 'openFolder', path: start.cwd, mode: start.mode });
}

/** What the search lists here, which follows the conversation: its mode, its folder and whether it can be stopped. */
function useActionView({ route, connection, conversations, desktop }: ActionSearchProps): ActionView {
  const sessionId = route.page === 'conversation' ? route.id : undefined;
  const subscribe = useCallback((fn: () => void) => conversations.subscribe(fn), [conversations]);
  // Primitives, so a streamed frame that changes none of them draws nothing again.
  const read = () => (sessionId ? conversations.get(sessionId) : undefined);
  const mode = useSyncExternalStore(subscribe, () => read()?.status.mode);
  const cwd = useSyncExternalStore(subscribe, () => windowView(sessionId, read()).state.cwd);
  const canStop = useSyncExternalStore(subscribe, () => windowView(sessionId, read()).state.canStop);
  const gone = useSyncExternalStore(subscribe, () => !!sessionId && conversations.stopped(sessionId)?.gone === true);
  const [commands, setCommands] = useState(BUILT_IN_COMMANDS);
  useEffect(() => {
    let current = true;
    // Without an answer the built-ins stay, which are most of the list.
    askForCommands(connection, sessionId).then(
      (all) => current && setCommands(all),
      () => {},
    );
    return () => {
      current = false;
    };
  }, [connection, sessionId]);
  const conversation = isMode(mode) && !gone ? { mode, cwd, canStop } : undefined;
  return {
    page: route.page,
    conversation,
    hasBox: route.page === 'home' || conversation !== undefined,
    app: desktop !== undefined,
    commands,
  };
}

const NO_ROWS: readonly SessionRow[] = [];

/** The conversations the engine has found for the words typed, and how far it has got with them. */
interface TitlesFound {
  /** Those of its last answer, which can be for fewer letters. */
  rows: readonly SessionRow[];
  /** They are all there is for these words (answersTitles). */
  isAnswered: boolean;
  /** Nothing more is waited for: it has answered, it could not, or it has had TITLES_WAIT_MS. */
  isSettled: boolean;
}

/** Asks the engine for the conversations whose title holds the words typed, unless its last answer has them all. */
function useTitles(saved: ActionSearchProps['saved'], query: string): TitlesFound {
  const [answer, setAnswer] = useState<TitleAnswer>();
  const [gaveUpOn, setGaveUpOn] = useState<string>();
  const isAnswered = answersTitles(query, answer);
  useEffect(() => {
    if (isAnswered) return;
    // An answer for words typed over is dropped. One that comes after the wait still shows.
    let current = true;
    const giveUp = () => current && setGaveUpOn(query);
    const waited = setTimeout(giveUp, TITLES_WAIT_MS);
    saved.titles(query).then((rows) => current && setAnswer({ query, rows }), giveUp);
    return () => {
      current = false;
      clearTimeout(waited);
    };
  }, [saved, query, isAnswered]);
  return { rows: answer?.rows ?? NO_ROWS, isAnswered, isSettled: isAnswered || gaveUpOn === query };
}

/** The folders a conversation's row leaves out, as on the Conversations page (findDefaultFolders); none until known. */
function useDefaultFolders({ request }: ActionSearchProps['connection']): readonly string[] {
  const [folders, setFolders] = useState<readonly string[]>([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked once, each time the search opens
  useEffect(() => {
    findDefaultFolders(request).then(setFolders, () => {});
  }, []);
  return folders;
}

/** Keeps a key from everything else on the page. */
function keepKey(e: Event): void {
  e.preventDefault();
  e.stopImmediatePropagation();
}

/**
 * The search as it is open: the box, and the rows for what is typed. An action that needs words (Rename) asks for them
 * in the same box, which keeps the focus throughout.
 */
function SearchBox({
  onPick,
  onEscape,
  ...page
}: ActionSearchProps & { onPick: (action: PaletteAction, words?: string) => void; onEscape: () => void }): ReactNode {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const actions = paletteActions(useActionView(page));
  const [query, setQuery] = useState('');
  const titles = useTitles(page.saved, query);
  const defaults = useDefaultFolders(page.connection);
  const conversations = conversationRows(titles.rows, query, { defaults, now: Date.now() });
  const sections = actionSections(actions, query, conversations);
  const rows = sections.flatMap((section) => section.rows);
  /**
   * The highlighted row, by its action: the list may change under it (the engine's conversations and commands arrive, a
   * turn ends and Stop goes), and that must not change what Enter does. With its row gone nothing is highlighted, and
   * Enter does nothing.
   *
   * Undefined from each letter typed until the first row is sure to stay the first: conversations go above the actions,
   * so until the engine has answered for these words nothing is highlighted, and an Enter pressed that soon does
   * nothing either. An action typed by its whole name is first whatever is found.
   */
  const [marked, setMarked] = useState<string>();
  const isFirstSure = titles.isSettled || namesAction(actions, query);
  const first = isFirstSure ? rows[0]?.id : undefined;
  const highlighted = marked ?? first;
  const selected = highlighted === undefined ? -1 : rows.findIndex((row) => row.id === highlighted);
  // Drawn as the first row, it is highlighted from then on for what it is, and not for being first.
  useLayoutEffect(() => {
    if (marked === undefined && first !== undefined) setMarked(first);
  }, [marked, first]);
  const [asking, setAsking] = useState<{ action: PaletteAction; question: string }>();
  const [words, setWords] = useState('');
  const listed = !asking && rows.length > 0;

  const back = useRef(onEscape);
  back.current = asking ? () => setAsking(undefined) : onEscape;
  // Allow Once is held back here, on every card and in the app's menu, and its key and Escape are taken on their way
  // down, wherever the focus is: neither may answer an approval under the search.
  useLayoutEffect(() => {
    const release = holdAllow();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (isAllowKey(e)) return keepKey(e);
      if (e.key !== 'Escape' || isImeKeyEvent(e)) return;
      keepKey(e);
      if (!e.repeat) back.current();
    };
    addEventListener('keydown', onKey, true);
    return () => {
      removeEventListener('keydown', onKey, true);
      release();
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the row moves with the highlight and with the list.
  useEffect(() => showSelected(list.current), [selected, query, asking, rows.length]);

  const type = (text: string) => {
    setQuery(text);
    setMarked(undefined);
  };
  const choose = (action: PaletteAction) => {
    const question = 'line' in action.does ? action.does.asks : undefined;
    if (!question) return onPick(action);
    // The list goes from under the pointer: the second press of a double click would close the search.
    noteTaken('pointer');
    setWords('');
    setAsking({ action, question });
  };
  const enter = () => {
    if (asking) {
      if (words.trim()) onPick(asking.action, words.trim());
    } else if (rows[selected]) choose(rows[selected]);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    // An input method's own Enter and arrows choose what is being composed.
    if (isImeKeyEvent(e.nativeEvent)) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!e.repeat) enter();
      return;
    }
    if (!listed || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return;
    const next = nextAnswer(e.key, { at: selected, count: rows.length, typing: true });
    if (next === undefined) return;
    e.preventDefault();
    setMarked(rows[next].id);
  };
  const combobox = {
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': listed,
    'aria-controls': listed ? id : undefined,
    'aria-activedescendant': listed && selected >= 0 ? optionId(id, selected) : undefined,
  } as const;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a press beside the box leaves the focus in it, and does nothing else.
    <div className="action-box" onMouseDown={(e) => e.target !== input.current && holdFocus(e)}>
      <TextInput
        ref={input}
        hasAutoFocus
        label={asking?.question ?? LABEL}
        isLabelHidden={!asking}
        placeholder={asking ? undefined : LABEL}
        startIcon={asking ? undefined : Search}
        value={asking ? words : query}
        onChange={asking ? setWords : type}
        onKeyDown={onKeyDown}
        hasSpellCheck={false}
        {...(asking ? {} : combobox)}
      />
      {/* Always in the page, so a screen reader hears it change. */}
      <p className="action-note" role="status">
        {asking ? askingNote(asking.action) : rows.length === 0 && titles.isSettled && noneNote(query, titles)}
      </p>
      {listed && (
        <div ref={list} className="action-list">
          {menuList({
            id,
            label: conversations.length ? 'Conversations and actions' : 'Actions',
            sections,
            selected,
            words: (row) => ({ id: row.id, name: row.name, hint: row.about, key: row.key }),
            onHover: (i) => setMarked(rows[i].id),
            onPick: choose,
          })}
        </div>
      )}
    </div>
  );
}

/** What stands under the box while an action asks for its words. */
const askingNote = (action: PaletteAction): string => `${action.name}: press Enter to run it, or Esc to go back.`;

/** What stands there when nothing matches. It says nothing of the conversations when they were not looked through. */
const noneNote = (query: string, { isAnswered }: TitlesFound): string =>
  looksForTitles(query) && isAnswered ? 'No action or conversation matches' : 'No action matches';
