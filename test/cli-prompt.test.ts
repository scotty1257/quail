import { describe, expect, it } from 'vitest';
import { parseCliArgs, UsageError } from '../src/cli/args';
import { refuseUnreadFlags } from '../src/cli/flags';
import { gatherPrompt } from '../src/cli/prompt';

/** The subcommand and the prompt a command line runs, as src/cli.tsx reads it. */
function read(...words: string[]) {
  const args = gatherPrompt(parseCliArgs(words));
  refuseUnreadFlags(args);
  return { sub: args.sub, prompt: args.values.print };
}

describe('gatherPrompt', () => {
  it('puts a prompt typed without quotes back together', () => {
    expect(read('-p', 'what', 'is', 'two', 'plus', 'two')).toEqual({ sub: undefined, prompt: 'what is two plus two' });
    expect(read('code', '-p', 'fix', 'the', 'bug')).toEqual({ sub: 'code', prompt: 'fix the bug' });
  });

  it('keeps the words typed before -p, in the order they were typed', () => {
    expect(read('code', 'fix', 'the', 'bug', '-p', 'in', 'a.ts')).toEqual({
      sub: 'code',
      prompt: 'fix the bug in a.ts',
    });
    expect(read('explain', '-m', 'small', '-p', 'this', '--auto', 'file')).toEqual({
      sub: undefined,
      prompt: 'explain this file',
    });
    expect(read('-p', 'one', '-p', 'two')).toEqual({ sub: undefined, prompt: 'one two' });
  });

  it('reads a command name after -p as a word of the prompt when that command takes no -p', () => {
    expect(read('-p', 'hi', 'models')).toEqual({ sub: undefined, prompt: 'hi models' });
    expect(read('-p', 'list', 'today', 'please')).toEqual({ sub: undefined, prompt: 'list today please' });
  });

  it('refuses a mode straight after the prompt, which could be either, and says how to write both', () => {
    expect(() => read('-p', 'review', 'code')).toThrow(UsageError);
    expect(() => read('-p', 'review', 'code')).toThrow(
      'After -p, "code" could be the mode or a word of the prompt. For the mode, put it first: quail code -p "…". For the prompt, put all of it in quotes: quail -p "… code …".',
    );
    expect(read('-p', 'review', 'the', 'code').prompt).toBe('review the code');
  });

  // Checked here and never by running it: the briefing reads the real Calendar and Reminders, whatever HOME is.
  it('refuses words for quail today, which writes its own prompt and would drop them', () => {
    const refusal =
      'quail today takes no words: it writes the briefing itself. To ask about your day, run quail chat "…".';
    expect(() => read('today', 'only', 'meetings')).toThrow(refusal);
    expect(() => read('today', '-p', 'only meetings')).toThrow(refusal);
    expect(read('today', '-p', '')).toEqual({ sub: 'today', prompt: '' });
    expect(read('today')).toEqual({ sub: 'today', prompt: undefined });
  });

  it('leaves the rest alone: one quoted prompt, no -p, and a command that takes no prompt', () => {
    expect(read('code', '-p', 'fix the bug')).toEqual({ sub: 'code', prompt: 'fix the bug' });
    expect(read('-m', 'small', 'code', '-p', 'fix the bug')).toEqual({ sub: 'code', prompt: 'fix the bug' });
    expect(read('ask', '-p', '')).toEqual({ sub: 'ask', prompt: '' });
    expect(gatherPrompt(parseCliArgs(['code', 'fix', 'it'])).positionals).toEqual(['code', 'fix', 'it']);
    expect(() => read('models', '-p', 'hi')).toThrow("quail models doesn't take --print");
  });
});
