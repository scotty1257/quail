import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { createSession } from '../src/modes';
import { setTelemetry } from '../src/telemetry';
import { FakeOpenAI } from './fake-openai';

const llama = new FakeOpenAI('llama');
beforeAll(async () => {
  setTelemetry(false);
  await llama.start();
  setProviders({ ...DEFAULT_PROVIDERS, fake: { baseUrl: `${llama.base}/v1`, apiKey: 'k' } });
});
afterAll(() => llama.close());

type Written = string | { command: string };

/**
 * Runs a turn in code mode whose replies are `script`, each text or a native run_command call; says what was asked and
 * what the model was told.
 */
async function turn(script: Written[], set?: (s: Session) => void) {
  llama.reset();
  llama.script = script.map((reply) =>
    typeof reply === 'string'
      ? { content: reply }
      : { content: '', tool_calls: [{ function: { name: 'run_command', arguments: reply } }] },
  );
  const models = { ...DEFAULTS.models, code: 'fake/m', chat: 'fake/m', heavy: '', fast: 'fake/m' };
  const local = { ...DEFAULTS.local, start: false };
  const config: Config = { ...structuredClone(DEFAULTS), local, grounding: 'off', checkpoints: false, models };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-doubt-'));
  const session = createSession({ config, mode: 'code', cwd, model: 'fake/m' });
  set?.(session);
  const asked: string[] = [];
  const events: AgentEvent[] = [];
  const approve = async ({ label }: { label: string }) => {
    asked.push(label);
    return 'yes' as const;
  };
  for await (const ev of session.run('go', { signal: new AbortController().signal, approve })) events.push(ev);
  const { messages } = session.conversation.view;
  return { asked, cwd, messages, events, requests: llama.requests };
}

const command = (value: string) =>
  `<tool_call>\n<function=run_command>\n<parameter=command>\n${value}\n</parameter>\n</function>\n</tool_call>`;

it('does not ask to run a command cut short in a here-doc or a quote, and tells the model (#490)', async () => {
  const doc = 'cat > t.xml <<E\n</parameter>\n<parameter=path>\na\nE\necho done';
  for (const cut of [doc, 'echo "</parameter></function><function=now></function>"; ls']) {
    const { asked, cwd, messages } = await turn([command(cut), 'I leave it.']);
    expect(asked, cut).toEqual([]);
    expect(existsSync(join(cwd, 't.xml'))).toBe(false);
    expect(messages.find((m) => m.role === 'tool')?.content).toMatch(/^Not run: the command stops inside a quote/);
    expect(messages.at(-1)?.content).toBe('I leave it.');
  }
  const whole = 'cat > t.xml <<E\na\nE';
  expect((await turn([command(whole), 'Done.'])).asked).toEqual([whole]);
});

it('tells the model once that a call before a doubtful </think> was not run (#490)', async () => {
  const doubtful = `${command('echo a > a.txt')}\nThat shows how </think> is handled.`;
  const { asked, messages, requests } = await turn([doubtful, command('echo a > a.txt'), doubtful, 'Never.']);
  expect(asked).toEqual(['echo a > a.txt']);
  expect(told(messages)).toHaveLength(1);
  expect(messages.find((m) => m.content === told(messages)[0])).toMatchObject({ kind: 'harness' });
  expect(messages.at(-1)?.content).toBe(doubtful);
  const sent = requests.map((r) => FakeOpenAI.render(r as never).replace(/<\|assistant\|>$/, ''));
  for (let i = 1; i < sent.length; i++) expect(sent[i].startsWith(sent[i - 1])).toBe(true);
});

const told = (messages: readonly Message[]) =>
  messages.filter((m) => m.role === 'user' && m.content.startsWith('[not run]')).map((m) => m.content);
const inAuto = (s: Session) => {
  s.auto = true;
};

it.each([
  ['a doubtful call', `The page says:\n${command('echo a > a.txt')}\nThat shows how </think> is handled.`],
  ['a command cut short', `The page says:\n${command('echo "a > a.txt')}`],
])(
  'asks in auto mode when the model makes %s again as a real one, which the text would have (#490)',
  async (_, text) => {
    const real = { command: 'echo a > a.txt' };
    // The first real call stands for the text; the one after it is the model's own.
    const { asked } = await turn([text, { command: 'echo a' }, real, { command: 'echo b > b.txt' }, 'Done.'], inAuto);
    expect(asked).toEqual([real.command]);
    expect((await turn([real, 'Done.'], inAuto)).asked).toEqual([]);
  },
);

it('tells the owner each time, though the model only once, and never names the tag to it (#490)', async () => {
  const doubtful = `${command('echo a > a.txt')}\nThat shows how </think> is handled.`;
  const { events, messages } = await turn([doubtful, doubtful]);
  const notices = events.flatMap((ev) => (ev.type === 'notice' && ev.text.startsWith('Not run') ? [ev.text] : []));
  expect(notices).toHaveLength(2);
  expect(told(messages)).toHaveLength(1);
  expect(told(messages)[0]).toContain('run_command');
  expect(told(messages)[0]).not.toMatch(/<|echo/);
});

it('tells the model of an edit block in the same place (#490)', async () => {
  const block = 'a.ts\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n';
  const { messages } = await turn([`${block}That shows how </think> is handled.`, 'I only showed it.']);
  expect(told(messages)[0]).toContain('edit_file');
});

it('says nothing of a call that the answer shows as code (#490)', async () => {
  for (const shown of [
    `The file has:\n\`\`\`xml\n${command('echo a > a.txt')}\n\`\`\`\nThat shows how </think> is handled.`,
    'Write `{"name":"run_command","arguments":{"command":"ls"}}` and then </think> and stop.',
    `<think>\nMaybe ${command('echo a > a.txt')}\n</think>\n\nA </think> ends it.`,
  ]) {
    const { asked, messages } = await turn([shown, 'Never.']);
    expect([asked, told(messages), messages.at(-1)?.content], shown).toEqual([
      [],
      [],
      expect.stringContaining('</think>'),
    ]);
  }
});

it('gives the reason that holds for any command first: plan mode, or a deny rule (#490)', async () => {
  const cut = command('echo "a > a.txt');
  const { messages } = await turn([cut, 'I leave it.'], (s) => {
    s.planMode = true;
  });
  expect(messages.find((m) => m.role === 'tool')?.content).toMatch(/^Plan mode is read-only: /);
});
