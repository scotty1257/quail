import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { tempDir } from './helpers';

const config = (): Config => ({ ...structuredClone(DEFAULTS), checkpoints: true, grounding: 'off' });

/** One finished turn as the agent loop leaves it: the checkpoint, a change to a file, and the messages saved. */
async function turn(s: Session, file: string, text: string) {
  await s.history.startTurn(text, s.conversation.view.position());
  const end = await s.history.begin({ name: 'run_command', risk: 'exec' });
  writeFileSync(join(s.cwd, file), `${text}\n`);
  await end();
  await s.history.endTurn();
  s.conversation.apply({
    kind: 'append',
    messages: [
      { role: 'user', kind: 'owner', content: text },
      { role: 'assistant', content: 'done' },
    ],
  });
  s.save();
}

describe('/clear starts the checkpoints over (#215)', () => {
  it('lists and saves only the new conversation’s turns, and the cleared one keeps its own', async () => {
    const cwd = tempDir('clear-cp');
    const s = createSession({ config: config(), mode: 'code', cwd, model: 'small' });
    await turn(s, 'a.txt', 'first');
    await turn(s, 'b.txt', 'second');
    await turn(s, 'c.txt', 'third');
    const cleared = s.id;
    expect(store.loadCheckpoints(cleared).map((c) => c.label)).toEqual(['first', 'second', 'third']);

    s.clear();
    expect(await s.history.checkpoints()).toEqual([]);
    await turn(s, 'd.txt', 'fourth');

    const listed = await s.history.checkpoints();
    expect(listed.map((c) => c.label)).toEqual(['fourth']);
    // Its position is the new conversation's: the first turn is at 0, not past the end of the cleared one.
    expect(listed[0].messageCount).toBe(0);
    expect(s.id).not.toBe(cleared);
    expect(store.loadCheckpoints(s.id).map((c) => c.label)).toEqual(['fourth']);
    expect(store.loadCheckpoints(cleared).map((c) => c.label)).toEqual(['first', 'second', 'third']);
  });

  it('rewinds the new conversation’s turn, and only that', async () => {
    const cwd = tempDir('clear-cp-rewind');
    writeFileSync(join(cwd, 'x.txt'), 'x0\n');
    const s = createSession({ config: config(), mode: 'code', cwd, model: 'small' });
    await turn(s, 'a.txt', 'first');
    s.clear();
    await turn(s, 'x.txt', 'second');
    const [cp] = await s.history.checkpoints();
    const plan = await s.history.planRestore(cp);
    expect(plan.conflicts).toEqual([]);
    expect(plan.changed.map((l) => l.split('\t').at(-1))).toEqual(['x.txt']);
  });

  it('keeps the id with archiveAs, starts /undo over, and empties the checkpoints', async () => {
    const cwd = tempDir('clear-cp-keep');
    const s = createSession({ config: config(), mode: 'code', cwd, model: 'small' });
    await turn(s, 'a.txt', 'first');
    const { id } = s;
    expect(s.history.conversation).toBe(id);

    s.clear({ archiveAs: 'archived' });
    expect(s.id).toBe(id);
    // The live conversation stays keyed by the id, so a reopened one (createSession with the id) agrees with it.
    expect(s.history.conversation).toBe(id);
    expect(await s.history.checkpoints()).toEqual([]);
    expect(s.title).toBeNull();
  });

  it('a conversation resumed after a kept-id /clear loads the checkpoints saved under its id', async () => {
    const cwd = tempDir('clear-cp-resume');
    const s = createSession({ config: config(), mode: 'code', cwd, model: 'small' });
    await turn(s, 'a.txt', 'first');
    store.archiveSession(s.id, 'archived-conversation');
    s.clear({ archiveAs: 'archived-conversation' });
    await turn(s, 'b.txt', 'second');

    const resumed = createSession({ config: config(), mode: 'code', cwd, model: 'small', id: s.id });
    expect((await resumed.history.checkpoints()).map((c) => c.label)).toEqual(['second']);
    const old = createSession({ config: config(), mode: 'code', cwd, model: 'small', id: 'archived-conversation' });
    expect((await old.history.checkpoints()).map((c) => c.label)).toEqual(['first']);
  });
});
