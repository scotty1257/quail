import { useInput } from 'ink';
import { type RefObject, useState } from 'react';
import { stopSpeaking } from '../voice';
import type { Followup } from './followups';
import { appendHistory } from './history';
import type { PendingApproval, Phase } from './turn';
import { type ScrollMove, scrollMove } from './viewport';

/** Where a submitted line goes: nowhere (blank), the shell (`!cmd`), a slash command, or the model. */
export type InputRoute = { kind: 'empty' } | { kind: 'shell'; cmd: string } | { kind: 'slash' } | { kind: 'message' };

/**
 * Route a submitted line. `!` runs a shell command; `/word` is a command unless it is `//…` or looks like a path
 * (`/usr/bin/x`, a second slash in the first word), which goes to the model as text.
 */
export function routeInput(value: string): InputRoute {
  const v = value.trim();
  if (!v) return { kind: 'empty' };
  if (v.startsWith('!')) return { kind: 'shell', cmd: v.slice(1).trim() };
  if (v.startsWith('/') && !v.startsWith('//') && !/^\/[^\s]*\//.test(v.split(/\s/)[0])) return { kind: 'slash' };
  return { kind: 'message' };
}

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
 * The prompt's submit handler and the global keys. `submit` records the line in history and routes it; the keys are
 * shift+tab (modes), ctrl+o (fold), ctrl+z (suspend), ctrl+l (redraw), the fullscreen scroll keys, esc (interrupt,
 * or stop reading aloud; while dictating it is the input box's) and ctrl+c (cancel, close, or twice to quit). `exitArmed` is true for two seconds after
 * the first ctrl+c.
 */
export function usePromptKeys(o: {
  oneShot?: boolean;
  fullscreen: boolean;
  busy: boolean;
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
  history: RefObject<string[]>;
  enqueue: (f: Followup) => void;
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
}) {
  const [exitArmed, setExitArmed] = useState(false);

  const submit = (value: string, typed?: string) => {
    setExitArmed(false);
    o.scroll.toBottom();
    const route = routeInput(value);
    if (route.kind === 'empty') return;
    const v = value.trim();
    if (o.history.current.at(-1) !== v) {
      o.history.current.push(v);
      if (!o.oneShot) appendHistory(v);
    }
    if (route.kind === 'shell') {
      if (!o.busy) return void o.runBang(route.cmd);
      // A shell command typed while busy waits its turn and still runs in the shell.
      if (route.cmd) o.enqueue({ text: route.cmd, typed: typed?.trim() ?? v, shell: true });
      return;
    }
    // A command's arguments arrive as typed, trailing whitespace and all.
    if (route.kind === 'slash') void o.runSlash(value.trimStart());
    else void o.submitMessage(v, typed?.trim());
  };

  useInput(
    (input, key) => {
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
      if (key.escape && o.dictating) return;
      if (key.escape && !o.busy) stopSpeaking();
      if (key.escape && o.busy && !o.approval && !o.picker) {
        o.abortRef.current?.abort();
        return;
      }
      if (key.ctrl && input === 'c') {
        if (o.phase === 'remembering') return o.exit();
        if (o.busy) {
          o.approval?.resolve('no');
          o.setApproval(null);
          o.abortRef.current?.abort();
          return;
        }
        if (o.picker) return o.closePicker();
        if (exitArmed) return void o.requestExit();
        setExitArmed(true);
        setTimeout(() => setExitArmed(false), 2000);
      }
    },
    { isActive: !o.oneShot || !!process.stdin.isTTY },
  );

  return { submit, exitArmed };
}
