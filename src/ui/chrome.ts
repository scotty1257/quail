import { basename } from 'node:path';
import { useApp, useStdin, useStdout } from 'ink';
import { useEffect, useState } from 'react';
import type { ApprovalRequest } from '../agent/session';
import type { Config } from '../config';
import { shutdown } from '../shutdown';
import { duration, tildify } from '../util/format';
import { inOneLine, withoutReversal } from '../util/text';
import { notify, speakable } from '../voice';
import { noteShellEnter, whileAway } from './keyinput';
import { withoutMouse } from './mouse';
import { toolVerb } from './theme';

/**
 * The terminal title for a quail tab: the project's folder (control characters stripped, so a path can't inject
 * escapes) and a marker while quail works or waits for an answer, so a backgrounded tab tells you when it's done.
 */
export function terminalTitle(cwd: string, state: { busy: boolean; waiting: boolean }): string {
  const project = withoutReversal(basename(cwd).replace(/[\x00-\x1f\x7f-\x9f]/g, ''));
  const [mark, tail] = state.waiting ? ['⏸ ', ' — waiting for you'] : state.busy ? ['◐ ', ' — working'] : ['', ''];
  return `${mark}quail · ${project}${tail}`;
}

/** What the alert says at the end of a long turn: its answer, or `refused`, why its message was not sent. */
export function endAlert(seconds: number, cwd: string, answer: string, refused?: string) {
  const subtitle = `${refused ? 'Stopped after' : 'Done in'} ${duration(seconds)} · ${tildify(cwd)}`;
  return { subtitle, body: speakable(refused ?? answer, 200) };
}

/** What a notification says quail waits to do: the call as the approval box writes it, on one line. */
export const waitingWords = (req: { tool: { name: string }; label: string }): string =>
  `${toolVerb[req.tool.name] ?? req.tool.name} ${inOneLine(req.label)}`.trim();

/**
 * Where an alert goes for `ui.notifyStyle`: the terminal bell, a macOS notification, or both. Notifications exist
 * only on macOS, so elsewhere `system` falls back to the bell rather than saying nothing.
 */
export function alertChannels(style: 'bell' | 'system' | 'both', platform: string): { bell: boolean; system: boolean } {
  const system = style !== 'bell' && platform === 'darwin';
  return { bell: style !== 'system' || !system, system };
}

/** Screen-clearing sequences: the visible screen (like a shell's ctrl+l), or the screen and the scrollback too. */
const CLEAR_SCREEN = '\x1b[2J\x1b[H';
const CLEAR_ALL = '\x1b[2J\x1b[3J\x1b[H';

/**
 * What an inline-mode resize clears before the transcript is reprinted. Wiping the scrollback too (3J) also wiped
 * whatever the terminal held before quail started, so by default only the screen is cleared
 * (`ui.preserveScrollback`); the cost is that the reprinted transcript can appear again above in the scrollback.
 */
export function resizeClear(preserveScrollback: boolean): string {
  return preserveScrollback ? CLEAR_SCREEN : CLEAR_ALL;
}

/**
 * Stops reading the keyboard, so that Ink starts afresh when it listens again. macOS doesn't tell a program that is
 * already waiting for input about what was typed before the terminal went back to sending every key at once: a key
 * pressed just after `fg` stayed unseen until the next one.
 */
async function stopReading(stdin: NodeJS.ReadStream): Promise<void> {
  stdin.pause();
  // Node acts on the pause a tick later. Were Ink listening again by then, that would stop its reading instead.
  await new Promise((done) => setImmediate(done));
}

/**
 * Everything quail does to the terminal around the transcript: the window title (saved on start and put back on
 * exit, registered with the shutdown handler so a crash restores it too), the bell or system notification after a
 * long turn or when it stops to ask, redrawing after a resize, ctrl+l and ctrl+o, and ctrl+z suspend.
 *
 * `staticKey` changes whenever inline mode must reprint the whole transcript (the key of Ink's <Static>). The mouse
 * modes and the alternate screen are switched on by cli.tsx before the app mounts.
 */
