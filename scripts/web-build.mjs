import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LAYER_RULES_MODULE = new URL('../node_modules/@astryxdesign/core/dist/Layer/layerSlideRules.js', import.meta.url);

/**
 * The esbuild options for the browser client (web/ → dist/web/app.js and app.css), and the terminal's 3D viewer
 * window (web/src/viewer-page.tsx → viewer.js and viewer.css, loaded by web/viewer.html and served by
 * src/web/termviewer.ts), a second entry so that page loads only its own script and styles. The client imports only
 * src/interaction, src/desktop/protocol, src/art (the dependency-free art and motion data) and src/model3d (the 3D
 * part and scene, but not src/model3d/read, the file readers) from the engine (test/web-build.test.ts holds it to
 * that), so it bundles for the browser with no Node built-ins. It also bundles
 * Astryx: its stylesheets are inlined into app.css, and the neutral theme's Figtree fonts (.woff2) are emitted
 * beside it as files the stylesheet links to.
 */
export function webBuildOptions(outdir) {
  return {
    entryPoints: { app: 'web/src/main.tsx', viewer: 'web/src/viewer-page.tsx' },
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

/**
 * Astryx's popover placement rules (the @position-try fallbacks that let a menu flip or slide near a window edge).
 * Astryx would inject them as an inline <style>, which the page's `style-src 'self'` refuses, so the build writes
 * them to a file and web/index.html links it under the id Astryx checks before injecting. The module is not in the
 * package's exports map, so it is imported by path; if an upgrade moves it or its exports, the build stops here.
 */
async function layerRulesCss() {
  try {
    const { slideRulesCss, SLIDE_RULES_ID } = await import(LAYER_RULES_MODULE.href);
    if (typeof slideRulesCss !== 'function' || typeof SLIDE_RULES_ID !== 'string') throw new Error('exports changed');
    return { css: slideRulesCss(), id: SLIDE_RULES_ID };
  } catch (error) {
    throw new Error(
      `Cannot load Astryx's popover rules from @astryxdesign/core/dist/Layer/layerSlideRules.js (${error.message}). ` +
        'An Astryx upgrade probably moved slideRulesCss or SLIDE_RULES_ID: check the file and the id in web/index.html.',
    );
  }
}

/**
 * The files the client serves as they are (the page, the terminal's viewer page, the web app manifest and the icon),
 * and the popover rules sheet.
 */
export async function copyWebStatic(outdir) {
  mkdirSync(outdir, { recursive: true });
  for (const file of ['index.html', 'viewer.html', 'manifest.webmanifest', 'icon.svg'])
    copyFileSync(join('web', file), join(outdir, file));
  writeFileSync(join(outdir, 'layer-rules.css'), (await layerRulesCss()).css);
}
