import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { SLIDE_RULES_ID, slideRulesCss } from '../node_modules/@astryxdesign/core/dist/Layer/layerSlideRules.js';
// @ts-expect-error: the same script; its KaTeX font list and stylesheet rewrite.
import * as katexBuild from '../scripts/web-build.mjs';
// @ts-expect-error: a plain .mjs build script with no type declarations.
import { copyWebStatic, FONT_FILES, FONT_LICENSES, webBuildOptions } from '../scripts/web-build.mjs';
import { resolveStatic } from '../src/web/static';
import { VIEWER_FONT_PATHS } from '../src/web/viewerserver';

const { KATEX_FONT_FILES, KATEX_LICENSE_FILE, katexCss } = katexBuild as {
  KATEX_FONT_FILES: string[];
  KATEX_LICENSE_FILE: string;
  katexCss: (css: string) => string;
};
const { buildMockupFrame, inlineShell } = katexBuild as {
  buildMockupFrame: (outdir: string) => Promise<void>;
  inlineShell: (template: string, code: string) => string;
};
const ROOT = join(__dirname, '..');
const WEB = join(ROOT, 'web', 'src');

/**
 * Packages the browser client may use (src/art is dependency-free, so it adds none): React to draw, zod through the
 * protocol schemas, marked for Markdown, Astryx for the components and the neutral theme, and Iconoir for the app's
 * own icons (web/src/icons.ts); three draws the 3D viewer's part with WebGL;
 * ghostty-web (and its WASM) is the Quail app's terminal emulator, imported by web/src/terminal/emulator.ts alone;
 * KaTeX (and its stylesheet) typesets math in answers, imported by web/src/math.tsx;
 * Mermaid draws flowcharts, imported by web/src/flowchart/draw.ts alone.
 */
const PACKAGES = new Set([
  'three',
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  'zod',
  'marked',
  'iconoir-react',
  'ghostty-web',
  'ghostty-web/ghostty-vt.wasm',
  'katex',
  'katex/dist/katex-swap.css',
  '@mermaid-js/mermaid-base',
  '@mermaid-js/diagram-flowchart',
]);
const isAllowedPackage = (spec: string) =>
  PACKAGES.has(spec) || spec.startsWith('@astryxdesign/core/') || spec === '@astryxdesign/theme-neutral/built';

/**
 * src/model3d is shared with the client (the part's types, the scene, the camera), but src/model3d/read parses files
 * with Node's fs and stays on the engine: parsing never happens in the browser.
 */
const isBrowserModel3d = (target: string) =>
  target.startsWith('src/model3d/') && target !== 'src/model3d/read' && !target.startsWith('src/model3d/read/');

/**
 * The ways Astryx's code can put a style on the page at run time: a <style> element made by hand or through JSX, or an
 * inline style attribute set from script. The page's style-src 'self' refuses all of them.
 */
