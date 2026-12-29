import chalk from 'chalk';
import { render } from 'ink';
import pkg from '../../package.json';
import type { Draft } from '../agent/ready';
import type { Session } from '../agent/session';
import { type Config, keepAlive, type Mode, requestCtx } from '../config';
import type { Worktree } from '../git/worktree';
import { FollowupQueue, unsentNote } from '../interaction/followups';
import { loadedModels, warmup } from '../llm/client';
import { backfillEmbeddings } from '../memory';
import { loadSettings, type TrustNeeds, trustedSummary, trustProject } from '../settings';
import { shutdown } from '../shutdown';
import type { FrontEnd } from '../startup';
import { App } from '../ui/app';
import { loadFlowchartsFor } from '../ui/flowchart';
import { inkOptions } from '../ui/inkoptions';
import { setKeyPace } from '../ui/keyinput';
import { readKeyPace } from '../ui/keypace';
import { startKeyReports } from '../ui/keyreports';
import { captureMouse, setMouseReporting } from '../ui/mouse';
import { applyLightPalette, theme } from '../ui/theme';
import { shouldOfferTrust } from '../ui/trustpicker';
import { displaySafe, withoutReversal } from '../util/text';
import { openInBrowser, TermViewer } from '../web/termviewer';
import { fail } from './fail';

/** What the Ink front end needs besides the session. */
export interface InteractiveOptions {
  config: Config;
  /** Sent as the first turn, through the same pipeline as a typed message (src/agent/ready.ts). */
  prompt?: Draft;
  /** A conversation (chat, code or work). False for ask mode and `quail today`: one answer, no banner, no resume hint. */
  interactive: boolean;
  /** --inline: draw below the prompt instead of on the alternate screen. */
  inline: boolean;
  /** The --worktree the session runs in, named in the resume hint. */
  worktree?: Worktree;
  /** Plain `quail` chose code mode because the folder is a git repo; the app says so at start-up. */
  codeFromRepo?: boolean;
  /** What the start-up trust picker turned on, when the user trusted the project there. */
  trustedNotice?: string;
  /** What -c says when it found no conversation to carry on with. */
  nothingToContinue?: string;
  /** Called when the app swaps to another session (/new, /resume), so the shutdown saves the right one. */
  onSession: (s: Session) => void;
}

/**
 * The interactive front end: start background housekeeping, set up the terminal (raw mode, palette, mouse), mount
 * the app, and when it exits save the session, print how to resume it and leave. It never returns.
 */
