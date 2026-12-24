import type { Input, WebContents } from 'electron';

/** Whether a key is the shortcut of the menu's Allow Once: Command+Return, or Ctrl+Enter where there is no Command. */
function isAllowKey(input: Input, platform: NodeJS.Platform): boolean {
  return input.key === 'Enter' && (platform === 'darwin' ? input.meta : input.control);
}

/**
 * Drops the repeats of a held Command+Return before the page, a mockup's frame or the menu gets them. With the focus in
 * a mockup the menu's Allow Once has the key, and says nothing of repeats: from a mockup that stood still for a second
 * they came late enough to pass for new presses, and allowed the next call too.
 *
 * Only a repeat that the system marks is dropped. The page still judges what the menu sends by time (allowFromMenu in
 * web/src/approval.ts), for a repeat that comes some other way.
 */
export function ignoreHeldAllow(contents: Pick<WebContents, 'on'>, platform: NodeJS.Platform = process.platform): void {
  contents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.isAutoRepeat && isAllowKey(input, platform)) event.preventDefault();
  });
}
