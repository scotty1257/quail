import type { ReactNode } from 'react';
import { Egg } from '../pixel/Egg';
import { Sprite } from '../pixel/Sprite';
import { StepGradient } from '../pixel/StepGradient';
import { Wordmark } from '../pixel/Wordmark';

/** Prompts worth trying first. Choosing one leaves its text in the composer; the owner sends it. */
export const SUGGESTIONS = [
  'what did we work on last week?',
  'find the failing test here and fix it',
  'search the web for … and cite what you find',
  '/resume',
];

/**
 * The bird, the wordmark and the spinning egg on one pixel grid, standing on a strip of the twilight bands. This is
 * the terminal's header card redrawn for a browser, with the same facts beside the wordmark: version, then mode and
 * model, then the folder. Each is left out when unknown. Decorative: the page's own heading names it.
 */
export function BrandCard({
  version,
  mode,
  model,
  cwd,
}: {
  version?: string;
  mode?: string;
  model?: string;
  cwd?: string;
}): ReactNode {
  return (
    <div className="brand-card scale-4">
      <div className="brand-art" aria-hidden="true">
        <Sprite />
      </div>
      <div className="brand-words">
        <div className="brand-title">
          <Wordmark />
          {version && <span className="brand-version">v{version}</span>}
        </div>
        {(mode || model) && (
          <p className="brand-status">
            {mode && <strong className="brand-mode">{mode}</strong>}
            {mode && model && (
              <span className="brand-dot" aria-hidden="true">
                {' · '}
              </span>
            )}
            {model && (
              <span className="brand-model">
                <bdi>{model}</bdi>
              </span>
            )}
          </p>
        )}
        {cwd && (
          <p className="brand-cwd">
            <bdi>{cwd}</bdi>
          </p>
        )}
      </div>
      <div className="brand-egg" aria-hidden="true">
        <Egg />
      </div>
      <StepGradient />
    </div>
  );
}

/** The quiet version for sign-in pages: bird, wordmark and egg in a row, nothing else. */
export function BrandMark(): ReactNode {
  return (
    <div className="brand-mark scale-4" aria-hidden="true">
      <Sprite />
      <Wordmark />
      <Egg />
    </div>
  );
}

/** Suggested prompts as plain rows. Choosing one hands its text to `onPick`; nothing is sent. */
export function Suggestions({ onPick, disabled }: { onPick: (text: string) => void; disabled?: boolean }): ReactNode {
  return (
    <ul className="suggestions" aria-label="Suggested prompts">
      {SUGGESTIONS.map((text) => (
        <li key={text}>
          <button type="button" className="suggestion" disabled={disabled} onClick={() => onPick(text)}>
            <span className="prompt-glyph" aria-hidden="true">
              ›
            </span>
            {text}
          </button>
        </li>
      ))}
    </ul>
  );
}
