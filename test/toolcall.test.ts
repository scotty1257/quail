import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/events';
import type { ToolOutcome } from '../src/agent/failures';
import { RepeatedCalls } from '../src/agent/repeats';
import {
  admitCall,
  approvedPathFor,
  CallAnswer,
  editedCall,
  repeatedCall,
  runWithProgress,
} from '../src/agent/toolcall';
import { acceptedAnswers } from '../src/interaction/approvals';
import type { McpClient } from '../src/mcp/client';
import { mcpToolDefs } from '../src/mcp/tools';
import { readFileTool } from '../src/tools/fs';
import type { ToolDef, ToolResult } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';

const byName = new Map([[readFileTool.name, readFileTool]]);
const withShell = new Map([
  [readFileTool.name, readFileTool],
  [runCommandTool.name, runCommandTool],
]);
const call = (name: string, args: unknown) => ({ function: { name, arguments: args as Record<string, unknown> } });

describe('editedCall', () => {
  /** A tool as an MCP server describes it. */
  const fromServer = (inputSchema: Record<string, unknown>) =>
    mcpToolDefs({ name: 'srv', tools: [{ name: 'add', inputSchema }] } as unknown as McpClient)[0];
  const add = fromServer({
    type: 'object',
    properties: { title: { type: 'string' }, days: { type: 'integer', minimum: 1 } },
    required: ['title'],
    additionalProperties: false,
  });

  it('puts the change in the call, and leaves the rest of it as it was', () => {
    const args = { command: 'npm test', timeout_sec: 5 };
    expect(editedCall(runCommandTool, args, { command: 'npm t' })).toEqual({ args: { ...args, command: 'npm t' } });
    // An argument the owner cleared is left out, so the tool's own default applies.
    expect(editedCall(runCommandTool, args, { timeout_sec: null })).toEqual({ args: { command: 'npm test' } });
    expect(editedCall(add, { title: 'a' }, { days: '2' })).toEqual({ args: { title: 'a', days: 2 } });
    // A server that doesn't say what its tool takes gets every argument as it is.
    expect(editedCall(fromServer({}), { a: 1 }, { b: 2 })).toEqual({ args: { a: 1, b: 2 } });
  });

  it('says why a call can’t run as it was changed', () => {
    const problem = (tool: ToolDef, args: Record<string, unknown>, edit: Record<string, unknown>) => {
      const edited = editedCall(tool, args, edit);
      return 'problem' in edited ? edited.problem : undefined;
    };
    expect(problem(add, { title: 'a' }, { days: 0 })).toMatch(/^days: /);
    expect(problem(add, { title: 'a' }, { title: null })).toMatch(/^title: /);
    expect(problem(add, { title: 'a' }, { name: 'b' })).toMatch(/"name"/);
    expect(problem(runCommandTool, { command: 'ls' }, { cmd: 'x' })).toBe('run_command has no argument named cmd');
    expect(problem(runCommandTool, { command: 'ls' }, JSON.parse('{"__proto__": {"command": "x"}}'))).toBe(
      'run_command has no argument named __proto__',
    );
    expect(problem(runCommandTool, { command: 'ls' }, {})).toBe('the change is empty');
  });

  it('is only ever asked for by a command: no other tool’s approval offers to edit it', () => {
    expect(acceptedAnswers({ tool: add, args: { title: 'a', command: 'ls' } })).not.toContain('edit');
  });
});

