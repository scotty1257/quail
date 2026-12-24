import { EventEmitter } from 'node:events';
import type { Input, WebContents } from 'electron';
import { describe, expect, it } from 'vitest';
import { ignoreHeldAllow } from '../electron/heldallow';
import { type MenuCommand, menuTemplate } from '../electron/menu';

const COMMAND_RETURN: Partial<Input> = { type: 'keyDown', key: 'Enter', meta: true };
const CONTROL_ENTER: Partial<Input> = { type: 'keyDown', key: 'Enter', control: true };

/**
 * A window with a mockup's frame focused, which gives every Command+Return back to the app's menu, and what the menu
 * sent for them. As Electron does, it tells the main process of each key first, and drops one that is refused there.
 */
function appWindow(platform: NodeJS.Platform) {
  const contents = new EventEmitter();
  ignoreHeldAllow(contents as unknown as Pick<WebContents, 'on'>, platform);
  const sent: MenuCommand[] = [];
  const focused = { sessionId: 's', canStop: true, approvalWaiting: true };
  const items = menuTemplate({ recent: [], focused }, platform, (c) => sent.push(c)).flatMap((menu) =>
    Array.isArray(menu.submenu) ? menu.submenu : [],
  );
  const allowOnce = items.find((item) => item.label === 'Allow Once')?.click as unknown as () => void;
  /** Whether the key goes on to the page, its frames and the menu. */
  const press = (input: Partial<Input>): boolean => {
    let refused = false;
    contents.emit('before-input-event', { preventDefault: () => (refused = true) }, { isAutoRepeat: false, ...input });
    if (!refused) allowOnce();
    return !refused;
  };
  return { sent, press };
}

describe('a held Command+Return in the app', () => {
  it.each([
    ['darwin', COMMAND_RETURN],
    ['linux', CONTROL_ENTER],
  ] as const)('chooses Allow Once in the menu once, however late its repeats come: %s', (platform, key) => {
    const { sent, press } = appWindow(platform);
    press(key);
    for (let n = 0; n < 5; n++) press({ ...key, isAutoRepeat: true });
    expect(sent.map((c) => typeof c === 'object' && c.kind)).toEqual(['allowOnce']);
    // Let go and pressed again.
    press(key);
    expect(sent).toHaveLength(2);
  });

  it('leaves every other key alone, held or not', () => {
    const { press } = appWindow('darwin');
    const held: Partial<Input>[] = [
      { type: 'keyDown', key: 'Enter' },
      { type: 'keyDown', key: 'Enter', shift: true },
      CONTROL_ENTER,
      { type: 'keyDown', key: 'Backspace', meta: true },
      { type: 'keyDown', key: 'a' },
      { type: 'keyUp', key: 'Enter', meta: true },
    ];
    for (const key of held) expect(press({ ...key, isAutoRepeat: true }), JSON.stringify(key)).toBe(true);
  });
});
