import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import { grepTool, listDirTool, readFileTool } from '../src/tools/fs';
import { defineTool, parseArgs } from '../src/tools/registry';
import { jobsTool, runCommandTool } from '../src/tools/shell';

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
