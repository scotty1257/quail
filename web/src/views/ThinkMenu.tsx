import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import type { ReactNode } from 'react';
import { Blank, Brain, Check } from '../icons';
import { thinkTip } from '../statusline';
import type { StatusLine, ThinkLevel } from '../store';
import { thinkButtonLabel, thinkDots, thinkItems } from '../thinkmenu';

/** Where the three dots' centres sit across their 16 by 4 picture, as wide as the brain above it. */
const DOT_CENTRES = [3, 8, 13];

/**
 * The Thinking menu, in a conversation and on home: a small icon button after the model's that opens the levels the
 * model takes, the current one ticked. The icon counts the level in dots (ThinkIcon), and its name and tooltip say it
 * ("Thinking: Low"). A pick goes to the engine through `onPick`, and the button follows what the engine says next.
 * Without levels it renders nothing. While a turn runs it is disabled and says why.
 */
export function ThinkMenu({
  status,
  onPick,
}: {
  status: Pick<StatusLine, 'think' | 'thinkLevels' | 'busy'>;
  onPick: (level: ThinkLevel) => void;
}): ReactNode {
  const items = thinkItems(status);
  if (items.length === 0) return null;
  const label = thinkButtonLabel(items);
  return (
    <DropdownMenu
      placement="above"
      alignment="start"
      items={items.map((item) => ({
        id: item.level,
        label: item.label,
        icon: item.current ? Check : Blank,
        onClick: () => onPick(item.level),
      }))}
      renderTrigger={(trigger) => (
        <IconButton
          className="status-icon"
          variant="ghost"
          size="sm"
          label={label}
          icon={<ThinkIcon filled={thinkDots(status.think)} />}
          isDisabled={status.busy}
          tooltip={thinkTip(label, status.busy)}
          {...trigger}
        />
      )}
    />
  );
}

/**
 * The brain over three dots, `filled` of them solid and the rest rings, so the level reads by its count and not by
 * colour alone. It is the accent while thinking is on and the button's grey while it is off. The dots are drawn in the
 * text's colour, which forced colours and a disabled button's dimming both reach. The button's name says the level,
 * so a screen reader skips them.
 */
function ThinkIcon({ filled }: { filled: number }): ReactNode {
  return (
    <span className="think-icon" data-on={filled > 0 ? '' : undefined}>
      <Icon icon={Brain} />
      <svg className="think-dots" viewBox="0 0 16 4" width={16} height={4} aria-hidden="true" focusable="false">
        {DOT_CENTRES.map((cx, i) =>
          i < filled ? (
            <circle key={cx} cx={cx} cy={2} r={2} fill="currentColor" />
          ) : (
            <circle key={cx} cx={cx} cy={2} r={1.5} fill="none" stroke="currentColor" strokeWidth={0.75} />
          ),
        )}
      </svg>
    </span>
  );
}
