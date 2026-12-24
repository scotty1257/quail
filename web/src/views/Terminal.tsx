import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';

import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { TERMINAL_PORT_MESSAGE, type TerminalBridge } from '../desktop';
import { setDraft } from '../draft';
import { type Next, useFocusAfter } from '../focus';
import { Attachment, Refresh, Terminal as TerminalIcon, Xmark } from '../icons';
import { quoted } from '../sessions';
import { ATTACH_SCROLLBACK_LINES, attachBlock, homeOf, tildePath } from '../terminal/attach';
import type { Emulator } from '../terminal/emulator';
import { HOME_TERMINAL } from '../terminal/home';
import {
  closeTerminal,
  endTerminal,
  type LiveTerminal,
  liveTerminals,
  type Phase,
  shellsElsewhere,
} from '../terminal/live';
import {
  coalescedResize,
  exitLine,
  PORT_NEVER_CAME,
  pacedFit,
  portRendezvous,
  readPortMessage,
  TERMINAL_LOST,
  TERMINAL_MODULE,
  terminalKeyAction,
  windowFull,
} from '../terminal/pane';
import { TERMINAL_FONT, TERMINAL_FONT_SIZE, type TerminalColors, terminalColors } from '../terminal/theme';
import { useTheme } from '../theme';

/**
 * The emulator's module, fetched on first use from its own file (TERMINAL_MODULE): a path rather than a specifier,
 * so esbuild leaves the import alone and app.js doesn't carry ghostty-web.
 */
function loadEmulator(): Promise<typeof import('../terminal/emulator')> {
  const path: string = TERMINAL_MODULE;
  return import(/* @vite-ignore */ path);
}

/** The app's monospace stack, read from the stylesheet so the terminal matches the code blocks. */
function codeFont(el: Element): string {
  return getComputedStyle(el).getPropertyValue('--font-family-code').trim() || TERMINAL_FONT;
}

/**
 * Starts a shell in `cwd` and the emulator that draws it, in an element of its own that the pane showing it puts in
 * its box (liveTerminals keeps it, so it can move from home's pane to a conversation's). `before` holds the shell
 * back until the app will let it open there; `others` names where the window's other shells are. The element must be in
 * the page before the first await is over, which the pane sees to by placing it straight away.
 */
