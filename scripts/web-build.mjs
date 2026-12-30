import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const LAYER_RULES_MODULE = new URL('../node_modules/@astryxdesign/core/dist/Layer/layerSlideRules.js', import.meta.url);
const KATEX_DIST = fileURLToPath(new URL('../node_modules/katex/dist/', import.meta.url));
const KATEX_LICENSE = fileURLToPath(new URL('../node_modules/katex/LICENSE', import.meta.url));

/**
 * The esbuild options for the browser client (web/ → dist/web/app.js and app.css), and the terminal's 3D viewer
 * window (web/src/viewer-page.tsx → viewer.js and viewer.css, loaded by web/viewer.html and served by
 * src/web/termviewer.ts), a second entry so that page loads only its own script and styles. The client imports only
 * src/interaction, src/engine/protocol, src/art (the dependency-free art and motion data), src/model3d (the 3D
 * part and scene, but not src/model3d/read, the file readers), src/mockup/limits (the mockups' letters, widths and
 * caps, kept apart from the store's zod schemas), src/mockup/picture (a picture's sizes) and src/money (the Money
 * page's types, days and constants) from the engine (test/web-build.test.ts holds it to that), so it
 * bundles for the browser with no Node built-ins. It also bundles Astryx: its stylesheets are inlined
 * into app.css. quail's fonts are not bundled: web/src/fonts.css names them by their served paths (/fonts/…), which
 * stay as written (`external`), and copyWebStatic copies the files there. The microphone's AudioWorklet
 * (web/src/voice/worklet.ts → voice-worklet.js) is a third entry, because a worklet is loaded as a module by path.
 * The Quail app's terminal emulator (web/src/terminal/emulator.ts → terminal.js) is a fourth, which the pane imports
 * by path the first time it opens: app.js carries none of ghostty-web (about 1.3 MB with its WASM, inlined as bytes
 * by the binary loader), and quail web, which never shows a terminal, never fetches it. A separate entry rather than
 * code splitting, because splitting would move code app.js and viewer.js share into chunks the viewer's server
 * (src/web/viewerserver.ts) doesn't serve. Mermaid's flowcharts (web/src/flowchart/draw.ts → flowchart.js) are a
 * fifth, imported by path the first time an answer holds one, for the same reasons. KaTeX's stylesheet (imported by
 * web/src/math.tsx, so app.css alone has it) goes through katexFonts, which points its fonts at /fonts/ too.
 */
export function webBuildOptions(outdir) {
  return {
    entryPoints: {
      app: 'web/src/main.tsx',
      viewer: 'web/src/viewer-page.tsx',
      'voice-worklet': 'web/src/voice/worklet.ts',
      terminal: 'web/src/terminal/emulator.ts',
      flowchart: 'web/src/flowchart/draw.ts',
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
    plugins: [katexFonts()],
    logLevel: 'warning',
  };
}

/**
 * KaTeX's woff2 fonts, by name: copied from the katex package into the client's fonts/ folder beside quail's own,
 * so math typesets with no request to another origin. Read from the package, so they always match its stylesheet.
 */
export const KATEX_FONT_FILES = readdirSync(join(KATEX_DIST, 'fonts'))
  .filter((file) => file.endsWith('.woff2'))
  .sort();

/** KaTeX's MIT licence, copied beside its fonts under this name. */
export const KATEX_LICENSE_FILE = 'LICENSE-katex.txt';

/** One @font-face source list in KaTeX's stylesheet: its woff2, then the woff and ttf fallbacks no browser here needs. */
const KATEX_FONT_SOURCE =
  /src:\s*url\(fonts\/(KaTeX_[\w-]+\.woff2)\) format\("woff2"\),\s*url\([^)]+\.woff\) format\("woff"\),\s*url\([^)]+\.ttf\) format\("truetype"\)/g;

/**
 * KaTeX's stylesheet with each font's sources cut to its woff2 at /fonts/, where copyWebStatic puts it: the path
 * stays as written (`external`), as quail's own faces do, and nothing names the woff and ttf files, which are not
 * shipped. If an upgrade changes how the stylesheet names its fonts, the build stops here instead of shipping math
 * with no fonts.
 */
