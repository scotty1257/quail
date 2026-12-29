import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { userTurns } from '../src/agent/revise';
import type { AgentEvent, Session } from '../src/agent/session';
import { owedIn, STEER_CONTEXT } from '../src/agent/steer';
import { type Checks, type Config, DEFAULTS } from '../src/config';
import { forkSession, resumeSession, switchMode } from '../src/interaction/lifecycle';
import { cutConversation } from '../src/interaction/revise';
import { createSession } from '../src/modes';
import { closeDb, loadSessionById } from '../src/store/db';
import { FakeOllama, type Reply } from './fake-ollama';
import { realTempDir } from './helpers';
import { isRunInSandbox } from './own-sandbox';

/*
 * A turn that ends for a message leaves the checks of its edits to the next one that runs. They are owed until a turn
 * has done them, whatever becomes of the message, for as long as the work is in the conversation.
 */
const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(() => {
  const data = realTempDir('steer-owed-data');
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  closeDb();
  fake.reset();
});

function conversation(checks: Partial<Checks> = {}, over: Partial<Config> = {}, mode: 'code' | 'work' = 'code') {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    local: { ...DEFAULTS.local, start: false },
    grounding: 'off',
    checkpoints: true,
    memory: { capture: 'off', remote: '' },
    checks: {
      ...DEFAULTS.checks,
      auto: 'off',
      lspDiagnostics: false,
      verify: 'test -f a.txt',
      finishGate: true,
      ...checks,
    },
    models: { ...DEFAULTS.models, code: 'small', work: 'small', heavy: 'small', fast: 'small', embed: '' },
    ...over,
  };
  const s = createSession({ config, mode, cwd: realTempDir('steer-owed'), model: 'small' });
  s.auto = true;
  return s;
}

const write = (path: string, content = 'x'): Reply => ({
  tool_calls: [{ function: { name: 'write_file', arguments: { path, content } } }],
});
const says = (content: string): Reply => ({ content });

async function run(s: Session, input: string, opts: Partial<Parameters<Session['run']>[1]> = {}) {
  const events: AgentEvent[] = [];
  const signal = new AbortController().signal;
  const all = { signal, approve: async () => 'yes' as const, ownWords: input, ...opts };
  for await (const e of s.run(input, all)) events.push(e);
  return events;
}

/** The turn "make a.txt": it writes the file and ends there, for the message that `next` sends. */
async function cut(s: Session): Promise<void> {
  fake.script = [write('a.txt')];
  let taken = false;
  await run(s, 'make a.txt', { steering: { waits: () => !taken, take: () => (taken = true) } });
  expect(taken).toBe(true);
}
/** The message it ended for. The model answers it, and once more after the finish check. */
const steered = (s: Session, script = [says('Noted.'), says('Looked.')], opts = {}) => {
  fake.script = script;
  return run(s, 'and be quick', { steers: true, ...opts });
};

/** Which of the two checks a turn made: `verify` for each run of the command, `finish` for the question. */
function checks(s: Session, events: AgentEvent[]): string[] {
  const ran = events.filter((e) => e.type === 'tool_end' && e.name === 'check').map(() => 'verify');
  const last = s.conversation.view.messages.findLastIndex((m) => m.kind === 'owner');
  const asked = s.conversation.view.messages.slice(last).filter((m) => m.content.startsWith('[finish check]'));
  return [...ran, ...asked.map(() => 'finish')];
}
/** A plain message after all that, and what it checks. */
async function nextChecks(s: Session): Promise<string[]> {
  fake.script = [says('Hello.'), says('Looked.')];
  const events = await run(s, 'hello');
  const said = s.conversation.view.messages.findLast((m) => m.kind === 'owner');
  expect(said?.content).not.toContain(STEER_CONTEXT);
  return checks(s, events);
}
const BOTH = ['verify', 'finish'];
const PLAN = '1. Write b.txt.\n2. Look at it.';

/** Sends the last message again, as /retry does, or with other words, as /edit does. */
function again(s: Session, text?: string) {
  const turn = userTurns(s.conversation.view.messages).at(-1);
  if (!turn) throw new Error('no message to send again');
  cutConversation(s, turn.index, { resending: true });
  fake.script = [says('Noted.'), says('Looked.')];
  return run(s, text ?? turn.text, { steers: turn.steers });
}
const reopen = (s: Session): Session => {
  const saved = loadSessionById(s.id);
  if (!saved) throw new Error('not saved');
  return resumeSession(s, saved);
};
const steerNotes = () =>
  (fake.requests.at(-1)?.messages ?? []).filter((m) => m.role === 'user' && m.content.includes(STEER_CONTEXT)).length;