describe('admitCall', () => {
  it('admits a known tool with parsed arguments and its label, unwrapping call_tool', () => {
    const direct = admitCall(call('read_file', { path: 'a.txt' }), byName, undefined, new RepeatedCalls());
    expect(direct).toMatchObject({ name: 'read_file', args: { path: 'a.txt' } });
    const wrapped = admitCall(
      call('call_tool', { name: 'read_file', arguments: { path: 'a.txt' } }),
      byName,
      undefined,
      new RepeatedCalls(),
    );
    expect(wrapped).toMatchObject({ name: 'read_file', tool: readFileTool });
  });

  it('admits read_file with the line number split off the path, so the permission checks see the file', () => {
    const r = admitCall(call('read_file', { path: 'src/app.ts:42' }), byName, undefined, new RepeatedCalls());
    expect(r).toMatchObject({ args: { path: 'src/app.ts', offset: 32 }, label: 'src/app.ts' });
  });

  it('gives a deny rule the file name when read_file names a line in it', () => {
    const r = admitCall(call('read_file', { path: 'secret.env:3' }), byName, undefined, new RepeatedCalls());
    expect(r).toMatchObject({ args: { path: 'secret.env' } });
  });

  it('refuses an unknown tool and lists the ones that exist', () => {
    const r = admitCall(call('nope', {}), byName, undefined, new RepeatedCalls());
    expect(r).toMatchObject({
      name: 'nope',
      refusal: { history: 'Unknown tool "nope". Available: read_file.', refused: 'unknown_tool' },
    });
  });

  it('runs a call named after another harness tool as the quail tool it stands for, and says so', () => {
    const r = admitCall(call('bash', { command: 'ls' }), withShell, undefined, new RepeatedCalls());
    expect(r).toMatchObject({ name: 'run_command', calledAs: 'bash', args: { command: 'ls' } });
  });

  it('maps a Claude Code style name such as Read onto read_file', () => {
    const r = admitCall(call('Read', { path: 'a.txt' }), withShell, undefined, new RepeatedCalls());
    expect(r).toMatchObject({ name: 'read_file', calledAs: 'Read', args: { path: 'a.txt' } });
  });

  it('matches an exact tool name regardless of case, without calledAs', () => {
    const r = admitCall(call('Read_File', { path: 'a.txt' }), byName, undefined, new RepeatedCalls());
    expect(r).toMatchObject({ name: 'read_file' });
    expect('calledAs' in r).toBe(false);
  });

  it('admits a name with a namespace in front, as the tool or the alias behind it', () => {
    const read = admitCall(call('functions.read_file', { path: 'a.txt' }), byName, undefined, new RepeatedCalls());
    expect(read).toMatchObject({ name: 'read_file' });
    expect('calledAs' in read).toBe(false);
    const shell = admitCall(call('functions.bash', { command: 'ls' }), withShell, undefined, new RepeatedCalls());
    expect(shell).toMatchObject({ name: 'run_command', calledAs: 'functions.bash' });
  });

  it('refuses an alias whose quail tool is not available here', () => {
    const r = admitCall(call('bash', { command: 'ls' }), byName, undefined, new RepeatedCalls());
    expect('refusal' in r && r.refusal).toMatchObject({
      history: 'Unknown tool "bash". Available: read_file.',
      refused: 'unknown_tool',
    });
  });

  it('admits a real tool name with no calledAs', () => {
    const r = admitCall(call('read_file', { path: 'a.txt' }), byName, undefined, new RepeatedCalls());
    expect('calledAs' in r).toBe(false);
  });

  it('still refuses a name that is neither a tool nor an alias', () => {
    const r = admitCall(call('frobnicate', {}), withShell, undefined, new RepeatedCalls());
    expect('refusal' in r && r.refusal.refused).toBe('unknown_tool');
  });

  it('refuses bad arguments with the parse error, and counts it as a strike', () => {
    const r = admitCall(call('read_file', {}), byName, undefined, new RepeatedCalls());
    expect('refusal' in r && r.refusal.refused).toBe('invalid_args');
    expect('refusal' in r && r.refusal.strike).toBe('sent invalid tool arguments');
  });

  it("refuses a tool this agent can't use without a strike", () => {
    const r = admitCall(call('read_file', { path: 'a' }), byName, new Set(['grep']), new RepeatedCalls());
    expect('refusal' in r && r.refusal).toMatchObject({
      history: "read_file isn't available to this agent. Use: grep.",
      refused: 'unknown_tool',
    });
    expect('refusal' in r && r.refusal.strike).toBeUndefined();
  });

  it('stops the same call made twice with nothing changed, shown only as a notice', () => {
    const repeats = new RepeatedCalls();
    repeats.ran('read_file', { path: 'a' }, false);
    repeats.ran('read_file', { path: 'a' }, false);
    const r = admitCall(call('read_file', { path: 'a' }), byName, undefined, repeats);
    expect('refusal' in r && r.refusal.shown).toEqual({
      notice: 'Stopped a repeated read_file call',
      summary: 'the same call again and again',
    });
  });

  it('reports a bash call that ran as run_command as a repair', () => {
    const r = admitCall(call('bash', { command: 'ls' }), withShell, undefined, new RepeatedCalls());
    expect(r).toMatchObject({ repairs: ['bash→run_command'] });
  });

  it('reports the path:line split as a repair', () => {
    const r = admitCall(call('read_file', { path: 'a.ts:42' }), byName, undefined, new RepeatedCalls());
    expect(r).toMatchObject({ repairs: ['path:line'] });
  });

  it('reports no repairs for a call that needed none', () => {
    const r = admitCall(call('read_file', { path: 'a.ts' }), byName, undefined, new RepeatedCalls());
    expect(r).not.toHaveProperty('repairs');
  });
});

