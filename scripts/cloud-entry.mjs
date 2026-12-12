#!/usr/bin/env node
/**
 * The container's entry point on Fly.io. On the first boot it writes a config to the volume that routes every mode
 * to the cloud model and starts nothing local; then it runs `quail web` and passes SIGTERM and SIGINT on, so a deploy
 * lets the server save every conversation before the machine stops (src/cli/web.ts).
 *
 * Reads QUAIL_CLOUD_MODEL (an OpenRouter model id, such as anthropic/claude-sonnet-5.5) and QUAIL_WEB_ORIGIN.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODES = ['code', 'chat', 'ask', 'fast', 'heavy', 'agent'];

/** A model id or origin goes into TOML as a quoted string: anything that could break out of the quotes is refused. */
function quoted(value, what) {
  if (!/^[\w.:/@+-]+$/.test(value)) throw new Error(`${what} has characters a config value can't hold: ${value}`);
  return `"${value}"`;
}

/** The config.toml the first boot writes: every mode on the cloud model, no local server, memory saved as it goes. */
export function firstBootConfig({ model, origin }) {
  const id = quoted(`openrouter/${model.replace(/^openrouter\//, '')}`, 'QUAIL_CLOUD_MODEL');
  return [
    '# Written by the container on its first boot (scripts/cloud-entry.mjs). Edit it on the volume; it is kept.',
    'startOllama = false',
    'warmup = false',
    '# There is no sandbox-exec on Linux: the container is the boundary, and commands still ask first.',
    'sandbox = false',
    '',
    '[models]',
    ...MODES.map((mode) => `${mode} = ${id}`),
    '',
    '[local]',
    'start = false',
    '',
    '[memory]',
    'capture = "auto"',
    '',
    '[web]',
    `origin = ${quoted(origin, 'QUAIL_WEB_ORIGIN')}`,
    '',
  ].join('\n');
}

/** Writes the first-boot config unless one is already there. True when it wrote one. */
export function writeFirstBootConfig(configDir, settings) {
  const path = join(configDir, 'config.toml');
  if (existsSync(path)) return false;
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path, firstBootConfig(settings));
  return true;
}

function main() {
  const model = process.env.QUAIL_CLOUD_MODEL;
  const origin = process.env.QUAIL_WEB_ORIGIN;
  if (!model || !origin) {
    console.error('Set QUAIL_CLOUD_MODEL and QUAIL_WEB_ORIGIN (fly.toml [env]) before starting quail web.');
    process.exit(1);
  }
  const configDir = process.env.QUAIL_CONFIG_DIR ?? '/data/config';
  if (writeFirstBootConfig(configDir, { model, origin })) console.log(`Wrote the first-boot config to ${configDir}.`);
  for (const dir of [process.env.QUAIL_DATA_DIR, process.env.QUAIL_PROJECTS_DIR, process.env.HOME]) {
    if (dir) mkdirSync(dir, { recursive: true });
  }
  const quail = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'quail.js');
  const child = spawn(process.execPath, [quail, 'web', '--host', '0.0.0.0', '--port', '8080', '--origin', origin], {
    stdio: 'inherit',
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
