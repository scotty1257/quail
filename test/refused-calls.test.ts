import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, ApprovalAnswer } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { FakeOllama, type Reply } from './fake-ollama';

/**
 * A model that keeps making a call quail refuses gets the same answer every time. With no other model to turn to (the
 * heavy model is the same one by default), it did so for all 30 steps of the turn (#349).
 */

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => fake.reset());

const call = (name: string, args: Record<string, unknown>): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

/** A code-mode turn whose model answers with `script` in order and then says "done"; escalation is a handover. */
async function turn(
  script: Reply[],
  o: { heavy?: string; consult?: boolean; plan?: boolean; interactive?: boolean; answer?: () => ApprovalAnswer } = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), 'quail-refused-'));
  writeFileSync(join(cwd, 'a.txt'), 'one\n');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    escalation: o.consult ? 'consult' : 'handover',
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: {
      ...DEFAULTS.models,
      code: 'small',
      chat: 'small',
      fast: 'small',
      agent: 'small',
      heavy: o.heavy ?? 'small',
    },
  };
  const s = createSession({ config, mode: 'code', cwd, model: 'small' });
  s.auto = !o.plan;
  s.planMode = !!o.plan;
  fake.script = [...script];
  const evs: AgentEvent[] = [];
  for await (const e of s.run('look around', {
    signal: new AbortController().signal,
    interactive: o.interactive,
    approve: async () => o.answer?.() ?? 'yes',
  }))
    evs.push(e);
  s.close();
  const ended = evs.flatMap((e) => (e.type === 'notice' && e.ends ? [e.text] : []));
  return { s, evs, ended, steps: evs.filter((e) => e.type === 'assistant').length };
}

const often = (reply: Reply) => Array.from({ length: 40 }, () => reply);

