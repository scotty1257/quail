import { describe, expect, it } from 'vitest';
import {
  type DictationState,
  dictationLine,
  dictationStep,
  insertDictation,
  isDictationKey,
} from '../src/ui/dictation';

const idle: DictationState = { kind: 'idle' };
const recording: DictationState = { kind: 'recording', since: 1000 };
const transcribing: DictationState = { kind: 'transcribing' };

describe('dictationStep', () => {
  it('starts recording on the key and leaves enter and esc alone when idle', () => {
    expect(dictationStep(idle, 'key', 1000)).toEqual({ state: recording, action: 'start', handled: true });
    expect(dictationStep(idle, 'enter', 1000).handled).toBe(false);
    expect(dictationStep(idle, 'escape', 1000).handled).toBe(false);
  });
  it('stops and transcribes on the key, enter or the time limit', () => {
    for (const ev of ['key', 'enter', 'limit'] as const)
      expect(dictationStep(recording, ev, 2000)).toEqual({ state: transcribing, action: 'stop', handled: true });
  });
  it('cancels on esc while recording or transcribing', () => {
    expect(dictationStep(recording, 'escape', 2000)).toEqual({ state: idle, action: 'cancel', handled: true });
    expect(dictationStep(transcribing, 'escape', 2000)).toEqual({ state: idle, action: 'cancel', handled: true });
  });
  it('swallows the key and enter while transcribing, so a half-typed line is not sent', () => {
    expect(dictationStep(transcribing, 'key', 2000)).toEqual({ state: transcribing, action: 'none', handled: true });
    expect(dictationStep(transcribing, 'enter', 2000).handled).toBe(true);
  });
  it('cancels on ctrl+z but leaves the key to suspend quail', () => {
    expect(dictationStep(recording, 'suspend', 2000)).toEqual({ state: idle, action: 'cancel', handled: false });
    expect(dictationStep(transcribing, 'suspend', 2000).action).toBe('cancel');
    expect(dictationStep(idle, 'suspend', 2000)).toEqual({ state: idle, action: 'none', handled: false });
  });
  it('goes back to idle when transcription ends either way', () => {
    expect(dictationStep(transcribing, 'finished', 2000).state).toEqual(idle);
    expect(dictationStep(recording, 'failed', 2000).state).toEqual(idle);
  });
});

describe('dictationLine', () => {
  it('shows elapsed seconds and the keys while recording', () => {
    expect(dictationLine(recording, 4500, 60)).toBe(
      '● Recording 0:03 / 1:00 · ctrl+t or enter to stop · esc to cancel',
    );
  });
  it('shows transcribing, and nothing when idle', () => {
    expect(dictationLine(transcribing, 0, 60)).toBe('Transcribing… · esc to cancel');
    expect(dictationLine(idle, 0, 60)).toBe('');
  });
});

describe('isDictationKey', () => {
  it('is ctrl+t only', () => {
    expect(isDictationKey('t', { ctrl: true })).toBe(true);
    expect(isDictationKey('t', {})).toBe(false);
    expect(isDictationKey('r', { ctrl: true })).toBe(false);
    expect(isDictationKey('t', { ctrl: true, meta: true })).toBe(false);
  });
});

describe('insertDictation', () => {
  it('inserts at the cursor with a space where words would run together', () => {
    expect(insertDictation('fix the', 7, 'failing test')).toEqual({ value: 'fix the failing test', cursor: 20 });
    expect(insertDictation('ab', 1, 'x')).toEqual({ value: 'a x b', cursor: 3 });
    expect(insertDictation('', 0, 'hello')).toEqual({ value: 'hello', cursor: 5 });
    expect(insertDictation('see ', 4, 'this')).toEqual({ value: 'see this', cursor: 8 });
  });
});
