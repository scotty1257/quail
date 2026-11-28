import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** The modules a source file imports, as written in its `from '…'` clauses. */
const importsOf = (file: string) =>
  [
    ...readFileSync(join(__dirname, '..', 'src', file), 'utf8').matchAll(/^(?:import|export)[^;]*?from '([^']+)'/gms),
  ].map((m) => m[1]);

describe('module layering', () => {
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

  it('keeps src/pathutil.ts below the tools', () => {
    expect(importsOf('pathutil.ts').filter((m) => !m.startsWith('node:'))).toEqual([]);
  });
});
