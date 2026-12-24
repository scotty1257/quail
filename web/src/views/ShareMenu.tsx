import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';

import { type ReactNode, useEffect, useRef, useState } from 'react';
import { type AppIcon, Check, Code, Copy as CopyIcon, Page, ShareAndroid, ShareIos } from '../icons';
import {
  asFile,
  canShareFiles,
  isShareCancel,
  runShare,
  type ShareAction,
  type ShareBrowser,
  ShareCache,
  type SharedFile,
  type ShareNavigator,
  type ShareTarget,
  shareAnnouncement,
  shareItems,
  shareLabel,
} from '../share';

const ICON: Record<ShareAction, AppIcon> = {
  copyMarkdown: CopyIcon,
  downloadMarkdown: Page,
  downloadHtml: Code,
  shareSheet: ShareAndroid,
};

/**
 * The Share menu of one answer or of the whole conversation: a quiet icon button that opens Copy as Markdown, the two
 * downloads and, where the system takes a file, Share…. The menu opens below its button, from the button's own edge
 * towards the page's middle (an answer's button is at the start of its line, the conversation's in the far corner).
 *
 * The documents are made when the menu opens and kept until `version` changes, so a row acts inside the tap that
 * chose it (see PreparedShare). After a copy the button shows a tick and a live region says "Copied". Anything that
 * fails is reported through `onError`, in the engine's own words or, when the browser refused, in quail's (copyText,
 * shareFile), except the owner closing the share sheet. While `busy` the button is disabled and says why: a
 * conversation shared mid-turn would stop before its answer.
 */
export function ShareMenu({
  what,
  target,
  version,
  busy = false,
  onError,
}: {
  what: 'answer' | 'conversation';
  target: ShareTarget;
  /** Changes whenever what is shared does: the answer's Markdown, the conversation's last frame. */
  version: unknown;
  busy?: boolean;
  onError: (message: string) => void;
}): ReactNode {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const cache = useRef<ShareCache>(null);
  cache.current ??= new ShareCache();
  const prepared = () => (cache.current as ShareCache).get(version, target);

  const run = (action: ShareAction) =>
    void runShare(action, prepared(), BROWSER).then(
      () => setCopied(action === 'copyMarkdown'),
      (e: unknown) => {
        if (!isShareCancel(e)) onError(e instanceof Error ? e.message : String(e));
      },
    );

  return (
    <>
      <DropdownMenu
        placement="below"
        alignment={what === 'answer' ? 'start' : 'end'}
        onOpenChange={(open) => {
          // A failure waits for the row that needs the documents; opening the menu alone reports nothing.
          if (open) prepared().documents.catch(() => {});
        }}
        items={shareItems(systemSharesFiles()).map((item) => ({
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
            label={shareLabel(what, busy)}
            tooltip={shareLabel(what, busy)}
            isDisabled={busy}
            icon={<Icon icon={copied ? Check : ShareIos} />}
            {...trigger}
          />
        )}
      />
      <span className="sr-only" role="status" aria-live="polite">
        {shareAnnouncement(copied)}
      </span>
    </>
  );
}

let sharesFiles: boolean | undefined;

/** Whether this browser's share sheet takes a file. It is asked once: the answer can't change while the page is open. */
function systemSharesFiles(): boolean {
  sharesFiles ??= canShareFiles((globalThis as { navigator?: ShareNavigator }).navigator);
  return sharesFiles;
}

/** What a refused copy says. */
export const COPY_NOT_ALLOWED = 'This browser did not let the page copy. Use Download Markdown instead.';

/** What Share… says when the browser would not open its share sheet, as when the tap was too long ago. */
export const SHARE_NOT_OPENED = 'This browser did not open its share sheet. Try again, or use Download HTML instead.';

/** Hands a document to the system's share sheet. The owner closing the sheet is passed on as it is (isShareCancel). */
export async function shareFile(file: SharedFile): Promise<void> {
  try {
    await navigator.share({ files: [asFile(file)], title: file.name });
  } catch (e) {
    throw isShareCancel(e) ? e : new Error(SHARE_NOT_OPENED);
  }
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
 * Puts text on the clipboard. Text that is already here is written at once. Text still on its way from the engine
 * goes in as a promise where the browser takes one (ClipboardItem), so the write still starts inside the tap, which
 * Safari requires. A message's own Copy button uses it too. A refusal is COPY_NOT_ALLOWED, not the browser's own words
 * ("Failed to execute 'writeText' on 'Clipboard'"), unless the text itself never came: then it is the engine's reason.
 */
export async function copyText(text: string | Promise<string>): Promise<void> {
  try {
    await writeClipboard(text);
  } catch {
    await text;
    throw new Error(COPY_NOT_ALLOWED);
  }
}

async function writeClipboard(text: string | Promise<string>): Promise<void> {
  const { clipboard } = navigator;
  if (typeof text === 'string') return clipboard.writeText(text);
  if (typeof ClipboardItem === 'function' && typeof clipboard.write === 'function') {
    const blob = text.then((t) => new Blob([t], { type: 'text/plain' }));
    return clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
  }
  return clipboard.writeText(await text);
}

const BROWSER: ShareBrowser = {
  copy: copyText,
  download: downloadFile,
  share: shareFile,
};
