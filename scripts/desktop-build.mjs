import { build } from 'esbuild';

// The desktop app, run from the checkout with `npm run desktop`. scripts/build.mjs comes first: it builds the web
// client (dist/web) the quail:// scheme serves, the CAD reader's worker (dist/cad-worker.js) and copies
// dist/screen-helper.swift; the engine finds the last two beside its bundle exactly as dist/app.js does.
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
