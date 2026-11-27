import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadEvalHistory, suggestModels, type TaskResult } from '../src/eval';

const r = (model: string, suite: string, task: string, pass: boolean, seconds = 10): TaskResult => ({
  model,
  suite,
  task,
  pass,
  seconds,
  tokens: 0,
});
const current = { code: 'small', chat: 'small', ask: 'small' };

describe('suggestModels', () => {
  it('suggests a model that passes more, and keeps the current one when it is best', () => {
    const h = [
      r('small', 'code', 'a', false),
      r('small', 'code', 'b', true),
      r('big', 'code', 'a', true),
      r('big', 'code', 'b', true),
      r('small', 'ask', 'x', true),
      r('big', 'ask', 'x', false),
    ];
    const [code, chat, ask] = suggestModels(h, current);
    expect(code.pick).toBe('big');
    expect(code.reason).toContain('100% vs 50%');
    expect(chat.pick).toBeUndefined();
    expect(chat.reason).toContain('no assistant results');
    expect(ask.pick).toBeUndefined();
    expect(ask.reason).toContain('already the best');
  });
  it('uses the latest result per task, ignores incomplete suites, and prefers much faster ties', () => {
    const h = [
      r('big', 'code', 'a', false),
      r('small', 'code', 'a', true, 30),
      r('small', 'code', 'b', true, 30),
      r('big', 'code', 'a', true, 5),
      r('big', 'code', 'b', true, 5),
      r('partial', 'code', 'a', true, 1),
    ];
    const [code] = suggestModels(h, current);
    expect(code.pick).toBe('big');
    expect(code.reason).toContain('faster');
    expect(code.scores.find((s) => s.model === 'partial')?.tasks).toBe(1);
  });
  it('reads saved runs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qe-'));
    writeFileSync(join(dir, '2026-01-01.json'), JSON.stringify([r('m', 'ask', 'x', true)]));
    writeFileSync(join(dir, 'broken.json'), '{');
    expect(loadEvalHistory(dir)).toEqual([{ ...r('m', 'ask', 'x', true), at: '2026-01-01' }]);
  });
});
