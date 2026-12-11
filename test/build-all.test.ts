import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs build script with no type declarations.
import { planBuild } from '../scripts/build-all.mjs';

const mac = { platform: 'darwin', hasXcode: true, needsInstall: false };
const commands = (plan: { steps: { command: string; args: string[] }[] }) =>
  plan.steps.map((s) => [s.command, ...s.args].join(' '));

describe('planBuild', () => {
  it('builds the Mac app on a Mac with Xcode, which builds the CLI too', () => {
    expect(commands(planBuild([], mac))).toEqual(['node scripts/build-mac-app.mjs']);
  });

  it('installs dependencies first when node_modules is stale', () => {
    expect(commands(planBuild([], { ...mac, needsInstall: true }))[0]).toBe('npm ci');
  });

  it('runs the check before building with --check', () => {
    expect(commands(planBuild(['--check'], mac))).toEqual(['npm run check', 'node scripts/build-mac-app.mjs']);
  });

  it('builds only the CLI with --no-mac, off macOS or without Xcode, and says why', () => {
    for (const [argv, host] of [
      [['--no-mac'], mac],
      [[], { ...mac, platform: 'linux' }],
      [[], { ...mac, hasXcode: false }],
    ] as const) {
      const plan = planBuild([...argv], host);
      expect(commands(plan)).toEqual(['node scripts/build.mjs']);
      expect(plan.notes[0]).toMatch(/^Skipped the Mac app/);
    }
  });

  it('passes --bundle-node through to the Mac app build', () => {
    expect(commands(planBuild(['--bundle-node', '/opt/node'], mac))).toEqual([
      'node scripts/build-mac-app.mjs --bundle-node /opt/node',
    ]);
  });

  it('refuses arguments it cannot act on', () => {
    expect(planBuild(['--bundle-node'], mac).error).toMatch(/needs the path/);
    expect(planBuild(['--bundle-node', '/n', '--no-mac'], mac).error).toMatch(/cannot go with --no-mac/);
    expect(planBuild(['--bundle-node', '/n'], { ...mac, platform: 'linux' }).error).toMatch(/only on macOS/);
    expect(planBuild(['--fast'], mac).error).toMatch(/Unknown option --fast/);
  });
});
