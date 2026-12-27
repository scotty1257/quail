import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { describe, expect, it } from 'vitest';

/** The modules a source file imports, as written in its `from '…'` clauses. */
const importsOf = (file: string) =>
  [
    ...readFileSync(join(__dirname, '..', 'src', file), 'utf8').matchAll(/^(?:import|export)[^;]*?from '([^']+)'/gms),
  ].map((m) => m[1]);

const SRC = join(__dirname, '..', 'src');

/** Every module a source file loads, static or dynamic, as a path under src/ (bare packages are left out). */
const localImportsOf = (file: string) =>
  [...readFileSync(join(SRC, file), 'utf8').matchAll(/(?:from |import\()'(\.[^']*)'/g)].map((m) =>
    normalize(join(dirname(file), m[1])),
  );

/**
 * The modules outside src/ui allowed to load the UI. cli/interactive.tsx starts Ink, and cli/settings.tsx mounts the
 * settings page on its own. cli/setup.ts and cli/memory.ts print Markdown through the UI's terminal renderer, which
 * also needs the UI's gradient and grapheme helpers. cli/sessions.ts cuts a description to the terminal's width with
 * the grapheme helpers, so a CJK or emoji sentence is measured in columns as the interface measures it.
 */
const UI_IMPORTERS = ['cli/interactive.tsx', 'cli/memory.ts', 'cli/sessions.ts', 'cli/settings.tsx', 'cli/setup.ts'];

