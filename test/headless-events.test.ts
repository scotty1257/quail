import { describe, expect, it } from 'vitest';
import { eventJson } from '../src/headless';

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
