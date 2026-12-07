import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { readFileTool } from '../src/tools/fs';
import { argvToCommand, parseArgs } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';
import { realTempDir, toolCtx } from './helpers';

describe('argvToCommand', () => {
  it('unwraps a shell -c call to its script', () => {
    expect(argvToCommand(['bash', '-lc', 'npm test'])).toBe('npm test');
    expect(argvToCommand(['sh', '-c', 'ls | wc -l'])).toBe('ls | wc -l');
  });

  it('joins plain words with spaces', () => {
    expect(argvToCommand(['ls', '-la'])).toBe('ls -la');
  });

  it('single-quotes words with spaces or quotes, escaping embedded quotes', () => {
    expect(argvToCommand(['echo', 'a b', "it's"])).toBe("echo 'a b' 'it'\\''s'");
  });

  it('quotes an empty word', () => {
    expect(argvToCommand(['echo', ''])).toBe("echo ''");
  });

  it('does not unwrap a shell call with more than three elements', () => {
    expect(argvToCommand(['bash', '-lc', 'a', 'b'])).toBe('bash -lc a b');
  });
});

describe('parseArgs with an argv command', () => {
  it('turns an array command into the command line', () => {
    const r = parseArgs(runCommandTool, { command: ['ls', '-la'] });
    expect(r.ok && r.args.command).toBe('ls -la');
  });

  it('reports the argv coercion as a repair', () => {
    const r = parseArgs(runCommandTool, { command: ['ls', '-la'] });
    expect(r.ok && r.repairs).toEqual(['command array']);
  });

  it('rejects an array with non-string elements', () => {
    expect(parseArgs(runCommandTool, { command: [1, 2] }).ok).toBe(false);
  });

  it('leaves an array for a field that is not a command', () => {
    expect(parseArgs(readFileTool, { path: ['a.ts'] }).ok).toBe(false);
  });

  it('leaves a string command unchanged', () => {
    const r = parseArgs(runCommandTool, { command: 'ls' });
    expect(r.ok && r.args.command).toBe('ls');
  });
});

describe('argv command quoting at run time', () => {
  it('passes the quoted words to the shell without expanding them', async () => {
    const cwd = realTempDir('argv');
    const command = argvToCommand(['printf', '%s|', 'a b', "it's", '$HOME']);
    const r = await runCommandTool.run({ command }, toolCtx(cwd, structuredClone(DEFAULTS)));
    const output = typeof r === 'string' ? r : r.output;
    expect(output).toContain("a b|it's|$HOME|");
  });
});
