import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { acceptedAnswers, approvalChoices } from '../src/interaction/approvals';

const tool = (name: string) => ({ name });

describe('approvalChoices', () => {
  it('offers yes, always and feedback for an ordinary edit', () => {
    const choices = approvalChoices({ tool: tool('edit_file'), args: {} });
    expect(choices.map((c) => c.answer)).toEqual(['yes', 'always', 'feedback']);
    expect(choices[1].label).toBe("Yes, and don't ask again for edit this session");
  });

  it('adds edit for a run_command with a string command', () => {
    const choices = approvalChoices({ tool: tool('run_command'), args: { command: 'ls' } });
    expect(choices.map((c) => c.answer)).toEqual(['yes', 'edit', 'always', 'feedback']);
  });

  it('offers no always and no project grant when the request has a reason', () => {
    const choices = approvalChoices({
      tool: tool('run_command'),
      args: { command: 'rm -rf build' },
      reason: 'deletes files',
      rule: 'Bash(rm:*)',
    });
    expect(choices.map((c) => c.answer)).toEqual(['yes', 'edit', 'feedback']);
  });

  it('offers a project grant labelled with the rule when there is no reason', () => {
    const choices = approvalChoices({ tool: tool('edit_file'), args: {}, rule: 'Edit(src/**)' });
    expect(choices.map((c) => c.answer)).toEqual(['yes', 'always', 'project', 'feedback']);
    expect(choices[2].label).toBe('Yes, and always allow Edit(src/**) in this project');
  });

  it('names the sandbox prefix in the always label and offers no edit', () => {
    const choices = approvalChoices({
      tool: tool('run_command'),
      args: { command: 'npm test' },
      sandboxBlocked: { prefix: 'npm test' },
    });
    expect(choices.map((c) => c.answer)).toEqual(['yes', 'always', 'feedback']);
    expect(choices[1].label).toContain('npm test');
    expect(choices.some((c) => c.answer === 'edit')).toBe(false);
  });

  it('offers only yes and feedback when the sandbox blocked a command with no prefix', () => {
    const choices = approvalChoices({
      tool: tool('run_command'),
      args: { command: 'npm test' },
      sandboxBlocked: {},
    });
    expect(choices.map((c) => c.answer)).toEqual(['yes', 'feedback']);
  });

  it('offers the plan answers for exit_plan', () => {
    const choices = approvalChoices({ tool: tool('exit_plan'), args: {} });
    expect(choices.map((c) => c.answer)).toEqual(['always', 'yes', 'feedback']);
    expect(choices.map((c) => c.label)).toEqual([
      'Yes, and auto-approve edits',
      'Yes, but ask before each edit and command',
      'No, keep planning — tell quail what to change',
    ]);
  });

  it('does not offer edit when the command is not a string', () => {
    const choices = approvalChoices({ tool: tool('run_command'), args: { command: 42 } });
    expect(choices.map((c) => c.answer)).not.toContain('edit');
  });
});

describe('acceptedAnswers', () => {
  it('accepts the listed answers plus no', () => {
    expect(
      acceptedAnswers({ tool: tool('run_command'), args: { command: 'rm -rf build' }, reason: 'deletes files' }),
    ).toEqual(['yes', 'edit', 'feedback', 'no']);
  });
});

describe('interaction module layering', () => {
  it('imports neither the UI, ink nor react', () => {
    const source = readFileSync(new URL('../src/interaction/approvals.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/from '\.\.\/ui/);
    expect(source).not.toMatch(/from 'ink'/);
    expect(source).not.toMatch(/from 'react'/);
  });
});
