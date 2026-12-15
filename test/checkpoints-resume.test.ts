import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { tempDir } from './helpers';

const config = (): Config => ({ ...structuredClone(DEFAULTS), checkpoints: true, grounding: 'off' });

describe('checkpoints after /resume (#42)', () => {
  it('a resumed session can rewind the turns from before the resume, and asks about later outside edits', async () => {
    const cwd = tempDir('resume-cp');
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    const first = createSession({ config: config(), mode: 'code', cwd, model: 'small' });
    const cps = first.checkpoints!;
    await cps.snapshot('first turn', 0);
    const mark = await cps.beginTool();
    writeFileSync(join(cwd, 'a.txt'), 'a1\n');
    await cps.endTool(mark);
    await cps.settle();
    first.conversation.apply({
      kind: 'append',
      messages: [
        { role: 'user', content: 'first turn' },
        { role: 'assistant', content: 'done' },
      ],
    });
    first.save();

    writeFileSync(join(cwd, 'a.txt'), 'edited after the session ended\n');
    const resumed = createSession({ config: config(), mode: 'code', cwd, model: 'small', id: first.id });
    const again = resumed.checkpoints!;
    await again.idle();
    expect(again.list.map((c) => c.label)).toEqual(['first turn']);
    const plan = await again.planRestore(again.list[0]);
    expect(plan.conflicts).toEqual(['a.txt']);
  });

  it('drops a saved checkpoint whose commit is gone, instead of failing the rewind', async () => {
    const cwd = tempDir('resume-cp-gone');
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    const first = createSession({ config: config(), mode: 'code', cwd, model: 'small' });
    await first.checkpoints!.snapshot('real', 0);
    first.checkpoints!.list.push({ sha: 'f'.repeat(40), label: 'gone', messageCount: 2, time: Date.now() });
    first.conversation.apply({ kind: 'append', messages: [{ role: 'user', content: 'x' }] });
    first.save();
    const resumed = createSession({ config: config(), mode: 'code', cwd, model: 'small', id: first.id });
    await resumed.checkpoints!.idle();
    expect(resumed.checkpoints!.list.map((c) => c.label)).toEqual(['real']);
  });
});
