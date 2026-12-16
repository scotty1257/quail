import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LAYER_RULES_MODULE = new URL('../node_modules/@astryxdesign/core/dist/Layer/layerSlideRules.js', import.meta.url);

/**
 * The esbuild options for the browser client (web/ → dist/web/app.js and app.css), and the terminal's 3D viewer
 * window (web/src/viewer-page.tsx → viewer.js and viewer.css, loaded by web/viewer.html and served by
 * src/web/termviewer.ts), a second entry so that page loads only its own script and styles. The client imports only
 * src/interaction, src/desktop/protocol, src/art (the dependency-free art and motion data) and src/model3d (the 3D
 * part and scene, but not src/model3d/read, the file readers) from the engine (test/web-build.test.ts holds it to
 * that), so it bundles for the browser with no Node built-ins. It also bundles Astryx: its stylesheets are inlined
 * into app.css. quail's fonts are not bundled: web/src/fonts.css names them by their served paths (/fonts/…), which
 * stay as written (`external`), and copyWebStatic copies the files there. The microphone's AudioWorklet
 * (web/src/voice/worklet.ts → voice-worklet.js) is a third entry, because a worklet is loaded as a module by path.
 * The Quail app's terminal emulator (web/src/terminal/emulator.ts → terminal.js) is a fourth, which the pane imports
 * by path the first time it opens: app.js carries none of ghostty-web (about 1.3 MB with its WASM, inlined as bytes
 * by the binary loader), and quail web, which never shows a terminal, never fetches it. A separate entry rather than
 * code splitting, because splitting would move code app.js and viewer.js share into chunks the viewer's server
 * (src/web/viewerserver.ts) doesn't serve.
 */
export function webBuildOptions(outdir) {
  return {
    entryPoints: {
      app: 'web/src/main.tsx',
      viewer: 'web/src/viewer-page.tsx',
      'voice-worklet': 'web/src/voice/worklet.ts',
      terminal: 'web/src/terminal/emulator.ts',
    },
    outdir,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: ['es2022', 'safari17'],
    jsx: 'automatic',
    minify: true,
    sourcemap: 'linked',
    loader: { '.css': 'css', '.wasm': 'binary' },
    external: ['/fonts/*'],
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
        'An Astryx upgrade probably moved slideRulesCss or SLIDE_RULES_ID: ' +
        'check the file and the id in web/index.html.',
    );
  }
}

/**
 * The vendored font files in web/fonts, by name: the only files copied to the client's fonts/ folder. Each is a
 * variable woff2 (the family's latin or latin-ext subset), committed with its family's Open Font License, so the
 * build needs no font package and the page fetches nothing from another origin. Instrument Sans and JetBrains Mono
 * are from the Fontsource CDN; Literata is the latin subset Google Fonts serves (v40, one variable file with the opsz
 * and wght axes), taken from the CSS at
 * https://fonts.googleapis.com/css2?family=Literata:opsz,wght@7..72,400..700&display=swap, with the OFL.txt from
 * ofl/literata in google/fonts (https://raw.githubusercontent.com/google/fonts/main/ofl/literata/OFL.txt). Schibsted
 * Grotesk, the chat's face, is from @fontsource-variable/schibsted-grotesk 5.3.1, with that package's OFL.
 */
export const FONT_FILES = [
  'instrument-sans-latin-wght-normal.woff2',
  'instrument-sans-latin-wght-italic.woff2',
  'instrument-sans-latin-ext-wght-normal.woff2',
  'instrument-sans-latin-ext-wght-italic.woff2',
  'literata-latin-wght-normal.woff2',
  'jetbrains-mono-latin-wght-normal.woff2',
  'jetbrains-mono-latin-ext-wght-normal.woff2',
  'schibsted-grotesk-latin-wght-normal.woff2',
  'schibsted-grotesk-latin-ext-wght-normal.woff2',
];

/** The licence texts that travel with the fonts wherever they are copied, as the Open Font License asks. */
export const FONT_LICENSES = [
  'OFL-instrument-sans.txt',
  'OFL-literata.txt',
  'OFL-jetbrains-mono.txt',
  'OFL-schibsted-grotesk.txt',
];

/** Copies one vendored font, stopping the build if the file is not a woff2 (a truncated or replaced download). */
function copyFont(file, outdir) {
  const bytes = readFileSync(join('web', 'fonts', file));
  if (bytes.subarray(0, 4).toString('latin1') !== 'wOF2') throw new Error(`web/fonts/${file} is not a woff2 font.`);
  writeFileSync(join(outdir, 'fonts', file), bytes);
}

/**
 * Removes font files an earlier build left in the client's folder: the neutral theme's Figtree, which esbuild used
 * to emit beside app.css, or a face since dropped from FONT_FILES. dist/web is shipped whole in the packaged app, so
 * a stale font would travel with it. Only regular files named *.woff2, directly in `outdir` or its fonts/ folder.
 */
function removeStaleFonts(outdir) {
  for (const dir of [outdir, join(outdir, 'fonts')]) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.woff2')) continue;
      if (dir !== outdir && FONT_FILES.includes(entry.name)) continue;
      rmSync(join(dir, entry.name));
    }
  }
}

/**
 * The files the client serves as they are (the page, the terminal's viewer page, the script that sets the theme
 * before the first paint, the web app manifest, the icon and the fonts), and the popover rules sheet.
 */
export async function copyWebStatic(outdir) {
  mkdirSync(join(outdir, 'fonts'), { recursive: true });
  removeStaleFonts(outdir);
  for (const file of ['index.html', 'viewer.html', 'theme.js', 'manifest.webmanifest', 'icon.svg'])
    copyFileSync(join('web', file), join(outdir, file));
  for (const file of FONT_FILES) copyFont(file, outdir);
  for (const file of FONT_LICENSES) copyFileSync(join('web', 'fonts', file), join(outdir, 'fonts', file));
  writeFileSync(join(outdir, 'layer-rules.css'), (await layerRulesCss()).css);
}
