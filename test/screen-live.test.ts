import { mkdtempSync, rmSync, statSync } from 'node:fs';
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
      // mkdtemp makes the folder 0700; the screenshot is deleted again whatever happens.
      const dir = mkdtempSync(join(tmpdir(), 'quail-screen-live-'));
      try {
        const out = join(dir, 'screen.png');
        const shot = await takeScreenshot({ out, screen: true, max: 640 }, { helper });
        expect(statSync(out).mode & 0o777).toBe(0o600);
        expect(Math.max(shot.width, shot.height)).toBeLessThanOrEqual(640);
        expect(shot.scale).toBeGreaterThan(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