export function katexCss(css) {
  const named = new Set();
  const rewritten = css.replace(KATEX_FONT_SOURCE, (_, file) => {
    named.add(file);
    return `src: url("/fonts/${file}") format("woff2")`;
  });
  const missing = KATEX_FONT_FILES.filter((file) => !named.has(file));
  if (missing.length > 0 || /url\(fonts\//.test(rewritten))
    throw new Error(
      `KaTeX's stylesheet no longer names its fonts as scripts/web-build.mjs expects (${missing.join(', ') || 'a font is left unrewritten'}). ` +
        'A katex upgrade probably changed katex-swap.css: check KATEX_FONT_SOURCE.',
    );
  return rewritten;
}

/** The esbuild plugin that loads KaTeX's stylesheet through katexCss. */
function katexFonts() {
  return {
    name: 'katex-fonts',
    setup(build) {
      build.onLoad({ filter: /[\\/]katex[\\/]dist[\\/]katex(-swap)?(\.min)?\.css$/ }, (args) => ({
        contents: katexCss(readFileSync(args.path, 'utf8')),
        loader: 'css',
      }));
    },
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
 * build needs no font package and the page fetches nothing from another origin. JetBrains Mono is from the
 * Fontsource CDN; Literata is the latin subset Google Fonts serves (v40, one variable file with the opsz and wght
 * axes), taken from the CSS at https://fonts.googleapis.com/css2?family=Literata:opsz,wght@7..72,400..700&display=swap,
 * with the OFL.txt from ofl/literata in google/fonts
 * (https://raw.githubusercontent.com/google/fonts/main/ofl/literata/OFL.txt). The interface and the messages are in
 * the system's SF Pro, which ships with no file.
 */
export const FONT_FILES = [
  'literata-latin-wght-normal.woff2',
  'jetbrains-mono-latin-wght-normal.woff2',
  'jetbrains-mono-latin-ext-wght-normal.woff2',
];

/** The licence texts that travel with the fonts wherever they are copied, as the Open Font License asks. */
export const FONT_LICENSES = ['OFL-literata.txt', 'OFL-jetbrains-mono.txt'];

/** Copies one font, stopping the build if the file is not a woff2 (a truncated or replaced download). */
function copyFont(from, file, outdir) {
  const bytes = readFileSync(join(from, file));
  if (bytes.subarray(0, 4).toString('latin1') !== 'wOF2') throw new Error(`${join(from, file)} is not a woff2 font.`);
  writeFileSync(join(outdir, 'fonts', file), bytes);
}

/**
 * Removes font files an earlier build left in the client's folder: the neutral theme's Figtree, which esbuild used
 * to emit beside app.css, a face since dropped from FONT_FILES, or the licence of one (OFL-*.txt) since dropped from
 * FONT_LICENSES. dist/web is shipped whole in the packaged app, so a stale font or licence would travel with it. Only
 * regular files: *.woff2 directly in `outdir` or its fonts/ folder, and OFL-*.txt in fonts/.
 */
function removeStaleFonts(outdir) {
  const fonts = join(outdir, 'fonts');
  for (const dir of [outdir, fonts]) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.woff2')) continue;
      if (dir === fonts && (FONT_FILES.includes(entry.name) || KATEX_FONT_FILES.includes(entry.name))) continue;
      rmSync(join(dir, entry.name));
    }
  }
  for (const entry of readdirSync(fonts, { withFileTypes: true })) {
    if (!entry.isFile() || !/^OFL-.+\.txt$/.test(entry.name) || FONT_LICENSES.includes(entry.name)) continue;
    rmSync(join(fonts, entry.name));
  }
}

/**
 * The files the client serves as they are (the page, the terminal's viewer page, the script that sets the theme
 * before the first paint, the web app manifest, the icon, quail's fonts and KaTeX's), and the popover rules sheet.
 */
export async function copyWebStatic(outdir) {
  mkdirSync(join(outdir, 'fonts'), { recursive: true });
  removeStaleFonts(outdir);
  for (const file of ['index.html', 'viewer.html', 'theme.js', 'manifest.webmanifest', 'icon.svg'])
    copyFileSync(join('web', file), join(outdir, file));
  for (const file of FONT_FILES) copyFont(join('web', 'fonts'), file, outdir);
  for (const file of FONT_LICENSES) copyFileSync(join('web', 'fonts', file), join(outdir, 'fonts', file));
  for (const file of KATEX_FONT_FILES) copyFont(join(KATEX_DIST, 'fonts'), file, outdir);
  copyFileSync(KATEX_LICENSE, join(outdir, 'fonts', KATEX_LICENSE_FILE));
  writeFileSync(join(outdir, 'layer-rules.css'), (await layerRulesCss()).css);
}

/** Where mockup-frame.html takes the shell's script: the template holds it exactly once. */
const SHELL_MARKER = '<!--shell-->';

/**
 * The frame page with `code` inlined as its one script, in place of the template's marker. The frame loads no file at
 * all (its policy allows only inline script), so the shell travels inside the page. Code that could end the script
 * element early or start a comment the parser treats specially (`</script` in any case, `<!--`) stops the build, as
 * does a template without exactly one marker.
 */
export function inlineShell(template, code) {
  if (template.split(SHELL_MARKER).length !== 2)
    throw new Error(`web/mockup-frame.html must hold the ${SHELL_MARKER} marker exactly once.`);
  if (/<\/script/i.test(code) || code.includes('<!--'))
    throw new Error('The mockup shell bundle contains </script or <!--, which would break its inline script element.');
  return template.replace(SHELL_MARKER, () => `<script>${code}</script>`);
}

/**
 * Builds the mockup frame page (outdir/mockup-frame.html): web/mockup-frame.html with the shell
 * (web/src/mockup/shell.ts) bundled as an IIFE and inlined. Its own build, not an entry of webBuildOptions, so neither
 * app.js nor viewer.js carries the shell and the frame needs no script file beside it.
 */
export async function buildMockupFrame(outdir) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const result = await build({
    stdin: {
      contents: "import { startShell } from './web/src/mockup/shell.ts'; startShell(window);",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: ['es2022', 'safari17'],
    minify: true,
    legalComments: 'none',
    logLevel: 'warning',
  });
  const code = result.outputFiles[0].text.trim();
  const template = readFileSync(join(root, 'web', 'mockup-frame.html'), 'utf8');
  mkdirSync(outdir, { recursive: true });
  writeFileSync(join(outdir, 'mockup-frame.html'), inlineShell(template, code));
}