describe('module layering', () => {
  it('keeps src/ui to itself: code outside it uses src/style.ts for colours', () => {
    const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(
      (f) => /\.tsx?$/.test(f) && !f.startsWith('ui/'),
    );
    const importers = sources.filter((f) => localImportsOf(f).some((m) => m.startsWith('ui/')));
    expect(importers.sort()).toEqual(UI_IMPORTERS);
  });

  // `quail -r` and `-c`, the hub's open and reopen, and /resume each made a Session from a saved one field by field,
  // and one of them leaving out a new field (the compaction count, #211) went unseen. They share one function now.
  it('builds every conversation opened from its saved copy with savedConversation', () => {
    for (const [file, from] of [
      ['cli/session.ts', 'resumed'],
      ['engine/host.ts', 'resumed'],
      ['interaction/lifecycle.ts', 'saved'],
    ]) {
      expect(readFileSync(join(SRC, file), 'utf8'), file).toContain(`...savedConversation(${from}),`);
    }
  });

  it('keeps the front-end-neutral layers (src/interaction, src/engine) free of Ink, React and src/ui', () => {
    // These are the seam a second front end (the Mac app today, a web page later) is built on: see docs/web-seam.md.
    const layers = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(
      (f) => /\.tsx?$/.test(f) && (f.startsWith('interaction/') || f.startsWith('engine/')),
    );
    expect(layers.length).toBeGreaterThan(0);
    for (const file of layers) {
      expect(file, 'no .tsx in a neutral layer').toMatch(/\.ts$/);
      expect(
        importsOf(file).filter((m) => m === 'ink' || m === 'react' || m.startsWith('ink-')),
        file,
      ).toEqual([]);
      expect(
        localImportsOf(file).filter((m) => m.startsWith('ui/')),
        file,
      ).toEqual([]);
    }
  });

  it('runs slash commands from src/interaction/slash, which imports no Ink, React or src/ui', () => {
    const files = readdirSync(join(SRC, 'interaction', 'slash')).filter((f) => f.endsWith('.ts'));
    expect(files.sort()).toEqual([
      'general.ts',
      'history.ts',
      'host.ts',
      'index.ts',
      'mockup.ts',
      'model.ts',
      'schedule.ts',
      'session.ts',
      'tune.ts',
      'unload.ts',
      'view3d.ts',
    ]);
    for (const f of files) {
      const file = join('interaction', 'slash', f);
      expect(
        importsOf(file).filter((m) => /^(ink|react)$|^ink-/.test(m)),
        file,
      ).toEqual([]);
      expect(
        localImportsOf(file).filter((m) => m.startsWith('ui/')),
        file,
      ).toEqual([]);
    }
    // The terminal keeps only the adapter and the shared types.
    expect(readdirSync(join(SRC, 'ui', 'slash')).sort()).toEqual(['context.ts']);
  });

  it('keeps shell command classification pure: no process handling, tool registry or UI', () => {
    const imports = importsOf('tools/classify.ts');
    expect(imports.filter((m) => /sandbox|registry|shell'?$|^ink|^react|\/ui\//.test(m))).toEqual([]);
    expect(importsOf('tools/shell.ts')).toContain('./classify');
  });

  it('runs hooks and checks through src/sandbox.ts, not the run_command tool', () => {
    const imports = importsOf('settings.ts');
    expect(imports).toContain('./sandbox');
    expect(imports).not.toContain('./tools/shell');
  });

  it('keeps settings.ts off the tools: only the shell-word parser and the tool traits it shares with them', () => {
    const tools = importsOf('settings.ts').filter((m) => m.startsWith('./tools/'));
    expect(tools.sort()).toEqual(['./tools/shellwords', './tools/traits']);
  });

  it('keeps src/sandbox.ts free of tool modules', () => {
    const tools = importsOf('sandbox.ts').filter((m) => m.startsWith('./tools/'));
    expect(tools).toEqual([]);
  });

  it('reads the date from src/clock.ts, not from the personal tools', () => {
    expect(importsOf('today.ts')).not.toContain('./tools/personal');
    expect(importsOf('today.ts')).toContain('./clock');
  });

  it('gives the agent paths and the date from pathutil and clock, not from the tool modules', () => {
    const agent = readdirSync(join(SRC, 'agent')).filter((f) => f.endsWith('.ts'));
    const fromTools = agent.flatMap((f) =>
      importsOf(`agent/${f}`).filter((m) => m === '../tools/fs' || m === '../tools/personal'),
    );
    expect(fromTools).toEqual([]);
  });

  it('keeps the tools and src/util below the agent layer', () => {
    const below = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(
      (f) => /\.tsx?$/.test(f) && (f.startsWith('tools/') || f.startsWith('util/')),
    );
    expect(below.filter((f) => localImportsOf(f).some((m) => m.startsWith('agent/')))).toEqual([]);
  });

  it('has the agent import diagnostics formatting and API hints from the lsp and apidocs submodules', () => {
    expect(importsOf('agent/feedback.ts')).toEqual(expect.arrayContaining(['../lsp/diagnostics', '../apidocs/lookup']));
    expect(importsOf('lsp/index.ts')).not.toContain('./diagnostics');
    expect(importsOf('apidocs/index.ts')).not.toContain('./lookup');
  });

  /** The CLI entry point: package.json's bin and the build name cli.tsx, so it stays beside the cli/ folder. */
  const ENTRY_POINT = 'cli.tsx';

  it('has no root file in src/ that shares its name with a src/ folder', () => {
    const entries = readdirSync(SRC, { withFileTypes: true });
    const folders = new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
    const shadowing = entries
      .filter((e) => e.isFile() && /\.tsx?$/.test(e.name) && e.name !== ENTRY_POINT)
      .filter((e) => folders.has(e.name.replace(/\.tsx?$/, '')))
      .map((e) => e.name);
    expect(shadowing).toEqual([]);
  });

  it('keeps src/pathutil.ts below the tools', () => {
    expect(importsOf('pathutil.ts').filter((m) => !m.startsWith('node:'))).toEqual([]);
  });

  describe('UI-free layers', () => {
    /** The UI packages the helper and the shared logic must never load. */
    const UI_PACKAGES = ['ink', 'react', 'react-dom'];

    /** Every .ts and .tsx file under a folder of src, as paths relative to src/; [] when the folder does not exist. */
    const sourcesUnder = (dir: string) => {
      if (!existsSync(join(SRC, dir))) return [];
      return readdirSync(join(SRC, dir), { recursive: true, encoding: 'utf8' })
        .filter((f) => /\.tsx?$/.test(f))
        .map((f) => `${dir}/${f}`);
    };

    /**
     * Every module a source file loads, as written: static `from '…'`, side-effect `import '…'` and dynamic
     * `import('…')`, relative or bare. Regex-based, so a specifier inside a comment also counts; that errs on the side
     * of failing.
     */
    const allImportsOf = (file: string) => {
      const text = readFileSync(join(SRC, file), 'utf8');
      const specifiers = [
        /\bfrom\s+['"]([^'"]+)['"]/g,
        /^\s*import\s+['"]([^'"]+)['"]/gm,
        /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
      ].flatMap((re) => [...text.matchAll(re)].map((m) => m[1]));
      return specifiers;
    };

    /** The path under src/ a relative specifier loads, or null for a bare package name. */
    const resolveLocal = (file: string, spec: string) =>
      spec.startsWith('.') ? normalize(join(dirname(file), spec)).replace(/\\/g, '/') : null;

    /** Whether a file under src/interaction or src/engine loads the Ink UI, directly or through a bare package. */
    const loadsUi = (file: string, spec: string) => {
      const target = resolveLocal(file, spec);
      if (target !== null) return target.startsWith('ui/') || /^cli\/interactive(\.tsx?)?$/.test(target);
      return UI_PACKAGES.some((pkg) => spec === pkg || spec.startsWith(`${pkg}/`));
    };

    /** Whether a file loads anything under src/cli/. */
    const loadsCli = (file: string, spec: string) => {
      const target = resolveLocal(file, spec);
      return target !== null && (target === 'cli' || target.startsWith('cli/'));
    };

    /** One "<file> imports <specifier>" line per import the predicate flags, across every file in the folders. */
    const offendersIn = (dirs: string[], forbidden: (file: string, spec: string) => boolean) =>
      dirs.flatMap((dir) =>
        sourcesUnder(dir).flatMap((file) =>
          allImportsOf(file)
            .filter((spec) => forbidden(file, spec))
            .map((spec) => `src/${file} imports ${spec}`),
        ),
      );

    it('keeps src/interaction and src/engine off the Ink UI: no src/ui, cli/interactive.tsx, ink or react', () => {
      expect(offendersIn(['interaction', 'engine'], loadsUi)).toEqual([]);
    });

    it('keeps src/engine off the terminal CLI: nothing under src/engine imports src/cli', () => {
      expect(offendersIn(['engine'], loadsCli)).toEqual([]);
    });
  });
});
