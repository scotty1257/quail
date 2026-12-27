import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import type { ReactNode } from 'react';
import { copyTable, type TableWords } from '../tablecopy';
import { useCopied } from '../usecopied';
import { DrawnWords } from './DrawnWords';

/**
 * Copies a table as cells a spreadsheet takes. It says "Copied" with a tick for a moment once the clipboard took them,
 * and nothing new when the clipboard refused, as Copy code does. `words` is asked for only on a press.
 */
export function CopyTable({ words }: { words: () => TableWords }): ReactNode {
  const [copied, onCopied] = useCopied();
  const label = copied ? 'Copied' : 'Copy table';
  const copy = () => void copyTable(words()).then(onCopied, () => {});
  return (
    <Button
      size="sm"
      variant="ghost"
      className="copy-table"
      label={label}
      icon={<Icon icon={copied ? 'check' : 'copy'} />}
      onClick={copy}
    >
      <DrawnWords words={label} />
    </Button>
  );
}
