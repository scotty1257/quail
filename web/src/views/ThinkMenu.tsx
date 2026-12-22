import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import type { ReactNode } from 'react';
import { Blank, Brain, Check } from '../icons';
import { thinkTip } from '../statusline';
import type { StatusLine, ThinkLevel } from '../store';
import { thinkButtonLabel, thinkItems } from '../thinkmenu';

/**
 * The Thinking menu: a small icon button after the model's that opens the levels the conversation's model takes, the
 * current one ticked. Its name and tooltip carry the level ("Thinking: Low"), since the icon shows none of it. A pick
 * goes to the engine as `/think <level>` through `onPick`; the button follows the engine's next status. Without levels
 * it renders nothing. While a turn runs it is disabled and says why.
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
          icon={<Icon icon={Brain} />}
          isDisabled={status.busy}
          tooltip={thinkTip(label, status.busy)}
          {...trigger}
        />
      )}
    />
  );
}
