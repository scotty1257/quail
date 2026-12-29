import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';

import { STEER_CONTEXT, WORK_CUT_SHORT, withSteerContext } from '../src/agent/steer';
import { stripContext } from '../src/attachments';
import { type Checks, type Config, DEFAULTS } from '../src/config';
import { INTERRUPTED_NOTE } from '../src/interaction/strip';
import { pinForTurn } from '../src/interaction/turnpins';
import { createSession } from '../src/modes';
import { FakeOllama, renderFake } from './fake-ollama';
import { realTempDir } from './helpers';
import { isRunInSandbox } from './own-sandbox';

/*
 * Steering: the owner sends a message into the running turn. The turn ends between two steps, and the message starts a
 * turn of its own that carries the work on.
 */
const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(() => {
  const data = realTempDir('steer-data');
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  fake.reset();
});

function conversation(checks: Partial<Checks> = {}, over: Partial<Config> = {}): Session {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    local: { ...DEFAULTS.local, start: false },
    grounding: 'off',
    checkpoints: false,
    memory: { capture: 'off', remote: '' },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false, ...checks },
    models: { ...DEFAULTS.models, code: 'small', heavy: 'big', fast: 'small', embed: '' },
    ...over,
  };
  const s = createSession({ config, mode: 'code', cwd: realTempDir('steer'), model: 'small' });
  s.auto = true;
  return s;
}

const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const write = (path: string, content = 'x') => call('write_file', { path, content });

async function run(
  s: Session,
  input: string,
  opts: Partial<Parameters<Session['run']>[1]> = {},
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const signal = new AbortController().signal;
  for await (const e of s.run(input, { signal, approve: async () => 'yes', ...opts })) events.push(e);
  return events;
}

/** A message that waits to go in from the start of the turn, and whether it has been taken. */
function message(there = () => true) {
  const steering = {
    taken: 0,
    waits: () => steering.taken === 0 && there(),
    take: () => {
      if (!steering.waits()) return false;
      steering.taken++;
      return true;
    },
  };
  return steering;
}

const notices = (events: AgentEvent[]) => events.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const roles = (s: Session) => s.conversation.view.messages.map((m) => m.role);
const harness = (s: Session, tag: string) =>
  s.conversation.view.messages.filter((m) => m.kind === 'harness' && m.content.startsWith(tag));
const lastOf = (s: Session) => s.conversation.view.messages.at(-1);

