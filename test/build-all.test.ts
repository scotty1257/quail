import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs build script with no type declarations.
import { planBuild } from '../scripts/build-all.mjs';

const mac = { platform: 'darwin', hasXcode: true, needsInstall: false };
const commands = (plan: { steps: { command: string; args: string[] }[] }) =>
  plan.steps.map((s) => [s.command, ...s.args].join(' '));
const desktopApp = ['node scripts/desktop-build.mjs', 'node scripts/desktop-package.mjs'];

describe('planBuild', () => {
  it('builds and packages the desktop app on a Mac, which builds the CLI and web client too', () => {
    expect(commands(planBuild([], mac))).toEqual(desktopApp);
  });

  it('builds the desktop app without Xcode: only the SwiftUI app needs it', () => {
    expect(commands(planBuild([], { ...mac, hasXcode: false }))).toEqual(desktopApp);
  });

  it('installs dependencies first when node_modules is stale', () => {
    expect(commands(planBuild([], { ...mac, needsInstall: true }))[0]).toBe('npm ci');
  });

  it('runs the check before building with --check', () => {
    expect(commands(planBuild(['--check'], mac))).toEqual(['npm run check', ...desktopApp]);
  });

  it('builds only the CLI with --no-mac or off macOS, and says why', () => {
    for (const [argv, host] of [
      [['--no-mac'], mac],
      [[], { ...mac, platform: 'linux' }],
    ] as const) {
      const plan = planBuild([...argv], host);
      expect(commands(plan)).toEqual(['node scripts/build.mjs']);
      expect(plan.notes[0]).toMatch(/^Skipped the desktop app/);
    }
  });

  it('adds the SwiftUI app with --swift', () => {
    expect(commands(planBuild(['--swift'], mac))).toEqual([...desktopApp, 'node scripts/build-mac-app.mjs']);
  });

  it('passes --bundle-node through to the SwiftUI app build', () => {
    expect(commands(planBuild(['--bundle-node', '/opt/node'], mac))).toEqual([
      ...desktopApp,
      'node scripts/build-mac-app.mjs --bundle-node /opt/node',
    ]);
  });

  it('lists only what the run builds', () => {
    const cli = ['quail.js', 'app.js', 'desktop-helper.js', 'web'];
    expect(planBuild([], mac).outputs).toEqual([...cli, 'Quail-darwin-arm64']);
    expect(planBuild(['--no-mac'], mac).outputs).toEqual(cli);
    expect(planBuild(['--swift'], mac).outputs).toEqual([...cli, 'Quail-darwin-arm64', 'Quail.app']);
  });

  it('counts a symlink once, not the folder it points at', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    // @ts-expect-error: a plain .mjs build script with no type declarations.
    const { sizeOf } = await import('../scripts/build-all.mjs');
    const root = mkdtempSync(join(tmpdir(), 'size-'));
    mkdirSync(join(root, 'A'));
    writeFileSync(join(root, 'A', 'big'), Buffer.alloc(10_000));
    symlinkSync('A', join(root, 'Current'));
    expect(sizeOf(root)).toBeLessThan(11_000);
  });

  it('refuses arguments it cannot act on', () => {
    expect(planBuild(['--bundle-node'], mac).error).toMatch(/needs the path/);
    expect(planBuild(['--bundle-node', '/n', '--no-mac'], mac).error).toMatch(/not with --no-mac/);
    expect(planBuild(['--swift', '--no-mac'], mac).error).toMatch(/not with --no-mac/);
    expect(planBuild(['--swift'], { ...mac, platform: 'linux' }).error).toMatch(/only on macOS/);
    expect(planBuild(['--swift'], { ...mac, hasXcode: false }).error).toMatch(/needs Xcode/);
    expect(planBuild(['--fast'], mac).error).toMatch(/Unknown option --fast/);
  });
});
