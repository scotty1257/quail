import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TOOL_ALIASES, TOOL_NAMES } from '../src/llm/toolnames';

const SRC = join(import.meta.dirname, '..', 'src');
const code = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.tsx?$/.test(file))
  .map((file) => readFileSync(join(SRC, file), 'utf8'))
  .join('\n');

/** The names src/ gives defineTool, as text or as a constant. */
function definedTools(): string[] {
  const given = [...code.matchAll(/\bdefineTool\(\{\s*name: (?:'(\w+)'|([A-Z]\w*)),/g)];
  return given.map(([, name, constant]) => name ?? new RegExp(`const ${constant} = '(\\w+)'`).exec(code)?.[1] ?? '?');
}

describe('TOOL_NAMES', () => {
  it('has every tool quail defines: a permission rule for any other is reported as a mistake', () => {
    expect([...new Set(definedTools())].sort()).toEqual([...TOOL_NAMES].sort());
    // Each definition was seen, so a new way to write one can't hide a tool from this test.
    expect(definedTools()).toHaveLength(code.match(/(?<!function )\bdefineTool[<(]/g)?.length ?? 0);
  });

  it('has the tool each other harness’s name stands for', () => {
    expect(Object.values(TOOL_ALIASES).filter((name) => !TOOL_NAMES.includes(name))).toEqual([]);
  });
});