describe('CallAnswer', () => {
  it('writes the result, records a denied outcome and returns a failed tool_end for a refusal', () => {
    const written: string[] = [];
    const outcomes: ToolOutcome[] = [];
    const a = new CallAnswer('id1', 'read_file', (c) => written.push(c), outcomes);
    a.label = 'a.txt';
    const ev = a.refuse('Blocked.', 'blocked by permissions');
    expect(written).toEqual(['Blocked.']);
    expect(outcomes).toEqual([{ tool: 'read_file', ok: false, kind: 'denied' }]);
    expect(ev).toEqual({
      type: 'tool_end',
      id: 'id1',
      name: 'read_file',
      label: 'a.txt',
      ms: 0,
      result: { output: 'Blocked.', isError: true, summary: 'blocked by permissions' },
    });
  });
});

async function drain(g: AsyncGenerator<AgentEvent, ToolResult>) {
  const events: AgentEvent[] = [];
  for (;;) {
    const r = await g.next();
    if (r.done) return { events, result: r.value };
    events.push(r.value);
  }
}

describe('runWithProgress', () => {
  it('turns progress into events while the tool runs, and a string result into output', async () => {
    const { events, result } = await drain(
      runWithProgress(
        async (progress) => {
          progress('one');
          await new Promise((r) => setTimeout(r, 5));
          progress('two');
          return 'done';
        },
        'id',
        new AbortController().signal,
      ),
    );
    expect(events).toEqual([
      { type: 'tool_progress', id: 'id', text: 'one' },
      { type: 'tool_progress', id: 'id', text: 'two' },
    ]);
    expect(result).toEqual({ output: 'done' });
  });

  it('makes a thrown error an error result, and rethrows it once the turn is cancelled', async () => {
    const fail = async () => {
      throw new Error('disk full');
    };
    const { result } = await drain(runWithProgress(fail, 'id', new AbortController().signal));
    expect(result).toEqual({ output: 'Error: disk full', isError: true, summary: 'disk full' });
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(drain(runWithProgress(fail, 'id', cancelled.signal))).rejects.toThrow('disk full');
  });
});

describe('approvedPathFor', () => {
  it('covers the path of a call the user approved after it asked', () => {
    expect(approvedPathFor('read_file', { path: 'a.txt' }, '/p', true)).toBe(join('/p', 'a.txt'));
    expect(approvedPathFor('grep', {}, '/p', true)).toBe('/p');
    expect(approvedPathFor('read_file', { path: 'a.txt' }, '/p', false)).toBeUndefined();
    expect(approvedPathFor('run_command', { command: 'ls' }, '/p', true)).toBeUndefined();
  });
});

it('names a stopped call on one line of its notice, whatever name the model gave it', () => {
  expect(repeatedCall('a\n✓ b').shown).toMatchObject({ notice: 'Stopped a repeated a\\n✓ b call' });
});