function startTerminal(
  terminal: TerminalBridge,
  cwd: string,
  colors: () => TerminalColors,
  others: () => string[],
  before?: (cwd: string) => Promise<void>,
): LiveTerminal {
  const element = document.createElement('div');
  element.className = 'terminal-screen';
  let gone = false;
  let emulator: Emulator | undefined;
  let id: string | undefined;
  const undo: (() => void)[] = [];
  const watchers = new Set<(phase: Phase) => void>();
  const live: LiveTerminal = {
    cwd,
    element,
    phase: { kind: 'starting' },
    onAttach: () => {},
    emulator: () => emulator,
    mayEnd: async () => id === undefined || terminal.mayClose(id),
    commands: async () => (id === undefined ? [] : terminal.commands(id)),
    watch(fn) {
      watchers.add(fn);
      fn(live.phase);
      return () => void watchers.delete(fn);
    },
    end() {
      if (gone) return;
      gone = true;
      // The pane goes a moment later (closeTerminal). Until then the keyboard stays in it, so that the pane hands it on
      // (useFocusAfter) instead of finding it already dropped.
      if (element.contains(document.activeElement)) element.closest<HTMLElement>('.terminal-pane')?.focus();
      for (const fn of undo.reverse()) fn();
      element.remove();
    },
  };
  const setPhase = (phase: Phase) => {
    if (gone) return;
    live.phase = phase;
    for (const fn of [...watchers]) fn(phase);
  };

  const rendezvous = portRendezvous({ source: window, origin: location.origin, type: TERMINAL_PORT_MESSAGE });
  const onMessage = (ev: MessageEvent) => rendezvous.onMessage(ev);
  window.addEventListener('message', onMessage);
  undo.push(() => {
    window.removeEventListener('message', onMessage);
    rendezvous.dispose();
  });

  const start = async () => {
    const { createEmulator } = await loadEmulator();
    const fontFamily = codeFont(element);
    await document.fonts?.load(`${TERMINAL_FONT_SIZE}px ${fontFamily}`).catch(() => {});
    if (gone) return;
    const onFail = (e: unknown) => {
      console.error('The terminal emulator failed.', e);
      emulator = undefined;
      setPhase({ kind: 'lost' });
    };
    const emu = await createEmulator(element, { colors: colors(), fontFamily, fontSize: TERMINAL_FONT_SIZE, onFail });
    if (gone) return emu.dispose();
    emulator = emu;
    undo.push(() => {
      emulator = undefined;
      emu.dispose();
    });
    await before?.(cwd);
    if (gone) return;
    const size = emu.fit();
    const opened = await terminal.open({ cwd, ...size });
    if (gone) {
      if (opened.ok) terminal.close(opened.id);
      return;
    }
    if (!opened.ok)
      return setPhase({ kind: 'failed', error: opened.full ? windowFull(opened.error, others()) : opened.error });
    undo.push(() => terminal.close(opened.id));
    id = opened.id;
    const port = await rendezvous.portFor(opened.id);
    if (gone) return port?.close();
    if (!port) {
      // The shell runs with nothing to draw it: end it rather than leave it waiting.
      terminal.close(opened.id);
      return setPhase({ kind: 'failed', error: PORT_NEVER_CAME });
    }
    undo.push(() => port.close());
    port.onmessage = (m) => {
      const message = readPortMessage(m.data);
      if (!message) return;
      if ('output' in message) {
        // Said first, so output the emulator fails on doesn't hold the shell for good; the next waits for this one.
        port.postMessage({ taken: message.output.length });
        return emu.write(message.output);
      }
      setPhase({ kind: 'exited', code: message.exit });
    };
    port.start();
    undo.push(emu.onData((data) => port.postMessage(data)));
    emu.onKey((e) => {
      const action = terminalKeyAction(e, emu.hasSelection());
      if (action === 'copy') void navigator.clipboard?.writeText(emu.getSelection());
      else if (action === 'clear') emu.clear();
      else if (action === 'attach') live.onAttach();
      if (action === undefined) return 'shell';
      return action === 'app' ? 'app' : 'pane';
    });
    // The emulator refits every frame the box changes size (dragging the side column's handle, or moving to another
    // page's column), or less often when it is slow to; the shell hears of it at most every RESIZE_WAIT_MS, and always
    // of the last size.
    const resize = coalescedResize(size, (next) => terminal.resize(opened.id, next.cols, next.rows));
    const refit = pacedFit(() => resize.push(emu.fit()));
    const observer = new ResizeObserver(() => refit.changed());
    observer.observe(element);
    undo.push(() => {
      observer.disconnect();
      refit.dispose();
      resize.dispose();
    });
    // The emulator may have failed since it was made.
    if (!emulator) return;
    setPhase({ kind: 'running' });
    emu.focus();
  };
  start().catch((e: unknown) =>
    setPhase({ kind: 'failed', error: `The terminal could not start: ${e instanceof Error ? e.message : String(e)}` }),
  );
  return live;
}

/**
 * A terminal pane (the Quail app only): a login shell run by the main process and drawn here by the emulator. Keys go
 * to the shell over the terminal's own port, output comes back on it. ⌘C copies a selection, ⌘V pastes, ⌘K clears,
 * and Attach to message (⌘⇧A) puts the selection or the screen in the composer for the owner to send. The shell is
 * `owner`'s in liveTerminals: it goes on while another page shows, and ends when the pane is closed (closeTerminal).
 * The folder is read when the shell starts: a later `cwd` leaves the running shell alone, and Restart starts the next
 * one there.
 */
