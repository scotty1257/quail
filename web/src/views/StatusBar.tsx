import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Switch } from '@astryxdesign/core/Switch';
import { Text } from '@astryxdesign/core/Text';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import type { ReactNode, RefObject } from 'react';
import { modelName } from '../modelname';
import { modelTip, rememberedModels } from '../modelpicker';
import type { StatusLine, ThinkLevel } from '../store';
import { ThinkMenu } from './ThinkMenu';

/**
 * The line under the composer, as in the terminal: mode, model, auto and plan mode. How full the context is has its
 * own meter before Send (ContextMeter).
 */
export function StatusBar({
  status,
  approvalWaiting = false,
  onToggleAuto,
  modelButton,
  onPickThink,
}: {
  status: StatusLine;
  /** An approval waits: switching auto on now would answer it by the back door, so the switch is off. */
  approvalWaiting?: boolean;
  /** Turns auto mode on or off; without it, auto shows only as a label. */
  onToggleAuto?: () => void;
  /**
   * The model button's ref, for the model menu that opens at it and owns its toggle (ModelPicker); without it, the
   * model shows only as a label.
   */
  modelButton?: RefObject<HTMLButtonElement | null>;
  /** Sets the thinking level; without it, or when the model offers no levels, there is no Thinking menu. */
  onPickThink?: (level: ThinkLevel) => void;
}): ReactNode {
  // The short name, from the catalogue the page last read when it holds this model; the id is in the tooltip.
  const name = modelName(status.model, rememberedModels()?.models);
  return (
    <div className="status">
      <Badge className="mode-badge" variant="neutral" label={status.mode} />
      {modelButton ? (
        <Button
          ref={modelButton}
          className="model composer-pick"
          variant="ghost"
          size="sm"
          label={name}
          // /model waits for an idle conversation: say so here, not after the owner has filtered and chosen.
          isDisabled={status.busy}
          tooltip={modelTip(status.model, { busy: status.busy })}
        />
      ) : (
        <Text type="supporting" className="model">
          {name}
        </Text>
      )}
      {onPickThink && <ThinkMenu status={status} onPick={onPickThink} />}
      {onToggleAuto ? (
        <AutoSwitch on={status.auto} waiting={approvalWaiting} onToggle={onToggleAuto} />
      ) : (
        status.auto && <Badge variant="neutral" label="auto" />
      )}
      {status.planMode && <Badge variant="neutral" label="plan" />}
    </div>
  );
}

/**
 * Auto mode as Covey's pixel switch, labelled with what it does: the terminal's shift+tab. The switch shows the
 * engine's state, so a press asks the engine and the switch moves when its answer comes back. While an approval waits
 * it is off and says why: switching auto on then would answer that card by the back door.
 */
function AutoSwitch({ on, waiting, onToggle }: { on: boolean; waiting: boolean; onToggle: () => void }): ReactNode {
  const toggle = (
    <Switch
      className="auto-switch"
      label="Auto-approve"
      labelPosition="start"
      size="sm"
      value={on}
      isDisabled={waiting}
      disabledMessage="Answer the waiting approval first"
      onChange={onToggle}
    />
  );
  if (waiting) return toggle;
  return (
    <Tooltip content="Approve edits and commands without asking" hasHoverIndication={false}>
      {toggle}
    </Tooltip>
  );
}
