import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script with no type declarations.
import { versionDrift } from '../scripts/sync-version.mjs';
import { QUAIL_VERSION } from '../src/version';

describe('version truth', () => {
  it('package.json, the README banner, the CHANGELOG and the MCP client all state one version', () => {
    expect(versionDrift(process.cwd())).toEqual([]);
  });

  it('the MCP client announces the package version rather than a literal', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(QUAIL_VERSION).toBe(pkg.version);
    expect(readFileSync('src/mcp/client.ts', 'utf8')).toMatch(
      /clientInfo: \{ name: 'quail', version: QUAIL_VERSION \}/,
    );
  });

  it('the check script exits 0 on this checkout', () => {
    expect(() => execFileSync('node', ['scripts/sync-version.mjs', '--check'], { stdio: 'pipe' })).not.toThrow();
  });

  it('names each place that disagrees', () => {
    const drift = versionDrift(process.cwd(), {
      readme: '│ quail v0.1.0 │',
      changelog: '## [Unreleased]\n## [0.2.0] - x',
    });
    expect(drift.join('\n')).toMatch(/README/);
    expect(drift.join('\n')).toMatch(/CHANGELOG/);
  });
});
