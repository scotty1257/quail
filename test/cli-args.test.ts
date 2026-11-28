import { describe, expect, it } from 'vitest';
import { parseCliArgs } from '../src/cli/args';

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

  it('rejects an unknown flag', () => {
    expect(() => parseCliArgs(['--nope'])).toThrow();
  });
});
