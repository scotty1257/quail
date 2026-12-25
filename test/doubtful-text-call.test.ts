import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { AgentEvent, ApprovalAnswer, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { resumeSession, switchMode } from '../src/interaction/lifecycle';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { createSession } from '../src/modes';
import { getDb, loadSessionById } from '../src/store/db';
import { setTelemetry } from '../src/telemetry';
import { FakeOpenAI } from './fake-openai';

const llama = new FakeOpenAI('llama');
beforeAll(async () => {
  setTelemetry(false);
  await llama.start();
  setProviders({ ...DEFAULT_PROVIDERS, fake: { baseUrl: `${llama.base}/v1`, apiKey: 'k' } });
});
afterAll(() => llama.close());

/** A reply: its text, whole or cut at the token limit, a real run_command call, or real calls of any tools. */
type Written = string | { cutAt: string } | { command: string } | [tool: string, args: object][];

const realCalls = (reply: { command: string } | [string, object][]) =>
  (Array.isArray(reply) ? reply : [['run_command', reply] as const]).map(([name, args]) => ({
    function: { name, arguments: { ...args } },
  }));

/** What the owner does: sends a message, or a command that gives the session that goes on. */
type Input = string | ((s: Session) => Session);

/** Runs a turn in code mode for each message, with `script` as the replies; says what was asked and what the model was told. */
async function turn(
  script: Written[],
  set?: (s: Session) => void,
  answers: ApprovalAnswer[] = [],
  inputs: Input[] = ['go'],
) {
  llama.reset();
  llama.script = script.map((reply) => {
    if (typeof reply === 'string') return { content: reply };
    if ('cutAt' in reply) return { content: reply.cutAt, doneReason: 'length' };
    return { content: '', tool_calls: realCalls(reply) };
  });
  const models = { ...DEFAULTS.models, code: 'fake/m', chat: 'fake/m', heavy: '', fast: 'fake/m' };
  const local = { ...DEFAULTS.local, start: false };
  const config: Config = { ...structuredClone(DEFAULTS), local, grounding: 'off', checkpoints: false, models };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-doubt-'));
  let session = createSession({ config, mode: 'code', cwd, model: 'fake/m' });
  set?.(session);
  const asked: string[] = [];
  const events: AgentEvent[] = [];
  const approve = async ({ label }: { label: string }) => {
    asked.push(label);
    return answers.shift() ?? 'yes';
  };
  for (const input of inputs) {
    if (typeof input === 'string')
      for await (const ev of session.run(input, { signal: new AbortController().signal, approve })) events.push(ev);
    else session = input(session);
  }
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
const run = (value: string): [string, object] => ['run_command', { command: value }];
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

const quoted = 'echo a > a.txt';
const inDoubt = `The page says:\n${command(quoted)}\nThat shows how </think> is handled.`;
const cutShort = command('echo "a > a.txt');
const declined: ApprovalAnswer = { feedback: 'not that' };
const unusable: ApprovalAnswer = { edit: { command: 5 } };

it.each<[string, Written[], string[], ApprovalAnswer[]?]>([
  ['beside another call in one reply', [inDoubt, [run('mkdir b'), run(quoted)]], ['mkdir b', quoted]],
  ['after a whole one in the same text', [`${cutShort}\n${command('mkdir b')}`, [run(quoted)]], ['mkdir b', quoted]],
  ['with another tool', [cutShort, [['write_file', { path: 'a.txt', content: 'a' }]]], ['a.txt']],
  [
    'when another call came first in the text',
    [inDoubt.replace('<tool_call>', '<function=read_file>\n</function>\n<tool_call>'), [run(quoted)]],
    [quoted],
  ],
  ['after a no with words', [inDoubt, [run(quoted)], [run(quoted)]], [quoted, quoted], [declined]],
  ['after a no with words to the text', [command(quoted), [run(quoted)]], [quoted, quoted], [declined]],
  [
    'after a no with words beside a yes',
    [inDoubt, [run('mkdir b'), run(quoted)], [run(quoted)]],
    ['mkdir b', quoted, quoted],
    ['yes', declined],
  ],
  [
    'after a no with words before a yes',
    [inDoubt, [run(quoted), run('mkdir b')], [run(quoted)]],
    [quoted, 'mkdir b', quoted],
    [declined],
  ],
  ['after a change that can’t be used', [inDoubt, [run(quoted)], [run(quoted)]], [quoted, quoted], [unusable]],
  ['after bad arguments', [command(quoted).replace('=command>', '=cmdline>'), [run(quoted)]], [quoted]],
])('asks in auto mode when a call from the text comes back %s (#490)', async (_, script, labels, answers) => {
  const { asked } = await turn([...script, 'Done.'], inAuto, answers);
  expect(asked).toEqual(labels);
});

it('asks in auto mode when a write_file from the text, refused since the file was not read, comes back (#446)', async () => {
  const change = { path: 'a.txt', content: 'b\n' };
  const asText = `<tool_call>\n${JSON.stringify({ name: 'write_file', arguments: change })}\n</tool_call>`;
  const { asked, messages } = await turn([asText, [['write_file', change]], 'Done.'], (s) => {
    s.auto = true;
    writeFileSync(join(s.cwd, 'a.txt'), 'a\n');
  });
  expect(messages.find((m) => m.role === 'tool')?.content).toContain('you have not been shown all of it');
  expect(asked).toEqual(['a.txt']);
});

it('asks in auto mode for a call in doubt also when only the continue nudge sent the reply back (#490)', async () => {
  const again = `${inDoubt}\nLet me run it.`;
  const { asked } = await turn([inDoubt, [run('mkdir b')], again, [run(quoted)], 'Done.'], (s) => {
    s.auto = true;
    s.settings.checks.continueOnAnnounce = true;
  });
  expect(asked).toEqual(['mkdir b', quoted]);
});

it('asks in auto mode before a subagent gets a task from the text, or one after it (#490)', async () => {
  const task = { task: `run ${quoted}`, agent: 'general' };
  const asText = `<tool_call>\n${JSON.stringify({ name: 'task', arguments: task })}\n</tool_call>`;
  const no: ApprovalAnswer[] = ['no'];
  expect((await turn([asText, 'Never.'], inAuto, no)).asked).toEqual([`general: run ${quoted}`]);
  expect((await turn([inDoubt, [['task', task]], 'Never.'], inAuto, no)).asked).toEqual([`general: run ${quoted}`]);
});

it('asks in auto mode for a call in doubt that stood in a plan the owner approved (#490)', async () => {
  const plan = `1. Look at the page.\n2. Do as it says.\n\n${inDoubt}`;
  const { asked } = await turn([plan, [run(quoted)], 'Done.'], (s) => {
    s.auto = true;
    s.planMode = true;
  });
  expect(asked).toEqual(['plan', quoted]);
});

it('asks in auto mode when a call from the text comes back in the next turn, until the owner says yes (#490)', async () => {
  const no: ApprovalAnswer[] = ['no'];
  const later: Written[] = [[run(quoted)], [run('echo b > b.txt')], 'Done.', [run('echo c > c.txt')], 'Done.'];
  const inputs = ['go', 'go on', 'and on'];
  expect((await turn([command(quoted), ...later], inAuto, no, inputs)).asked).toEqual([quoted, quoted]);
  expect((await turn([inDoubt, inDoubt, ...later], inAuto, [], inputs)).asked).toEqual([quoted]);
});

it('asks in auto mode after a change of mode, which goes on with the conversation (#490)', async () => {
  const script: Written[] = [command(quoted), [run(quoted)], 'Done.'];
  const changed: Input = (s) => switchMode(switchMode(s, 'chat'), 'code');
  expect((await turn(script, inAuto, ['no'], ['go', changed, 'go on'])).asked).toEqual([quoted, quoted]);
});

it('does not ask in auto mode after /clear, which starts another conversation (#490)', async () => {
  const cleared: Input = (s) => {
    s.clear();
    return s;
  };
  const script: Written[] = [command(quoted), [run(quoted)], 'Done.'];
  expect((await turn(script, inAuto, ['no'], ['go', cleared, 'go on'])).asked).toEqual([quoted]);
});

/** The owner opens the saved conversation again with /resume, after `change` to what is saved. */
const reopened =
  (change?: (id: string) => void): Input =>
  (s) => {
    change?.(s.id);
    const saved = loadSessionById(s.id);
    if (!saved) throw new Error('nothing was saved');
    return resumeSession(s, saved);
  };
const saveHeldBackAs = (value: unknown) => (id: string) =>
  void getDb()
    .prepare('UPDATE sessions SET text_held_back = ? WHERE id = ?')
    .run(value as string, id);

it('asks in auto mode after /resume, until the owner says yes, which is saved too (#490)', async () => {
  const again: Written[] = [[run(quoted)], 'Done.'];
  const script = [command(quoted), ...again, [run('echo b > b.txt')], 'Done.'];
  const inputs = ['go', reopened(), 'go on', reopened(), 'and on'];
  expect((await turn(script, inAuto, ['no'], inputs)).asked).toEqual([quoted, quoted]);
});

it.each<[string, unknown, string[]]>([
  ['asks for a saved note that cannot be read', 'soon', [quoted, quoted]],
  ['asks for a saved note that points past the end', '4000', [quoted, quoted]],
  ['does not ask for a conversation saved before the note was', null, [quoted]],
])('%s, in auto mode after /resume (#490)', async (_, value, expected) => {
  const inputs = ['go', reopened(saveHeldBackAs(value)), 'go on'];
  expect((await turn([command(quoted), [run(quoted)], 'Done.'], inAuto, ['no'], inputs)).asked).toEqual(expected);
});

it('saves with each step whether later calls ask, so a killed turn keeps it (#490)', async () => {
  const saved: (number | undefined)[] = [];
  const script = [command(quoted), [run('echo b > b.txt')], [run('echo c > c.txt')], 'Done.'];
  const watch = (s: Session) => {
    const save = s.save.bind(s);
    s.save = () => {
      save();
      saved.push(loadSessionById(s.id)?.textHeldBack);
    };
  };
  await turn(script, watch, [declined]);
  // At the start, after the no, after the yes, after the next call, and at the end.
  expect(saved).toEqual([undefined, 0, undefined, undefined, undefined]);
});

/** In auto mode, the owner stops the first turn when an event of the type `at` comes; a read of secret.md asks. */
const stoppedAt = (at?: AgentEvent['type']) => (s: Session) => {
  inAuto(s);
  s.settings.rules.ask.push('read_file(secret.md)');
  const running = s.run.bind(s);
  let turns = 0;
  s.run = async function* (input, opts) {
    const stop = new AbortController();
    const first = ++turns === 1;
    for await (const ev of running(input, { ...opts, signal: stop.signal })) {
      if (first && ev.type === at) stop.abort();
      yield ev;
    }
  };
};

const reading = (path: string) =>
  `<tool_call>\n<function=read_file>\n<parameter=path>\n${path}\n</parameter>\n</function>\n</tool_call>\n`;

it.each<[string, string, AgentEvent['type'] | undefined, string[]]>([
  ['stopped before it ran', '', 'assistant', [quoted]],
  ['stopped while a read before it ran', reading('a.md'), 'tool_start', [quoted]],
  ['said no to a read before', reading('secret.md'), undefined, ['secret.md', quoted]],
])('asks in auto mode for a call from the text that the owner %s (#490)', async (_, before, at, labels) => {
  const script: Written[] = [before + command(quoted), [run(quoted)], 'Done.'];
  const { asked } = await turn(script, stoppedAt(at), before.includes('secret') ? ['no'] : [], ['go', 'go on']);
  expect(asked).toEqual(labels);
});

it('asks in auto mode after a rewind that leaves the call, and not after one to before it (#490)', async () => {
  const script: Written[] = ['Hello.', command(quoted), 'I leave it.', [run(quoted)], 'Done.'];
  const rewound = (to: string): Input => {
    return (s) => {
      s.cutTo(s.conversation.view.messages.findIndex((m) => m.role === 'user' && m.content.endsWith(to)));
      return s;
    };
  };
  for (const [to, expected] of [
    ['thanks', [quoted, quoted]],
    ['go', [quoted]],
  ] as const) {
    const inputs = ['hello', 'go', 'thanks', rewound(to), reopened(), 'go on'];
    expect((await turn(script, inAuto, ['no'], inputs)).asked, to).toEqual(expected);
  }
});

it.each<[string, Written[], ApprovalAnswer[]]>([
  ['was in doubt', [inDoubt], []],
  ['was cut short', [cutShort, 'It stops in a quote.'], []],
  ['got a no with words', [command(quoted), 'It was refused.'], [declined]],
])('asks in auto mode when a call that %s in a subagent comes back in the main conversation (#490)', async (...of) => {
  const [, child, answers] = of;
  const script: Written[] = [[['task', { task: 'look', agent: 'general' }]], ...child, 'No report.', [run(quoted)]];
  const { asked } = await turn([...script, [run('echo b > b.txt')], 'Done.'], inAuto, [...answers]);
  expect(asked).toEqual([...answers.map(() => quoted), quoted]);
});

it('asks in auto mode when a call that the token limit cut out of the text comes back (#533)', async () => {
  const half = { cutAt: command(quoted).split('</parameter>')[0] };
  const later: Written[] = [[run(quoted)], [run('echo b > b.txt')], 'Done.'];
  expect((await turn([half, ...later], inAuto, [], ['go', 'continue'])).asked).toEqual([quoted]);
  const edited: Written = [['write_file', { path: 'w.txt', content: 'w' }]];
  const { asked } = await turn([edited, half, ...later], (s) => {
    s.auto = true;
    s.settings.checks.finishGate = true;
  });
  expect(asked).toEqual([quoted]);
});

it('still asks in auto mode after a yes to a read that asks for another reason (#490)', async () => {
  const { asked } = await turn([inDoubt, [['read_file', { path: 'a.ts' }]], [run(quoted)], 'Done.'], (s) => {
    s.auto = true;
    s.settings.rules = { ...s.settings.rules, ask: ['read_file'] };
    writeFileSync(join(s.cwd, 'a.ts'), 'x');
  });
  expect(asked).toEqual(['a.ts', quoted]);
});

it('asks once, not for each later call, also when the model puts its call right as text (#490)', async () => {
  const later = [[run('echo b > b.txt')], [run('echo c > c.txt')], 'Done.'] satisfies Written[];
  expect((await turn([cutShort, [run(quoted)], ...later], inAuto)).asked).toEqual([quoted]);
  expect((await turn([cutShort, command(quoted), ...later], inAuto)).asked).toEqual([quoted]);
});

it('does not ask in auto mode after a command in the text that only reads and a rule denied (#490)', async () => {
  const { asked, messages } = await turn([command('echo x'), [run(quoted)], 'Done.'], (s) => {
    s.auto = true;
    s.settings.rules = { ...s.settings.rules, deny: ['run_command(echo x)'] };
  });
  expect(messages.find((m) => m.role === 'tool')?.content).toMatch(/^Blocked: run_command echo x is not allowed/);
  expect(asked).toEqual([]);
});

it('does not ask in auto mode after a call in the text that only reads (#490)', async () => {
  const read = (parameter: string) =>
    command('a.ts').replace('run_command', 'read_file').replace('=command>', parameter);
  const doubtful = `The page says:\n${read('=path>')}\nThat shows how </think> is handled.`;
  for (const text of [doubtful, read('=nothing>')])
    expect((await turn([text, [run(quoted)], 'Done.'], inAuto)).asked, text).toEqual([]);
});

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
