import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureHelper, listApps, listWindows, readTree, screenPerms, takeScreenshot } from '../src/screen';

/**
 * Builds the real Swift helper and reads the real desktop: run with QUAIL_LIVE_SCREEN=1 on the Mac. Read-only: it
 * never clicks, types or changes focus. The build goes to the test's temp data folder.
 */
afterEach(() => {
  vi.unstubAllEnvs();
});

describe.skipIf(process.env.QUAIL_LIVE_SCREEN !== '1')('the screen helper, live', () => {
  it('builds, lists apps and windows, reads a tree and takes a screenshot', { timeout: 300_000 }, async () => {
    vi.stubEnv('QUAIL_SCREEN_HELPER', '');
    const helper = await ensureHelper();
    const perms = await screenPerms({ helper });
    const apps = await listApps({ helper });
    expect(apps.some((a) => a.bundleId === 'com.apple.finder')).toBe(true);
    const windows = await listWindows({ helper });
    expect(Array.isArray(windows)).toBe(true);
    if (perms.accessibility) {
      const front = apps.find((a) => a.frontmost) ?? apps[0];
      const tree = await readTree({ pid: front.pid, max: 50 }, { helper }).catch(() => undefined);
      if (tree) expect(tree.elements.length).toBeLessThanOrEqual(50);
    }
    if (perms.screenRecording) {
      const out = join(mkdtempSync(join(tmpdir(), 'quail-screen-live-')), 'screen.png');
      const shot = await takeScreenshot({ out, screen: true, max: 640 }, { helper });
      expect(existsSync(out)).toBe(true);
      expect(Math.max(shot.width, shot.height)).toBeLessThanOrEqual(640);
      expect(shot.scale).toBeGreaterThan(0);
    }
  });
});
