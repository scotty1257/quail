import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Text } from '@astryxdesign/core/Text';
import type { ReactNode } from 'react';
import { modelName } from '../modelname';
import { modelTip, rememberedModels } from '../modelpicker';
import type { StatusLine } from '../store';

/**
 * The line under the composer, as in the terminal: mode, model, auto and plan mode. How full the context is has its
 * own meter beside the egg (ContextMeter).
 */
export function StatusBar({
  status,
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
}): ReactNode {
  // The short name, from the catalogue the page last read when it holds this model; the id is in the tooltip.
  const name = modelName(status.model, rememberedModels()?.models);
  return (
    <div className="status">
      <Badge className="mode-badge" variant="neutral" label={status.mode} />
      {onPickModel ? (
        <Button
          className="model composer-pick"
          variant="ghost"
          size="sm"
          label={name}
          // /model waits for an idle conversation: say so here, not after the owner has filtered and chosen.
          isDisabled={status.busy}
          tooltip={modelTip(status.model, { busy: status.busy })}
          onClick={onPickModel}
        />
      ) : (
        <Text type="supporting" className="model">
          {name}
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
    </div>
  );
}
