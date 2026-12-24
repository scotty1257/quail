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

  it('refuses a second value for a flag that takes one, by its name', () => {
    for (const [line, flag] of [
      ['-m small -m large', 'model'],
      ['chat -r 1a2b hello --resume 3c4d', 'resume'],
      ['-p hi --output-format json --output-format text', 'output-format'],
      ['code --worktree=a -w=b', 'worktree'],
      ['eval --runs 3 --runs 3', 'runs'],
    ]) {
      expect(() => parseCliArgs(line.split(' ')), line).toThrow(UsageError);
      expect(() => parseCliArgs(line.split(' ')), line).toThrow(
        `The option --${flag} is given more than once, and only one value can apply. Give it once.`,
      );
    }
  });

  it('takes every word after -- as it is typed, whatever flag it looks like', () => {
    const after = ['--worktree=x', '--worktree=y', '-w=z', '-m', 'b', '-p', '-5 + 3', '--', '--auto'];
    for (const before of [['-m', 'a'], ['code', '--worktree=mine', '-m', 'a'], []]) {
      const a = parseCliArgs([...before, '--', ...after]);
      const own = before[0] === 'code';
      expect(a.positionals, before.join(' ')).toEqual([...(own ? ['code'] : []), ...after]);
      expect(a.words.slice(-after.length)).toEqual(after.map((text) => ({ text, print: false })));
      expect(a.worktreeName).toBe(own ? 'mine' : undefined);
      expect({ ...a.values }).toEqual({ ...(before.length && { model: 'a' }), ...(own && { worktree: true }) });
    }
  });

  it('takes a rule flag, a switch and -p as often as they are typed', () => {
    const a = parseCliArgs('--deny a --deny b --auto --auto -w --worktree=x -p one -p two'.split(' '));
    expect(a.values).toMatchObject({ deny: ['a', 'b'], auto: true, worktree: true });
    expect(a.worktreeName).toBe('x');
    expect(a.words.map((w) => w.text)).toEqual(['one', 'two']);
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

  it.each([
    [['-p', '-5 + 3'], '-5 + 3'],
    [['--print', '-5'], '-5'],
    [['-p', '- one\n- two'], '- one\n- two'],
    [['-p', '-x = 5, solve it'], '-x = 5, solve it'],
    [['-p=-5 + 3'], '-5 + 3'],
    [['-p=hi'], 'hi'],
    [['-p', '-m=5 is odd'], undefined],
  ])('reads a prompt that starts with a dash: %j', (argv, prompt) => {
    if (prompt === undefined) expect(() => parseCliArgs(argv)).toThrow('write --print="…"');
    else
      expect(parseCliArgs(argv)).toMatchObject({ values: { print: prompt }, words: [{ text: prompt, print: true }] });
  });

  it('still reads the flags round such a prompt, and an = after any short flag', () => {
    const a = parseCliArgs(['code', '-m=local/x', '-p', '-5 + 3', '--auto', '-w=try']);
    expect(a.values).toMatchObject({ model: 'local/x', print: '-5 + 3', auto: true, worktree: true });
    expect(a.worktreeName).toBe('try');
  });

  it('does not take a flag for the prompt: it says how to write one that starts with a dash', () => {
    for (const flag of ['--auto', '-c', '--model=a b'])
      expect(() => parseCliArgs(['-p', flag, 'fix'])).toThrow(
        'The option -p needs a value. For one that starts with a dash, write --print="…". Run quail --help',
      );
  });

  it('says how to send words that start with a dash without -p, and leaves what follows -- alone', () => {
    const hint = 'To send text that starts with a dash, put -- before it. Run quail --help';
    expect(() => parseCliArgs(['chat', '-5 + 3'])).toThrow(`Unknown option -5. ${hint}`);
    expect(() => parseCliArgs(['chat', '- one'])).toThrow(hint);
    expect(parseCliArgs(['chat', '--', '-5 + 3', '-p=x']).rest).toEqual(['-5 + 3', '-p=x']);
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
