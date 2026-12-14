import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { acceptedAnswers, approvalChoices } from '../src/interaction/approvals';

const tool = (name: string) => ({ name });

describe('approvalChoices', () => {
  it('offers yes, always and feedback for an ordinary edit', () => {
    const choices = approvalChoices({ tool: tool('edit_file'), args: {} });
    expect(choices.map((c) => c.answer)).toEqual(['yes', 'always', 'feedback']);
    expect(choices[1].label).toBe("Yes, and don't ask again for file edits this session");
  });

  it('words each tool’s session answer with what it grants, never a bare verb', () => {
    const always = (name: string) =>
      approvalChoices({ tool: tool(name), args: {} }).find((c) => c.answer === 'always')?.label;
    expect(always('write_file')).toBe("Yes, and don't ask again for whole-file writes this session");
    expect(always('web_search')).toBe("Yes, and don't ask again for web searches this session");
    expect(always('fetch_url')).toBe("Yes, and don't ask again for URL fetches this session");
    // A tool with no words of its own (an MCP server's) is named as it is.
    expect(always('github__create_issue')).toBe(
      "Yes, and don't ask again for calls to github__create_issue this session",
    );
  });

  it('names the command in both standing answers for run_command, with the command set apart', () => {
    const choices = approvalChoices({
      tool: tool('run_command'),
      args: { command: 'npm test -- --watch' },
      rule: 'run_command(npm test*)',
    });
    expect(choices.map((c) => c.answer)).toEqual(['yes', 'always', 'project', 'edit', 'feedback']);
    const always = choices.find((c) => c.answer === 'always');
    const project = choices.find((c) => c.answer === 'project');
    expect(always?.label).toBe("Yes, and don't ask again for npm test this session");
    expect(always?.parts).toEqual(["Yes, and don't ask again for ", 'npm test', ' this session']);
    expect(project?.label).toBe('Yes, and always allow npm test in this project');
    expect(project?.parts).toEqual(['Yes, and always allow ', 'npm test', ' in this project']);
    // An exact rule shows the command as it was typed, its escaped wildcards plain again.
    const exact = approvalChoices({
      tool: tool('run_command'),
      args: { command: 'rm *.log' },
      rule: 'run_command(rm \\*.log)',
    });
    expect(exact.find((c) => c.answer === 'always')?.parts?.[1]).toBe('rm *.log');
  });

  it('offers no session answer for a command with no pattern to name', () => {
    // suggestRule offers no rule for a line quail can't read or one with several commands: the answer could not
    // say what it would allow, and the whole tool is more than any label names.
    const choices = approvalChoices({ tool: tool('run_command'), args: { command: 'make && make install' } });
    expect(choices.map((c) => c.answer)).toEqual(['yes', 'edit', 'feedback']);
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
    // The prefix is set apart as every answer that names a command is: in italic, not in backticks.
    expect(choices[1]).toEqual({
      answer: 'always',
      label: "Yes, and don't ask again for commands starting npm test this session",
      parts: ["Yes, and don't ask again for commands starting ", 'npm test', ' this session'],
    });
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

describe('the order of the answers', () => {
  it('puts the yeses together, then Edit, then the nos, for the terminal, the page and the Mac alike', () => {
    const request = {
      tool: tool('run_command'),
      args: { command: 'npm test' },
      rule: 'run_command(npm test*)',
    };
    expect(approvalChoices(request).map((c) => c.label)).toEqual([
      'Yes',
      "Yes, and don't ask again for npm test this session",
      'Yes, and always allow npm test in this project',
      'Edit the command first',
      'No, tell quail what to do instead',
    ]);
    // The helper and the page get the same order, with Esc's No last.
    expect(acceptedAnswers(request)).toEqual(['yes', 'always', 'project', 'edit', 'feedback', 'no']);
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