export function useTerminalChrome({
  cwd,
  ui,
  enabled,
  fullscreen,
  busy,
  approval,
  turnStart,
  onResize,
}: {
  cwd: string;
  ui: Config['ui'];
  /** Off for one-shot ask mode, which prints its answer and leaves. */
  enabled: boolean;
  fullscreen: boolean;
  busy: boolean;
  approval?: ApprovalRequest;
  turnStart: number;
  /** Fullscreen only: the terminal was resized, and the caller re-anchors the view. */
  onResize: () => void;
}) {
  const { suspendTerminal } = useApp();
  const { stdin } = useStdin();
  const { stdout: rawStdout, write: writeAbove } = useStdout();
  const stdout = rawStdout as NodeJS.WriteStream;
  const [staticKey, setStaticKey] = useState(0);

  /**
   * Wipe the visible screen through Ink, so it repaints its whole frame afterwards. A bare `console.clear()` behind
   * Ink's back left incremental rendering repainting only the rows that changed next, such as the banner's spinning
   * egg, over an otherwise blank screen.
   */
  const clearScreen = () => writeAbove(CLEAR_SCREEN);

  /** Inline mode: wipe the screen (and the scrollback, when what's printed there must change) and reprint. */
  const reprint = (scrollback: boolean) => {
    stdout.write(scrollback ? CLEAR_ALL : CLEAR_SCREEN);
    setStaticKey((k) => k + 1);
  };

  // When the terminal width changes, the terminal re-wraps the frame Ink last drew, so Ink's
  // line-count erase misses rows and leaves duplicate copies of the input box behind. Once the
  // resize settles, wipe the screen and remount <Static> so the whole transcript redraws cleanly.
  // Fullscreen needs the wipe too: Ink draws one frame at the new size from the old layout, whose rows are too wide
  // and wrap, so the rows it then leaves alone as unchanged are not where it thinks. Through Ink, in one write, and
  // once per resize: between frames it still rewrites only the rows that changed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: onResize and clearScreen change every render; re-subscribing would cancel the debounce timer
  useEffect(() => {
    if (!enabled || !stdout.isTTY) return;
    let lastCols = stdout.columns;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resized = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const rewrapped = stdout.columns !== lastCols;
        lastCols = stdout.columns;
        if (fullscreen) {
          if (rewrapped) onResize();
          return clearScreen();
        }
        if (!rewrapped) return;
        stdout.write(resizeClear(ui.preserveScrollback));
        setStaticKey((k) => k + 1);
      }, 80);
    };
    stdout.on('resize', resized);
    return () => {
      clearTimeout(timer);
      stdout.off('resize', resized);
    };
  }, [stdout, enabled, fullscreen]);

  const titled = enabled && !!stdout.isTTY && ui.notify;
  // Save the terminal's own title before setting ours, and put it back on exit (xterm title stack; ignored
  // where unsupported). This effect must come first: effects run in order.
  useEffect(() => {
    if (!titled) return;
    stdout.write('\x1b[22;0t');
    shutdown.setTerminalMode('title', true);
    return () => {
      stdout.write('\x1b[23;0t');
      shutdown.setTerminalMode('title', false);
    };
  }, [titled, stdout]);
  const waiting = !!approval;
  useEffect(() => {
    if (!titled) return;
    stdout.write(`\x1b]0;${terminalTitle(cwd, { busy, waiting })}\x07`);
  }, [busy, waiting, titled, stdout, cwd]);

  /** Ring the bell and/or post a system notification, as `ui.notifyStyle` says. */
  const alert = (title: string, subtitle: string, body: string) => {
    const to = alertChannels(ui.notifyStyle, process.platform);
    if (to.bell) stdout.write('\x07');
    if (to.system) notify(title, subtitle, body);
  };
  // A turn that has been running a while stops to ask: you have probably switched away, so say so. Once per request.
  // biome-ignore lint/correctness/useExhaustiveDependencies: alert once per approval request, not on every render
  useEffect(() => {
    if (!approval || !titled || !turnStart) return;
    if ((Date.now() - turnStart) / 1000 < ui.notifyAfter) return;
    alert('quail needs your OK', `${tildify(cwd)}`, waitingWords(approval));
  }, [approval]);

  /** After a long turn, ring the bell (terminals badge the tab or bounce the dock). */
  const finished = (wallSeconds: number, answer: string, refused?: string) => {
    if (!titled || wallSeconds < ui.notifyAfter) return;
    const { subtitle, body } = endAlert(wallSeconds, cwd, answer, refused);
    alert('quail', subtitle, body);
  };

  /** ctrl+l: fullscreen repaints its frame; inline wipes the screen (not the scrollback) and reprints the transcript. */
  const redraw = () => (fullscreen ? clearScreen() : reprint(false));

  /** ctrl+z: hand the terminal back to the shell and stop, like any terminal program; `fg` resumes. */
  const suspend = async () => {
    await whileAway(() =>
      suspendTerminal(() =>
        withoutMouse(async () => {
          stdout.write('\nquail is suspended — type fg to come back\n');
          await new Promise<void>((resume) => {
            process.once('SIGCONT', () => resume());
            process.kill(process.pid, 'SIGTSTP');
          });
          noteShellEnter();
          await stopReading(stdin as NodeJS.ReadStream);
        }),
      ),
    );
    // Inline mode reprints the transcript; fullscreen was redrawn by Ink.
    if (!fullscreen) reprint(false);
  };

  return { stdout, staticKey, reprint, redraw, clearScreen, finished, suspend };
}
