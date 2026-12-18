import { Badge } from '@astryxdesign/core/Badge';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Switch } from '@astryxdesign/core/Switch';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import type { ReactNode, RefObject } from 'react';
import { type AppIcon, ChatBubble, ChatBubbleQuestion, Code, Cpu, Page } from '../icons';
import { modelName } from '../modelname';
import { rememberedModels } from '../modelpicker';
import type { Mode } from '../pickers';
import { modeLabel, modelButtonTip, modelLabel } from '../statusline';
import type { StatusLine, ThinkLevel } from '../store';
import { ThinkMenu } from './ThinkMenu';

/** Each mode's mark in the status line, the same pictures the mode picker on Home uses for them. */
const MODE_ICONS: Record<Mode, AppIcon> = { chat: ChatBubble, code: Code, work: Page, ask: ChatBubbleQuestion };

/**
 * The line under the composer, as in the terminal: mode, model and thinking as small icons, each named and tipped
 * with its current value, then the auto and plan switches. How full the context is has its own meter before Send
 * (ContextMeter).
 */
export function StatusBar({
  status,
  approvalWaiting = false,
  onToggleAuto,
  onTogglePlan,
  modelButton,
  onPickThink,
}: {
  status: StatusLine;
  /** An approval waits: switching auto on now would answer it by the back door, so the switch is off. */
  approvalWaiting?: boolean;
  /** Turns auto mode on or off; without it, auto shows only as a label. */
  onToggleAuto?: () => void;
  /** Turns plan mode on or off; the switch shows in code mode only, the one mode that has it. */
  onTogglePlan?: () => void;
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
  const tip = modelButtonTip(name, status.model, { busy: status.busy });
  return (
    <div className="status">
      <StatusIcon className="mode-icon" icon={MODE_ICONS[status.mode]} label={modeLabel(status.mode)} />
      {modelButton ? (
        <IconButton
          ref={modelButton}
          className="status-icon"
          variant="ghost"
          size="sm"
          label={modelLabel(name)}
          icon={<Icon icon={Cpu} />}
          // /model waits for an idle conversation: say so here, not after the owner has filtered and chosen.
          isDisabled={status.busy}
          tooltip={tip}
        />
      ) : (
        <StatusIcon className="status-icon" icon={Cpu} label={modelLabel(name)} tip={tip} />
      )}
      {onPickThink && <ThinkMenu status={status} onPick={onPickThink} />}
      {onToggleAuto ? (
        <AutoSwitch on={status.auto} waiting={approvalWaiting} onToggle={onToggleAuto} />
      ) : (
        status.auto && <Badge variant="neutral" label="auto" />
      )}
      {onTogglePlan && status.mode === 'code' ? (
        <PlanSwitch on={status.planMode} waiting={approvalWaiting} onToggle={onTogglePlan} />
      ) : (
        status.planMode && <Badge variant="neutral" label="plan" />
      )}
    </div>
  );
}

/**
 * A value the status line shows as an icon with nothing to press: one picture named by its value ("Mode: code"),
 * focusable so a keyboard reaches its tooltip, the only place the value is written. The tooltip defaults to the name,
 * and Astryx gives a trigger no description when the two match, so the value is read once.
 */
function StatusIcon({
  className,
  icon,
  label,
  tip = label,
}: {
  className: string;
  icon: AppIcon;
  label: string;
  tip?: string;
}): ReactNode {
  return (
    // Above: the composer sits at the foot of the window, with no room below it.
    <Tooltip content={tip} placement="above" hasHoverIndication={false}>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: it has no action, only a value the tooltip shows. */}
      <span className={className} role="img" aria-label={label} tabIndex={0}>
        <Icon icon={icon} size="sm" />
      </span>
    </Tooltip>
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

/**
 * Plan mode as a switch beside Auto-approve, the terminal's `/plan`: the model plans and asks before it edits. Like
 * the auto switch it shows the engine's state, and it is off while an approval waits so the card is answered first.
 */
function PlanSwitch({ on, waiting, onToggle }: { on: boolean; waiting: boolean; onToggle: () => void }): ReactNode {
  const toggle = (
    <Switch
      className="auto-switch"
      label="Plan first"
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
    <Tooltip content="Plan the change before editing anything" hasHoverIndication={false}>
      {toggle}
    </Tooltip>
  );
}