describe('a message the owner sends into the running turn', { timeout: 20_000 }, () => {
  it('ends the turn after the step, as done, and carries the work on in a turn of its own', async () => {
    const s = conversation();
    fake.script = [write('a.txt'), { content: 'Both done.' }];
    const cut = await run(s, 'make a.txt and b.txt', { steering: message() });
    expect(notices(cut)).toEqual([]);
    expect(s.stoppedBy).toBeUndefined();
    expect(fake.requests).toHaveLength(1);
    expect(roles(s)).toEqual(['user', 'assistant', 'tool']);
    expect(existsSync(join(s.cwd, 'a.txt'))).toBe(true);

    await run(s, 'call the second one c.txt', { steers: true });
    expect(roles(s)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
    const sent = s.conversation.view.messages[3];
    expect(sent.kind).toBe('owner');
    expect(sent.content).toContain(STEER_CONTEXT);
    expect(stripContext(sent.content)).toBe('call the second one c.txt');
    expect(s.turns).toBe(2);
  });

  it('changes no byte before the message', async () => {
    const s = conversation();
    fake.script = [write('a.txt'), write('b.txt'), { content: 'Done.' }];
    const steering = message(() => fake.requests.length === 2);
    await run(s, 'make a.txt and b.txt', { steering });
    await run(s, 'and c.txt', { steers: true });
    const [, before, after] = fake.requests;
    expect(renderFake(after).startsWith(renderFake(before))).toBe(true);
    expect(after.tools).toEqual(before.tools);
    const added = after.messages.slice(before.messages.length);
    expect(added.map((m) => m.role)).toEqual(['assistant', 'tool', 'user']);
    // No two messages in the user's role next to each other: some chat templates refuse that.
    expect(after.messages.some((m, i) => m.role === 'user' && after.messages[i + 1]?.role === 'user')).toBe(false);
  });

  it('waits for the next step that ends in tool results when quail itself has just told the model something', async () => {
    const s = conversation({ finishGate: true });
    fake.script = [write('a.txt'), { content: 'Done.' }, write('b.txt'), { content: 'Carried on.' }];
    // Sent while the answer is written that the finish check follows.
    const steering = message(() => fake.requests.length >= 2);
    await run(s, 'make a.txt', { steering });
    expect(harness(s, '[finish check]')).toHaveLength(1);
    expect(fake.requests).toHaveLength(3);
    expect(roles(s)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'tool']);
  });

  it.skipIf(isRunInSandbox)('leaves a step that answers without tools to end the turn, with its checks', async () => {
    const s = conversation({ verify: 'test -f a.txt' });
    fake.script = [write('a.txt'), { content: 'Done.' }];
    const steering = message(() => fake.requests.length >= 2);
    const events = await run(s, 'make a.txt', { steering });
    expect(events.filter((e) => e.type === 'tool_end' && e.name === 'check')).toHaveLength(1);
    expect(lastOf(s)?.content).toBe('Done.');
    expect(steering.taken).toBe(0);
  });

  it('goes on when the message has gone meanwhile', async () => {
    const s = conversation();
    fake.script = [write('a.txt'), { content: 'Done.' }];
    await run(s, 'make a.txt', { steering: { waits: () => true, take: () => false } });
    expect(lastOf(s)?.content).toBe('Done.');
  });

  it('is not taken by a turn that is stopped as the step ends', async () => {
    const s = conversation();
    const stop = new AbortController();
    fake.script = [write('a.txt')];
    const steering = message();
    const turn = async () => {
      for await (const e of s.run('go', { signal: stop.signal, approve: async () => 'yes', steering }))
        if (e.type === 'tool_end') stop.abort();
    };
    await turn().catch((e: Error) => {
      if (e.name !== 'AbortError') throw e;
    });
    expect(steering.taken).toBe(0);
    expect(lastOf(s)?.content).toContain(INTERRUPTED_NOTE);
  });

  it('does not hand the turn to the heavy model, or ask it for advice, for nothing', async () => {
    for (const escalation of ['handover', 'consult'] as const) {
      const s = conversation({}, { escalation });
      s.escalateAfter = 1;
      fake.requests = [];
      fake.script = [call('read_file', { path: 'missing.txt' }), { content: 'Done.' }];
      const events = await run(s, 'read it', { steering: message() });
      expect(events.some((e) => e.type === 'escalated')).toBe(false);
      expect(notices(events)).toEqual([]);
      expect(fake.requests.map((r) => r.model)).toEqual(['small']);
    }
  });

  it('waits a step longer when it was sent while the heavy model was asked for advice', async () => {
    const s = conversation({}, { escalation: 'consult' });
    s.escalateAfter = 1;
    fake.script = [
      call('read_file', { path: 'missing.txt' }),
      { content: 'Look for another file.' },
      write('a.txt'),
      { content: 'Done.' },
    ];
    await run(s, 'read it', { steering: message(() => fake.requests.length === 2 || fake.requests.length === 3) });
    expect(fake.requests.map((r) => r.model)).toEqual(['small', 'big', 'small']);
    expect(roles(s)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant', 'tool']);
  });

  it('hands the turn over after all, in the same step, when the message it was spared for has gone', async () => {
    const s = conversation({}, { escalation: 'handover' });
    s.escalateAfter = 1;
    fake.script = [call('read_file', { path: 'missing.txt' }), write('a.txt'), { content: 'Done.' }];
    await run(s, 'read it', { steering: { waits: () => fake.requests.length === 1, take: () => false } });
    expect(fake.requests.map((r) => r.model)).toEqual(['small', 'big', 'big']);
  });

  it('keeps an unfinished plan, and the model is reminded of it', async () => {
    const s = conversation();
    fake.script = [call('plan', { steps: ['write a.txt', 'write b.txt'] }), { content: 'Done.' }];
    await run(s, 'make both', { steering: message() });
    expect(s.plan).toHaveLength(2);
    await run(s, 'call it c.txt', { steers: true });
    expect(s.plan).toHaveLength(2);
    expect(fake.requests.at(-1)?.messages.at(-1)?.content).toContain('write b.txt');
  });
});

describe('a message sent into a turn that the heavy model has', { timeout: 20_000 }, () => {
  /** "read it" was handed to the heavy model, and has ended for a message. */
  async function handedOver(over: Partial<Config> = {}) {
    const s = conversation({}, { escalation: 'handover', ...over });
    s.escalateAfter = 1;
    fake.requests = [];
    fake.script = [call('read_file', { path: 'missing.txt' }), write('a.txt')];
    await run(s, 'read it', { steering: message(() => fake.requests.length === 2) });
    expect(models()).toEqual(['small', 'big']);
    expect([s.model, s.ownModel]).toEqual(['small', 'small']);
    return s;
  }
  const models = () => fake.requests.map((r) => r.model);

  it('stays with it, and the model it was taken from has the next turn', async () => {
    const s = await handedOver();
    fake.script = [write('b.txt'), { content: 'Done.' }, { content: 'Hello.' }];
    const events = await run(s, 'never mind that file', { steers: true });
    expect(models().slice(2)).toEqual(['big', 'big']);
    expect(events.some((e) => e.type === 'escalated')).toBe(false);
    expect([s.model, s.ownModel]).toEqual(['small', 'small']);
    // Nothing before the message is new to that model.
    const [, before, after] = fake.requests;
    expect(renderFake(after).startsWith(renderFake(before))).toBe(true);
    await run(s, 'hello');
    expect(models().at(-1)).toBe('small');
  });

  it('stays with it through a second one', async () => {
    const s = await handedOver();
    fake.script = [write('b.txt'), { content: 'Done.' }];
    await run(s, 'never mind that file', { steers: true, steering: message() });
    await run(s, 'nor the other', { steers: true });
    expect(models()).toEqual(['small', 'big', 'big', 'big']);
    expect(s.model).toBe('small');
  });

  it('is given back when the heavy model can’t answer it', async () => {
    const s = await handedOver();
    fake.script = [{ content: '' }, { content: 'Done.' }];
    const told = notices(await run(s, 'never mind that file', { steers: true }));
    expect(told.join()).toContain('small carries on');
    expect(models().slice(2)).toEqual(['big', 'small']);
    expect([s.model, s.ownModel]).toEqual(['small', 'small']);
  });

  it('leaves the model as it was when the turn is stopped or fails', async () => {
    const s = await handedOver();
    fake.script = [{ content: '', error: { status: 400, message: 'no such model' } }];
    await run(s, 'never mind that file', { steers: true }).catch(() => {});
    expect([s.model, s.ownModel]).toEqual(['small', 'small']);
  });

  it('starts on the model of its own command, and on the usual one when it is sent again', async () => {
    const s = await handedOver();
    const { unpin } = pinForTurn(s, { model: 'other' });
    fake.script = [{ content: 'Done.' }];
    await run(s, 'never mind that file', { steers: true });
    unpin();
    expect(models().at(-1)).toBe('other');

    const next = await handedOver();
    fake.script = [{ content: 'Done.' }, { content: 'Done.' }];
    await run(next, 'never mind that file', { steers: true });
    next.cutTo(5, { resending: true });
    await run(next, 'never mind that file', { steers: true });
    expect(models().slice(-2)).toEqual(['big', 'small']);
  });

  it('has nothing to do with an earlier message that is sent again after a cut, or in a new conversation', async () => {
    for (const take of [(s: Session) => s.cutTo(0, { resending: true }), (s: Session) => s.clear()]) {
      const s = await handedOver();
      take(s);
      fake.script = [{ content: 'Done.' }];
      await run(s, 'an earlier one', { steers: true });
      expect(models().at(-1)).toBe('small');
    }
  });

  it('does not go to one in the cloud once another window has read a secret, which the owner is told', async () => {
    fake.cloud = ['big'];
    const s = await handedOver();
    s.egress.note('read .env (environment file, may hold secrets)');
    s.egress.fromElsewhere = true;
    fake.script = [{ content: 'Done.' }];
    expect(notices(await run(s, 'never mind that file', { steers: true }))).toEqual([
      expect.stringContaining("Didn't send this conversation to big: it read .env"),
    ]);
    expect(models().at(-1)).toBe('small');
  });
});

describe('files edited before a message was sent in', { timeout: 20_000 }, () => {
  const CHECKS = { verify: 'test -f a.txt', finishGate: true, tryIt: true };
  const checked = (events: AgentEvent[]) => events.filter((e) => e.type === 'tool_end' && e.name === 'check').length;

  it('are checked by the turn of the message, once', async () => {
    const s = conversation(CHECKS);
    fake.script = [write('a.txt'), { content: 'Noted.' }, { content: 'Looked again.' }, { content: 'Hello.' }];
    const cut = await run(s, 'make a.txt', { steering: message() });
    expect(checked(cut)).toBe(0);
    const next = await run(s, 'thanks, that is all', { steers: true });
    expect(checked(next)).toBe(1);
    expect(harness(s, '[finish check]')).toHaveLength(1);

    // Its work has gone on, so there is nothing to say of it.
    expect(s.sayRefused('Not that.')).toBe('Not that.');
    const later = await run(s, 'hello');
    expect(checked(later)).toBe(0);
    expect(harness(s, '[finish check]')).toHaveLength(1);
  });

  it.skipIf(isRunInSandbox)(
    'are not counted again when the message goes in after a check that has seen them',
    async () => {
      const s = conversation(CHECKS);
      fake.script = [write('a.txt'), { content: 'Done.' }, call('read_file', { path: 'a.txt' }), { content: 'Hello.' }];
      await run(s, 'make a.txt', { steering: message(() => fake.requests.length >= 2) });
      expect(harness(s, '[finish check]')).toHaveLength(1);
      expect(checked(await run(s, 'hello', { steers: true }))).toBe(0);
      expect(harness(s, '[finish check]')).toHaveLength(1);
    },
  );

  it('and those of a UI get the nudge to try it in that turn', async () => {
    const s = conversation({ tryIt: true });
    fake.script = [write('page.html', '<p>hi</p>'), { content: 'Noted.' }, { content: 'Tried.' }];
    await run(s, 'make a page', { steering: message() });
    expect(harness(s, '[try it]')).toHaveLength(0);
    await run(s, 'thanks', { steers: true });
    expect(harness(s, '[try it]')).toHaveLength(1);
  });

  it.skipIf(isRunInSandbox)(
    'are checked by the next turn when a hook blocks the message, and the owner hears that the work stopped',
    async () => {
      const block = 'if grep -q secret; then echo "not that" >&2; exit 2; fi';
      const s = conversation(CHECKS, { hooks: [{ event: 'UserPromptSubmit', command: block }] });
      fake.script = [write('a.txt'), { content: 'Hello.' }];
      await run(s, 'make a.txt', { steering: message() });
      const told = notices(await run(s, 'the secret one', { steers: true }));
      // In one notice, the reason first: a screen reader says one.
      expect(told).toEqual([`A UserPromptSubmit hook blocked this message: not that. ${WORK_CUT_SHORT}`]);
      expect(checked(await run(s, 'hello'))).toBe(1);
      expect(harness(s, '[finish check]')).toHaveLength(1);
      expect(JSON.stringify(s.conversation.view.messages)).not.toContain(STEER_CONTEXT);
    },
  );

  it('says so once when the front end refuses the message itself', async () => {
    const s = conversation();
    fake.script = [write('a.txt')];
    await run(s, 'make a.txt', { steering: message() });
    expect(s.sayRefused('Can it be read?')).toBe(`Can it be read? ${WORK_CUT_SHORT}`);
    expect(s.sayRefused('Can it be read?')).toBe('Can it be read?');
  });
});

describe('withSteerContext', () => {
  it('writes into the <context> that is there, and makes one where there is none', () => {
    const block = `<context>\n${STEER_CONTEXT}\n</context>`;
    expect(withSteerContext(undefined)).toBe(block);
    expect(withSteerContext('<context>\nDate: today\n</context>')).toBe(
      `<context>\nDate: today\n${STEER_CONTEXT}\n</context>`,
    );
    expect(withSteerContext('<memory>\nm\n</memory>')).toBe(`${block}\n\n<memory>\nm\n</memory>`);
  });
});
