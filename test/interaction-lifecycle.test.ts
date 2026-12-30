import { describe, expect, it } from 'vitest';
import { closePlan, exitSteps, savedConversation } from '../src/interaction/lifecycle';

const idle = { busy: false, pendingDecision: false, mode: 'chat' as const, userTurns: 3, hasJobs: false };

describe('exitSteps', () => {
  it('aborts a busy chat and skips the memory offer', () => {
    expect(exitSteps({ busy: true, mode: 'chat', userTurns: 3 })).toEqual({ abortTurn: true, offerMemories: false });
  });
  it('offers memories after an idle chat with two or more user turns', () => {
    expect(exitSteps({ busy: false, mode: 'chat', userTurns: 2 })).toEqual({ abortTurn: false, offerMemories: true });
  });
  it('does not offer memories after a single user turn', () => {
    expect(exitSteps({ busy: false, mode: 'chat', userTurns: 1 })).toEqual({ abortTurn: false, offerMemories: false });
  });
  it('never offers memories in code mode', () => {
    expect(exitSteps({ busy: false, mode: 'code', userTurns: 5 })).toEqual({ abortTurn: false, offerMemories: false });
  });
});

describe('savedConversation', () => {
  it('carries every saved part a reopened conversation needs, its compaction count included (#211)', () => {
    const saved = {
      id: 's1',
      mode: 'code',
      model: 'small',
      title: 'Three files',
      messages: [{ role: 'user', content: 'write three.txt' }],
      egress: '',
      label: '{"writers":["owner","quail"],"holds":{}}',
      pinned: { task: 'three files', constraints: [], decisions: [], files: [], progress: '' },
      summary: 'Task: three files',
      compacted: { away: 4, turns: 1 },
      uid: 'u1',
      rev: 'r1',
    };
    expect(savedConversation(saved)).toEqual({
      id: 's1',
      title: 'Three files',
      messages: saved.messages,
      egress: '',
      label: saved.label,
      pinned: saved.pinned,
      summary: 'Task: three files',
      compacted: { away: 4, turns: 1 },
      savedAt: { id: 's1', uid: 'u1', rev: 'r1' },
    });
  });

  it('reads an unknown taint or label as unknown, and gives nothing for no saved conversation', () => {
    const saved = {
      id: 's1',
      mode: 'chat',
      model: 'small',
      title: null,
      messages: [],
      compacted: null,
      uid: 'u1',
      rev: 'r1',
    };
    expect(savedConversation(saved)).toMatchObject({ egress: null, label: null, compacted: null });
    expect(savedConversation(undefined)).toEqual({});
  });
});

const kinds = (p: ReturnType<typeof closePlan>) => p.steps.map((s) => s.kind);

describe('closePlan', () => {
  it('closes an idle chat in the one order both clients follow', () => {
    const plan = closePlan(idle);
    expect(kinds(plan)).toEqual([
      'stopInput',
      'offerMemories',
      'save',
      'stopOwnedProcesses',
      'closeStore',
      'acknowledge',
    ]);
    expect(plan.retainWorktree).toBe(false);
  });

  it('answers a pending decision and aborts a mid-turn chat before saving, and never offers memories', () => {
    const plan = closePlan({ ...idle, busy: true, pendingDecision: true });
    expect(kinds(plan)).toEqual([
      'stopInput',
      'denyPending',
      'abortTurn',
      'save',
      'stopOwnedProcesses',
      'closeStore',
      'acknowledge',
    ]);
    expect(plan.steps.find((s) => s.kind === 'denyPending')?.reason).toMatch(/answered no/);
  });

  it('names the background jobs when some are still running', () => {
    const plan = closePlan({ ...idle, hasJobs: true });
    const step = plan.steps.find((s) => s.kind === 'stopOwnedProcesses');
    expect(step?.reason).toMatch(/job/);
  });

  it('names MCP, language servers and voice when there are no jobs', () => {
    const step = closePlan(idle).steps.find((s) => s.kind === 'stopOwnedProcesses');
    expect(step?.reason).toMatch(/MCP/);
    expect(step?.reason).toMatch(/language server/);
    expect(step?.reason).toMatch(/voice/);
  });

  it('removes a clean worktree after the processes stop', () => {
    const plan = closePlan({ ...idle, mode: 'code', worktree: { clean: true } });
    const i = kinds(plan).indexOf('finishWorktree');
    expect(i).toBe(kinds(plan).indexOf('stopOwnedProcesses') + 1);
    expect(plan.retainWorktree).toBe(false);
  });

  it('keeps a worktree with uncommitted changes and says so', () => {
    const plan = closePlan({ ...idle, mode: 'code', worktree: { clean: false } });
    expect(kinds(plan)).toContain('finishWorktree');
    expect(plan.retainWorktree).toBe(true);
    const step = plan.steps.find((s) => s.kind === 'finishWorktree');
    expect(step?.reason).toMatch(/kept/);
    expect(step?.reason).toMatch(/uncommitted changes/);
  });

  it('has no finishWorktree step without a worktree', () => {
    expect(kinds(closePlan({ ...idle, mode: 'code' }))).not.toContain('finishWorktree');
  });

  it('never offers memories outside chat mode, even when idle with many turns', () => {
    for (const mode of ['code', 'ask'] as const) {
      expect(kinds(closePlan({ ...idle, mode }))).not.toContain('offerMemories');
    }
  });
});
