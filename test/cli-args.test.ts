import { describe, expect, it } from 'vitest';
import { parseCliArgs, UsageError } from '../src/cli/args';

describe('parseCliArgs', () => {
  it('splits the subcommand from its words and types the flags', () => {
    const a = parseCliArgs(['sessions', 'rm', 'abcd1234', '--days', '3', '--allow', 'a', '--allow', 'b', '-m', 'x']);
    expect(a.sub).toBe('sessions');
    expect(a.rest).toEqual(['rm', 'abcd1234']);
    expect(a.values.days).toBe('3');
    expect(a.values.allow).toEqual(['a', 'b']);
    expect(a.values.model).toBe('x');
  });

  it('reads a name from --worktree=name and still sets --worktree', () => {
    const a = parseCliArgs(['code', '--worktree=fix-it']);
    expect(a.worktreeName).toBe('fix-it');
    expect(a.values.worktree).toBe(true);
    expect(parseCliArgs(['code', '-w']).worktreeName).toBeUndefined();
  });

  it('keeps every word of a bare prompt as a positional', () => {
    const a = parseCliArgs(['what', 'is', 'the', 'time']);
    expect(a.positionals).toEqual(['what', 'is', 'the', 'time']);
    expect(a.sub).toBe('what');
  });

  it('rejects an unknown flag with a sentence that names it and points to --help', () => {
    expect(() => parseCliArgs(['--nope'])).toThrow(UsageError);
    expect(() => parseCliArgs(['sessions', '--limit', '5'])).toThrow('Unknown option --limit. Run quail --help');
  });

  it('rejects a flag missing its value, naming the flag', () => {
    expect(() => parseCliArgs(['-m'])).toThrow(UsageError);
    expect(() => parseCliArgs(['-m'])).toThrow(/needs a value.*--help/);
  });

  it('rejects an empty value the same way: a script whose variable is unset must not run on the default', () => {
    expect(() => parseCliArgs(['eval', '--tasks', ''])).toThrow('The option --tasks needs a value. Run quail --help');
    expect(() => parseCliArgs(['code', '--resume=', 'x'])).toThrow('--resume needs a value');
    expect(() => parseCliArgs(['--deny', 'run_command(rm *)', '--deny', ' '])).toThrow('--deny needs a value');
    // An empty prompt is headless mode's to refuse, or piped input may stand in for it.
    expect(parseCliArgs(['ask', '-p', '']).values.print).toBe('');
  });
});
