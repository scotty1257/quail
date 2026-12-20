import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { type ReactNode, useSyncExternalStore } from 'react';
import { NavArrowLeft, NavArrowRight } from '../icons';
import { tabHistory } from '../pagehistory';

/**
 * Back and forward through the pages this tab has shown, at the left of a conversation's top bar. The desktop app's
 * window has no browser toolbar, so these are its only way back; in a browser they match its own buttons but stop at
 * the first quail page. Each is off when there is nowhere to go. They are the top bar's own items, so its gap spaces
 * them.
 */
export function PageNav(): ReactNode {
  const pages = tabHistory();
  const { canGoBack, canGoForward } = useSyncExternalStore(pages.subscribe, pages.get, pages.get);
  return (
    <>
      <IconButton
        size="sm"
        variant="ghost"
        label="Back"
        tooltip="Back"
        icon={<Icon icon={NavArrowLeft} />}
        isDisabled={!canGoBack}
        onClick={() => pages.back()}
      />
      <IconButton
        size="sm"
        variant="ghost"
        label="Forward"
        tooltip="Forward"
        icon={<Icon icon={NavArrowRight} />}
        isDisabled={!canGoForward}
        onClick={() => pages.forward()}
      />
    </>
  );
}
