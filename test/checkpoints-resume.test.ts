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
    const history = first.history;
    await history.startTurn('first turn', 0);
    const endCall = await history.begin({ name: 'run_command', risk: 'exec' });
    writeFileSync(join(cwd, 'a.txt'), 'a1\n');
    await endCall();
    await history.endTurn();
    first.conversation.apply({
      kind: 'append',
      messages: [
        { role: 'user', kind: 'owner', content: 'first turn' },
        { role: 'assistant', content: 'done' },
      ],
    });
    first.save();

    writeFileSync(join(cwd, 'a.txt'), 'edited after the session ended\n');
    const resumed = createSession({ config: config(), mode: 'code', cwd, model: 'small', id: first.id });
    const again = await resumed.history.checkpoints();
    expect(again.map((c) => c.label)).toEqual(['first turn']);
    const plan = await resumed.history.planRestore(again[0]);
    expect(plan.conflicts).toEqual(['a.txt']);
  });

  it('drops a saved checkpoint whose commit is gone, instead of failing the rewind', async () => {
    const cwd = tempDir('resume-cp-gone');
    writeFileSync(join(cwd, 'a.txt'), 'a0\n');
    const first = createSession({ config: config(), mode: 'code', cwd, model: 'small' });
    await first.history.startTurn('real', 0);
    first.history.saved?.push({ sha: 'f'.repeat(40), label: 'gone', messageCount: 2, time: Date.now() });
    first.conversation.apply({ kind: 'append', messages: [{ role: 'user', kind: 'owner', content: 'x' }] });
    first.save();
    const resumed = createSession({ config: config(), mode: 'code', cwd, model: 'small', id: first.id });
    expect((await resumed.history.checkpoints()).map((c) => c.label)).toEqual(['real']);
  });
});
