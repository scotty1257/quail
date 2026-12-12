#!/usr/bin/env node
// Checks that every place stating quail's version agrees with package.json, the only one edited by hand.
// Usage: node scripts/sync-version.mjs --check   (exits 1 and names each disagreement)
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The disagreements between package.json and the README banner, the newest versioned CHANGELOG section and the MCP
 * client, one line each; empty when they agree. `override` replaces a file's text, for tests.
 */
export function versionDrift(root, override = {}) {
  const read = (file) => readFileSync(join(root, file), 'utf8');
  const version = JSON.parse(read('package.json')).version;
  const drift = [];
  const banner = (override.readme ?? read('README.md')).match(/quail v(\d+\.\d+\.\d+)/)?.[1];
  if (banner !== version) drift.push(`README banner says v${banner ?? '?'}, package.json says ${version}`);
  const top = (override.changelog ?? read('CHANGELOG.md')).match(/^## \[(\d+\.\d+\.\d+)\]/m)?.[1];
  if (top !== version) drift.push(`CHANGELOG's newest section is ${top ?? 'missing'}, package.json says ${version}`);
  const client = override.client ?? read('src/mcp/client.ts');
  if (!client.includes("clientInfo: { name: 'quail', version: QUAIL_VERSION }"))
    drift.push('src/mcp/client.ts does not announce QUAIL_VERSION as its clientInfo version');
  return drift;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const drift = versionDrift(join(fileURLToPath(import.meta.url), '..', '..'));
  for (const line of drift) console.error(line);
  process.exit(drift.length ? 1 : 0);
}
