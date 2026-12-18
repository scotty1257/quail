import { Button } from '@astryxdesign/core/Button';
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import type { ReactNode } from 'react';
import { Check } from '../icons';
import type { StatusLine, ThinkLevel } from '../store';
import { THINK_BUSY_TIP, thinkButtonLabel, thinkItems } from '../thinkmenu';

/**
 * The Thinking menu: a ghost button after the model button that opens the levels the conversation's model takes, the
 * current one ticked. A pick goes to the engine as `/think <level>` through `onPick`; the button follows the engine's
 * next status. Without levels it renders nothing. While a turn runs it is disabled and says why.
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
        icon: item.current ? Check : undefined,
        onClick: () => onPick(item.level),
      }))}
      renderTrigger={(trigger) => (
        <Button
          className="composer-pick"
          variant="ghost"
          size="sm"
          label={label}
          isDisabled={status.busy}
          tooltip={status.busy ? THINK_BUSY_TIP : 'Choose how much the model thinks'}
          {...trigger}
        />
      )}
    />
  );
}
