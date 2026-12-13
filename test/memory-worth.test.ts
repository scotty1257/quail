import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import * as memory from '../src/memory';
import { captureFromSession } from '../src/memory/capture';
import { NEVER_SAVED, soundsOneOff, statesAboutSelf, WORTH_SAVING } from '../src/memory/worth';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import * as journal from '../src/store/memory';
import { memoryTool } from '../src/tools/personal';
import { type ToolResult, toOllamaTool } from '../src/tools/registry';
import { FakeOllama, type FakeRequest, type Reply } from './fake-ollama';
import { tempDir, toolCtx } from './helpers';

/**
 * Issue #179: quail remembered nearly everything. In the owner's journal 26 of 27 memories came from automatic
 * capture, and 22 of the 27 were a question turned into an "interest", a detail of the task at hand, something quail
 * itself had said, or a rewording of a memory already there. These tests pin the rule each saving path follows.
 */

const fake = new FakeOllama();
/** What the dedup judge answers when it is asked. */
let judge: { match: number; relation: 'duplicate' | 'update' | 'different' };

const asked = (property: string) => (r: FakeRequest) =>
  !!(r.format as { properties?: Record<string, unknown> } | undefined)?.properties?.[property];
const extractions = () => fake.requests.filter(asked('facts'));
const comparisons = () => fake.requests.filter(asked('relation'));

/**
 * An eager small model, as the journal showed it: it returns a "fact" for every topic in the text it is handed,
 * whoever said it. What it is handed is therefore what decides what gets saved.
 */
const EAGER: [RegExp, string][] = [
  [/boil an egg/i, 'Interested in how to boil eggs.'],
  [/a joke/i, 'Enjoys jokes.'],
  [/ramen/i, 'Enjoys eating ramen.'],
  [/git commit/i, 'Uses git for version control.'],
  [/live in Leeds/i, 'Lives in Leeds.'],
  [/weather/i, 'Wanted to know the weather for tomorrow.'],
  [/vegetarian/i, 'Is vegetarian.'],
  [/bins go out/i, 'The bins go out on Thursdays.'],
  [/login page/i, 'Asked for a login page to be built.'],
  [/six things/i, 'One.|Two apples.|Three pears.|Four plums.|Five figs.|Six limes.|Seven nuts.'],
];

function eagerModel(req: FakeRequest): Reply {
  const shown = req.messages.at(-1)?.content ?? '';
  if (asked('facts')(req)) {
    const facts = EAGER.filter(([topic]) => topic.test(shown)).flatMap(([, fact]) => fact.split('|'));
    return { content: JSON.stringify({ facts }) };
  }
  if (asked('relation')(req)) return { content: JSON.stringify(judge) };
  if (asked('kind')(req)) return { content: JSON.stringify({ kind: 'preference', sensitive: false, entities: [] }) };
  if (asked('summary')(req))
    return { content: JSON.stringify({ title: 'A chat', summary: 'Small talk.', topics: [] }) };
  return { content: '' };
}

let config: Config;

beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.close());
beforeEach(() => {
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-worth-')), 'quail.db'));
  fake.reset();
  fake.responder = eagerModel;
  judge = { match: 0, relation: 'different' };
  config = { ...structuredClone(DEFAULTS), host: fake.host };
  config.models = { ...config.models, fast: 'small', chat: 'small', embed: '' };
});
afterEach(() => store.closeDb());

/** A chat session: each user line is followed by a reply from quail. */
const chat = (id: string, turns: [user: string, assistant: string][]) => ({
  id,
  mode: 'chat' as const,
  cwd: tmpdir(),
  messages: turns.flatMap(([user, assistant]): Message[] => [
    { role: 'user', content: user },
    { role: 'assistant', content: assistant },
  ]),
});

