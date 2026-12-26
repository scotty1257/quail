import type { RefObject } from 'react';
import type { ApprovalRequest } from '../agent/session';
import { routeInput } from '../interaction/input';
import { stopSpeaking } from '../voice';
import type { Followup } from './followups';
import { appendHistory } from './history';
import { eachKey, useKeyInput, useKeyState } from './keyinput';
import type { PendingApproval, Phase } from './turn';
import { type ScrollMove, scrollMove } from './viewport';

export { type InputRoute, routeInput } from '../interaction/input';

/**
 * shift+tab in code mode cycles ask first → auto → plan → ask first. Returns the next auto and plan flags, or
 * `toggle-auto` where the step is a plain auto toggle (outside code mode, from ask first, and while an approval is
 * showing, where it can approve the pending request).
 */
export function nextMode(
  s: { mode: string; auto: boolean; planMode: boolean },
  approving: boolean,
): 'toggle-auto' | { auto: boolean; planMode: boolean } {
  if (s.mode !== 'code' || approving) return 'toggle-auto';
  if (s.planMode) return { auto: s.auto, planMode: false };
  if (s.auto) return { auto: false, planMode: true };
  return 'toggle-auto';
}

/**
 * Whether turning auto mode on (shift+tab) also allows the request that is waiting, as it would have been allowed had
 * auto mode been on when it was asked. Not a call that asks even in auto mode (it has a reason), not a plan, and
 * never a question: 'yes' chooses none of its options, so the model would be told nobody answered and go on without
 * the user's choice.
 */
export function autoAnswersWaiting(req: ApprovalRequest): boolean {
  return !req.question && !req.reason && req.tool.name !== 'exit_plan';
}

/**
 * Run a typed command (a slash command, `!` shell, a message) so that a bug in it can't take the session down: a
 * throw or a rejected promise becomes `report(message)`, an error notice, and the prompt stays usable. Approvals and
 * the busy gate are the command's own business; this only catches what escapes it.
 */
export function guarded(run: () => Promise<void> | void, report: (message: string) => void): void {
  const fail = (e: unknown) => report(e instanceof Error ? e.message : String(e));
  try {
    const p = run();
    if (p) p.catch(fail);
  } catch (e) {
    fail(e);
  }
}

/**
 * What esc does at the prompt level. The input box's own modes (dictation, ctrl+r history search, the list of commands
 * or files under it), an approval and a picker take esc first, so it only interrupts a running turn when none of them is
 * open. Before the turn, while a
 * message or command is still being readied (`readying`), it takes that back; idle, it stops reading aloud.
 */
export function escapeAction(o: {
  busy: boolean;
  approval: boolean;
  picker: boolean;
  dictating: boolean;
  searching: boolean;
  readying?: boolean;
  suggesting?: boolean;
}): 'abort' | 'take-back' | 'stop-speaking' | 'none' {
  if (o.dictating || o.searching) return 'none';
  if (o.busy) return o.approval || o.picker || o.suggesting ? 'none' : 'abort';
  if (o.readying) return o.picker || o.suggesting ? 'none' : 'take-back';
  return 'stop-speaking';
}

/**
 * The prompt's submit handler and the global keys. `submit` records the line in history and routes it; the keys are
 * shift+tab (modes), ctrl+o (fold), ctrl+z (suspend), ctrl+l (redraw), the fullscreen scroll keys, esc (escapeAction)
 * and ctrl+c (cancel, close, take back, or twice to quit). `exitArmed` is true for two seconds after the first ctrl+c.
 */
