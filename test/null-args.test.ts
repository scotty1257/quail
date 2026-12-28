import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { McpClient } from '../src/mcp/client';
import { mcpToolDefs } from '../src/mcp/tools';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import { grepTool, listDirTool, readFileTool } from '../src/tools/fs';
import { placesTool } from '../src/tools/location/places';
import { weatherTool } from '../src/tools/location/weather';
import { defineTool, parseArgs } from '../src/tools/registry';
import { jobsTool, runCommandTool } from '../src/tools/shell';
import { view3dTool } from '../src/tools/view3d';

/**
 * Models that fill every parameter of a tool put null (or "") in the ones they don't use (#185). For an optional
 * argument that means "left out", so the call runs with the default instead of costing a step and a strike.
 */
describe('parseArgs: an optional argument sent as null is treated as left out', () => {
  it.each([
    { tool: readFileTool, sent: { path: 'f.txt', offset: null, limit: null }, args: { path: 'f.txt' } },
    { tool: grepTool, sent: { pattern: 'x', path: null, glob: null }, args: { pattern: 'x' } },
    { tool: listDirTool, sent: { path: null, pattern: null, depth: null }, args: {} },
    { tool: runCommandTool, sent: { command: 'ls', timeout_sec: null, background: null }, args: { command: 'ls' } },
    { tool: jobsTool, sent: { action: 'list', id: null }, args: { action: 'list' } },
    {
      tool: editFileTool,
      sent: { path: 'a', old_string: 'x', new_string: 'y', replace_all: null },
      args: { path: 'a', old_string: 'x', new_string: 'y' },
    },
  ])('$tool.name', ({ tool, sent, args }) => {
    expect(parseArgs(tool, sent)).toEqual({ ok: true, args, repairs: ['null→omitted'] });
  });

  it('keeps the other arguments, and still coerces them', () => {
    const r = parseArgs(readFileTool, { path: 'f.txt', offset: '40', limit: null });
    expect(r).toEqual({ ok: true, args: { path: 'f.txt', offset: 40 }, repairs: ['null→omitted'] });
  });

  it('still refuses a required argument sent as null', () => {
    const r = parseArgs(readFileTool, { path: null });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/path/);
    expect(parseArgs(writeFileTool, { path: 'a.txt', content: null }).ok).toBe(false);
    expect(parseArgs(runCommandTool, { command: null, timeout_sec: null }).ok).toBe(false);
  });

  it('drops null for an argument with a default, which the model is told as required', () => {
    const t = defineTool({
      name: 'defaulted',
      description: 'd',
      schema: z.object({ q: z.string(), deep: z.boolean().default(false), n: z.number().default(5) }),
      risk: 'safe',
      run: async () => 'ok',
    });
    expect(parseArgs(t, { q: 'x', deep: null, n: '' })).toEqual({
      ok: true,
      args: { q: 'x', deep: false, n: 5 },
      repairs: ['null→omitted', '""→omitted'],
    });
    expect(parseArgs(t, { q: null, deep: null }).ok).toBe(false);
  });

  it('passes null to a tool whose schema accepts it', () => {
    const t = defineTool({
      name: 'nullable',
      description: 'd',
      schema: z.object({ q: z.string(), cursor: z.string().nullable().optional(), n: z.number().optional() }),
      risk: 'safe',
      run: async () => 'ok',
    });
    expect(parseArgs(t, { q: 'x', cursor: null })).toEqual({ ok: true, args: { q: 'x', cursor: null } });
    // Another argument needs repair: the null the schema accepts is still kept.
    expect(parseArgs(t, { q: 'x', cursor: null, n: null })).toEqual({
      ok: true,
      args: { q: 'x', cursor: null },
      repairs: ['null→omitted'],
    });
  });
});

describe('parseArgs: an optional choice from a list sent as null or "" is treated as left out', () => {
  it.each([
    { sent: { part: null }, args: {}, repair: 'null→omitted' },
    { sent: { part: '' }, args: {}, repair: '""→omitted' },
    { sent: { place: 'Leeds', days: 2, part: ' ' }, args: { place: 'Leeds', days: 2 }, repair: '""→omitted' },
  ])('weather $sent', ({ sent, args, repair }) => {
    expect(parseArgs(weatherTool, sent)).toEqual({ ok: true, args, repairs: [repair] });
  });

  it('still refuses a word that is not one of the choices, and names them', () => {
    const r = parseArgs(weatherTool, { part: 'noon' });
    expect(r.ok ? '' : r.error).toContain('part?: "rest"|"morning"|"afternoon"|"evening"|"night"');
  });

  it('still refuses a required one', () => {
    expect(parseArgs(jobsTool, { action: '' }).ok).toBe(false);
  });
});

