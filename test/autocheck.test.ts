import { describe, expect, it, vi } from 'vitest';
import type { Approval } from '../src/agent/approval';
import { AutoCheckGate } from '../src/agent/autocheck';
import type { ApprovalAnswer } from '../src/agent/events';

function options(need: Approval, answer: ApprovalAnswer = 'yes') {
  return {
    cwd: '/project',
    approval: vi.fn(() => need),
    hookBlock: vi.fn(async (): Promise<string | undefined> => undefined),
    approve: vi.fn(async () => answer),
    allowForProject: vi.fn(),
  };
}

describe('AutoCheckGate', () => {
  it('asks once per command and remembers the answer', async () => {
    const gate = new AutoCheckGate();
    const o = options({ ask: true }, 'no');
    expect(await gate.allow('npm run build', o)).toEqual({ run: undefined });
    expect(await gate.allow('npm run build', o)).toEqual({ run: undefined });
    expect(o.approve).toHaveBeenCalledTimes(1);
    expect(o.approve.mock.calls[0]).toMatchObject([{ label: 'npm run build', risk: 'exec' }]);
  });

  it('refuses under a deny rule and runs under an allow rule, without asking', async () => {
    const denied = options({ ask: false, deny: 'a deny rule' });
    expect(await new AutoCheckGate().allow('make', denied)).toEqual({ run: undefined });
    const allowed = options({ ask: false });
    expect(await new AutoCheckGate().allow('make', allowed)).toEqual({ run: 'make' });
    expect(denied.approve).not.toHaveBeenCalled();
    expect(allowed.approve).not.toHaveBeenCalled();
  });

  it('saves the project rule on "project", and runs a hand-approved command outside the sandbox', async () => {
    const gate = new AutoCheckGate();
    const o = options({ ask: true }, 'project');
    expect(await gate.allow('cargo build', o)).toEqual({ run: 'cargo build' });
    expect(o.allowForProject).toHaveBeenCalledWith(expect.stringContaining('cargo'));
    expect(gate.sandboxed('cargo build', true)).toBe(false);
    expect(gate.sandboxed('make', true)).toBe(true);
    expect(gate.sandboxed('make', false)).toBe(false);
  });

  it('runs what the user changed it to, for the whole session and outside the sandbox', async () => {
    const gate = new AutoCheckGate();
    const o = options({ ask: true }, { edit: { command: 'make fast' } });
    expect(await gate.allow('make', o)).toEqual({ run: 'make fast' });
    expect(await gate.allow('make', o)).toEqual({ run: 'make fast' });
    expect(o.approve).toHaveBeenCalledTimes(1);
    expect(gate.sandboxed('make fast', true)).toBe(false);
    expect(gate.sandboxed('make', true)).toBe(true);
  });

  it.each([[{ command: ' ' }], [{ command: 5 }], [{}], [{ command: 'make', timeout: 5 }]])(
    'runs nothing for a change that can’t be used, says so, and asks again: %j',
    async (edit) => {
      const gate = new AutoCheckGate();
      const o = options({ ask: true }, { edit });
      const { run, notice } = await gate.allow('make', o);
      expect(run).toBeUndefined();
      expect(notice).toMatch(/^Nothing was run: the build check can't run as you changed it \(/);
      await gate.allow('make', o);
      expect(o.approve).toHaveBeenCalledTimes(2);
    },
  );
});