const STYLE_WRITER = /createElement\(['"]style['"]\)|setAttribute\(['"]style['"]|jsxs?\(['"]style['"]/;

describe('the browser client', () => {
  it('bundles for the browser without Node built-ins', async () => {
    const result = await build({
      ...webBuildOptions(join(ROOT, 'dist', 'web')),
      write: false,
      metafile: true,
      logLevel: 'silent',
    });
    const names = (result.outputFiles ?? []).map((f) => f.path.split('/').pop());
    expect(names).toEqual(expect.arrayContaining(['app.js']));
    expect(result.errors).toEqual([]);
    // zod's object parsers probe for eval (guarded by its `jitless` setting), which the page's script-src refuses: a
    // value imported from a module that builds zod schemas, such as src/model3d/scene.ts, brings that probe in.
    const app = result.outputFiles?.find((f) => f.path.endsWith('app.js'))?.text ?? '';
    expect(app.includes('jitless'), "the page's code carries zod's eval probe").toBe(false);
    // The terminal's viewer window is a second entry, with its own script and styles and the same limits.
    expect(names).toEqual(expect.arrayContaining(['viewer.js', 'viewer.css']));
    const viewer = result.outputFiles?.find((f) => f.path.endsWith('/viewer.js'))?.text ?? '';
    expect(viewer.includes('jitless'), "the viewer page's code carries zod's eval probe").toBe(false);
    // The microphone's AudioWorklet is a module of its own, loaded by path from the page's origin: it must stand
    // alone, with nothing imported, since a worklet's scope has no page around it.
    expect(names).toEqual(expect.arrayContaining(['voice-worklet.js']));
    const worklet = result.outputFiles?.find((f) => f.path.endsWith('/voice-worklet.js'))?.text ?? '';
    expect(worklet).toContain('registerProcessor');
    expect(worklet).not.toMatch(/\bimport\b|\brequire\(/);
    // The Quail app's terminal emulator is an entry of its own, loaded by path when a pane opens: the page's script
    // carries none of it, and it stands alone with its WASM inside, since nothing else serves the file.
    expect(names).toEqual(expect.arrayContaining(['terminal.js']));
    expect(app).not.toMatch(/ghostty/i);
    const terminal = result.outputFiles?.find((f) => f.path.endsWith('/terminal.js'))?.text ?? '';
    expect(terminal).toMatch(/export\s*\{[^}]*\bcreateEmulator\b/);
    const terminalOutput = Object.entries(result.metafile?.outputs ?? {}).find(([path]) =>
      path.endsWith('terminal.js'),
    );
    expect(terminalOutput?.[1].imports).toEqual([]);
    // Mermaid's flowcharts are one too, loaded by path when an answer holds one, by quail web and the app alike.
    const flowchart = result.outputFiles?.find((f) => f.path.endsWith('/flowchart.js'))?.text ?? '';
    expect(flowchart).toMatch(/export\s*\{[^}]*\bdrawFlowchart\b/);
    const outputs = Object.entries(result.metafile?.outputs ?? {});
    expect(outputs.find(([path]) => path.endsWith('/flowchart.js'))?.[1].imports).toEqual([]);
    const carriers = outputs.filter(([, o]) => Object.keys(o.inputs).some((input) => input.includes('@mermaid-js/')));
    expect(carriers.map(([path]) => path.split('/').pop())).toEqual(['flowchart.js']);
  });

  it('imports Mermaid from the flowchart drawer alone', () => {
    const files = readdirSync(WEB, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
    const users = files.filter((f) => /from '@mermaid-js/.test(readFileSync(join(WEB, f), 'utf8')));
    expect(users).toEqual(['flowchart/draw.ts']);
  });

  it('imports ghostty-web from the emulator adapter alone', () => {
    const files = readdirSync(WEB, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
    const users = files.filter((f) => /from 'ghostty-web/.test(readFileSync(join(WEB, f), 'utf8')));
    expect(users).toEqual(['terminal/emulator.ts']);
  });

  it("keeps the terminal's viewer page to its own files, with no inline script or style", () => {
    const html = readFileSync(join(ROOT, 'web', 'viewer.html'), 'utf8');
    expect(html).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=/i);
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
    expect(scripts.map((m) => m[1].trim())).toEqual(['']);
    expect(scripts.map((m) => /src="([^"]+)"/.exec(m[0])?.[1])).toEqual(['/viewer.js']);
    const sheets = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/g)].map(
      (m) => /href="([^"]+)"/.exec(m[0])?.[1],
    );
    expect(sheets).toEqual(['/viewer.css', '/layer-rules.css']);
  });

  it("names in viewer.css exactly the font paths the viewer's server serves without the cookie, and copies them all", async () => {
    const result = await build({ ...webBuildOptions(join(ROOT, 'dist', 'web')), write: false, logLevel: 'silent' });
    const css = result.outputFiles?.find((f) => f.path.endsWith('/viewer.css'))?.text ?? '';
    const urls = [...css.matchAll(/url\(["']?([^"')]+)["']?\)/g)]
      .map((m) => m[1])
      .filter((u) => !u.startsWith('data:'));
    expect(new Set(urls)).toEqual(VIEWER_FONT_PATHS);
    expect([...VIEWER_FONT_PATHS].sort()).toEqual((FONT_FILES as string[]).map((f) => `/fonts/${f}`).sort());
  });

  it('imports only from src/interaction, src/engine/protocol, src/art, src/autonomy/said, words, offer, starters and numbers, src/doorbell/types, src/mail/address, src/store/match, src/util/count, src/util/duration, src/util/exif, src/util/flowchart, src/util/latex, src/util/literalmarkdown, src/util/mathsyntax, src/util/mdtext, src/util/modelname, src/util/text, src/model3d (not its readers), src/mockup/limits, src/mockup/picture and src/money (its types, dates, figures, extremes, cells and csv), and the packages it needs', () => {
    const files = readdirSync(WEB, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    const stray: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(WEB, file), 'utf8');
      for (const [, spec] of text.matchAll(/(?:from |import\()'([^']+)'/g)) {
        if (spec.startsWith('.')) {
          const target = normalize(join('web/src', dirname(file), spec));
          const allowed =
            target.startsWith('web/src') ||
            target.startsWith('src/interaction/') ||
            target.startsWith('src/engine/protocol') ||
            target.startsWith('src/art/') ||
            // The times of a card as the engine says them (a countdown, a day): it imports src/util/count and text.
            target === 'src/autonomy/said' ||
            // A standing yes in the words the desk gives it, so the page can say what a starter at a place would give
            // before the owner presses Allow (spec-autonomy 5.1). Pure: src/autonomy's other pure files, and
            // src/mail/address, which imports nothing. The desk compares what the owner read with its own words.
            target === 'src/autonomy/words' ||
            target === 'src/autonomy/offer' ||
            target === 'src/autonomy/starters' ||
            target === 'src/autonomy/numbers' ||
            // What a phone's passkey signs (signedText) and the doorbell's types: the page must build the very text
            // the Mac checks. It imports only a type of src/autonomy/effect.
            target === 'src/doorbell/types' ||
            target === 'src/mail/address' ||
            target === 'src/store/match' ||
            target === 'src/util/count' ||
            target === 'src/util/duration' ||
            target === 'src/util/exif' ||
            // Which code blocks are flowcharts, by the terminal's rule. It imports nothing.
            target === 'src/util/flowchart' ||
            // Math as plain Unicode, for a copied table's cells. It imports nothing.
            target === 'src/util/latex' ||
            // Imports marked, which the page has, and src/util/text, which imports nothing.
            target === 'src/util/literalmarkdown' ||
            target === 'src/util/mathsyntax' ||
            target === 'src/util/mdtext' ||
            // Imports nothing: a model's name, which the engine's sentences spell as the page does.
            target === 'src/util/modelname' ||
            target === 'src/util/text' ||
            // The mockups' limits and picture sizes only: src/mockup/store builds zod schemas, whose eval probe the
            // page refuses. picture.ts imports limits alone.
            target === 'src/mockup/limits' ||
            target === 'src/mockup/picture' ||
            // What the Money page is sent, and the calendar both sides count by. None imports a Node built-in or a
            // package. cells.ts reads a date of a statement in the question about it, as the engine will, and csv.ts
            // names its columns.
            ['types', 'dates', 'figures', 'extremes', 'cells', 'csv'].includes(target.replace('src/money/', '')) ||
            isBrowserModel3d(target);
          if (!allowed) stray.push(`${file} → ${spec}`);
        } else if (!isAllowedPackage(spec)) stray.push(`${file} → ${spec}`);
      }
    }
    expect(stray).toEqual([]);
  });

  it('lets the client import src/model3d, whose shared files import no Node built-ins, but not its readers', () => {
    expect(['src/model3d/part', 'src/model3d/scene'].every(isBrowserModel3d)).toBe(true);
    expect(['src/model3d/read', 'src/model3d/read/stl', 'src/model3d'].some(isBrowserModel3d)).toBe(false);
    const dir = join(ROOT, 'src', 'model3d');
    const shared = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(shared.length).toBeGreaterThan(0);
    const nodeImports = shared.filter((f) => /from 'node:|import\('node:/.test(readFileSync(join(dir, f), 'utf8')));
    expect(nodeImports).toEqual([]);
  });

  it('has no purple left in the web or the terminal', () => {
    const OLD_PURPLE = /#(7c3aed|b794f6|e879f9|c026d3)/i;
    const SOURCE = /\.(ts|tsx|css|html|js|mjs)$/;
    const roots = [join(ROOT, 'src'), join(ROOT, 'web', 'src')];
    const hits: string[] = [];
    for (const root of roots) {
      for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => SOURCE.test(f))) {
        if (OLD_PURPLE.test(readFileSync(join(root, file), 'utf8'))) hits.push(`${root}/${file}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("ships Astryx's popover placement rules as a file, because the page's policy refuses the injected style", async () => {
    const outdir = mkdtempSync(join(tmpdir(), 'quail-web-static-'));
    try {
      await copyWebStatic(outdir);
      expect(readFileSync(join(outdir, 'layer-rules.css'), 'utf8')).toBe(slideRulesCss());
    } finally {
      rmSync(outdir, { recursive: true, force: true });
    }
  });

  it('leaves the font paths in app.css as written and bundles no font file, so the page loads them from /fonts/', async () => {
    const result = await build({ ...webBuildOptions(join(ROOT, 'dist', 'web')), write: false, logLevel: 'silent' });
    const outputs = result.outputFiles ?? [];
    expect(outputs.filter((f) => f.path.endsWith('.woff2'))).toEqual([]);
    const css = outputs.find((f) => f.path.endsWith('app.css'))?.text ?? '';
    const urls = [...css.matchAll(/url\(["']?([^"')]+)["']?\)/g)]
      .map((m) => m[1])
      .filter((u) => !u.startsWith('data:'));
    expect(urls.sort()).toEqual([...FONT_FILES, ...KATEX_FONT_FILES].map((f) => `/fonts/${f}`).sort());
    // Astryx's Figtree is no longer shipped: every component reads quail's faces through the tokens.
    expect(css).not.toMatch(/@font-face\s*\{[^}]*Figtree/);
    expect(css).toContain('Literata');
  });

  it('copies exactly the vendored fonts, their licences and the theme script, and the server serves them', async () => {
    const outdir = realpathSync(mkdtempSync(join(tmpdir(), 'quail-web-static-')));
    try {
      await copyWebStatic(outdir);
      expect(readdirSync(join(outdir, 'fonts')).sort()).toEqual(
        [...FONT_FILES, ...FONT_LICENSES, ...KATEX_FONT_FILES, KATEX_LICENSE_FILE].sort(),
      );
      for (const file of KATEX_FONT_FILES as string[]) {
        expect(
          readFileSync(join(outdir, 'fonts', file)).equals(
            readFileSync(join(ROOT, 'node_modules/katex/dist/fonts', file)),
          ),
        ).toBe(true);
        expect(resolveStatic(outdir, `/fonts/${file}`)).toMatchObject({
          ok: true,
          contentType: 'font/woff2',
          cacheControl: 'public, max-age=86400',
        });
      }
      for (const file of FONT_FILES as string[]) {
        expect(readFileSync(join(outdir, 'fonts', file)).equals(readFileSync(join(ROOT, 'web', 'fonts', file)))).toBe(
          true,
        );
        expect(resolveStatic(outdir, `/fonts/${file}`)).toEqual({
          ok: true,
          file: join(outdir, 'fonts', file),
          contentType: 'font/woff2',
          cacheControl: 'public, max-age=86400',
        });
      }
      expect(resolveStatic(outdir, '/theme.js')).toMatchObject({
        ok: true,
        contentType: 'text/javascript; charset=utf-8',
      });
      // The fonts folder is no way out of the client's root, and a font that is not there is not the page.
      expect(resolveStatic(outdir, '/fonts/../../etc/passwd')).toMatchObject({ ok: false, status: 400 });
      expect(resolveStatic(outdir, '/fonts/%2e%2e/index.html')).toMatchObject({ ok: false, status: 400 });
      expect(resolveStatic(outdir, '/fonts/missing.woff2')).toMatchObject({ ok: false, status: 404 });
    } finally {
      rmSync(outdir, { recursive: true, force: true });
    }
  });

  it('clears font files an earlier build left in its output, and nothing else there', async () => {
    const outdir = realpathSync(mkdtempSync(join(tmpdir(), 'quail-web-static-')));
    try {
      mkdirSync(join(outdir, 'fonts', 'keep'), { recursive: true });
      mkdirSync(join(outdir, 'folder.woff2'));
      // The neutral theme's Figtree, as the build before this one emitted it beside app.css.
      for (const stale of ['figtree-latin-400-normal-ABCDEFGH.woff2', 'fonts/old-face.woff2'])
        writeFileSync(join(outdir, stale), 'wOF2');
      for (const kept of ['app.js.map', 'notes.woff2.txt', 'other.woff', 'fonts/keep/nested.woff2', 'fonts/README.txt'])
        writeFileSync(join(outdir, kept), 'x');
      await copyWebStatic(outdir);
      const all = (readdirSync(outdir, { recursive: true, encoding: 'utf8' }) as string[]).sort();
      expect(all.filter((f) => f.endsWith('.woff2') && !f.startsWith('folder')).sort()).toEqual(
        [...[...FONT_FILES, ...KATEX_FONT_FILES].map((f) => `fonts/${f}`), 'fonts/keep/nested.woff2'].sort(),
      );
      for (const kept of ['app.js.map', 'notes.woff2.txt', 'other.woff', 'fonts/README.txt', 'folder.woff2'])
        expect(all, kept).toContain(kept);
    } finally {
      rmSync(outdir, { recursive: true, force: true });
    }
  });

  it('clears the licence of a face since dropped, and keeps every licence still shipped', async () => {
    const outdir = realpathSync(mkdtempSync(join(tmpdir(), 'quail-web-static-')));
    try {
      mkdirSync(join(outdir, 'fonts'), { recursive: true });
      // The licences of the interface and chat faces an earlier build shipped, before SF Pro replaced them.
      for (const stale of ['OFL-instrument-sans.txt', 'OFL-schibsted-grotesk.txt'])
        writeFileSync(join(outdir, 'fonts', stale), 'SIL OPEN FONT LICENSE');
      writeFileSync(join(outdir, 'fonts', 'README.txt'), 'x');
      await copyWebStatic(outdir);
      const fonts = readdirSync(join(outdir, 'fonts'));
      expect(fonts.filter((f) => f.endsWith('.txt')).sort()).toEqual(
        [...FONT_LICENSES, KATEX_LICENSE_FILE, 'README.txt'].sort(),
      );
    } finally {
      rmSync(outdir, { recursive: true, force: true });
    }
  });

  it("ships KaTeX's woff2 fonts, every one its stylesheet names", () => {
    expect(KATEX_FONT_FILES.length).toBeGreaterThan(10);
    expect(KATEX_FONT_FILES.every((f) => /^KaTeX_[\w-]+\.woff2$/.test(f))).toBe(true);
    const css = readFileSync(join(ROOT, 'node_modules/katex/dist/katex-swap.css'), 'utf8');
    const out = katexCss(css);
    expect(out).not.toMatch(/\.woff\)|\.ttf\)|url\(fonts\//);
    expect(out).toContain('src: url("/fonts/KaTeX_Main-Regular.woff2") format("woff2")');
  });

  it("stops the build when KaTeX's stylesheet no longer names its fonts as expected", () => {
    const css = readFileSync(join(ROOT, 'node_modules/katex/dist/katex-swap.css'), 'utf8');
    expect(() => katexCss(css.replaceAll('format("truetype")', 'format("opentype")'))).toThrow(/KATEX_FONT_SOURCE/);
    expect(() => katexCss('.katex { color: inherit; }')).toThrow(/KaTeX_/);
  });

  it('names no loader for font files, since none is bundled', () => {
    // .wasm is the terminal emulator's WASM, inlined into terminal.js as bytes.
    expect(webBuildOptions('out').loader).toEqual({ '.css': 'css', '.wasm': 'binary' });
    expect(webBuildOptions('out').external).toEqual(['/fonts/*']);
  });

  it("links that file under the id Astryx looks for, so it doesn't inject its own", () => {
    const html = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8');
    const links = [...html.matchAll(/<link\b[^>]*>/g)].map((m) => m[0]);
    const link = links.find((l) => l.includes(`id="${SLIDE_RULES_ID}"`));
    expect(link).toContain('rel="stylesheet"');
    expect(link).toContain('href="/layer-rules.css"');
  });

  it("ships Astryx's scroll-anchoring rule in app.css and marks that link, because the injected style is refused", () => {
    const source = readFileSync(
      join(ROOT, 'node_modules/@astryxdesign/core/dist/privateAttributes/scrollAnchoring.stylex.js'),
      'utf8',
    );
    const attribute = /const SCROLL_ANCHORING = '([^']+)'/.exec(source)?.[1];
    const off = /const OFF = '([^']+)'/.exec(source)?.[1];
    const rule = /const RULE = '([^']+)'/.exec(source)?.[1];
    expect(attribute).toBe('data-astryx-scroll-anchoring');
    expect(off).toBe('off');
    expect(rule).toBe('rule');
    expect(source).toContain('{overflow-anchor:none !important}');
    const css = readFileSync(join(WEB, 'astryx.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\s+/g, '');
    expect(css).toContain(`[${attribute}="${off}"]{overflow-anchor:none!important;}`);
    const html = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8');
    const link = [...html.matchAll(/<link\b[^>]*>/g)].map((m) => m[0]).find((l) => l.includes('href="/app.css"'));
    expect(link).toContain(`${attribute}="${rule}"`);
  });

  it('knows every Astryx file that injects a style element, so a new one is checked against the page policy', () => {
    const dist = join(ROOT, 'node_modules/@astryxdesign/core/dist');
    const injectors = (readdirSync(dist, { recursive: true, encoding: 'utf8' }) as string[])
      .filter((f) => f.endsWith('.js'))
      .filter((f) => STYLE_WRITER.test(readFileSync(join(dist, f), 'utf8')))
      .sort();
    const known = [
      'CodeBlock/highlightRanges.js',
      'CodeBlock/highlightStyles.js',
      'DateInput/nativeDateSegments.js',
      'Layer/layerSlideRules.js',
      'gestures/touchActionRule.js',
      'privateAttributes/scrollAnchoring.stylex.js',
      'theme/Theme.js',
    ].sort();
    const added = injectors.filter((f) => !known.includes(f));
    expect(
      added,
      `${added.join(', ')} now injects a <style> element: check it against the page's style-src 'self' policy.`,
    ).toEqual([]);
  });
});