describe('parseArgs: an optional number or flag sent as "" is treated as left out', () => {
  it('runs a command with the default timeout, not a timeout of 0 seconds', () => {
    const r = parseArgs(runCommandTool, { command: 'npm test', timeout_sec: '', background: '' });
    expect(r).toEqual({ ok: true, args: { command: 'npm test' }, repairs: ['""→omitted'] });
  });

  it('reads a file with the default range, not zero lines', () => {
    const r = parseArgs(readFileTool, { path: 'f.txt', offset: '', limit: '' });
    expect(r).toEqual({ ok: true, args: { path: 'f.txt' }, repairs: ['""→omitted'] });
  });

  // Number(" ") is 0 as well, so a string of spaces is as blank as an empty one.
  it.each([' ', '   ', '\t', '\n'])('treats %j like "" for a number or a flag', (blank) => {
    const r = parseArgs(runCommandTool, { command: 'npm test', timeout_sec: blank, background: blank });
    expect(r).toEqual({ ok: true, args: { command: 'npm test' }, repairs: ['""→omitted'] });
    expect(parseArgs(readFileTool, { path: 'f.txt', limit: blank })).toMatchObject({
      ok: true,
      args: { path: 'f.txt' },
    });
  });

  it('keeps a string of spaces where the argument is a string', () => {
    expect(parseArgs(editFileTool, { path: 'a', old_string: 'x', new_string: ' ' })).toMatchObject({
      ok: true,
      args: { new_string: ' ' },
    });
  });

  it('keeps "" where the argument is a string: it is a value there', () => {
    expect(parseArgs(editFileTool, { path: 'a', old_string: 'x', new_string: '' })).toMatchObject({
      ok: true,
      args: { new_string: '' },
    });
    expect(parseArgs(writeFileTool, { path: 'a.txt', content: '' })).toEqual({
      ok: true,
      args: { path: 'a.txt', content: '' },
    });
    expect(parseArgs(grepTool, { pattern: 'x', glob: '' })).toEqual({ ok: true, args: { pattern: 'x', glob: '' } });
  });
});

/**
 * 0 and -1 are fillers as well. A tool whose argument has no minimum reads them as left out itself (givenNumber); one
 * with a minimum refused the whole call, which cost the model a step (#517).
 */
describe('parseArgs: a filler 0 in an optional number that starts above it is treated as left out', () => {
  it.each([
    { tool: weatherTool, sent: { place: 'Portland', days: 0 }, args: { place: 'Portland' } },
    { tool: weatherTool, sent: { days: -1 }, args: {} },
    { tool: weatherTool, sent: { days: '0' }, args: {} },
    { tool: placesTool, sent: { what: 'coffee', radius_km: 0, limit: 0 }, args: { what: 'coffee' } },
    { tool: placesTool, sent: { what: 'coffee', radius_km: 0, limit: '3' }, args: { what: 'coffee', limit: 3 } },
  ])('$tool.name $sent', ({ tool, sent, args }) => {
    expect(parseArgs(tool, sent)).toEqual({ ok: true, args, repairs: ['0→omitted'] });
  });

  it('still refuses any other number outside the range', () => {
    expect(parseArgs(weatherTool, { days: 8 }).ok).toBe(false);
    expect(parseArgs(weatherTool, { days: 0.5 }).ok).toBe(false);
    expect(parseArgs(placesTool, { what: 'coffee', radius_km: 0.05 }).ok).toBe(false);
  });

  it('refuses a number that is wrong for another reason than its size: view3d would remove another flag', () => {
    expect(parseArgs(view3dTool, { action: 'flag', remove: true, target: 'f12', id: -2.5 }).ok).toBe(false);
  });

  it('keeps a 0 the schema accepts, for the tool to judge', () => {
    expect(parseArgs(runCommandTool, { command: 'ls', timeout_sec: '0' })).toEqual({
      ok: true,
      args: { command: 'ls', timeout_sec: 0 },
    });
  });

  it("refuses a required one, and one of an MCP tool's: quail can't know that a 0 there means nothing", () => {
    const required = defineTool({
      name: 'counts',
      description: 'd',
      schema: z.object({ n: z.number().min(1) }),
      risk: 'safe',
      traits: weatherTool.traits,
      run: async () => 'ok',
    });
    expect(parseArgs(required, { n: 0 }).ok).toBe(false);
    const [mcp] = mcpToolDefs({
      name: 'thermostat',
      tools: [
        { name: 'set', inputSchema: { type: 'object', properties: { degrees: { type: 'number', minimum: 5 } } } },
      ],
    } as unknown as McpClient);
    expect(parseArgs(mcp, { degrees: 0 }).ok).toBe(false);
  });
});

