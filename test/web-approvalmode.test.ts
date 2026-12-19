import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { nextApprovalStep } from '../web/src/approvalmode';
import { composerKey } from '../web/src/composer';
import { StatusBar } from '../web/src/views/StatusBar';

const code = (auto: boolean, planMode: boolean) => ({ mode: 'code' as const, auto, planMode });

describe('nextApprovalStep', () => {
  it('goes ask, auto, plan, ask in code mode', () => {
    expect(nextApprovalStep(code(false, false))).toEqual({ kind: 'auto', on: true });
    expect(nextApprovalStep(code(true, false))).toEqual({ kind: 'plan', on: true });
    expect(nextApprovalStep(code(false, true))).toEqual({ kind: 'plan', on: false });
  });

  it('only toggles auto in work mode', () => {
    expect(nextApprovalStep({ mode: 'work', auto: false, planMode: false })).toEqual({ kind: 'auto', on: true });
    expect(nextApprovalStep({ mode: 'work', auto: true, planMode: false })).toEqual({ kind: 'auto', on: false });
  });

  it('has no step in chat or ask mode', () => {
    expect(nextApprovalStep({ mode: 'chat', auto: false, planMode: false })).toBeUndefined();
    expect(nextApprovalStep({ mode: 'ask', auto: false, planMode: false })).toBeUndefined();
  });
});

describe('shift+tab in the composer', () => {
  const key = { key: 'Tab', shiftKey: true, composing: false };
  const state = { text: '', busy: false, menu: 'none' as const };

  it('cycles when a step exists and no menu is open', () => {
    expect(composerKey(key, { ...state, cycle: true })).toEqual({ type: 'cycleMode' });
  });

  it('leaves the key alone with no step, while an approval waits, or without the option', () => {
    expect(composerKey(key, { ...state, cycle: false })).toEqual({ type: 'none' });
    expect(composerKey(key, state)).toEqual({ type: 'none' });
  });

  it('keeps picking in an open menu, and plain Tab does not cycle', () => {
    expect(composerKey(key, { ...state, menu: 'commands', cycle: true })).toEqual({ type: 'pick' });
    expect(composerKey({ ...key, shiftKey: false }, { ...state, cycle: true })).toEqual({ type: 'none' });
  });
});

describe('the Plan first switch', () => {
  const render = (mode: string, over: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      createElement(StatusBar, {
        status: { mode, model: 'm', auto: false, planMode: false, busy: false } as never,
        modelButton: { current: null },
        onToggleAuto: () => {},
        onTogglePlan: () => {},
        ...over,
      }),
    );

  it('shows in code mode only', () => {
    expect(render('code')).toContain('Plan first');
    expect(render('work')).not.toContain('Plan first');
    expect(render('chat')).not.toContain('Plan first');
  });

  it('is disabled with a reason while an approval waits', () => {
    const html = render('code', { approvalWaiting: true });
    expect(html).toContain('Plan first');
    expect(html.match(/Answer the waiting approval first/g)?.length).toBeGreaterThanOrEqual(2);
  });
});
