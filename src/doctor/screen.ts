import { inTerminalPane } from '../advice';
import { ensureHelper, ScreenError, screenPerms } from '../screen';
import { inDesktopApp } from '../util/inapp';
import type { Check } from './check';

const XCODE = 'xcode-select --install';
const PRIVACY = 'System Settings → Privacy & Security';

/**
 * The screen helper: whether it builds and runs, and whether the app running quail (the terminal, or Quail itself when
 * `inApp`) has the Accessibility and Screen Recording permissions. A warning at worst: the screen tools are optional.
 * The first run compiles the helper, which takes several seconds, so `progress` hears about it first.
 */
export async function screenCheck(
  platform: NodeJS.Platform = process.platform,
  progress?: (line: string) => void,
  inApp = inDesktopApp(),
): Promise<Check> {
  const name = 'Screen control';
  if (platform !== 'darwin') return { name, status: 'ok', detail: 'macOS only — off' };
  let perms: Awaited<ReturnType<typeof screenPerms>>;
  try {
    perms = await screenPerms({
      helper: await ensureHelper({ onBuild: () => progress?.('building the screen helper…') }),
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      name,
      status: 'warn',
      detail: `the screen helper doesn't run: ${message}`,
      fix:
        e instanceof ScreenError && e.code === 'no-swiftc'
          ? `Run ${inApp ? inTerminalPane(XCODE) : `\`${XCODE}\``}`
          : undefined,
    };
  }
  const missing = [
    ...(perms.accessibility ? [] : ['Accessibility']),
    ...(perms.screenRecording ? [] : ['Screen Recording']),
  ];
  if (!missing.length) return { name, status: 'ok', detail: 'helper built · Accessibility on · Screen Recording on' };
  return {
    name,
    status: 'warn',
    detail: `helper built · ${missing.join(' and ')} off`,
    fix: `Turn on ${missing.join(' and ')} for ${inApp ? 'Quail' : 'the terminal app you run quail in'} (${PRIVACY}), then ${inApp ? 'quit and reopen it' : 'restart it'}`,
  };
}
