import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/events';
import { eventJson, noticeLine, toolCallJson, toolLine } from '../src/cli/headless';

describe('a notice in --output-format stream-json', () => {
  it('carries the info tone of a routine step, so a script can tell it from a problem', () => {
    const text = 'Finish check: asked the model to check its work against the task';
    expect(eventJson({ type: 'notice', text, tone: 'info' })).toEqual({ type: 'notice', text, tone: 'info' });
  });

  it('has no tone when the notice is a warning', () => {
    const text = 'Context nearly full — dropped older tool output';
    expect(eventJson({ type: 'notice', text })).toEqual({ type: 'notice', text });
  });
});

describe('a notice in text mode', () => {
  it('marks a routine step with a dot and anything else with the warning triangle', () => {
    expect(noticeLine({ text: 'Try it: asked the model to run what it built and use it', tone: 'info' })).toBe(
      '· Try it: asked the model to run what it built and use it\n',
    );
    expect(noticeLine({ text: 'Context nearly full' })).toBe('▲ Context nearly full\n');
    expect(noticeLine({ text: 'Reopened from its last save.', tone: 'accent' })).toBe(
      '· Reopened from its last save.\n',
    );
    expect(noticeLine({ text: 'Renamed', tone: 'ok' })).toBe('✓ Renamed\n');
    expect(noticeLine({ text: 'No job 9', tone: 'error' })).toBe('✗ No job 9\n');
  });
});

describe('a finished tool call in text mode', () => {
  it('is one line without the escapes and marks that a page can put in its title', () => {
    const summary = '\x1b]52;c;ZXZpbA==\x07Fish \x1b[31mred \u202etxt.exe\nnext · 826 chars';
    const result = { output: '', summary };
    expect(toolLine({ type: 'tool_end', id: 'c1', name: 'fetch_url', label: 'a\x9b31m.example', result, ms: 1 })).toBe(
      '● fetch_url a.example → Fish red txt.exe next · 826 chars\n',
    );
  });
});

describe('a finished tool call in json and stream-json', () => {
  const end = (result: Extract<AgentEvent, { type: 'tool_end' }>['result']) =>
    ({ type: 'tool_end', id: 'c1', name: 'edit_file', label: 'a.ts', result, ms: 12 }) as const;
  const warned = end({ output: 'edited\n\n[compiler errors …]', summary: 'done · 1 error', warning: true });
  const clean = end({ output: 'edited', summary: 'done' });

  it('says warning beside is_error when the call did its job but left a failed check', () => {
    expect(eventJson(warned)).toMatchObject({ is_error: false, warning: true, summary: 'done · 1 error' });
    expect(toolCallJson(warned)).toEqual({
      name: 'edit_file',
      label: 'a.ts',
      is_error: false,
      warning: true,
      summary: 'done · 1 error',
      ms: 12,
    });
  });

  it('leaves warning out for a clean call', () => {
    expect(eventJson(clean)).not.toHaveProperty('warning');
    expect(toolCallJson(clean)).toEqual({ name: 'edit_file', label: 'a.ts', is_error: false, summary: 'done', ms: 12 });
  });
});