describe('a model stuck on a call that is refused', { timeout: 20_000 }, () => {
  it('ends the turn after three steps of the same repeated call, and says what kept failing', async () => {
    const { ended, steps } = await turn(often(call('list_dir', { path: '.' })), { interactive: true });
    // Two that ran and three that were refused.
    expect(steps).toBe(5);
    expect(ended).toEqual([
      "Stopped the turn: the model's last 3 steps made no call that could run. What kept failing: list_dir (the same call again and again). Send a message that says what to do differently, or try another model with /model.",
    ]);
  });

  it('ends it on arguments that stay wrong, naming what is wrong with them', async () => {
    const { ended, steps } = await turn(often(call('read_file', { limit: 'x' })));
    expect(steps).toBe(3);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatch(/What kept failing: read_file \(bad arguments: .*path/);
    // Nobody is there to answer in a headless run.
    expect(ended[0]).not.toContain('/model');
  });

  it('ends it on a write_file that is cut off at the token limit every time', async () => {
    const { ended, steps } = await turn(often({ ...call('write_file', {}), doneReason: 'length' }));
    expect(steps).toBe(3);
    expect(ended[0]).toMatch(/What kept failing: write_file \(cut off at the token limit\)/);
  });

  it('ends it on calls that plan mode does not run', async () => {
    const { ended, steps } = await turn(often(call('write_file', { path: 'b.txt', content: 'b' })), { plan: true });
    expect(steps).toBe(3);
    expect(ended[0]).toMatch(/What kept failing: write_file \(plan mode: read-only\)/);
  });

  it('ends it on a plan that is handed in over and over once it was approved', async () => {
    const { ended, steps } = await turn(often(call('exit_plan', { plan: '1. Look\n2. Fix it' })));
    // Two answered "already approved", three refused as repeats.
    expect(steps).toBe(5);
    expect(ended[0]).toMatch(/What kept failing: exit_plan \(the same call again and again\)/);
  });

  it('ends it after six steps when the refusals differ, naming the last ones', async () => {
    const script = Array.from({ length: 40 }, (_, i) => call(`tool_${i}`, {}));
    const { ended, steps } = await turn(script);
    expect(steps).toBe(6);
    expect(ended[0]).toContain('last 6 steps');
    expect(ended[0]).toContain('tool_5 (unknown tool)');
  });

  it("ends a subagent's turn too, and its parent carries on", async () => {
    fake.responder = (r) => {
      const agent = r.messages.some((m) => m.content.includes('Find the parser'));
      if (agent && r.messages.at(-1)?.role !== 'tool' && r.messages.some((m) => m.role === 'tool')) return undefined;
      return agent && !JSON.stringify(r.messages).includes('look around') ? call('list_dir', { path: '.' }) : undefined;
    };
    const { evs } = await turn([
      call('task', { agent: 'explore', task: 'Find the parser' }),
      { content: 'The agent found nothing.' },
    ]);
    expect(fake.requests.length).toBeLessThan(12);
    expect(evs.filter((e) => e.type === 'assistant').at(-1)).toMatchObject({
      message: { content: 'The agent found nothing.' },
    });
  });
});

describe('a refused call that is not the end of the turn', { timeout: 20_000 }, () => {
  it('carries on when a different call follows, however often that happens', async () => {
    const bad = call('read_file', {});
    const good = (n: number) => call('grep', { pattern: `word ${n}` });
    const { ended, evs } = await turn([
      bad,
      bad,
      good(1),
      bad,
      bad,
      good(2),
      bad,
      bad,
      good(3),
      { content: 'found it' },
    ]);
    expect(ended).toEqual([]);
    expect(evs.filter((e) => e.type === 'assistant').at(-1)).toMatchObject({ message: { content: 'found it' } });
  });

  it('carries on when another call of the same step ran', async () => {
    const both = (n: number): Reply => ({
      tool_calls: [
        { function: { name: 'nope', arguments: {} } },
        { function: { name: 'grep', arguments: { pattern: `word ${n}` } } },
      ],
    });
    const { ended } = await turn([both(1), both(2), both(3), both(4), { content: 'found it' }]);
    expect(ended).toEqual([]);
  });

  it('gives wrong names for an argument six steps, not three, though each is refused in the same words', async () => {
    const guess = (name: string) => call('grep', { [name]: 'one' });
    const guesses = ['foo', 'needle', 'what', 'find'].map(guess);
    const found = await turn([...guesses, guess('pattern'), { content: 'found it' }]);
    expect(found.ended).toEqual([]);
    expect(found.s.conversation.view.messages.at(-1)).toMatchObject({ content: 'found it' });
    const names = Array.from({ length: 40 }, (_, i) => guess(`name${i}`));
    expect((await turn(names)).steps).toBe(6);
    // One option, whatever the question: ask_user reads its own arguments.
    const questions = names.map((_, i) => call('ask_user', { question: `Which ${i}?`, options: ['Yes'] }));
    expect((await turn(questions, { interactive: true })).steps).toBe(6);
  });

  it('starts again after a step that made no call: a plan as text, and what the owner said to it', async () => {
    const early = call('write_file', { path: 'b.txt', content: 'b' });
    const { ended, s } = await turn(
      [early, early, { content: 'Plan:\n1. Write b.txt\n2. Test it' }, early, { content: 'I will wait.' }],
      { plan: true, answer: () => ({ feedback: 'Use c.txt.' }) },
    );
    expect(ended).toEqual([]);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ content: 'I will wait.' });
  });

  it('does not count what the owner answered: plan feedback, given as often as they like', async () => {
    const plan = (n: number) => call('exit_plan', { plan: `1. Try ${n}\n2. Test it` });
    const { ended, s } = await turn([plan(1), plan(2), plan(3), plan(4), { content: 'I will wait.' }], {
      plan: true,
      answer: () => ({ feedback: 'Smaller steps.' }),
    });
    expect(ended).toEqual([]);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ content: 'I will wait.' });
  });

  it("gives the heavy model's advice a chance", async () => {
    const bad = call('read_file', {});
    const { ended, s } = await turn([bad, bad, bad, { content: 'Pass a path.' }, bad, bad, { content: 'here it is' }], {
      heavy: 'big',
      consult: true,
    });
    expect(fake.requests.filter((r) => r.model === 'big')).toHaveLength(1);
    expect(ended).toEqual([]);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ content: 'here it is' });
  });

  it('gives a heavy model that takes over its own tries', async () => {
    const stuck = call('list_dir', { path: '.' });
    const { ended, evs, s } = await turn([stuck, stuck, stuck, stuck, stuck, { content: 'here it is' }], {
      heavy: 'big',
    });
    expect(evs.filter((e) => e.type === 'escalated')).toHaveLength(1);
    expect(fake.requests.filter((r) => r.model === 'big')).toHaveLength(3);
    expect(ended).toEqual([]);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ content: 'here it is' });
  });
});
