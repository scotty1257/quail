import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';
import { launcher } from './launcher.mjs';
import { buildLauncher } from './sense-build.mjs';
import { buildMockupFrame, copyWebStatic, webBuildOptions } from './web-build.mjs';
import { WORKERS } from './workers.mjs';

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

// The desktop helper the Mac app spawns: protocol frames on stdout only (see src/engine/main.ts).
await build({
  entryPoints: ['src/engine/main.ts'],
  outfile: 'dist/desktop-helper.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: 'linked',
  logLevel: 'warning',
});

// The engine's worker threads (see scripts/workers.mjs).
for (const { entry, file } of WORKERS)
  await build({
    entryPoints: [entry],
    outfile: `dist/${file}`,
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
await buildMockupFrame('dist/web');

// The screen helper's Swift source, compiled on first use (src/screen/index.ts looks for it beside the bundle).
copyFileSync('src/screen/helper.swift', 'dist/screen-helper.swift');

// The Qwen3-TTS helper's Python source, run as a subprocess (src/voice/tts.ts looks for it beside the bundle).
copyFileSync('src/voice/quail_tts.py', 'dist/quail_tts.py');

// The reference clip and its transcript for the Qwen3-TTS voice (src/voice/tts.ts looks for dist/voice/refined.wav beside the bundle).
mkdirSync('dist/voice', { recursive: true });
copyFileSync('assets/voice/refined.wav', 'dist/voice/refined.wav');
copyFileSync('assets/voice/refined.txt', 'dist/voice/refined.txt');

// On a Mac, what starts an MCP server without quail's permissions (src/sandbox.ts looks for it beside the bundle).
buildLauncher();

// The launcher (see scripts/launcher.mjs for why it is a separate module).
writeFileSync('dist/quail.js', launcher('./app.js'));
chmodSync('dist/quail.js', 0o755);
