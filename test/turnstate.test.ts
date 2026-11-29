import { describe, expect, it } from 'vitest';
import { TurnState } from '../src/agent/turnstate';

describe('TurnState', () => {
  it('escalates on the strike that reaches escalateAfter, and only while not escalated', () => {
    const t = new TurnState('small', new Map());
    expect(t.strike(2)).toBe(false);
    expect(t.strike(2)).toBe(true);
    t.escalated = true;
    expect(t.strike(2)).toBe(false);
  });

  it('never escalates when escalateAfter is 0', () => {
    const t = new TurnState('small', new Map());
    for (let i = 0; i < 5; i++) expect(t.strike(0)).toBe(false);
  });

  it('forgets strikes after a step with no failures, but not after a failing one', () => {
    const t = new TurnState('small', new Map());
    t.strike(3);
    t.endStep();
    expect(t.strikes).toBe(1);
    t.stepFailed = false;
    t.endStep();
    expect(t.strikes).toBe(0);
  });
});