export async function runInteractive(session: Session, o: InteractiveOptions): Promise<never> {
  const { config, interactive, worktree } = o;
  let current = session;
  const followups = new FollowupQueue();
  // The terminal has no page, so a conversation's 3D viewer and mockups open in the browser, in one window (/view3d,
  // /mockup, or the model's first open or show).
  // Only a conversation: ask mode and `quail today` never open a browser, and neither do headless runs.
  // What it says on its own (a URL to open by hand) goes to the transcript as a notice, once the app is up.
  let viewerNotice: ((text: string, tone: 'info' | 'error') => void) | undefined;
  const viewerWindow = interactive
    ? new TermViewer({
        session: () => current,
        open: openInBrowser,
        notify: (text, tone) => viewerNotice?.(text, tone),
      })
    : undefined;
  viewerWindow?.follow(session);
  if (viewerWindow) shutdown.onShutdown(() => viewerWindow.close());
  void backfillEmbeddings(config).catch(() => {});
  // Tells a held key from a new press sooner than the wait that is safe for every keyboard (src/interaction/heldkey.ts).
  void readKeyPace().then(setKeyPace);
  // Memory syncs with quail web at start when memory.remote is set; only a failure says anything.
  const memorySync = config.memory.remote ? import('../memory/sync').then((m) => m.backgroundSync(config)) : undefined;
  void import('../tools/output').then((m) => m.sweepScratch()).catch(() => {});
  void import('../telemetry/housekeeping')
    .then((m) => m.housekeeping({ telemetryDays: config.telemetryDays, checkpointDays: config.checkpointDays }))
    .catch(() => {});
  let warm: Promise<void> | undefined;
  if (config.warmup && interactive) {
    const { warmLocalModel } = await import('../models/local');
    warm =
      warmLocalModel(config, session.model) ??
      loadedModels(config.host).then((loaded) =>
        loaded.includes(session.model)
          ? undefined
          : warmup(config.host, session.model, keepAlive(config, session.model), requestCtx(config, session.model)),
      );
  }
  // The terminal is asked for its background and its keyboard protocol below, before Ink turns on raw mode. It replies
  // (ESC[?0u) while the tty is still cooked, and the kernel echoes that as "^[[?0u". Going raw first suppresses the
  // echo; Ink restores the mode on unmount.
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  // A light terminal gets the light palette (asked of the terminal only when it isn't configured or in COLORFGBG).
  if (interactive && process.stdin.isTTY && process.stdout.isTTY && config.ui.background !== 'dark') {
    const { fromColorFgBg, queryBackground } = await import('../ui/background');
    const bg =
      config.ui.background === 'light'
        ? 'light'
        : (fromColorFgBg(process.env.COLORFGBG) ?? (await queryBackground(process.stdin, process.stdout)));
    if (bg === 'light') {
      applyLightPalette();
    }
  }
  const fullscreen = interactive && !o.inline && config.ui.fullscreen && !!process.stdout.isTTY;
  // Most terminals turn the mouse wheel into ↑/↓ on the alternate screen, which would scroll
  // through input history. Ask them not to (xterm "alternate scroll" mode), and instead report
  // the wheel as SGR mouse events (1000 + 1006) so it scrolls the transcript. Selecting text then
  // takes Option (iTerm2, Terminal.app) or Shift (most others) while dragging.
  if (fullscreen) {
    process.stdout.write('\x1b[?1007l');
    if (config.ui.mouse) {
      captureMouse(process.stdin);
      setMouseReporting(true);
    }
  }
  const keyReports =
    process.stdin.isTTY && process.stdout.isTTY && (await startKeyReports(process.stdin, process.stdout));
  // Ink owns these while it is mounted and undoes them when it unmounts; the shutdown only steps in if it didn't.
  shutdown.setTerminalMode('kitty', keyReports);
  shutdown.setTerminalMode('altScreen', fullscreen);
  shutdown.setTerminalMode('cursor', true);
  await loadFlowchartsFor(session.conversation.view.messages.map((m) => m.content));
  const ink = render(
    <App
      session={session}
      version={pkg.version}
      initialPrompt={o.prompt}
      oneShot={!interactive}
      codeFromRepo={o.codeFromRepo}
      showBanner={interactive}
      warm={warm}
      memorySync={memorySync}
      fullscreen={fullscreen}
      trustedNotice={o.trustedNotice}
      nothingToContinue={o.nothingToContinue}
      showViewer={viewerWindow && (() => viewerWindow.show())}
      viewerNotices={(show) => {
        viewerNotice = show;
        return () => {
          viewerNotice = undefined;
        };
      }}
      followups={followups}
      onSession={(s) => {
        current = s;
        viewerWindow?.follow(s);
        o.onSession(s);
      }}
    />,
    inkOptions(fullscreen, keyReports),
  );
  let toldUnsent = false;
  /** Says what was not sent: before the way to resume when quail is left, or as a signal ends it. */
  const tellUnsent = () => {
    const unsent = toldUnsent ? undefined : unsentNote(followups.waiting(current.unsent));
    toldUnsent = true;
    if (unsent) process.stdout.write(`\n${unsent}\n`);
  };
  shutdown.onShutdown(tellUnsent);
  shutdown.onUiShutdown(() => {
    ink.unmount();
    shutdown.setTerminalMode('kitty', false);
    shutdown.setTerminalMode('altScreen', false);
  });
  try {
    await ink.waitUntilExit();
  } catch (e) {
    // A crash in render: put the terminal back before saying what happened.
    shutdown.run();
    fail((e as Error)?.stack ?? String(e));
  }
  current.save();
  const saveNotice = current.saveNotice();
  if (saveNotice) process.stdout.write(`\n${displaySafe(saveNotice)}\n`);
  tellUnsent();
  if (interactive && current.savedId && current.conversation.view.messages.length)
    process.stdout.write(resumeHint({ mode: current.mode, id: current.savedId }, worktree?.cwd));
  shutdown.run();
  process.stdout.write('\n');
  // Don't wait on whatever is still open (a model stream /exit cut off, a slow MCP server): everything is saved.
  process.exit();
}

/** The line quail leaves behind when it closes: the command that opens the conversation again, and from which worktree. */
export function resumeHint(session: Pick<Session, 'mode' | 'id'>, worktreeFolder?: string): string {
  const mode = session.mode === 'chat' ? '' : ` ${session.mode}`;
  const from = worktreeFolder ? ` (from ${withoutReversal(displaySafe(worktreeFolder))})` : '';
  return chalk.hex(theme.faint)(`\n  resume with: quail${mode} -r ${session.id.slice(0, 8)}${from}\n`);
}

/**
 * At a terminal, ask whether to trust a project that wants to run its own setup, before the session reads it.
 * Returns what trusting turned on, for the app to say; undefined when nothing was trusted. Ctrl+C there quits.
 */
export async function offerTrust(
  config: Config,
  cwd: string,
  o: { frontEnd: FrontEnd['kind']; mode: Mode; today: boolean },
): Promise<string | undefined> {
  let needs: TrustNeeds | undefined;
  const offer = shouldOfferTrust({
    ...o,
    stdinTTY: !!process.stdin.isTTY,
    stdoutTTY: !!process.stdout.isTTY,
    trustNeeds: () => {
      needs = loadSettings(config, cwd).trustNeeds;
      return needs;
    },
  });
  if (!offer || !needs) return undefined;
  const { askTrust } = await import('../ui/trustdialog');
  const choice = await askTrust(needs);
  if (choice === 'quit') {
    shutdown.run();
    process.exit(130);
  }
  if (choice === 'not-now') return undefined;
  return trustedSummary(trustProject(cwd), cwd, { beforeSession: true });
}
