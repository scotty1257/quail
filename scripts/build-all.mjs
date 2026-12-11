#!/usr/bin/env node
// Builds every quail artifact in one go: the CLI (dist/quail.js), the desktop helper (dist/desktop-helper.js) and, on
// a Mac with Swift, the app (dist/Quail.app).
//
//   npm run build:all                          install dependencies if needed, then build everything
//   npm run build:all -- --check               run `npm run check` first and stop if it fails
//   npm run build:all -- --no-mac              skip the Mac app
//   npm run build:all -- --bundle-node <node>  a self-contained Mac app carrying its own Node (docs/desktop/bundling.md)
//
// The steps are worked out by planBuild, a pure function, so test/build-all.test.ts can check them without building.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));

/**
 * The steps a build runs, in order, each `{ title, command, args }`, plus `notes` saying what was skipped and why, or
 * `{ error }` when the arguments make no sense. `host` describes the machine: `platform`, whether Xcode is installed
 * (`hasXcode`) and whether node_modules is missing or older than package-lock.json (`needsInstall`).
 */
export function planBuild(argv, host) {
  const options = { check: false, mac: true, bundleNode: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') options.check = true;
    else if (arg === '--no-mac') options.mac = false;
    else if (arg === '--bundle-node') {
      options.bundleNode = argv[++i];
      if (!options.bundleNode) return { error: '--bundle-node needs the path of an official Node binary.' };
    } else return { error: `Unknown option ${arg}. Use --check, --no-mac or --bundle-node <node>.` };
  }
  if (options.bundleNode && !options.mac)
    return { error: '--bundle-node builds the Mac app, so it cannot go with --no-mac.' };

  const steps = [];
  const notes = [];
  if (host.needsInstall) steps.push({ title: 'Installing dependencies (npm ci)', command: 'npm', args: ['ci'] });
  if (options.check) steps.push({ title: 'Checking (npm run check)', command: 'npm', args: ['run', 'check'] });

  const macSkipped = macSkipReason(options, host);
  if (macSkipped) {
    if (options.bundleNode)
      return { error: `--bundle-node needs the Mac app, which can't be built here: ${macSkipped}` };
    notes.push(`Skipped the Mac app: ${macSkipped}`);
    steps.push({ title: 'Building the CLI and desktop helper', command: 'node', args: ['scripts/build.mjs'] });
  } else {
    // build-mac-app.mjs runs scripts/build.mjs itself, so the CLI is built once.
    const args = ['scripts/build-mac-app.mjs'];
    if (options.bundleNode) args.push('--bundle-node', options.bundleNode);
    steps.push({ title: 'Building the CLI, desktop helper and Mac app', command: 'node', args });
  }
  return { steps, notes };
}

/** Why the Mac app can't or shouldn't be built on this host, or undefined when it can. */
function macSkipReason(options, host) {
  if (!options.mac) return '--no-mac was given.';
  if (host.platform !== 'darwin') return 'it builds only on macOS.';
  if (!host.hasXcode) return 'it needs Xcode (the Command Line Tools lack the SwiftUI macro plugin).';
  return undefined;
}

/** What planBuild needs to know about this machine. */
function describeHost() {
  return { platform: process.platform, hasXcode: hasXcode(), needsInstall: needsInstall() };
}

/**
 * True when a full Xcode is available. SwiftUI's property wrappers are macros whose plugin ships only with Xcode, so
 * swift from the Command Line Tools fails on the app. Mirrors how build-mac-app.mjs picks its toolchain.
 */
function hasXcode() {
  if (process.platform !== 'darwin') return false;
  if (process.env.DEVELOPER_DIR) return !process.env.DEVELOPER_DIR.includes('CommandLineTools');
  if (existsSync('/Applications/Xcode.app/Contents/Developer')) return true;
  try {
    const selected = execFileSync('xcode-select', ['-p'], { encoding: 'utf8' }).trim();
    return selected.length > 0 && !selected.includes('CommandLineTools');
  } catch {
    return false;
  }
}

/** True when node_modules is missing or older than package-lock.json, so a fresh clone or a pull builds cleanly. */
function needsInstall() {
  const modules = join(repo, 'node_modules', '.package-lock.json');
  if (!existsSync(modules)) return true;
  return statSync(join(repo, 'package-lock.json')).mtimeMs > statSync(modules).mtimeMs;
}

/** The artifacts in dist/ worth listing at the end, with their sizes. */
function summarise() {
  const dist = join(repo, 'dist');
  const wanted = ['quail.js', 'app.js', 'desktop-helper.js', 'Quail.app'];
  const found = existsSync(dist) ? readdirSync(dist).filter((name) => wanted.includes(name)) : [];
  console.log('\nBuilt:');
  for (const name of wanted.filter((n) => found.includes(n))) {
    console.log(`  dist/${name.padEnd(20)} ${formatSize(sizeOf(join(dist, name)))}`);
  }
  if (found.includes('Quail.app')) console.log(`\nOpen the app with: open "${join(dist, 'Quail.app')}"`);
  console.log('Put `quail` on your PATH with: npm link');
}

function sizeOf(path) {
  const stats = statSync(path);
  if (!stats.isDirectory()) return stats.size;
  return readdirSync(path).reduce((total, name) => total + sizeOf(join(path, name)), 0);
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function main() {
  const plan = planBuild(process.argv.slice(2), describeHost());
  if (plan.error) {
    console.error(plan.error);
    process.exit(2);
  }
  for (const note of plan.notes) console.log(note);
  const started = Date.now();
  for (const step of plan.steps) {
    console.log(`\n=== ${step.title}`);
    try {
      execFileSync(step.command, step.args, { cwd: repo, stdio: 'inherit' });
    } catch {
      console.error(`\nThe build stopped: ${step.title} failed. Its output is above.`);
      process.exit(1);
    }
  }
  summarise();
  console.log(`\nDone in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
