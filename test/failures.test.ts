import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyCall } from '../src/agent/failures';
import type { ToolResult } from '../src/tools/registry';
import { tempDir, toolCtx } from './helpers';

/** Run a real tool so each case is checked against the message the tool actually produces today. */
async function run(tool: string, args: Record<string, unknown>, cwd = tempDir('fail')) {
  const tools = {
    read_file: (await import('../src/tools/fs')).readFileTool,
    edit_file: (await import('../src/tools/edit')).editFileTool,
    write_file: (await import('../src/tools/edit')).writeFileTool,
    run_command: (await import('../src/tools/shell')).runCommandTool,
  } as const;
  const r = await tools[tool as keyof typeof tools].run(args as never, toolCtx(cwd) as never);
  const result: ToolResult = typeof r === 'string' ? { output: r } : r;
  return classifyCall({ tool, ok: !result.isError, output: result.output, summary: result.summary });
}

describe('classifyCall', () => {
  it('leaves a successful call without a kind', async () => {
    const d = tempDir('fail');
    writeFileSync(join(d, 'a.txt'), 'hello');
    expect(await run('read_file', { path: 'a.txt' }, d)).toEqual({ tool: 'read_file', ok: true });
  });

  it('calls a missing file not_found', async () => {
    expect(await run('read_file', { path: 'nope.txt' })).toEqual({ tool: 'read_file', ok: false, kind: 'not_found' });
    expect((await run('edit_file', { path: 'nope.ts', old_string: 'a', new_string: 'b' })).kind).toBe('not_found');
    const d = tempDir('fail');
    expect((await run('read_file', { path: '.' }, d)).kind).toBe('not_found');
  });

  it('calls a thrown ENOENT not_found', () => {
    const output = "Error: ENOENT: no such file or directory, scandir '/x/missing'";
    expect(classifyCall({ tool: 'list_dir', ok: false, output, summary: 'ENOENT' }).kind).toBe('not_found');
  });

  it('calls an old_string that is missing or ambiguous no_match', async () => {
    const d = tempDir('fail');
    writeFileSync(join(d, 'a.ts'), 'const a = 1;\nconst a = 1;\n');
    expect((await run('edit_file', { path: 'a.ts', old_string: 'const b = 2;', new_string: 'x' }, d)).kind).toBe(
      'no_match',
    );
    expect((await run('edit_file', { path: 'a.ts', old_string: 'const a = 1;', new_string: 'x' }, d)).kind).toBe(
      'no_match',
    );
  });

  it('calls an edit_file call without old_string or new_string invalid_args, not no_match', async () => {
    const d = tempDir('fail');
    writeFileSync(join(d, 'a.ts'), 'const a = 1;\n');
    expect((await run('edit_file', { path: 'a.ts', new_string: 'x' }, d)).kind).toBe('invalid_args');
    expect((await run('edit_file', { path: 'a.ts', old_string: 'const a = 1;' }, d)).kind).toBe('invalid_args');
    expect((await run('edit_file', { path: 'a.ts', old_string: '', new_string: 'x' }, d)).kind).toBe('invalid_args');
  });

  it("calls quail's own guards refused", async () => {
    const d = tempDir('fail');
    writeFileSync(join(d, 'a.ts'), 'const a = 1;\n');
    const lazy = await run(
      'edit_file',
      { path: 'a.ts', old_string: 'const a = 1;', new_string: '// ... rest of code' },
      d,
    );
    expect(lazy.kind).toBe('refused');
    writeFileSync(join(d, 'big.ts'), 'x\n'.repeat(500));
    expect((await run('write_file', { path: 'big.ts', content: 'tiny' }, d)).kind).toBe('refused');
  });

  it('calls a non-zero exit command_failed and a stopped command timeout', async () => {
    expect(await run('run_command', { command: 'exit 3' })).toEqual({
      tool: 'run_command',
      ok: false,
      kind: 'command_failed',
    });
    expect((await run('run_command', { command: 'sleep 5', timeout_sec: 0.2 })).kind).toBe('timeout');
  });

  it('calls a failed command that printed ENOENT command_failed, not not_found', async () => {
    const r = await run('run_command', {
      command: 'echo "Error: ENOENT: no such file or directory, open \'x\'"; exit 1',
    });
    expect(r.kind).toBe('command_failed');
    const slow = await run('run_command', { command: 'echo ENOENT; sleep 5', timeout_sec: 0.2 });
    expect(slow.kind).toBe('timeout');
  });

  it('takes the kind from what quail decided before the call ran', () => {
    for (const refused of ['unknown_tool', 'invalid_args', 'denied', 'repeated'] as const)
      expect(classifyCall({ tool: 'edit_file', ok: false, refused })).toEqual({
        tool: 'edit_file',
        ok: false,
        kind: refused,
      });
  });

  it('calls missing required arguments from other tools invalid_args', () => {
    expect(classifyCall({ tool: 'notes', ok: false, output: 'text is required.' }).kind).toBe('invalid_args');
    expect(classifyCall({ tool: 'code', ok: false, output: 'outline needs a path.' }).kind).toBe('invalid_args');
  });

  it('falls back to other', () => {
    expect(classifyCall({ tool: 'web_fetch', ok: false, output: 'Error: HTTP 500 Internal Server Error' }).kind).toBe(
      'other',
    );
  });
});
