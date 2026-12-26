import { useEffect, useRef, useState } from 'react';
import {
  discardRecording,
  type Recording,
  resolveVoice,
  startRecording,
  transcribe,
  type VoiceConfig,
  type VoicePlan,
} from '../voice/dictate';
import type { Edit } from './textedit';

/**
 * Push-to-talk in the prompt. A terminal never reports a key being released, so it is a toggle: ctrl+t starts
 * recording, ctrl+t or enter stops and transcribes, esc cancels. The transcript is typed in at the cursor, not sent,
 * so it can be corrected first. ctrl+t was free: ctrl+a/b/e/f/g/j/k/r/s/u/v/w edit the prompt, ctrl+c/l/o/p/z are
 * global, and ctrl+space arrives as NUL, which not every terminal sends.
 */

/** Where push-to-talk is. */
export type DictationState = { kind: 'idle' } | { kind: 'recording'; since: number } | { kind: 'transcribing' };

/**
 * What happened: the dictation key, enter, esc, ctrl+z (quail suspends, so the microphone must not keep recording in
 * the background), the recorder stopping itself, or transcription ending.
 */
export type DictationEvent = 'key' | 'enter' | 'escape' | 'suspend' | 'limit' | 'finished' | 'failed';

/** What to do about it. `handled` is false for a key dictation leaves to the prompt. */
export interface DictationStep {
  state: DictationState;
  action: 'start' | 'stop' | 'cancel' | 'none';
  handled: boolean;
}

const IDLE: DictationState = { kind: 'idle' };

/** The push-to-talk state machine. */
export function dictationStep(s: DictationState, ev: DictationEvent, now: number): DictationStep {
  const to = (state: DictationState, action: DictationStep['action'] = 'none') => ({ state, action, handled: true });
  if (ev === 'finished' || ev === 'failed') return to(IDLE);
  if (s.kind === 'idle')
    return ev === 'key' ? to({ kind: 'recording', since: now }, 'start') : { state: s, action: 'none', handled: false };
  if (ev === 'escape') return to(IDLE, 'cancel');
  // ctrl+z still suspends quail: dictation only cancels on the way.
  if (ev === 'suspend') return { state: IDLE, action: 'cancel', handled: false };
  if (s.kind === 'recording') return to({ kind: 'transcribing' }, 'stop');
  // Transcribing: the key and enter wait for the text rather than sending what is typed so far.
  return to(s);
}

