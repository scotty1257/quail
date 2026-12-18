import type { Mode } from './pickers';

/** One press of shift+tab: auto goes on or off (`session.setAuto`), or plan mode does (`/plan on|off`). */
export type ModeStep = { kind: 'auto'; on: boolean } | { kind: 'plan'; on: boolean };

/**
 * What shift+tab does next, as the terminal cycles it. Code mode goes ask, auto, plan, ask: from auto the step is
 * plan on, and the engine turns auto off with it, so the three states never overlap. Work mode has no plan mode, so
 * it only toggles auto. Chat and ask mode run no tools that need approving, so there is no step. Pure, so the key and
 * the switches share one answer and a test can call it.
 */
export function nextApprovalStep(s: { mode: Mode; auto: boolean; planMode: boolean }): ModeStep | undefined {
  if (s.mode === 'work') return { kind: 'auto', on: !s.auto };
  if (s.mode !== 'code') return undefined;
  if (s.planMode) return { kind: 'plan', on: false };
  return s.auto ? { kind: 'plan', on: true } : { kind: 'auto', on: true };
}
