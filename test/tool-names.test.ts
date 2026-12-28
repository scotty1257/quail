import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { knownTools } from '../src/config/namedtools';
import { TOOL_ALIASES, TOOL_NAMES } from '../src/llm/toolnames';
import { createSession } from '../src/modes';
import { decide } from '../src/settings';
import { imageGenTool } from '../src/tools/imagegen';
import type { ToolDef } from '../src/tools/registry';
import { registeredTools } from '../src/tools/traits';
import { tempDir } from './helpers';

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

  it('are known to take a pattern when a rule with one can match a call of theirs, and only then', () => {
    imageGenTool(DEFAULTS);
    const config = { ...structuredClone(DEFAULTS), local: { ...DEFAULTS.local, start: false } };
    for (const mode of ['ask', 'chat', 'code', 'work'] as const)
      createSession({ config, mode, cwd: tempDir('tool-names'), model: 'small', skills: false });
    const tools = [...registeredTools().values()] as ToolDef[];
    const matched = tools.filter((tool) => {
      const given = Object.keys(tool.schema.shape);
      const args = Object.fromEntries(given.map((name) => [name, name === 'url' ? 'https://fake.test/' : 'fake']));
      const judged = tool.ruleTarget || tool.traits?.readsFiles ? { ...args, path: 'fake' } : args;
      const rules = { allow: [], ask: [], deny: [`${tool.name}(*fake*)`] };
      return decide(rules, tool.name, judged, '/tmp') === 'deny';
    });
    const { has, takesPattern } = knownTools();
    expect(matched.map((t) => t.name).sort()).toEqual(
      tools
        .map((t) => t.name)
        .filter(takesPattern)
        .sort(),
    );
    const unseen = TOOL_NAMES.filter((name) => !registeredTools().has(name));
    expect(unseen.filter((name) => has(name) && takesPattern(name))).toEqual([]);
  });

  it('has the tool each other harness’s name stands for', () => {
    expect(Object.values(TOOL_ALIASES).filter((name) => !TOOL_NAMES.includes(name))).toEqual([]);
  });
});
