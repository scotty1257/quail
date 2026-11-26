import { build } from 'esbuild';
import { chmodSync, writeFileSync } from 'node:fs';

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

// The launcher. ESM evaluates a module's static imports before its own code, so NODE_ENV has to be set in a
// separate module before the app (and with it React) is loaded: React's development build is several times
// slower to render.
writeFileSync(
  'dist/quail.js',
  `#!/usr/bin/env node
process.env.NODE_ENV ??= 'production';
await import('./app.js');
`,
);
chmodSync('dist/quail.js', 0o755);
