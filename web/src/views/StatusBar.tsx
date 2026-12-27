import { Badge } from '@astryxdesign/core/Badge';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Switch } from '@astryxdesign/core/Switch';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { type ReactNode, type RefObject, useId } from 'react';
import { waitingReason } from '../approval';
import { keepPressOffTheBox } from '../composer';
import { type AppIcon, ChatBubble, ChatBubbleQuestion, Code, Page, Sparks } from '../icons';
import { modelName } from '../modelname';
import { labMark, modelTip, rememberedModels } from '../modelpicker';
import type { Mode } from '../pickers';
import { modeLabel, modelLab, modelLabel } from '../statusline';
import type { StatusLine, ThinkLevel } from '../store';
import { LabMark } from './LabMark';
import { ThinkMenu } from './ThinkMenu';

/** The model button's mark, in px: the 16 of the line's other icons (an sm button's), not a menu row's 20. */
const MODEL_MARK_SIZE = 16;

/**
 * Each mode's mark in the status line: Iconoir's pictures of a chat, code, a page and a question. A mode the page does
 * not know (an engine newer than the page) is drawn as a chat, in the plum accent; its label still says which it is.
 */
const MODE_ICONS: Record<Mode, AppIcon> = { chat: ChatBubble, code: Code, work: Page, ask: ChatBubbleQuestion };

/**
 * The line under the composer, as in the terminal: mode, model and thinking as small icons, each named and tipped
 * with its current value, then the auto and plan switches. How full the context is has its own meter before Send
 * (ContextMeter). The switches show a word each, "Auto" and "Plan", at every width.
 */
export function StatusBar({
  status,
  approvalWaiting = false,
  questionWaiting = false,
  onToggleAuto,
  onTogglePlan,
  modelButton,
  onPickThink,
  children,
}: {
  status: StatusLine;
  /** An approval waits: switching auto on now would answer it by the back door, so the switch is off. */
  approvalWaiting?: boolean;
  /** What waits is a question (questionWaits), so the switches name a question as the reason they are off. */
  questionWaiting?: boolean;
  /** Turns auto mode on or off; without it, auto shows only as a label. */
  onToggleAuto?: () => void;
  /** Turns plan mode on or off; the switch shows in code mode only, the one mode that has it. */
  onTogglePlan?: () => void;
  /** The model button's ref, for the model menu that opens at it and owns its toggle (ModelPicker). */
  modelButton: RefObject<HTMLButtonElement | null>;
  /** Sets the thinking level; without it, or when the model offers no levels, there is no Thinking menu. */
  onPickThink?: (level: ThinkLevel) => void;
  /** What passes there, after the switches: where the box is among the messages sent (SentPlace). */
  children?: ReactNode;
}): ReactNode {
  // The short name, from the catalogue the page last read when it holds this model, names the button. Its tooltip,
  // which describes it to a screen reader too, says the rest: the id it is routed on and what a press does.
  const models = rememberedModels()?.models;
  const name = modelName(status.model, models);
  // The button's icon is the model's lab's mark, as its row in the menu has, so the line says whose model runs at a
  // glance; a lab with no mark gets sparks rather than the menu's empty ring, which reads as a missing picture here.
  const lab = modelLab(status.model, models);
  const modelIcon = labMark(lab) ? <LabMark lab={lab} size={MODEL_MARK_SIZE} /> : <Icon icon={Sparks} />;
  return (
    <div className="status">
      <ModeIcon icon={MODE_ICONS[status.mode] ?? ChatBubble} label={modeLabel(status.mode)} />
      <IconButton
        ref={modelButton}
        className="status-icon"
        variant="ghost"
        size="sm"
        label={modelLabel(name)}
        icon={modelIcon}
        // /model waits for an idle conversation: say so here, not after the owner has filtered and chosen.
        isDisabled={status.busy}
        tooltip={modelTip(status.model, { busy: status.busy })}
      />
      {onPickThink && <ThinkMenu status={status} onPick={onPickThink} />}
      {onToggleAuto ? (
        <StatusSwitch
          words={AUTO_SWITCH}
          on={status.auto}
          waiting={approvalWaiting}
          question={questionWaiting}
          onToggle={onToggleAuto}
        />
      ) : (
        status.auto && <Badge variant="neutral" label="auto" />
      )}
      {onTogglePlan && status.mode === 'code' ? (
        <StatusSwitch
          words={PLAN_SWITCH}
          on={status.planMode}
          waiting={approvalWaiting}
          question={questionWaiting}
          onToggle={onTogglePlan}
        />
      ) : (
        status.planMode && <Badge variant="neutral" label="plan" />
      )}
      {children}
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

/** A switch's words: its full name for a screen reader, the word drawn beside it, and its tooltip. */
interface SwitchWords {
  name: string;
  short: string;
  tip: string;
}

/**
 * Auto mode, the terminal's shift+tab. The line shows "Auto", which its full name begins with, so a voice command
 * that says the word it sees still finds it.
 */
const AUTO_SWITCH: SwitchWords = {
  name: 'Auto-approve',
  short: 'Auto',
  tip: 'Approve edits and commands without asking',
};

/** Plan mode, beside Auto, the terminal's `/plan`: the model plans and asks before it edits. */
const PLAN_SWITCH: SwitchWords = {
  name: 'Plan first',
  short: 'Plan',
  tip: 'Plan the change before editing anything',
};

/**
 * One of the status line's switches, as Covey's pixel switch with its label before it. The switch shows the engine's
 * state, so a press asks the engine and the switch moves when its answer comes back. While an approval waits it is
 * off and says why: switching auto or plan mode then would answer that card by the back door. A waiting `question`
 * turns it off the same way, and the reason names the question.
 *
 * It shows the short word at every width, the owner's choice: the full words were longer than the line needs, and on a
 * phone they put each switch on a row of its own. The full name stays for a screen reader: the input is named by a
 * hidden copy of it (aria-labelledby, which a hidden element may serve).
 */
function StatusSwitch({
  words,
  on,
  waiting,
  question,
  onToggle,
}: {
  words: SwitchWords;
  on: boolean;
  waiting: boolean;
  question: boolean;
  onToggle: () => void;
}): ReactNode {
  const nameId = useId();
  const toggle = (
    <Switch
      className="auto-switch"
      label={words.short}
      aria-labelledby={nameId}
      labelPosition="start"
      size="sm"
      value={on}
      isDisabled={waiting}
      disabledMessage={waitingReason(question)}
      onChange={onToggle}
    />
  );
  return (
    <>
      <span id={nameId} hidden>
        {words.name}
      </span>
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