export function TerminalPane({
  terminal,
  cwd,
  owner,
  draftFor,
  before,
  focusAfter,
  titleOf,
}: {
  terminal: TerminalBridge;
  /** The folder the shell starts in. */
  cwd: string;
  /** Whose terminal this is: a conversation's session id, or HOME_TERMINAL. */
  owner: string;
  /** The conversation whose composer Attach to message fills; none on home, whose composer takes it. */
  draftFor?: string;
  /** Holds the shell back until the app will open it in its folder (home's, whenReported). */
  before?: (cwd: string) => Promise<void>;
  /** What takes the keyboard when the pane goes holding it. */
  focusAfter: Next;
  /** A conversation's title as the window knows it, to say where the other terminals are when there are too many. */
  titleOf: (sessionId: string) => string | null | undefined;
}): ReactNode {
  const pane = useRef<HTMLElement>(null);
  useFocusAfter(pane, focusAfter);
  const host = useRef<HTMLDivElement>(null);
  const [live, setLive] = useState<LiveTerminal>();
  const [phase, setPhase] = useState<Phase>({ kind: 'starting' });
  // Each Restart is a new run: a new emulator and a new shell.
  const [run, setRun] = useState(0);
  const theme = useTheme();
  const themeNow = useRef(theme);
  themeNow.current = theme;
  const cwdNow = useRef(cwd);
  cwdNow.current = cwd;
  const beforeNow = useRef(before);
  beforeNow.current = before;
  const titleNow = useRef(titleOf);
  titleNow.current = titleOf;
  const where = live?.cwd ?? cwd;

  const attach = useCallback(() => {
    const emu = live?.emulator();
    if (!emu) return;
    const selection = emu.hasSelection() ? emu.getSelection() : undefined;
    const block = attachBlock({ selection, ...emu.text(ATTACH_SCROLLBACK_LINES) }, { cwd: where, home: homeOf(where) });
    if (block) setDraft(block, draftFor, { append: true });
  }, [live, where, draftFor]);
  const attachNow = useRef(attach);
  attachNow.current = attach;

  // biome-ignore lint/correctness/useExhaustiveDependencies: `run` is the Restart button's way to start a new shell.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const colors = () => terminalColors(themeNow.current);
    const nameOf = (other: string) =>
      other === HOME_TERMINAL ? 'Home' : quoted({ title: titleNow.current(other) ?? null });
    const others = () => shellsElsewhere(owner).map(nameOf);
    const t = liveTerminals.acquire(owner, () =>
      startTerminal(terminal, cwdNow.current, colors, others, beforeNow.current),
    );
    el.appendChild(t.element);
    t.emulator()?.setColors(colors());
    t.onAttach = () => attachNow.current();
    setLive(t);
    const stop = t.watch(setPhase);
    return () => {
      stop();
      t.onAttach = () => {};
      if (t.element.parentNode === el) el.removeChild(t.element);
    };
  }, [terminal, owner, run]);

  useEffect(() => live?.emulator()?.setColors(terminalColors(theme)), [theme, live]);

  const shellShown = phase.kind === 'running' || phase.kind === 'exited';
  const restart = (
    <Button
      size="sm"
      variant="secondary"
      label="Restart"
      icon={<Icon icon={Refresh} />}
      onClick={async () => {
        if (await endTerminal(owner)) setRun((n) => n + 1);
      }}
    />
  );
  return (
    <section className="terminal-pane" aria-label="Terminal" tabIndex={-1} ref={pane}>
      <div className="terminal-bar">
        <span className="terminal-where">
          <Icon icon={TerminalIcon} />
          <bdi>{tildePath(where, homeOf(where))}</bdi>
        </span>
        <span className="terminal-actions">
          <IconButton
            size="sm"
            variant="ghost"
            label="Attach to message (⌘⇧A)"
            tooltip="Attach to message (⌘⇧A while the terminal has focus)"
            isDisabled={!shellShown}
            icon={<Icon icon={Attachment} />}
            onClick={attach}
          />
          <CloseButton owner={owner} />
        </span>
      </div>
      {phase.kind === 'failed' && (
        <p className="terminal-error" role="alert">
          {phase.error}
        </p>
      )}
      {phase.kind === 'lost' && (
        <div className="terminal-exited">
          <span role="alert">{TERMINAL_LOST}</span>
          {restart}
        </div>
      )}
      {phase.kind === 'exited' && (
        <div className="terminal-exited" role="status">
          <span>{exitLine(phase.code)}</span>
          {restart}
        </div>
      )}
      <div className="terminal-host" ref={host} />
    </section>
  );
}

function CloseButton({ owner }: { owner: string }): ReactNode {
  return (
    <IconButton
      size="sm"
      variant="ghost"
      label="Close the terminal"
      tooltip="Close (⌃`)"
      icon={<Icon icon={Xmark} />}
      onClick={() => void closeTerminal(owner)}
    />
  );
}

/**
 * The terminal pane before it knows its folder (home, while the server's folders load): the bar with Close, and the
 * sentence that says why there is no shell yet, rather than a shell in a guessed folder.
 */
export function TerminalWaiting({
  text,
  owner,
  focusAfter,
}: {
  text: string;
  owner: string;
  /** What takes the keyboard when the pane goes holding it. */
  focusAfter: Next;
}): ReactNode {
  const pane = useRef<HTMLElement>(null);
  useFocusAfter(pane, focusAfter);
  return (
    <section className="terminal-pane" aria-label="Terminal" ref={pane}>
      <div className="terminal-bar">
        <span className="terminal-where">
          <Icon icon={TerminalIcon} />
        </span>
        <span className="terminal-actions">
          <CloseButton owner={owner} />
        </span>
      </div>
      <p className="terminal-waiting" role="status">
        {text}
      </p>
    </section>
  );
}
