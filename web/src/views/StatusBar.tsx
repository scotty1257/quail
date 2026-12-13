import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Text } from '@astryxdesign/core/Text';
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
  /** Opens the model picker; without it, the model shows only as a label. */
  onPickModel?: () => void;
  /** Tokens in use, and the window when known. */
  context?: { used: number; limit?: number };
}): ReactNode {
  const percent = context?.limit ? Math.round((context.used / context.limit) * 100) : undefined;
  return (
    <div className="status">
      <Badge className="mode-badge" variant="neutral" label={status.mode} />
      {onPickModel ? (
        <Button
          className="model"
          variant="ghost"
          size="sm"
          label={status.model}
          // /model waits for an idle conversation: say so here, not after the owner has filtered and chosen.
          isDisabled={status.busy}
          tooltip={
            status.busy
              ? 'Wait for quail to finish, or stop the turn, to change the model.'
              : 'Change the model (/model)'
          }
          onClick={onPickModel}
        />
      ) : (
        <Text type="supporting" className="model">
          {status.model}
        </Text>
      )}
      {onToggleAuto ? (
        <Button
          className={status.auto ? 'flag auto on' : 'flag auto'}
          variant={status.auto ? 'secondary' : 'ghost'}
          size="sm"
          label="auto"
          aria-pressed={status.auto}
          isDisabled={approvalWaiting}
          tooltip={approvalWaiting ? 'Answer the waiting approval first' : 'Approve edits and commands without asking'}
          onClick={onToggleAuto}
        />
      ) : (
        status.auto && <Badge variant="neutral" label="auto" />
      )}
      {status.planMode && <Badge variant="neutral" label="plan" />}
      {context && (
        <span className="context" title={`${context.used.toLocaleString('en')} tokens sent with the last request`}>
          <Text type="supporting">
            {percent === undefined ? `${Math.round(context.used / 1000)}k tokens` : `${percent}% context`}
          </Text>
        </span>
      )}
    </div>
  );
}