describe('the checks that a turn which ended for a message left to do', { timeout: 20_000 }, () => {
  it('are done by the message’s turn, and by no other after it', async () => {
    const s = conversation();
    await cut(s);
    expect(checks(s, await steered(s))).toEqual(BOTH);
    expect(await nextChecks(s)).toEqual([]);
  });

  it.each([
    ['a retry', undefined],
    ['an edit', 'and be slow'],
  ])('are done again by %s of the message, which still carries the work on', async (_how, text) => {
    const s = conversation();
    await cut(s);
    await steered(s);
    expect(checks(s, await again(s, text))).toEqual(BOTH);
    expect(steerNotes()).toBe(1);
    expect(await nextChecks(s)).toEqual([]);
  });

  it('are done by a retry in a conversation that was closed and reopened', async () => {
    const first = conversation();
    await cut(first);
    await steered(first);
    const s = reopen(first);
    expect(checks(s, await again(s))).toEqual(BOTH);
    expect(steerNotes()).toBe(1);
    expect(await nextChecks(reopen(s))).toEqual([]);
  });

  it('are left to the next turn when the message was refused, without a word about the message', async () => {
    const s = conversation();
    await cut(s);
    s.sayRefused('Too long.');
    expect(await nextChecks(s)).toEqual(BOTH);
    expect(await nextChecks(s)).toEqual([]);
  });

  it('are still to do after a turn that is stopped, and after one that fails', async () => {
    const s = conversation();
    await cut(s);
    const stop = new AbortController();
    const script = [{ ...says('Noted.'), until: new Promise<void>(() => {}) }];
    const turn = steered(s, script, { signal: stop.signal });
    await vi.waitFor(() => expect(fake.requests).toHaveLength(2));
    stop.abort();
    await turn.catch(() => {});
    fake.script = [{ content: '', error: { status: 400, message: 'no such model' } }];
    await expect(run(s, 'and now')).rejects.toThrow(/no such model/);
    expect(await nextChecks(s)).toEqual(BOTH);
  });

  it('are still to do when the turn is stopped before what they found is put right', async () => {
    const s = conversation({ verify: 'test -f b.txt' });
    await cut(s);
    const stop = new AbortController();
    const script = [says('Noted.'), { ...says('Fixed.'), until: new Promise<void>(() => {}) }];
    const turn = steered(s, script, { signal: stop.signal });
    await vi.waitFor(() => expect(fake.requests).toHaveLength(3));
    stop.abort();
    await turn.catch(() => {});
    fake.script = [says('Hello.'), write('b.txt'), says('Fixed.'), says('Looked.')];
    expect(checks(s, await run(s, 'hello'))).toEqual(['verify', 'verify', 'finish']);
  });

  it.skipIf(isRunInSandbox)(
    'are left but for those that were made, when the turn is stopped between two of them',
    async () => {
      const s = conversation();
      await cut(s);
      const stop = new AbortController();
      const script = [says('Noted.'), { ...says('Looked.'), until: new Promise<void>(() => {}) }];
      const turn = steered(s, script, { signal: stop.signal });
      await vi.waitFor(() => expect(fake.requests).toHaveLength(3));
      stop.abort();
      await turn.catch(() => {});
      expect(await nextChecks(s)).toEqual(['finish']);
    },
  );

  it('are left whole when the turn is stopped in the middle of the command', async () => {
    const s = conversation({ verify: 'test -f ready || sleep 20; test -f a.txt' });
    await cut(s);
    const stop = new AbortController();
    fake.script = [says('Noted.')];
    for await (const e of s.run('and be quick', { signal: stop.signal, approve: async () => 'yes', steers: true }))
      if (e.type === 'tool_start' && e.name === 'check') stop.abort();
    writeFileSync(join(s.cwd, 'ready'), '');
    expect(await nextChecks(s)).toEqual(BOTH);
  });

  it.skipIf(isRunInSandbox)(
    'go on to the turn of a second message that is sent in, but for those that are done',
    async () => {
      const s = conversation();
      await cut(s);
      let taken = 0;
      const steering = { waits: () => fake.requests.length === 3 && !taken, take: () => !!++taken };
      await steered(s, [says('Noted.'), write('b.txt'), says('Unread.')], { steering });
      expect(taken).toBe(1);
      // The finish check was made before b.txt was written; the command has not seen that file.
      expect(checks(s, await steered(s))).toEqual(['verify']);
    },
  );

  it('wait while the plan is made, when nothing can be changed yet', async () => {
    const s = conversation();
    await cut(s);
    s.planMode = true;
    expect(await nextChecks(s)).toEqual([]);
    // Nor does one that ends for a message as well, and has edited nothing, take them for made.
    fake.script = [{ tool_calls: [{ function: { name: 'list_files', arguments: {} } }] }];
    let taken = false;
    await run(s, 'look around', { steering: { waits: () => !taken, take: () => (taken = true) } });
    s.planMode = false;
    expect(await nextChecks(s)).toEqual(BOTH);
  });

  it.each([
    ['handed over', { tool_calls: [{ function: { name: 'exit_plan', arguments: { plan: PLAN } } }] }],
    ['written as the answer', says(PLAN)],
  ])('are done once with those of the plan, when that is %s, approved and carried out', async (_how, plan) => {
    const s = conversation();
    await cut(s);
    s.planMode = true;
    const events = await steered(s, [plan, write('b.txt'), says('Done.'), says('Looked.')]);
    expect(s.planMode).toBe(false);
    expect(checks(s, events)).toEqual(BOTH);
    expect(await nextChecks(s)).toEqual([]);
  });

  it('are done once a plan that changes no file is approved', async () => {
    const s = conversation();
    await cut(s);
    s.planMode = true;
    expect(checks(s, await steered(s, [says(PLAN), says('Nothing to do.'), says('Looked.')]))).toEqual(BOTH);
    expect(await nextChecks(s)).toEqual([]);
  });

  it('are still to do after a plan that is refused', async () => {
    const s = conversation();
    await cut(s);
    s.planMode = true;
    const events = await steered(s, [says(PLAN), says('All right.')], { approve: async () => 'no' as const });
    expect(checks(s, events)).toEqual([]);
    s.planMode = false;
    expect(await nextChecks(s)).toEqual(BOTH);
  });

  it.each([
    ['b.txt', { verify: false, finishGate: false, tryIt: true }],
    ['b.html', { verify: true, finishGate: true, tryIt: false }],
  ])('are added to by %s, when its plan is approved in the step that a second message ends', async (path, owes) => {
    const s = conversation({ tryIt: true });
    s.conversation.apply({ kind: 'append', messages: [{ role: 'user', kind: 'owner', content: 'the page', at: 1 }] });
    s.conversation.apply({ kind: 'owe', owes });
    s.planMode = true;
    const handed = { function: { name: 'exit_plan', arguments: { plan: PLAN } } };
    fake.script = [{ tool_calls: [handed, ...(write(path).tool_calls ?? [])] }];
    let taken = false;
    await run(s, 'plan it', { steering: { waits: () => !taken, take: () => (taken = true) } });
    expect(owedIn(s.conversation.view.messages)).toEqual({ verify: true, finishGate: true, tryIt: true });
  });

  it('are none after a turn in work mode, which has no checks of its own', async () => {
    const work = conversation({}, {}, 'work');
    await cut(work);
    expect(owedIn(work.conversation.view.messages)).toBeUndefined();
    const s = switchMode(work, 'code');
    s.auto = true;
    expect(await nextChecks(s)).toEqual([]);
  });

  it('are kept through a turn in work mode', async () => {
    const first = conversation();
    await cut(first);
    const work = switchMode(first, 'work');
    work.auto = true;
    await steered(work, [write('b.txt'), says('Done.')]);
    const s = switchMode(work, 'code');
    s.auto = true;
    expect(await nextChecks(s)).toEqual(BOTH);
  });

  it('are gone with the work: a cut to before it, or a new conversation', async () => {
    const gone: [string, (s: Session) => void][] = [
      ['/delete or /rewind', (s) => cutConversation(s, 0)],
      ['/clear', (s) => s.clear()],
    ];
    for (const [how, take] of gone) {
      const s = conversation();
      await cut(s);
      take(s);
      expect(await nextChecks(s), how).toEqual([]);
    }
  });

  it('stay with the work when only the message is deleted, and when the conversation is copied', async () => {
    const s = conversation();
    await cut(s);
    const copy = forkSession(s, s.conversation.view.messages.length);
    copy.auto = true;
    expect(await nextChecks(copy)).toEqual(BOTH);
    await steered(s, [{ content: '', error: { status: 400, message: 'no such model' } }]).catch(() => {});
    cutConversation(s, userTurns(s.conversation.view.messages).at(-1)?.index ?? 0);
    expect(await nextChecks(s)).toEqual(BOTH);
  });

  it('are kept when a summary takes the turn that left them', async () => {
    const s = conversation();
    await cut(s);
    const { view } = s.conversation;
    s.planMode = true;
    fake.script = [says('Planned.')];
    await run(s, 'think first');
    s.planMode = false;
    s.conversation.apply({
      kind: 'compact',
      basis: s.conversation.view.generation,
      cut: view.messages.length,
      pinned: { task: 'make a.txt', constraints: [], decisions: [], files: [], progress: '' },
      tokensOf: () => 1,
    });
    expect(await nextChecks(s)).toEqual(BOTH);
  });

  it('change nothing that is sent', async () => {
    const s = conversation();
    mkdirSync(join(s.cwd, 'src'));
    await cut(s);
    await steered(s);
    expect(JSON.stringify(fake.requests)).not.toMatch(/"(owes|steers|finishGate)"/);
    const [first, ...later] = fake.requests;
    for (const request of later) {
      expect(request.messages.slice(0, first.messages.length)).toEqual(first.messages);
    }
  });
});
