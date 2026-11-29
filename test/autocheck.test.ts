import { describe, expect, it, vi } from 'vitest';
import type { Approval } from '../src/agent/approval';
import { AutoCheckGate } from '../src/agent/autocheck';
import type { ApprovalAnswer } from '../src/agent/events';

function options(need: Approval, answer: ApprovalAnswer = 'yes') {
  return {
    cwd: '/project',
    approval: vi.fn(() => need),
    approve: vi.fn(async () => answer),
    allowForProject: vi.fn(),
  };
}

describe('AutoCheckGate', () => {
  it('asks once per command and remembers the answer', async () => {
    const gate = new AutoCheckGate();
    const o = options({ ask: true }, 'no');
    expect(await gate.allow('npm run build', o)).toBe(false);
    expect(await gate.allow('npm run build', o)).toBe(false);
    expect(o.approve).toHaveBeenCalledTimes(1);
    expect(o.approve.mock.calls[0]).toMatchObject([{ label: 'npm run build', risk: 'exec' }]);
  });

  it('refuses under a deny rule and runs under an allow rule, without asking', async () => {
    const denied = options({ ask: false, deny: 'a deny rule' });
    expect(await new AutoCheckGate().allow('make', denied)).toBe(false);
    const allowed = options({ ask: false });
    expect(await new AutoCheckGate().allow('make', allowed)).toBe(true);
    expect(denied.approve).not.toHaveBeenCalled();
    expect(allowed.approve).not.toHaveBeenCalled();
  });

  it('saves the project rule on "project", and runs a hand-approved command outside the sandbox', async () => {
    const gate = new AutoCheckGate();
    const o = options({ ask: true }, 'project');
    expect(await gate.allow('cargo build', o)).toBe(true);
    expect(o.allowForProject).toHaveBeenCalledWith(expect.stringContaining('cargo'));
    expect(gate.sandboxed('cargo build', true)).toBe(false);
    expect(gate.sandboxed('make', true)).toBe(true);
    expect(gate.sandboxed('make', false)).toBe(false);
  });
});