/** Ten everyday messages: questions, lookups and small tasks. Nothing here is a lasting fact about the person. */
const EVERYDAY: [string, string][] = [
  ['How long do I boil an egg?', 'Seven minutes for a firm yolk.'],
  ['What is the capital of Australia?', 'Canberra.'],
  ['tell me a joke', 'Why did the scarecrow win an award? He was outstanding in his field.'],
  ['Can you convert 5 miles to km?', 'About 8 km.'],
  ['Where can I get good ramen near here?', 'Since you live in Leeds, try the one on Call Lane.'],
  ['what does HTTP 418 mean?', "I'm a teapot."],
  ['Why is the sky blue?', 'Rayleigh scattering.'],
  ['how do I undo a git commit?', 'git reset --soft HEAD~1.'],
  ["what's the weather like tomorrow?", 'Dry, around 9 degrees.'],
  ['Summarise the plot of Hamlet in two lines', 'A prince avenges his father. Nearly everyone dies.'],
];

const activeTexts = () => journal.activeRecords().map((r) => r.text);

describe('the rule each saving path gives its model', () => {
  const kinds = /who they are, a standing preference, a relationship, a routine, a goal or a long-running project/;
  const never = /a question they asked, a fact that was looked up, today's task or anything the assistant said/;

  it('is one wording, shared by the tool, the chat prompt and automatic capture', () => {
    expect(WORTH_SAVING).toMatch(kinds);
    expect(NEVER_SAVED).toMatch(never);
  });

  it('is in the memory tool description, which stays short, and the schema is unchanged', () => {
    expect(memoryTool.description).toContain(WORTH_SAVING);
    expect(memoryTool.description).toContain(NEVER_SAVED);
    expect(memoryTool.description).toMatch(/asked you to remember/);
    expect(memoryTool.description).toMatch(/action=search/);
    expect(memoryTool.description).toMatch(/action=delete/);
    expect(memoryTool.description.length).toBeLessThan(520);
    expect(toOllamaTool(memoryTool).function.parameters).toEqual({
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['save', 'search', 'delete'] },
        text: { type: 'string', description: 'Fact to save, or search query' },
        id: { type: 'number', description: 'Memory id for delete' },
      },
      required: ['action'],
    });
  });

  it('is in the chat prompt with two examples of what saves nothing, on one short line', () => {
    const prompt = createSession({ config, mode: 'chat', cwd: tempDir('worth'), model: 'small' }).system().content;
    const line = prompt.split('\n').find((l) => l.startsWith('- memory:')) ?? '';
    expect(line).toContain(WORTH_SAVING);
    expect(line).toContain(NEVER_SAVED);
    expect(line).toMatch(/remember that/);
    expect(line.match(/saves? nothing/g)?.length).toBe(1);
    expect(line.match(/"[^"]+\?"|"[^"]+"/g)?.length).toBeGreaterThanOrEqual(3); // "remember that…" and two examples
    expect(line).not.toMatch(/right away|in passing/);
    expect(line.length).toBeLessThan(700);
    // Nothing on the line changes between turns: it is part of the cached prefix.
    const again = createSession({ config, mode: 'chat', cwd: tempDir('worth'), model: 'small' }).system().content;
    expect(again.split('\n').find((l) => l.startsWith('- memory:'))).toBe(line);
  });

  it('is in the extraction prompt with two examples of what not to save, and stays short', async () => {
    await memory.suggestMemories(config, [{ role: 'user', content: 'I am vegetarian.' }]);
    const system = extractions()[0].messages[0].content;
    expect(system).toContain(WORTH_SAVING);
    expect(system).toContain(NEVER_SAVED);
    expect(system.match(/does not mean/g)?.length).toBe(2);
    expect(system).toMatch(/empty list/);
    expect(system).toMatch(/code, files, bugs, tools, configuration/);
    expect(system.replace(/Already known:[\s\S]*$/, '').length).toBeLessThan(1300);
  });
});

