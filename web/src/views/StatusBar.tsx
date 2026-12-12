import type { ReactNode } from 'react';
import type { StatusLine } from '../store';

/** The line under the composer, as in the terminal: mode, model, auto, plan mode and how full the context is. */
export function StatusBar({
  status,
  context,
  approvalWaiting = false,
  onToggleAuto,
  onPickModel,
}: {
  status: StatusLine;
  /** An approval waits: switching auto on now would answer it by the back door, so the switch is off. */
  approvalWaiting?: boolean;
  /** Turns auto mode on or off; without it, auto shows only as a label. */
  onToggleAuto?: () => void;
  /** Opens /model's picker; without it, the model shows only as a label. */
  onPickModel?: () => void;
  /** Tokens in use, and the window when known. */
  context?: { used: number; limit?: number };
}): ReactNode {
  const percent = context?.limit ? Math.round((context.used / context.limit) * 100) : undefined;
  return (
    <footer className="status">
      <span className={`mode mode-${status.mode}`}>{status.mode}</span>
      {onPickModel ? (
        <button type="button" className="model" title="Change the model (/model)" onClick={onPickModel}>
          {status.model}
        </button>
      ) : (
        <span className="model">{status.model}</span>
      )}
      {onToggleAuto ? (
        <button
          type="button"
          className={status.auto ? 'flag flag-auto on' : 'flag flag-auto'}
          aria-pressed={status.auto}
          disabled={approvalWaiting}
          title={approvalWaiting ? 'Answer the waiting approval first' : 'Approve edits and commands without asking'}
          onClick={onToggleAuto}
        >
          auto
        </button>
      ) : (
        status.auto && <span className="flag flag-auto">auto</span>
      )}
      {status.planMode && <span className="flag flag-plan">plan</span>}
      {context && (
        <span className="context" title={`${context.used.toLocaleString('en')} tokens sent with the last request`}>
          {percent === undefined ? `${Math.round(context.used / 1000)}k tokens` : `${percent}% context`}
        </span>
      )}
    </footer>
  );
}