const clock = (secs: number) => `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;

/** The line under the prompt while dictating (empty when idle). */
export function dictationLine(s: DictationState, now: number, maxSeconds: number): string {
  if (s.kind === 'recording') {
    const secs = Math.max(0, Math.floor((now - s.since) / 1000));
    return `● Recording ${clock(secs)} / ${clock(maxSeconds)} · ctrl+t or enter to stop · esc to cancel`;
  }
  if (s.kind === 'transcribing') return 'Transcribing… · esc to cancel';
  return '';
}

/** The push-to-talk key: ctrl+t. */
export const isDictationKey = (input: string, key: { ctrl?: boolean; meta?: boolean }) =>
  !!key.ctrl && !key.meta && input === 't';

/** Type the transcript in at the cursor, with a space on either side where words would otherwise run together. */
export function insertDictation(value: string, cursor: number, text: string): Edit {
  const before = value.slice(0, cursor);
  const after = value.slice(cursor);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const trail = after && !/^\s/.test(after) ? ' ' : '';
  const piece = lead + text + trail;
  return { value: before + piece + after, cursor: cursor + lead.length + text.length };
}

/**
 * Push-to-talk for one input box. `insert` types the transcript in at the cursor. `handleKey` returns true when the
 * key was dictation's (the prompt then ignores it). Recording stops when the box is inactive or unmounted.
 */
export function useDictation(o: { voice?: VoiceConfig; active: boolean; insert: (text: string) => void }) {
  const [state, setStateRaw] = useState<DictationState>(IDLE);
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(Date.now());
  const stateRef = useRef<DictationState>(IDLE);
  const rec = useRef<Recording | undefined>(undefined);
  const plan = useRef<VoicePlan | undefined>(undefined);
  const abort = useRef<AbortController | undefined>(undefined);
  // Bumped on every start and cancel, so a result that arrives after a cancel is dropped.
  const run = useRef(0);

  const setState = (s: DictationState) => {
    stateRef.current = s;
    setStateRaw(s);
  };

  useEffect(() => {
    if (state.kind !== 'recording') return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [state.kind]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(''), 12_000);
    return () => clearTimeout(t);
  }, [notice]);

  const cancel = () => {
    run.current++;
    rec.current?.cancel();
    rec.current = undefined;
    abort.current?.abort();
    abort.current = undefined;
  };

  async function stopAndTranscribe(id: number) {
    // rec.current stays set until the recorder has finished the file, so esc meanwhile still cancels (and removes) it.
    const r = rec.current;
    const p = plan.current;
    if (!r || !p) return;
    try {
      const wav = await r.stop();
      if (rec.current === r) rec.current = undefined;
      if (id !== run.current) return discardRecording(wav);
      abort.current = new AbortController();
      const text = await transcribe(p, wav, abort.current.signal);
      if (id !== run.current) return;
      if (text) o.insert(text);
      else setNotice('Heard nothing: speak a little closer to the microphone and try again.');
    } catch (e) {
      if (rec.current === r) rec.current = undefined;
      if (id === run.current) setNotice((e as Error).message);
    }
    if (id === run.current) dispatch('finished');
  }

  function dispatch(ev: DictationEvent): boolean {
    const step = dictationStep(stateRef.current, ev, Date.now());
    if (step.action === 'start') {
      const r = resolveVoice(o.voice as VoiceConfig);
      if (!r.ok) {
        setNotice(r.message);
        return true;
      }
      plan.current = r.plan;
      const id = ++run.current;
      try {
        rec.current = startRecording(r.plan);
      } catch (e) {
        setNotice(`Could not start the recorder: ${(e as Error).message}`);
        return true;
      }
      // The recorder stops itself at maxSeconds (or fails to open the microphone): transcribe what it has.
      void rec.current.exited.then(() => {
        if (id === run.current && stateRef.current.kind === 'recording') dispatch('limit');
      });
      setNotice('');
      setNow(Date.now());
    }
    if (step.action === 'stop') void stopAndTranscribe(run.current);
    if (step.action === 'cancel') cancel();
    setState(step.state);
    return step.handled;
  }

  // Stop when the box loses the keys (an approval appears) or goes away. `cancel` only touches refs, so the copy
  // from any render will do; listing it would rerun these on every render and cancel a recording just started.
  // biome-ignore lint/correctness/useExhaustiveDependencies: cancel reads refs only, see above
  useEffect(() => {
    if (!o.active && stateRef.current.kind !== 'idle') {
      cancel();
      setState(IDLE);
    }
  }, [o.active]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: cancel reads refs only, see above
  useEffect(() => () => cancel(), []);

  /** Route a key: true when dictation took it. */
  const handleKey = (
    input: string,
    key: { ctrl?: boolean; meta?: boolean; shift?: boolean; return?: boolean; escape?: boolean },
  ) => {
    if (!o.voice) return false;
    if (isDictationKey(input, key)) return dispatch('key');
    if (stateRef.current.kind === 'idle') return false;
    if (key.return && !key.shift && !key.meta) return dispatch('enter');
    if (key.escape) return dispatch('escape');
    // The action search would take the box's keys, and with them end the recording.
    if (key.ctrl && input === 'p') return true;
    if (key.ctrl && input === 'z') {
      setNotice('Voice input stopped: quail was suspended (ctrl+z). Press ctrl+t to record again.');
      return dispatch('suspend');
    }
    return false;
  };

  const maxSeconds = plan.current?.maxSeconds ?? o.voice?.maxSeconds ?? 60;
  return { state, line: dictationLine(state, now, maxSeconds), notice, handleKey };
}
