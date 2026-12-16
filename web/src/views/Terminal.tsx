import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';

import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { TERMINAL_PORT_MESSAGE, type TerminalBridge } from '../desktop';
import { setDraft } from '../draft';
import { Attachment, Refresh, Terminal as TerminalIcon, Xmark } from '../icons';
import { attachBlock, homeOf, tildePath } from '../terminal/attach';
import type { Emulator } from '../terminal/emulator';
import {
  coalescedResize,
  exitLine,
  PORT_NEVER_CAME,
  portRendezvous,
  readPortMessage,
  TERMINAL_MODULE,
  terminalKeyAction,
} from '../terminal/pane';
import { TERMINAL_FONT, TERMINAL_FONT_SIZE, terminalColors } from '../terminal/theme';
import { useTheme } from '../theme';

/** Where the pane is: drawing, running a shell, showing a shell that ended, or saying why it couldn't start. */
type Phase =
  | { kind: 'starting' }
  | { kind: 'running' }
  | { kind: 'exited'; code: number }
  | { kind: 'failed'; error: string };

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
 * The conversation's terminal (the Quail app only): a login shell in the conversation's folder, run by the main
 * process and drawn here by the emulator. Keys go to the shell over the terminal's own port, output comes back on it.
 * ⌘C copies a selection, ⌘V pastes, ⌘K clears, and Attach to message (⌘⇧A) puts the selection or the screen in the
 * composer for the owner to send. The shell ends when the pane closes.
 */
export function TerminalPane({
  terminal,
  cwd,
  sessionId,
  onClose,
}: {
  terminal: TerminalBridge;
  /** The conversation's folder: the shell starts there. */
  cwd: string;
  sessionId: string;
  onClose: () => void;
}): ReactNode {
  const host = useRef<HTMLDivElement>(null);
  const emulator = useRef<Emulator | undefined>(undefined);
  const [phase, setPhase] = useState<Phase>({ kind: 'starting' });
  // Each Restart is a new run: a new emulator and a new shell.
  const [run, setRun] = useState(0);
  const theme = useTheme();
  const themeNow = useRef(theme);
  themeNow.current = theme;

  const attach = useCallback(() => {
    const emu = emulator.current;
    if (!emu) return;
    const selection = emu.hasSelection() ? emu.getSelection() : undefined;
    const block = attachBlock({ selection, ...emu.text() }, { cwd, home: homeOf(cwd) });
    if (block) setDraft(block, sessionId, { append: true });
  }, [cwd, sessionId]);
  const attachNow = useRef(attach);
  attachNow.current = attach;

  // biome-ignore lint/correctness/useExhaustiveDependencies: `run` is the Restart button's way to start a new shell.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let gone = false;
    const undo: (() => void)[] = [];
    const rendezvous = portRendezvous({ source: window, origin: location.origin, type: TERMINAL_PORT_MESSAGE });
    const onMessage = (ev: MessageEvent) => rendezvous.onMessage(ev);
    window.addEventListener('message', onMessage);
    undo.push(() => {
      window.removeEventListener('message', onMessage);
      rendezvous.dispose();
    });

    const start = async () => {
      const { createEmulator } = await loadEmulator();
      const fontFamily = codeFont(el);
      await document.fonts?.load(`${TERMINAL_FONT_SIZE}px ${fontFamily}`).catch(() => {});
      if (gone) return;
      const emu = await createEmulator(el, {
        colors: terminalColors(themeNow.current),
        fontFamily,
        fontSize: TERMINAL_FONT_SIZE,
      });
      if (gone) return emu.dispose();
      emulator.current = emu;
      undo.push(() => {
        emulator.current = undefined;
        emu.dispose();
      });
      const size = emu.fit();
      const opened = await terminal.open({ cwd, ...size });
      if (gone) {
        if (opened.ok) terminal.close(opened.id);
        return;
      }
      if (!opened.ok) return setPhase({ kind: 'failed', error: opened.error });
      undo.push(() => terminal.close(opened.id));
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
        if ('output' in message) return emu.write(message.output);
        setPhase({ kind: 'exited', code: message.exit });
      };
      port.start();
      undo.push(emu.onData((data) => port.postMessage(data)));
      emu.onKey((e) => {
        const action = terminalKeyAction(e, emu.hasSelection());
        if (action === 'copy') void navigator.clipboard?.writeText(emu.getSelection());
        else if (action === 'clear') emu.clear();
        else if (action === 'attach') attachNow.current();
        return action !== undefined;
      });
      // The emulator refits every frame the box changes size (dragging the side column's handle); the shell hears
      // of it at most every RESIZE_WAIT_MS, and always of the last size.
      const resize = coalescedResize(size, (next) => terminal.resize(opened.id, next.cols, next.rows));
      const observer = new ResizeObserver(() => resize.push(emu.fit()));
      observer.observe(el);
      undo.push(() => {
        observer.disconnect();
        resize.dispose();
      });
      setPhase({ kind: 'running' });
      emu.focus();
    };
    setPhase({ kind: 'starting' });
    start().catch((e: unknown) => {
      if (!gone)
        setPhase({
          kind: 'failed',
          error: `The terminal could not start: ${e instanceof Error ? e.message : String(e)}`,
        });
    });
    return () => {
      gone = true;
      for (const fn of undo.reverse()) fn();
    };
  }, [terminal, cwd, run]);

  useEffect(() => emulator.current?.setColors(terminalColors(theme)), [theme]);

  const live = phase.kind === 'running' || phase.kind === 'exited';
  return (
    <section className="terminal-pane" aria-label="Terminal">
      <div className="terminal-bar">
        <span className="terminal-where">
          <Icon icon={TerminalIcon} />
          <bdi>{tildePath(cwd, homeOf(cwd))}</bdi>
        </span>
        <span className="terminal-actions">
          <IconButton
            size="sm"
            variant="ghost"
            label="Attach to message (⌘⇧A)"
            tooltip="Attach to message (⌘⇧A while the terminal has focus)"
            isDisabled={!live}
            icon={<Icon icon={Attachment} />}
            onClick={attach}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Close the terminal"
            tooltip="Close (⌃`)"
            icon={<Icon icon={Xmark} />}
            onClick={onClose}
          />
        </span>
      </div>
      {phase.kind === 'failed' && (
        <p className="terminal-error" role="alert">
          {phase.error}
        </p>
      )}
      {phase.kind === 'exited' && (
        <div className="terminal-exited" role="status">
          <span>{exitLine(phase.code)}</span>
          <Button
            size="sm"
            variant="secondary"
            label="Restart"
            icon={<Icon icon={Refresh} />}
            onClick={() => setRun((n) => n + 1)}
          />
        </div>
      )}
      <div className="terminal-screen" ref={host} />
    </section>
  );
}
