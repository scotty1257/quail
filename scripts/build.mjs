import { chmodSync, copyFileSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';
import { launcher } from './launcher.mjs';
import { copyWebStatic, webBuildOptions } from './web-build.mjs';

// The app bundle. Dependencies stay external (node_modules).
await build({
  entryPoints: ['src/cli.tsx'],
  outfile: 'dist/app.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  jsx: 'automatic',
  sourcemap: 'linked',
  logLevel: 'warning',
});

// The desktop helper the Mac app spawns: protocol frames on stdout only (see src/desktop/main.ts).
await build({
  entryPoints: ['src/desktop/main.ts'],
  outfile: 'dist/desktop-helper.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: 'linked',
  logLevel: 'warning',
});

// The browser client quail web serves (src/web/server.ts reads dist/web).
await build(webBuildOptions('dist/web'));
await copyWebStatic('dist/web');

// The screen helper's Swift source, compiled on first use (src/screen/index.ts looks for it beside the bundle).
copyFileSync('src/screen/helper.swift', 'dist/screen-helper.swift');

// The launcher (see scripts/launcher.mjs for why it is a separate module).
writeFileSync('dist/quail.js', launcher('./app.js'));
chmodSync('dist/quail.js', 0o755);