/**
 * FastMCP writes `Optional[int]` as `anyOf: [integer, null]`. Such an argument is read as the plain one is: text that
 * holds a number, a flag or JSON, and "" for one left out.
 */
describe('parseArgs: an argument that may also be null', () => {
  /** An MCP tool with these parameters, as quail offers it; `required` names the ones a call must send. */
  const mcpTool = (properties: Record<string, unknown>, required: string[] = []) =>
    mcpToolDefs({
      name: 'notes',
      tools: [{ name: 'search', inputSchema: { type: 'object', properties, required } }],
    } as unknown as McpClient)[0];
  const orNull = (...types: unknown[]) => ({ anyOf: [...types, { type: 'null' }] });
  const read = (schema: unknown, sent: unknown) => {
    const r = parseArgs(mcpTool({ a: schema }), { a: sent });
    return r.ok ? r.args : 'refused';
  };

  it.each([
    ['an integer', orNull({ type: 'integer' }), '5', 5],
    ['a number', orNull({ type: 'number' }), '2.5', 2.5],
    ['an integer or a number', orNull({ type: 'integer' }, { type: 'number' }), '5', 5],
    ['a boolean', orNull({ type: 'boolean' }), 'True', true],
    ['an array', orNull({ type: 'array', items: { type: 'string' } }), '["a"]', ['a']],
    ['an object', orNull({ type: 'object', properties: {} }), '{"b":1}', { b: 1 }],
    ['a list of types', { type: ['integer', 'null'] }, '5', 5],
    ['oneOf', { oneOf: [{ type: 'integer' }, { type: 'null' }] }, '5', 5],
    ['a nested choice of one type', orNull(orNull({ type: 'integer' })), '5', 5],
  ])('reads %s sent as text', (_, schema, sent, value) => {
    expect(read(schema, sent)).toEqual({ a: value });
  });

  it("reads one of quail's own nullable numbers too", () => {
    const t = defineTool({
      name: 'nullable_number',
      description: 'd',
      schema: z.object({ n: z.number().nullable().optional() }),
      risk: 'safe',
      run: async () => 'ok',
    });
    expect(parseArgs(t, { n: '5' })).toEqual({ ok: true, args: { n: 5 } });
  });

  it('treats "" as left out, so the default applies', () => {
    const t = mcpTool({ limit: { ...orNull({ type: 'integer' }), default: null }, q: { type: 'string' } }, ['q']);
    expect(parseArgs(t, { q: 'x', limit: '' })).toEqual({
      ok: true,
      args: { q: 'x', limit: null },
      repairs: ['""→omitted'],
    });
  });

  it('keeps text as text where the argument may be text', () => {
    // `n` needs repair, so the second pass runs over the text arguments as well.
    const t = mcpTool({
      n: orNull({ type: 'integer' }),
      text: orNull({ type: 'string' }),
      either: orNull({ type: 'integer' }, { type: 'string' }),
      nested: orNull({ anyOf: [{ type: 'array', items: {} }, { type: 'string' }] }),
      anything: orNull({}, { type: 'integer' }),
    });
    const texts = { text: '5', either: '5', nested: '["a"]', anything: '5' };
    expect(parseArgs(t, { n: '1', ...texts })).toEqual({ ok: true, args: { n: 1, ...texts } });
  });

  it('refuses text it would have to guess about, and text that is not the value', () => {
    expect(read(orNull({ type: 'integer' }, { type: 'boolean' }), '1')).toBe('refused');
    expect(read(orNull({ type: 'integer' }), 'five')).toBe('refused');
    expect(read(orNull({ type: 'array', items: { type: 'string' } }), 'a')).toBe('refused');
  });

  it('names every type it may have when a call is refused', () => {
    const t = mcpTool({ a: orNull({ anyOf: [{ type: 'integer' }, { type: 'boolean' }] }) });
    const r = parseArgs(t, { a: 'x' });
    expect(r.ok ? '' : r.error).toContain('a?: integer|boolean|null');
  });

  it('refuses a blank number the call must send, instead of reading it as 0', () => {
    expect(parseArgs(mcpTool({ n: orNull({ type: 'integer' }) }, ['n']), { n: '' }).ok).toBe(false);
    expect(parseArgs(mcpTool({ n: { type: 'integer' } }, ['n']), { n: ' ' }).ok).toBe(false);
  });
});
