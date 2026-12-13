import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Check, ClipboardCopy, FileCode, FileText, type LucideIcon, Share, Share2 } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import {
  asFile,
  canShareFiles,
  isShareCancel,
  runShare,
  type ShareAction,
  type ShareBrowser,
  type SharedFile,
  type ShareNavigator,
  type ShareTarget,
  shareItems,
  shareLabel,
} from '../share';

const ICON: Record<ShareAction, LucideIcon> = {
  copyMarkdown: ClipboardCopy,
  downloadMarkdown: FileText,
  downloadHtml: FileCode,
  shareSheet: Share2,
};

/**
 * The Share menu of one answer or of the whole conversation: a quiet icon button that opens Copy as Markdown, the two
 * downloads and, where the system takes a file, Share…. The button shows a tick and says "Copied" for a moment after
 * a copy; the menu opens towards the page's middle from either place (an answer's button is at the start of its
 * line, the conversation's in the far corner). Anything that fails is reported through `onError`, except the owner
 * closing the share sheet.
 */
export function ShareMenu({
  what,
  target,
  onError,
}: {
  what: 'answer' | 'conversation';
  target: ShareTarget;
  onError: (message: string) => void;
}): ReactNode {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const run = (action: ShareAction) =>
    void runShare(action, target, BROWSER).then(
      () => setCopied(action === 'copyMarkdown'),
      (e: unknown) => {
        if (!isShareCancel(e)) onError(e instanceof Error ? e.message : String(e));
      },
    );

  return (
    <DropdownMenu
      alignment={what === 'answer' ? 'start' : 'end'}
      items={shareItems(canShareFiles(shareNavigator())).map((item) => ({
        id: item.id,
        label: item.label,
        icon: ICON[item.id],
        onClick: () => run(item.id),
      }))}
      renderTrigger={(trigger) => (
        <IconButton
          size="sm"
          variant="ghost"
          className="share-button"
          label={shareLabel(what, copied)}
          icon={<Icon icon={copied ? Check : Share} />}
          {...trigger}
        />
      )}
    />
  );
}

function shareNavigator(): ShareNavigator | undefined {
  return (globalThis as { navigator?: ShareNavigator }).navigator;
}

/** Saves a document as a download, under its own name and type. */
export function downloadFile(file: SharedFile): void {
  const url = URL.createObjectURL(new Blob([file.text], { type: `${file.mime};charset=utf-8` }));
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * Puts text on the clipboard. The text may still be on its way from the engine; where the browser takes a promise
 * (ClipboardItem), the write starts inside the click that asked for it, which Safari requires.
 */
async function copyText(text: Promise<string>): Promise<void> {
  const clipboard = navigator.clipboard;
  if (!clipboard) throw new Error('This browser did not let the page copy. Use Download Markdown instead.');
  if (typeof ClipboardItem === 'function' && typeof clipboard.write === 'function') {
    const blob = text.then((t) => new Blob([t], { type: 'text/plain' }));
    return clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
  }
  return clipboard.writeText(await text);
}

const BROWSER: ShareBrowser = {
  copy: copyText,
  download: downloadFile,
  share: (file) => navigator.share({ files: [asFile(file)], title: file.name }),
};