describe('the mockup frame page', () => {
  it('is one page with its shell inline, naming no file to load', async () => {
    const outdir = realpathSync(mkdtempSync(join(tmpdir(), 'quail-mockup-frame-')));
    try {
      await buildMockupFrame(outdir);
      expect(readdirSync(outdir)).toEqual(['mockup-frame.html']);
      const html = readFileSync(join(outdir, 'mockup-frame.html'), 'utf8');
      const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
      expect(scripts).toHaveLength(1);
      expect(scripts[0][1]).toBe('');
      // The shell's own work: it says it is ready and parses what it is shown.
      expect(scripts[0][2]).toContain('parseFromString');
      expect(scripts[0][2]).toContain('ready');
      expect(html).not.toContain('<!--shell-->');
      // It loads nothing: no src, no href, no url( anywhere in the page, its script included. A word starts url(, so
      // the picture's canvas.toDataURL( is not one.
      expect(html).not.toMatch(/\bsrc\s*=|\bhref\s*=|\burl\(/i);
      expect('background: url(x)').toMatch(/\burl\(/i);
      expect(resolveStatic(outdir, '/mockup-frame.html')).toMatchObject({
        ok: true,
        contentType: 'text/html; charset=utf-8',
      });
    } finally {
      rmSync(outdir, { recursive: true, force: true });
    }
  });

  it('refuses a shell bundle that would close its script element early, in any case', () => {
    const template = '<!doctype html><head><!--shell--></head>';
    expect(inlineShell(template, 'a()')).toBe('<!doctype html><head><script>a()</script></head>');
    expect(inlineShell(template, 'x="$&$1"')).toBe('<!doctype html><head><script>x="$&$1"</script></head>');
    expect(() => inlineShell(template, 'x="</SCRIPT>"')).toThrow(/script/i);
    expect(() => inlineShell(template, 'x="</script "')).toThrow(/script/i);
    expect(() => inlineShell(template, 'x="<!--"')).toThrow();
    expect(() => inlineShell('<head></head>', 'a()')).toThrow(/marker/);
    expect(() => inlineShell('<!--shell--><!--shell-->', 'a()')).toThrow(/marker/);
  });

  it('keeps the shell out of the app and viewer bundles', async () => {
    const result = await build({
      ...webBuildOptions(join(ROOT, 'dist', 'web')),
      write: false,
      metafile: true,
      logLevel: 'silent',
    });
    for (const [path, output] of Object.entries(result.metafile?.outputs ?? {})) {
      if (!/\/(app|viewer)\.js$/.test(path)) continue;
      const inputs = Object.keys(output.inputs);
      expect(
        inputs.filter((i) => /web\/src\/mockup\/(shell|insert)\.ts$/.test(i)),
        path,
      ).toEqual([]);
    }
  });
});
