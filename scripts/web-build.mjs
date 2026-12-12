import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The esbuild options for the browser client (web/ → dist/web/app.js and app.css). The client imports only
 * src/interaction, src/desktop/protocol and src/art (the dependency-free art and motion data) from the engine
 * (test/web-build.test.ts holds it to that), so it bundles for the browser with no Node built-ins. It also bundles
 * Astryx: its stylesheets are inlined into app.css, and the neutral theme's Figtree fonts (.woff2) are emitted
 * beside it as files the stylesheet links to.
 */
export function webBuildOptions(outdir) {
  return {
    entryPoints: { app: 'web/src/main.tsx' },
    outdir,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: ['es2022', 'safari17'],
    jsx: 'automatic',
    minify: true,
    sourcemap: 'linked',
    loader: { '.css': 'css', '.woff2': 'file' },
    logLevel: 'warning',
  };
}

/** The files the client serves as they are: the page, the web app manifest and the icon. */
export function copyWebStatic(outdir) {
  mkdirSync(outdir, { recursive: true });
  for (const file of ['index.html', 'manifest.webmanifest', 'icon.svg'])
    copyFileSync(join('web', file), join(outdir, file));
}
