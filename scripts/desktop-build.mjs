import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// The desktop app, run from the checkout with `npm run desktop`. scripts/build.mjs comes first: it builds the web
// client (dist/web) the quail:// scheme serves, the engine's worker threads (scripts/workers.mjs) and what starts an
// MCP server without quail's permissions (dist/quail-disclaim), and copies dist/screen-helper.swift; the engine finds
// the last three beside its bundle exactly as dist/app.js does.
await import('./build.mjs');

const common = { bundle: true, sourcemap: 'linked', logLevel: 'warning' };

// The main process. Packages stay external (node_modules), `electron` among them.
await build({
  ...common,
  entryPoints: ['electron/main.ts'],
  outfile: 'dist/desktop-main.mjs',
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
});

// The preload. A sandboxed preload can require only `electron` and a few built-ins, so everything else is inlined and
// it is CommonJS: a sandboxed preload can't be an ES module.
await build({
  ...common,
  entryPoints: ['electron/preload.ts'],
  outfile: 'dist/desktop-preload.cjs',
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  external: ['electron'],
});

// The engine, forked by the main process as a utility process. Bundled as dist/app.js is.
await build({
  ...common,
  entryPoints: ['electron/engine.ts'],
  outfile: 'dist/desktop-engine.mjs',
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  jsx: 'automatic',
});

// node-pty 1.1.0's npm package ships the macOS prebuild's spawn-helper without its execute bit, and every terminal
// would then fail with "posix_spawnp failed". It is set here, so `npm run desktop` has it and desktop-package.mjs
// copies an executable helper into Quail.app (where it is signed with the app's other native code).
const spawnHelper = fileURLToPath(
  new URL(`../node_modules/node-pty/prebuilds/${process.platform}-${process.arch}/spawn-helper`, import.meta.url),
);
if (existsSync(spawnHelper)) chmodSync(spawnHelper, 0o755);

// The sidebar's Liquid Glass (electron/glass.ts): a Node-API module in Objective-C++, built with the Mac's own clang
// (the Command Line Tools have it; Xcode isn't needed). Node-API is the same in Node and Electron, so the headers of
// the Node running this script will do, and the module needs no rebuild when Electron changes. Its Node symbols are
// left for the process that loads it to supply. Built for macOS 14 and up: it asks for the glass only on macOS 26.
const nodeHeaders = join(dirname(dirname(process.execPath)), 'include', 'node');
execFileSync(
  'clang++',
  [
    '-std=c++17',
    '-ObjC++',
    '-fobjc-arc',
    '-O2',
    '-dynamiclib',
    '-undefined',
    'dynamic_lookup',
    '-mmacosx-version-min=14.0',
    '-arch',
    process.arch === 'x64' ? 'x86_64' : 'arm64',
    '-I',
    nodeHeaders,
    '-framework',
    'AppKit',
    fileURLToPath(new URL('../electron/glass/glass.mm', import.meta.url)),
    '-o',
    fileURLToPath(new URL('../dist/desktop-glass.node', import.meta.url)),
  ],
  { stdio: 'inherit' },
);
