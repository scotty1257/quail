import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSandboxed } from '../src/sandbox';
import { childEnv } from '../src/util/childenv';

const MARK = Symbol.for('quail.launcherNodeEnv');
const g = globalThis as Record<symbol, unknown>;

afterEach(() => {
  delete g[MARK];
  vi.unstubAllEnvs();
});

/** Run a command the way run_command does and return what it printed. */
function output(command: string): Promise<string> {
  const { child } = spawnSandboxed(command, { cwd: process.cwd(), sandbox: false });
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d));
  return new Promise((resolve) => child.on('close', () => resolve(out.trim())));
}

describe('childEnv', () => {
  it("drops the launcher's NODE_ENV, so npm install in a project still installs devDependencies", async () => {
    vi.stubEnv('NODE_ENV', 'production');
    g[MARK] = true;
    expect(childEnv().NODE_ENV).toBeUndefined();
    expect(childEnv({ CI: '1' })).toMatchObject({ CI: '1' });
    expect(await output('echo "node_env=[$NODE_ENV]"')).toBe('node_env=[]');
  });

  it('keeps a NODE_ENV the user set themselves', async () => {
    vi.stubEnv('NODE_ENV', 'staging');
    expect(childEnv().NODE_ENV).toBe('staging');
    expect(await output('echo "node_env=[$NODE_ENV]"')).toBe('node_env=[staging]');
  });
});