describe('statesAboutSelf', () => {
  it('passes a statement about the person or a request to remember', () => {
    for (const s of [
      'I am a nurse in Leeds.',
      "I'm vegetarian, any good pasta recipes?",
      'by the way my partner is called Sam',
      'our dog is called Pip',
      'call me Sam',
      'Remember that the bins go out on Thursdays',
      'Can you remember that Dana is allergic to nuts?',
      'From now on, answer in metric units.',
      'i always want short answers',
    ])
      expect(statesAboutSelf(s), s).toBe(true);
  });

  it('stops questions, lookups and requests that say nothing about the person', () => {
    for (const s of [
      'How long do I boil an egg?',
      'how do I undo a git commit',
      'where is the nearest pharmacy to me',
      'tell me a joke',
      'Find a good place to get ramen',
      'What should I cook tonight?',
      'can you render markdown tables?',
      'Build a single page app with a login page',
      'hi',
      '',
    ])
      expect(statesAboutSelf(s), s).toBe(false);
  });
});

describe('soundsOneOff', () => {
  it('spots a fact that only reports what was asked or wanted in the chat', () => {
    for (const f of [
      'Asked for a login page to be built.',
      'Wanted to know the weather for tomorrow.',
      'Interested in how sourdough rises.',
      'Was concerned about whether the train is late.',
      'Is looking for a ramen place.',
    ])
      expect(soundsOneOff(f), f).toBe(true);
    for (const f of ['Is vegetarian.', 'Was born in Leeds.', 'Wants to run a marathon next year.', 'Has a cat.'])
      expect(soundsOneOff(f), f).toBe(false);
  });
});

describe('automatic capture', () => {
  it('saves nothing from ten everyday messages, and never asks the model about them', async () => {
    const saved = await captureFromSession(config, chat('everyday', EVERYDAY));
    expect(saved).toEqual([]);
    expect(activeTexts()).toEqual([]);
    expect(extractions()).toHaveLength(0);
  });

  it('saves nothing from a coding task, whatever the model would make of it', async () => {
    const task = {
      ...chat('task', [
        ['Build a single page app with a login page', 'Done: login.html.'],
        ['the submit button does nothing, can you fix it?', 'Fixed the handler.'],
        ['how do I undo a git commit?', 'git reset --soft HEAD~1.'],
      ]),
      mode: 'code' as const,
    };
    expect(await captureFromSession(config, task)).toEqual([]);
    expect(extractions()).toHaveLength(0);
  });

  it('saves exactly one memory when one of those messages states a preference', async () => {
    const turns: [string, string][] = [
      ...EVERYDAY.slice(0, 5),
      ["I'm vegetarian, by the way.", 'Noted. Shall I keep to vegetarian ramen places?'],
      ...EVERYDAY.slice(5),
    ];
    const saved = await captureFromSession(config, chat('preference', turns));
    expect(saved.map((r) => r.text)).toEqual(['Is vegetarian.']);
    expect(saved[0]).toMatchObject({ source: 'auto', sessionId: 'preference' });
    expect(activeTexts()).toEqual(['Is vegetarian.']);
  });

  it('shows the model only what the person stated, never the questions or what quail said', async () => {
    await captureFromSession(
      config,
      chat('shown', [...EVERYDAY, ["I'm vegetarian, by the way.", 'Noted, you are a vegetarian who lives in Leeds.']]),
    );
    const shown = extractions()[0].messages.at(-1)?.content ?? '';
    expect(shown).toContain("I'm vegetarian, by the way.");
    expect(shown).not.toMatch(/Leeds|ramen|joke|ASSISTANT/);
  });

  it('still saves what the person asks it to remember', async () => {
    const saved = await captureFromSession(
      config,
      chat('explicit', [...EVERYDAY.slice(0, 3), ['Remember that the bins go out on Thursdays', 'Will do.']]),
    );
    expect(saved.map((r) => r.text)).toEqual(['The bins go out on Thursdays.']);
  });

  it('drops a fact that only reports what was asked for', async () => {
    const turns: [string, string][] = [
      ["I'm vegetarian. Also I need a login page for my shop, and what's the weather tomorrow?", 'On it.'],
    ];
    const saved = await captureFromSession(config, chat('one-off', turns));
    expect(saved.map((r) => r.text)).toEqual(['Is vegetarian.']);
  });

  it('keeps at most five facts from one capture', async () => {
    const saved = await captureFromSession(
      config,
      chat('many', [['I want to tell you six things about me.', 'Go on.']]),
    );
    expect(saved).toHaveLength(5);
  });

  it('does not read pasted material as the person talking', async () => {
    const pasted = `Summarise this email:\n${'Dear team, the quarterly numbers are attached. '.repeat(30)}I am vegetarian.`;
    expect(await captureFromSession(config, chat('pasted', [[pasted, 'Here is a summary.']]))).toEqual([]);
    expect(extractions()).toHaveLength(0);
  });
});

