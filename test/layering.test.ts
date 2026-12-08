import { readdirSync, readFileSync } from 'node:fs';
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
 * The modules outside src/ui allowed to load the UI. interactive.tsx starts Ink, and cli/settings.tsx mounts the
 * settings page on its own. cli/setup.ts and cli/memory.ts print Markdown through the UI's terminal renderer, which
 * also needs the UI's gradient and grapheme helpers.
 */
const UI_IMPORTERS = ['cli/memory.ts', 'cli/settings.tsx', 'cli/setup.ts', 'interactive.tsx'];

describe('module layering', () => {
  it('keeps src/ui to itself: code outside it uses src/style.ts for colours', () => {
    const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(
      (f) => /\.tsx?$/.test(f) && !f.startsWith('ui/'),
    );
    const importers = sources.filter((f) => localImportsOf(f).some((m) => m.startsWith('ui/')));
    expect(importers.sort()).toEqual(UI_IMPORTERS);
  });

  it('runs hooks and checks through src/sandbox.ts, not the run_command tool', () => {
    const imports = importsOf('settings.ts');
    expect(imports).toContain('./sandbox');
    expect(imports).not.toContain('./tools/shell');
  });

  it('keeps settings.ts off the tools: only the shell-word parser it shares with them', () => {
    const tools = importsOf('settings.ts').filter((m) => m.startsWith('./tools/'));
    expect(tools.sort()).toEqual(['./tools/shellwords']);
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
    expect(importsOf('lsp.ts')).not.toContain('./lsp/diagnostics');
    expect(importsOf('apidocs.ts')).not.toContain('./apidocs/lookup');
  });

  it('keeps src/pathutil.ts below the tools', () => {
    expect(importsOf('pathutil.ts').filter((m) => !m.startsWith('node:'))).toEqual([]);
  });
});