export function usePromptKeys(o: {
  oneShot?: boolean;
  fullscreen: boolean;
  /** Whether quail is working now, not as of the last frame: keys of one read come before the next. */
  isBusy: () => boolean;
  /** Whether what is sent now has to join the queue: quail is working, or follow-ups wait (see app.tsx). */
  mustQueue: () => boolean;
  phase: Phase;
  approval: PendingApproval | null;
  setApproval: (a: PendingApproval | null) => void;
  abortRef: RefObject<AbortController | null>;
  /** A dialog that takes the keys: the memory review on the way out, the connect box, a picker. */
  review: boolean;
  connect: boolean;
  closeConnect: () => void;
  picker: boolean;
  closePicker: () => void;
  /** Push-to-talk is recording or transcribing: esc cancels that, not the turn. */
  dictating?: boolean;
  /** ctrl+r history search is open in the input box: esc closes it, not the turn. */
  searching?: boolean;
  /** An edit has the prompt box and its keys (and its suggestion list is closed): esc and ctrl+c give it up. */
  editing?: boolean;
  cancelEdit?: () => void;
  history: RefObject<string[]>;
  enqueue: (f: Followup) => void;
  /** Whether a message or command waits, with nothing running, until it is ready to send (see Readying). */
  isReadying: () => boolean;
  /** Takes it back into the prompt box. */
  takeBack: () => void;
  /** The prompt's suggestion list is open: esc closes it first. */
  suggesting?: boolean;
  scroll: { at: number; toBottom: () => void; move: (m: ScrollMove) => void; page: () => number };
  cycleMode: () => void;
  toggleExpanded: () => void;
  suspend: () => Promise<void>;
  redraw: () => void;
  exit: () => void;
  requestExit: () => Promise<void>;
  runBang: (cmd: string) => Promise<void>;
  runSlash: (line: string) => Promise<void>;
  submitMessage: (text: string, typed?: string) => Promise<void>;
  /** Shows a command's failure as an error notice (see guarded). */
  failed: (message: string) => void;
}) {
  const [exitArmed, armed, setExitArmed] = useKeyState(false);

  /** Put a sent line in the up-arrow history (and the history file), unless it repeats the line before it. */
  const remember = (v: string) => {
    if (o.history.current.at(-1) === v) return;
    o.history.current.push(v);
    if (!o.oneShot) appendHistory(v);
  };

  const submit = (value: string, typed?: string) => {
    setExitArmed(false);
    o.scroll.toBottom();
    const route = routeInput(value);
    if (route.kind === 'empty') return;
    const v = value.trim();
    remember(v);
    if (route.kind === 'shell') {
      if (!o.mustQueue()) return guarded(() => o.runBang(route.cmd), o.failed);
      // A shell command typed while busy waits its turn and still runs in the shell.
      if (route.cmd) o.enqueue({ text: route.cmd, typed: typed?.trim() ?? v, shell: true });
      return;
    }
    // A command's arguments arrive as typed, trailing whitespace and all.
    if (route.kind === 'slash') guarded(() => o.runSlash(value.trimStart()), o.failed);
    else guarded(() => o.submitMessage(v, typed?.trim()), o.failed);
  };

  useKeyInput(
    eachKey((input, key) => {
      if (o.review) {
        if (key.ctrl && input === 'c') o.exit();
        return;
      }
      if (o.connect && (key.escape || (key.ctrl && input === 'c'))) return o.closeConnect();
      if (key.shift && key.tab) return o.cycleMode();
      if (key.ctrl && input === 'o') return o.toggleExpanded();
      if (key.ctrl && input === 'z' && process.platform !== 'win32') return void o.suspend();
      if (key.ctrl && input === 'l') return o.redraw();
      if (o.fullscreen && !o.picker && !o.approval) {
        const m = scrollMove(key, o.scroll.page());
        if (m) return o.scroll.move(m);
        if (key.return && o.scroll.at > 0) o.scroll.toBottom();
      }
      if (o.editing && !o.dictating && !o.searching && (key.escape || (key.ctrl && input === 'c')))
        return o.cancelEdit?.();
      if (key.escape) {
        const act = escapeAction({
          busy: o.isBusy(),
          approval: !!o.approval,
          picker: o.picker,
          dictating: !!o.dictating,
          searching: !!o.searching,
          readying: o.isReadying(),
          suggesting: o.suggesting,
        });
        if (act === 'take-back') return o.takeBack();
        if (act === 'stop-speaking') stopSpeaking();
        if (act === 'abort') return void o.abortRef.current?.abort();
        if (act === 'none' && (o.dictating || o.searching)) return;
      }
      if (key.ctrl && input === 'c') {
        if (o.phase === 'remembering') return o.exit();
        if (o.isBusy()) {
          o.approval?.resolve('no');
          o.setApproval(null);
          o.abortRef.current?.abort();
          return;
        }
        if (o.picker) return o.closePicker();
        if (o.isReadying()) return o.takeBack();
        if (armed()) {
          // The hint goes first, in a frame of its own: inline, the last frame drawn stays in the terminal.
          setExitArmed(false);
          setTimeout(() => void o.requestExit(), 0);
          return;
        }
        setExitArmed(true);
        setTimeout(() => setExitArmed(false), 2000);
      }
    }),
    { isActive: !o.oneShot || !!process.stdin.isTTY },
  );

  return { submit, remember, exitArmed };
}