describe('the memory tool', () => {
  it('saves what the model is asked to remember', async () => {
    const r = (await memoryTool.run(
      { action: 'save', text: 'The bins go out on Thursdays.' },
      toolCtx(tmpdir(), config) as never,
    )) as ToolResult;
    expect(r.isError).toBeFalsy();
    expect(journal.activeRecords()).toMatchObject([{ text: 'The bins go out on Thursdays.', source: 'tool' }]);
  });
});

describe('a near-duplicate, with no embedding model (the default)', () => {
  it('is the same memory when only small words differ, without asking the model', async () => {
    const first = await memory.saveMemory(config, 'Willing to travel to Bristol for a concert.');
    const again = await memory.saveMemory(config, 'Is willing to travel to Bristol for a concert.');
    expect(again.id).toBe(first.id);
    expect(activeTexts()).toEqual(['Willing to travel to Bristol for a concert.']);
    expect(comparisons()).toHaveLength(0);
  });

  it('updates the memory it rewords instead of adding one', async () => {
    await memory.saveMemory(config, 'Uses metric units when cooking.');
    judge = { match: 1, relation: 'update' };
    await memory.saveMemory(config, 'Prefers metric units in recipes and cooking.');
    expect(comparisons()).toHaveLength(1);
    expect(comparisons()[0].messages.at(-1)?.content).toContain('1. Uses metric units when cooking.');
    expect(activeTexts()).toEqual(['Prefers metric units in recipes and cooking.']);
    expect(journal.undoLastEvent(journal.deviceName())).toBeDefined();
    expect(activeTexts()).toEqual(['Uses metric units when cooking.']);
  });

  it('keeps the memory that already says it', async () => {
    const cat = await memory.saveMemory(config, 'Has a cat.');
    judge = { match: 1, relation: 'duplicate' };
    const again = await memory.saveMemory(config, 'Owns a cat that needs feeding.');
    expect(again.id).toBe(cat.id);
    expect(activeTexts()).toEqual(['Has a cat.']);
  });

  it('is not offered twice by automatic capture', async () => {
    await memory.saveMemory(config, 'Vegetarian.');
    const saved = await captureFromSession(config, chat('again', [["I'm vegetarian, by the way.", 'Noted.']]));
    expect(saved).toEqual([]);
    expect(activeTexts()).toEqual(['Vegetarian.']);
  });

  it('leaves an unrelated fact alone, without asking the model', async () => {
    await memory.saveMemory(config, 'Likes jazz.');
    judge = { match: 1, relation: 'update' }; // a wrong answer that must never be asked for
    await memory.saveMemory(config, 'Likes tea.');
    await memory.saveMemory(config, 'Lives in Porto.');
    expect(comparisons()).toHaveLength(0);
    expect(activeTexts().sort()).toEqual(['Likes jazz.', 'Likes tea.', 'Lives in Porto.']);
  });

  it('asks the model when the same words say the opposite', async () => {
    await memory.saveMemory(config, 'Prefers tea to coffee.');
    judge = { match: 1, relation: 'update' };
    await memory.saveMemory(config, 'Prefers coffee to tea.');
    expect(comparisons()).toHaveLength(1);
    expect(activeTexts()).toEqual(['Prefers coffee to tea.']);
  });
});
