import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';

import type { ReactNode } from 'react';
import { Microphone, Voice } from '../icons';
import type { TalkPhase } from '../voice/talk';
import type { DictationPhase } from '../voice/useDictation';
import { Bird } from './Bird';

/** A recording's length as the timer shows it: minutes and seconds, 0:07. */
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** How many of the meter's five bars a level (0 to 1) lights; any sound lights one. */
export const litBars = (level: number): number => Math.max(level > 0.05 ? 1 : 0, Math.min(5, Math.round(level * 5)));

/**
 * The live level as five pixel bars of rising height, drawn in the text colour; unlit bars are faint. An SVG with
 * attributes only, since the page's style-src refuses inline styles. Decoration: the button says what is happening.
 */
export function LevelBars({ level }: { level: number }): ReactNode {
  const lit = litBars(level);
  return (
    <svg className="voice-level" viewBox="0 0 9 8" shapeRendering="crispEdges" aria-hidden="true" focusable="false">
      {[2, 3, 5, 6, 8].map((h, i) => (
        <rect
          key={h}
          x={i * 2}
          y={8 - h}
          width={1}
          height={h}
          className={i < lit ? 'voice-level-lit' : 'voice-level-dim'}
        />
      ))}
    </svg>
  );
}

/**
 * The composer's mic button. Idle, a mic; recording, the live level and a timer, and a tap stops and writes the words
 * into the box; while the words are written down, busy.
 */
export function MicButton({
  phase,
  level,
  seconds,
  disabled = false,
  onToggle,
}: {
  phase: DictationPhase;
  level: number;
  seconds: number;
  disabled?: boolean;
  onToggle: () => void;
}): ReactNode {
  if (phase === 'transcribing') {
    return (
      <Button
        variant="ghost"
        size="sm"
        label="Writing down what you said"
        isLoading
        isDisabled
        className="mic-button"
      />
    );
  }
  if (phase === 'recording' || phase === 'starting') {
    return (
      <Button
        variant="ghost"
        size="sm"
        label="Stop recording and write it down (Enter). Escape cancels."
        className="mic-button mic-recording"
        onClick={onToggle}
      >
        <LevelBars level={phase === 'recording' ? level : 0} />
        <span className="mic-time">{clock(seconds)}</span>
      </Button>
    );
  }
  return (
    <IconButton
      variant="ghost"
      label="Record a message"
      icon={<Icon icon={Microphone} />}
      className="mic-button"
      isDisabled={disabled}
      onClick={onToggle}
    />
  );
}

/** The Talk switch: on, quail listens, answers aloud and listens again. */
export function TalkButton({ on, onToggle }: { on: boolean; onToggle: () => void }): ReactNode {
  return (
    <IconButton
      variant="ghost"
      label={on ? 'Turn Talk off' : 'Talk: speak and hear the answers'}
      icon={<Icon icon={Voice} />}
      className={on ? 'talk-button talk-on' : 'talk-button'}
      aria-pressed={on}
      onClick={onToggle}
    />
  );
}

/** What the Talk strip says in each phase. */
export const TALK_LABEL: Record<Exclude<TalkPhase, 'off'>, string> = {
  listening: 'Listening',
  transcribing: 'Writing it down',
  thinking: 'Thinking',
  speaking: 'Speaking. Tap or press Escape to stop',
  paused: 'Paused until you answer',
};

/** What the strip says while quail thinks aloud, or has just done so (Talk.canQuiet). */
const QUIET_LABEL = 'Thinking. Tap or press Escape to quiet Quail';

/**
 * The strip above the composer while Talk is on: the small quail (pecking while it thinks), the phase in words, and
 * the level while it listens. Speaking, the strip is a button that stops the speech and listens. While quail says what it
 * is doing it is one too, which quiets it: a phone has no Escape.
 */
export function TalkStatus({
  phase,
  level,
  canQuiet,
  onInterrupt,
}: {
  phase: TalkPhase;
  level: number;
  canQuiet: boolean;
  onInterrupt: () => void;
}): ReactNode {
  if (phase === 'off') return null;
  const quiets = phase === 'thinking' && canQuiet;
  const body = (
    <>
      <Bird pecking={phase === 'thinking' || phase === 'transcribing'} />
      <span className="talk-words">{quiets ? QUIET_LABEL : TALK_LABEL[phase]}</span>
      {phase === 'listening' && <LevelBars level={level} />}
    </>
  );
  if (phase === 'speaking' || quiets) {
    return (
      <button type="button" className="talk-status talk-speaking" onClick={onInterrupt}>
        {body}
      </button>
    );
  }
  return (
    <div className={`talk-status talk-${phase}`} aria-hidden="true">
      {body}
    </div>
  );
}

/** Reading an answer aloud outside Talk: a button that stops it. */
export function ReadingAloud({ onStop }: { onStop: () => void }): ReactNode {
  return (
    <button type="button" className="talk-status talk-speaking" onClick={onStop}>
      <Bird />
      <span className="talk-words">Reading the answer aloud. Tap or press Escape to stop</span>
    </button>
  );
}

/** The polite live region that says what voice is doing, for a screen reader. Always in the page, so it is heard. */
export function VoiceAnnouncer({ text }: { text: string }): ReactNode {
  return (
    <div className="sr-only" role="status" aria-live="polite">
      {text}
    </div>
  );
}
