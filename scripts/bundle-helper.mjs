// Stages dist/helper: a copy of the Node runtime, the production node_modules and the helper entry, in the layout a
// Finder-launched app would ship (issue #116). See docs/desktop/bundling.md for what the spike proves.

import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { productionPackageDirs } from './production-deps.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const helper = join(repo, 'dist', 'helper');
const modules = join(helper, 'node_modules');

rmSync(helper, { recursive: true, force: true });
mkdirSync(modules, { recursive: true });

const nodeSource = chooseNodeBinary(process.argv.slice(2), process.env.QUAIL_HELPER_NODE);
checkStandalone(nodeSource);
stageNode(nodeSource);
stageNodeModules();
copyFileSync(join(repo, 'scripts', 'spike', 'helper-stub.mjs'), join(helper, 'helper.mjs'));
stageRunScript();
printSizes();

/**
 * The Node binary to copy: `--node <path>`, else QUAIL_HELPER_NODE, else the one running this script. The default is
 * only a convenience for the spike: a Homebrew or nvm build links libnode and so cannot run from a bundle.
 */
function chooseNodeBinary(argv, envValue) {
  const flag = argv.indexOf('--node');
  if (flag !== -1 && argv[flag + 1]) return argv[flag + 1];
  return envValue || process.execPath;
}

/**
 * Refuses a Node binary that links anything outside the system: a dylib next to the install (or under Homebrew) would
 * be missing from the bundle and the helper would abort at launch. Only the first otool line is the binary's own name.
 */
function checkStandalone(binary) {
  const lines = execFileSync('otool', ['-L', binary], { encoding: 'utf8' }).split('\n').slice(1);
  for (const line of lines) {
    const lib = line.trim().split(' (compatibility')[0];
    if (!lib) continue;
    if (lib.startsWith('/System/') || lib.startsWith('/usr/lib/')) continue;
    console.error(
      `${binary} links ${lib}, so it can't run from a bundle. Pass --node with an official nodejs.org build (or set QUAIL_HELPER_NODE).`,
    );
    process.exit(1);
  }
}

/** Copies the Node binary into the bundle. */
function stageNode(source) {
  const node = join(helper, 'node');
  cpSync(source, node);
  chmodSync(node, 0o755);
}

/**
 * Copies the production dependency tree (see scripts/production-deps.mjs) under node_modules at the same relative
 * path.
 */
function stageNodeModules() {
  const source = join(repo, 'node_modules');
  for (const dir of productionPackageDirs(repo)) {
    const inside = relative(source, dir);
    cpSync(dir, join(modules, inside), { recursive: true, dereference: true });
  }
}

/** The launch script the app runs. Every path is quoted: the bundle can live under a folder with spaces. */
function stageRunScript() {
  const script = join(helper, 'run.sh');
  writeFileSync(script, '#!/bin/sh\nexec "$(dirname "$0")/node" "$(dirname "$0")/helper.mjs" "$@"\n');
  chmodSync(script, 0o755);
}

function printSizes() {
  const node = sizeKb(join(helper, 'node'));
  const nodeModules = sizeKb(modules);
  const total = sizeKb(helper);
  console.log(`node: ${formatMb(node)} MB`);
  console.log(`node_modules: ${formatMb(nodeModules)} MB`);
  console.log(`total: ${formatMb(total)} MB (${total} KB)`);
  console.log(`staged ${relative(repo, helper) || '.'}${sep}`);
}

/** Size in KB as `du -sk` reports it, which counts allocated blocks the way Finder does. */
function sizeKb(path) {
  const out = execFileSync('du', ['-sk', path], { encoding: 'utf8' });
  return Number(out.split('\t')[0]);
}

function formatMb(kb) {
  return (kb / 1024).toFixed(1);
}
