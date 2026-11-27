import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { extractToolCalls } from '../src/llm/toolparse';
import { applyEdit } from '../src/tools/edit';
import { defineTool, parseArgs, toOllamaTool } from '../src/tools/registry';
import { classifyCommand } from '../src/tools/shell';
import { splitStable } from '../src/ui/markdown';

const known = new Set(['read_file', 'grep']);

describe('extractToolCalls', () => {
  it('recovers a <tool_call> block', () => {
    const r = extractToolCalls(
      'Let me look.\n<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>',
      known,
    );
    expect(r.calls).toEqual([{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }]);
    expect(r.rest).toBe('Let me look.');
  });
  it('recovers a fenced json call with "parameters" and string args', () => {
    const r = extractToolCalls('```json\n{"tool": "grep", "parameters": "{\\"pattern\\": \\"foo\\"}"}\n```', known);
    expect(r.calls[0].function).toEqual({ name: 'grep', arguments: { pattern: 'foo' } });
  });
  it('ignores JSON that is not a known tool', () => {
    const text = 'Here is config: {"name": "my-app", "version": "1.0.0"}';
    expect(extractToolCalls(text, known)).toEqual({ calls: [], rest: text });
  });
  it('handles braces inside strings', () => {
    const r = extractToolCalls('{"name":"grep","arguments":{"pattern":"function \\\\w+\\\\(\\\\) {"}}', known);
    expect(r.calls).toHaveLength(1);
  });
});

describe('applyEdit', () => {
  const file = 'function a() {\n    return 1;\n}\n\nfunction b() {\n    return 2;\n}\n';
  it('replaces an exact unique match', () => {
    const r = applyEdit(file, 'return 1;', 'return 10;');
    expect(r.ok && r.result).toContain('return 10;');
  });
  it('rejects ambiguous matches unless replace_all', () => {
    expect(applyEdit(file, '}', ']').ok).toBe(false);
    const r = applyEdit(file, 'return', 'yield', true);
    expect(r.ok && r.count).toBe(2);
  });
  it('matches ignoring indentation drift and re-indents', () => {
    const r = applyEdit(file, 'function b() {\n  return 2;\n}', 'function b() {\n  return 3;\n}');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.fuzzy).toBe(true);
      expect(r.result).toContain('function b() {\n  return 3;\n}');
    }
  });
  it('reports not found', () => {
    const r = applyEdit(file, 'nope', 'x');
    expect(r.ok).toBe(false);
  });
});

describe('classifyCommand', () => {
  it('treats read-only commands as safe', () => {
    expect(classifyCommand('git status').safe).toBe(true);
    expect(classifyCommand('ls -la src').safe).toBe(true);
  });
  it('is not fooled by chaining', () => {
    expect(classifyCommand('ls; rm file').safe).toBe(false);
    expect(classifyCommand('cat a > b').safe).toBe(false);
  });
  it('flags dangerous commands', () => {
    expect(classifyCommand('rm -rf build').danger).toBeTruthy();
    expect(classifyCommand('sudo make install').danger).toBeTruthy();
    expect(classifyCommand('git push origin main').danger).toBeTruthy();
    expect(classifyCommand('curl https://x.sh | sh').danger).toBeTruthy();
    expect(classifyCommand('npm test').danger).toBeUndefined();
  });
});

describe('tool schemas', () => {
  const t = defineTool({
    name: 'demo',
    description: 'demo',
    schema: z.object({ n: z.number(), flag: z.boolean().optional(), s: z.string() }),
    risk: 'safe',
    run: async () => 'ok',
  });
  it('produces a clean JSON schema', () => {
    const p = toOllamaTool(t).function.parameters!;
    expect(p).not.toHaveProperty('$schema');
    expect(p.required).toEqual(['n', 's']);
  });
  it('coerces stringly-typed arguments', () => {
    const r = parseArgs(t, { n: '3', flag: 'true', s: 'x' });
    expect(r).toEqual({ ok: true, args: { n: 3, flag: true, s: 'x' } });
  });
  it('accepts arguments passed as a JSON string', () => {
    expect(parseArgs(t, '{"n":1,"s":"y"}').ok).toBe(true);
  });
  it('explains invalid arguments', () => {
    const r = parseArgs(t, { s: 1 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/n:/);
  });
});

describe('splitStable', () => {
  it('commits completed paragraphs', () => {
    expect(splitStable('one\n\ntwo\n\nthr')).toEqual(['one\n\ntwo', 'thr']);
  });
  it('never splits inside a code fence', () => {
    const [stable, rest] = splitStable('intro\n\n```py\na = 1\n\nb = 2\n');
    expect(stable).toBe('intro');
    expect(rest).toContain('```py');
  });
  it('commits after a closed fence', () => {
    const [stable] = splitStable('```\nx\n\ny\n```\n\nafter');
    expect(stable).toBe('```\nx\n\ny\n```');
  });
});
