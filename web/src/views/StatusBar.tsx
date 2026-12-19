import { Badge } from '@astryxdesign/core/Badge';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Switch } from '@astryxdesign/core/Switch';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { type ReactNode, type RefObject, useId } from 'react';
import { keepPressOffTheBox } from '../composer';
import { type AppIcon, ChatBubble, ChatBubbleQuestion, Code, Cpu, Page } from '../icons';
import { modelName } from '../modelname';
import { modelTip, rememberedModels } from '../modelpicker';
import type { Mode } from '../pickers';
import { modeLabel, modelLabel } from '../statusline';
import type { StatusLine, ThinkLevel } from '../store';
import { ThinkMenu } from './ThinkMenu';

/** Each mode's mark in the status line: Iconoir's pictures of a chat, code, a page and a question. */
const MODE_ICONS: Record<Mode, AppIcon> = { chat: ChatBubble, code: Code, work: Page, ask: ChatBubbleQuestion };

/**
 * The line under the composer, as in the terminal: mode, model and thinking as small icons, each named and tipped
 * with its current value, then the auto and plan switches. How full the context is has its own meter before Send
 * (ContextMeter). On a phone (`short`) the switches show a word each, so the line takes two rows of the footer
 * rather than three.
 */
export function StatusBar({
  status,
  approvalWaiting = false,
  onToggleAuto,
  onTogglePlan,
  modelButton,
  onPickThink,
  short = false,
}: {
  status: StatusLine;
  /** An approval waits: switching auto on now would answer it by the back door, so the switch is off. */
  approvalWaiting?: boolean;
  /** Turns auto mode on or off; without it, auto shows only as a label. */
  onToggleAuto?: () => void;
  /** Turns plan mode on or off; the switch shows in code mode only, the one mode that has it. */
  onTogglePlan?: () => void;
  /** The model button's ref, for the model menu that opens at it and owns its toggle (ModelPicker). */
  modelButton: RefObject<HTMLButtonElement | null>;
  /** Sets the thinking level; without it, or when the model offers no levels, there is no Thinking menu. */
  onPickThink?: (level: ThinkLevel) => void;
  /**
   * A phone's footer: the switches show "Auto" and "Plan", their full names still what a screen reader hears. At
   * 390px the full words put each switch on a row of its own, three rows in all, and the composer took 195px.
   */
  short?: boolean;
}): ReactNode {
  // The short name, from the catalogue the page last read when it holds this model, names the button. Its tooltip,
  // which describes it to a screen reader too, says the rest: the id it is routed on and what a press does.
  const name = modelName(status.model, rememberedModels()?.models);
  return (
    <div className="status">
      <ModeIcon icon={MODE_ICONS[status.mode]} label={modeLabel(status.mode)} />
      <IconButton
        ref={modelButton}
        className="status-icon"
        variant="ghost"
        size="sm"
        label={modelLabel(name)}
        icon={<Icon icon={Cpu} />}
        // /model waits for an idle conversation: say so here, not after the owner has filtered and chosen.
        isDisabled={status.busy}
        tooltip={modelTip(status.model, { busy: status.busy })}
      />
      {onPickThink && <ThinkMenu status={status} onPick={onPickThink} />}
      {onToggleAuto ? (
        <StatusSwitch
          words={AUTO_SWITCH}
          short={short}
          on={status.auto}
          waiting={approvalWaiting}
          onToggle={onToggleAuto}
        />
      ) : (
        status.auto && <Badge variant="neutral" label="auto" />
      )}
      {onTogglePlan && status.mode === 'code' ? (
        <StatusSwitch
          words={PLAN_SWITCH}
          short={short}
          on={status.planMode}
          waiting={approvalWaiting}
          onToggle={onTogglePlan}
        />
      ) : (
        status.planMode && <Badge variant="neutral" label="plan" />
      )}
    </div>
  );
}

/**
 * The mode, an icon with nothing to press: one picture named by its value ("Mode: code"), focusable so a keyboard
 * reaches its tooltip, the only place the value is written. The tooltip is the name, and Astryx gives a trigger no
 * description when the two match, so the value is read once. A tap opens the tooltip and leaves the message box, and
 * a phone's keyboard, alone (keepPressOffTheBox).
 */
function ModeIcon({ icon, label }: { icon: AppIcon; label: string }): ReactNode {
  return (
    // Above: the composer sits at the foot of the window, with no room below it.
    <Tooltip content={label} placement="above" hasHoverIndication={false}>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: it has no action, only a value the tooltip shows. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the click only stops at it (keepPressOffTheBox); a key does nothing here. */}
      <span className="mode-icon" role="img" aria-label={label} tabIndex={0} onClick={keepPressOffTheBox}>
        <Icon icon={icon} size="sm" />
      </span>
    </Tooltip>
  );
}

/** A switch's words: its name, the word a phone shows for it, and its tooltip. */
interface SwitchWords {
  name: string;
  short: string;
  tip: string;
}

/**
 * Auto mode, labelled with what it does: the terminal's shift+tab. A phone shows "Auto", which its name begins with,
 * so a voice command that says the word it sees still finds it.
 */
export const AUTO_SWITCH: SwitchWords = {
  name: 'Auto-approve',
  short: 'Auto',
  tip: 'Approve edits and commands without asking',
};

/** Plan mode, beside Auto-approve, the terminal's `/plan`: the model plans and asks before it edits. */
export const PLAN_SWITCH: SwitchWords = {
  name: 'Plan first',
  short: 'Plan',
  tip: 'Plan the change before editing anything',
};

/**
 * One of the status line's switches, as Covey's pixel switch with its label before it. The switch shows the engine's
 * state, so a press asks the engine and the switch moves when its answer comes back. While an approval waits it is
 * off and says why: switching auto or plan mode then would answer that card by the back door.
 *
 * Short (a phone), it shows the short word and keeps the full name for a screen reader: the input is named by a
 * hidden copy of it (aria-labelledby, which a hidden element may serve), and the tooltip is the same either way.
 */
function StatusSwitch({
  words,
  short,
  on,
  waiting,
  onToggle,
}: {
  words: SwitchWords;
  short: boolean;
  on: boolean;
  waiting: boolean;
  onToggle: () => void;
}): ReactNode {
  const nameId = useId();
  const toggle = (
    <Switch
      className="auto-switch"
      label={short ? words.short : words.name}
      aria-labelledby={short ? nameId : undefined}
      labelPosition="start"
      size="sm"
      value={on}
      isDisabled={waiting}
      disabledMessage="Answer the waiting approval first"
      onChange={onToggle}
    />
  );
  return (
    <>
      {short && (
        <span id={nameId} hidden>
          {words.name}
        </span>
      )}
      {waiting ? (
        toggle
      ) : (
        <Tooltip content={words.tip} hasHoverIndication={false}>
          {toggle}
        </Tooltip>
      )}
    </>
  );
}
