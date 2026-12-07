import { describe, expect, it } from 'vitest';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import { readFileTool } from '../src/tools/fs';
import { parseArgs } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';

describe('argument aliases from other harnesses', () => {
  it('maps read_file file_path to path', () => {
    const r = parseArgs(readFileTool, { file_path: 'a.ts' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.args.path).toBe('a.ts');
    expect(r.args).not.toHaveProperty('file_path');
  });

  it('reports the renamed argument as a repair', () => {
    const r = parseArgs(readFileTool, { file_path: 'a.ts' });
    expect(r.ok && r.repairs).toEqual(['file_path→path']);
  });

  it('reports no repairs for a call that needed none', () => {
    const r = parseArgs(readFileTool, { path: 'a.ts' });
    expect(r.ok && r).not.toHaveProperty('repairs');
  });

  it('maps edit_file old_str and new_str, which only fail once the schema reads them as missing', () => {
    const r = parseArgs(editFileTool, { path: 'a.ts', old_str: 'x', new_str: 'y' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.args.old_string).toBe('x');
    expect(r.args.new_string).toBe('y');
  });

  it('maps run_command cmd to command', () => {
    const r = parseArgs(runCommandTool, { cmd: 'ls' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.args.command).toBe('ls');
  });

  it('maps write_file filename and file_text to path and content', () => {
    const r = parseArgs(writeFileTool, { filename: 'a.ts', file_text: 'hi' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.args.path).toBe('a.ts');
    expect(r.args.content).toBe('hi');
  });

  it('leaves an ambiguous call alone and reports the usual error', () => {
    const r = parseArgs(readFileTool, { file_path: 'a', filename: 'b' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain('Invalid arguments for read_file');
  });

  it('parses a call that already works exactly as before', () => {
    const r = parseArgs(readFileTool, { path: 'a.ts', limit: '5' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.args).toEqual({ path: 'a.ts', limit: 5 });
  });

  it('does not rename over a key the call already sends', () => {
    const r = parseArgs(readFileTool, { path: 'a.ts', file_path: 'other.ts' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.args.path).toBe('a.ts');
  });
});
