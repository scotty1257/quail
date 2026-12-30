import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import * as memory from '../src/memory';
import { captureFromSession, captureNotice } from '../src/memory/capture';
import {
  asksToKeep,
  NEVER_SAID,
  NEVER_SAVED,
  SAID_LIMIT,
  soundsOneOff,
  statesAboutSelf,
  WORTH_SAVING,
  worthReading,
} from '../src/memory/worth';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import * as journal from '../src/store/memory';
import { memoryTool } from '../src/tools/personal';
import { type ToolResult, toOllamaTool } from '../src/tools/registry';
import { FakeOllama, type FakeRequest, type Reply } from './fake-ollama';
import { tempDir, toolCtx, typedMessage } from './helpers';

/**
 * Issue #179: quail remembered nearly everything. In the owner's journal 26 of 27 memories came from automatic
 * capture, and 22 of the 27 were a question turned into an "interest", a detail of the task at hand, something quail
 * itself had said, or a rewording of a memory already there. These tests pin the rule each saving path follows.
 */

const fake = new FakeOllama();
/** What the dedup judge answers when it is asked. */
let judge: { match: number; relation: 'duplicate' | 'update' | 'different' };
/** The facts the extraction model returns whatever it is shown, when a test sets them. */
let scripted: string[] | undefined;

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
  [/login page/i, 'Is building a login page.'],
  [/crashes|refactor|error on line/i, 'Works on code that crashes.'],
  [/changelog/i, 'Keeps a changelog.'],
  [/sourdough/i, 'Asked about sourdough starters.'],
  [/prefer tabs/i, 'Prefers tabs.'],
  [/nurse/i, 'Is a nurse.'],
  [
    /ten things/i,
    'One.|Two apples.|Three pears.|Four plums.|Five figs.|Six limes.|Seven nuts.|Eight oats.|Nine yams.|Ten kiwis.',
  ],
];

function eagerModel(req: FakeRequest): Reply {
  const shown = req.messages.at(-1)?.content ?? '';
  if (asked('facts')(req)) {
    const facts = scripted ?? EAGER.filter(([topic]) => topic.test(shown)).flatMap(([, fact]) => fact.split('|'));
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
  scripted = undefined;
  config = { ...structuredClone(DEFAULTS), host: fake.host };
  config.models = { ...config.models, fast: 'small', chat: 'small', embed: '' };
});
afterEach(() => store.closeDb());

/** A chat session: each user line is followed by a reply from quail. */
const chat = (id: string, turns: [user: string, assistant: string][], mode = 'chat') => ({
  id,
  mode,
  cwd: tmpdir(),
  holdsMoney: false,
  messages: turns.flatMap(([user, assistant]): Message[] => [
    typedMessage(user),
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
    // The extraction model is only shown what the person said, so its list has only what a person can say.
    expect(NEVER_SAID).toBe("a question they asked or today's task");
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

  it('is in the chat prompt with two examples of what to save and two of what not to, on one short line', () => {
    const prompt = createSession({ config, mode: 'chat', cwd: tempDir('worth'), model: 'small' }).system().content;
    const line = prompt.split('\n').find((l) => l.startsWith('- memory:')) ?? '';
    expect(line).toContain(WORTH_SAVING);
    expect(line).toContain(NEVER_SAVED);
    expect(line).toMatch(/"I'm vegetarian", "call me Sam"/);
    expect(line).toMatch(/remember that/);
    expect(line).toMatch(/"what's the weather in Leeds\?" and "help me write this email" save nothing/);
    expect(line).not.toMatch(/right away|in passing/);
    expect(line.length).toBeLessThan(740);
    // Nothing on the line changes between turns: it is part of the cached prefix.
    const again = createSession({ config, mode: 'chat', cwd: tempDir('worth'), model: 'small' }).system().content;
    expect(again.split('\n').find((l) => l.startsWith('- memory:'))).toBe(line);
  });

  it('is in the extraction prompt with two examples of what not to save, and stays short', async () => {
    await memory.suggestMemories(config, [typedMessage('I am vegetarian.')], { carries: undefined, holdsMoney: false });
    const system = extractions()[0].messages[0].content;
    expect(system).toContain(WORTH_SAVING);
    expect(system).toContain(`Never save ${NEVER_SAID}.`);
    // It is never shown a lookup or a reply, so it is not told about them.
    expect(system).not.toMatch(/looked up|assistant said/);
    expect(system.match(/does not mean/g)?.length).toBe(2);
    // The example of a task holds no real fact the model could be right to save.
    expect(system).not.toMatch(/my shop/);
    expect(system).toMatch(/only what they state directly/);
    expect(system).not.toMatch(/in so many words/);
    expect(system).toMatch(/empty list/);
    expect(system).toMatch(/code, files, bugs, tools, configuration/);
    expect(system.replace(/Already known:[\s\S]*$/, '').length).toBeLessThan(1300);
  });
});

describe('statesAboutSelf, the gate in chat', () => {
  it('passes a statement about the person, a standing instruction or a request to remember', () => {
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
      "we're moving to Leeds in March",
      'We’re vegan at home',
      "we've got two kids",
      'always use British spelling',
      'never use emojis',
      'please always answer briefly',
      'Going forward, metric only',
      'In future, keep answers short',
      'Every time you answer, keep it short',
      'Whenever you give a recipe, use grams',
      "Can I boil an egg in 5 minutes? I'm vegetarian by the way",
      'do you have any recipes, I am vegetarian',
      // A fact stated inside a question.
      "what's a good dinner for me, since I'm vegetarian?",
      'What can I cook for my vegan daughter?',
      'Did I tell you my wife is called Anna?',
      'Can you recommend a book for my 6 year old son?',
      'Is it ok that I’m vegan?',
      // "When I…" opens a statement unless it ends in a question mark.
      'When I ask for code I want TypeScript',
      'When I was a kid I lived in Hull',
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
      "what's my IP?",
      'Hows the weather where we are',
      'When do I need to renew my passport?',
      'How do I know if I’m using the right version?',
      "What's the weather like where I am",
      'Where were you trained?',
      'what if I boil it for 10 minutes',
      'Tell me, how do I boil an egg',
      'Quick question, can I freeze rice',
      'never mind',
      'call me when the build finishes',
      'the function should call me.update()',
      // Words the person is quoting are not the person talking about themselves.
      'He said "I am the walrus"',
      'Translate to French: "My name is Anna and I live in Paris"',
      '> I think we should ship on Friday\nreply to this for me',
      'hi',
      '',
    ])
      expect(statesAboutSelf(s), s).toBe(false);
  });
});

describe('asksToKeep, the gate outside chat', () => {
  it('passes only a message that hands over something to remember', () => {
    for (const s of [
      'Remember that I prefer tabs',
      "remember I'm on Node 20",
      "don't forget that we deploy on Fridays",
      'keep in mind that my editor is vim',
      'From now on, use pnpm here',
      'call me Scott',
    ])
      expect(asksToKeep(s), s).toBe(true);
  });

  it('stops talk about the work, and "remember to…", which is a task', () => {
    for (const s of [
      'I need a login page',
      'my code crashes',
      'we should refactor this',
      "I'm getting an error on line 4",
      'I prefer tabs',
      'remember to update the changelog',
      'remember to run the tests',
      'remember the file I mentioned? open it',
      'Do you remember what we discussed?',
      "don't forget to update the changelog",
      'keep in mind the function is async',
      'call me when the build finishes',
    ])
      expect(asksToKeep(s), s).toBe(false);
  });
});

describe('worthReading, the part of a message capture shows the model', () => {
  const paste = 'Dear team, the quarterly numbers are attached. '.repeat(30);

  it('is the whole message when it is short and passes the gate for its mode', () => {
    expect(worthReading("I'm vegetarian, by the way.", 'chat')).toBe("I'm vegetarian, by the way.");
    expect(worthReading('How long do I boil an egg?', 'chat')).toBeUndefined();
    expect(worthReading("I'm getting an error on line 4", 'code')).toBeUndefined();
    expect(worthReading('Remember that I prefer tabs', 'code')).toBe('Remember that I prefer tabs');
  });

  it('keeps the sentences about the person from a long self-introduction', () => {
    const intro = `${'I grew up in Hull and I have lived in Leeds since 2019. '.repeat(12)}${paste}My partner is called Sam.`;
    expect(intro.length).toBeGreaterThan(SAID_LIMIT);
    const read = worthReading(intro, 'chat') ?? '';
    expect(read).toContain('I grew up in Hull');
    expect(read).not.toContain('quarterly numbers');
    expect(read.length).toBeLessThanOrEqual(SAID_LIMIT);
  });

  it('leaves out long pasted material that says nothing about the person', () => {
    expect(worthReading(`Summarise this email:\n${paste}`, 'chat')).toBeUndefined();
    expect(worthReading(`Summarise this email:\n${paste}I am writing to complain.`, 'code')).toBeUndefined();
  });

  it('reads a long message from where it asks to be remembered', () => {
    const long = `${paste}Remember this for later: my flight is on 3 May. The hotel is the Grand. ${paste}`;
    const read = worthReading(long, 'chat') ?? '';
    expect(read.startsWith('Remember this for later: my flight is on 3 May. The hotel is the Grand.')).toBe(true);
    expect(read.length).toBeLessThanOrEqual(SAID_LIMIT);
    const code = worthReading(`${paste}Remember that we deploy on Fridays. Staging first.`, 'code') ?? '';
    expect(code).toBe('Remember that we deploy on Fridays. Staging first.');
  });
});

describe('soundsOneOff', () => {
  it('spots a fact that only reports what was asked about in the chat', () => {
    for (const f of [
      'Asked for a login page to be built.',
      'Asked about sourdough starters.',
      'User asked about eggs.',
      'The user asked how long to boil an egg.',
      'Scott asked about eggs.',
      'Wanted to know the weather for tomorrow.',
      'Wants to know how to boil an egg.',
      'Wondered whether eggs can be boiled in 5 minutes.',
      'Inquired about the weather.',
      'Is asking about train times.',
      'Requested a joke.',
      'Interested in how sourdough rises.',
      'Is interested in how to boil eggs.',
      'Would like a login page.',
    ])
      expect(soundsOneOff(f, 'Scott'), f).toBe(true);
  });

  it('keeps standing requests, goals and lasting states, whatever verb they open with', () => {
    for (const f of [
      'Asked to be called Scott.',
      'Asked that answers be in metric units.',
      'Is asking to be called Scott.',
      'Requested British spelling in all replies.',
      'Is looking for a new job.',
      'Is looking after his elderly mother.',
      'Is concerned about his cholesterol.',
      'Needed glasses since age 10.',
      'Asked his partner to marry him in May.',
      'Wanted to be a pilot as a child.',
      'Is curious by nature.',
      'Interested in astronomy.',
      'Would like to retire in Spain.',
      'Is vegetarian.',
      'Was born in Leeds.',
      'Wants to run a marathon next year.',
      'Has a cat.',
      // Not caught by its wording: the gate and the prompt are what stop this one.
      'Is looking for a ramen place.',
    ])
      expect(soundsOneOff(f, 'Scott'), f).toBe(false);
  });
});

describe('automatic capture', () => {
  it('saves nothing from ten everyday messages, and never asks the model about them', async () => {
    const saved = await captureFromSession(config, chat('everyday', EVERYDAY));
    expect(saved).toEqual([]);
    expect(activeTexts()).toEqual([]);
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

  it('drops a fact that only reports what was asked about', async () => {
    const turns: [string, string][] = [["I'm vegetarian. Also I bake, so tell me about sourdough", 'On it.']];
    const saved = await captureFromSession(config, chat('one-off', turns));
    expect(saved.map((r) => r.text)).toEqual(['Is vegetarian.']);
  });

  it('keeps at most five facts from one capture, and offers at most eight for review at exit', async () => {
    const ten: Message[] = [typedMessage('I want to tell you ten things about me.')];
    expect(await memory.suggestMemories(config, ten, { carries: undefined, holdsMoney: false })).toHaveLength(8);
    expect(extractions().at(-1)?.messages[0].content).toMatch(/At most 8\./);
    expect(
      await captureFromSession(config, { holdsMoney: false, id: 'many', mode: 'chat', cwd: tmpdir(), messages: ten }),
    ).toHaveLength(5);
    expect(extractions().at(-1)?.messages[0].content).toMatch(/At most 5\./);
  });

  it('saves from a long self-introduction, and does not read a long paste as the person talking', async () => {
    const paste = 'Dear team, the quarterly numbers are attached. '.repeat(30);
    const pasted = chat('pasted', [[`Summarise this email:\n${paste}`, 'Here is a summary.']]);
    expect(await captureFromSession(config, pasted)).toEqual([]);
    expect(extractions()).toHaveLength(0);
    const intro = chat('intro', [[`${paste}Anyway, about me: I am a nurse.`, 'Nice to meet you.']]);
    expect((await captureFromSession(config, intro)).map((r) => r.text)).toEqual(['Is a nurse.']);
    expect(extractions()[0].messages.at(-1)?.content).not.toContain('quarterly numbers');
  });

  it('asks the model once to extract and at most once per fact to compare', async () => {
    for (const known of ['Has a cat.', 'Plays tennis.', 'Speaks Spanish.', 'Drives a van.', 'Grows tomatoes.'])
      await memory.saveMemory(config, known);
    fake.requests = [];
    scripted = [
      'Cat is called Pip.',
      'Plays tennis on Sundays.',
      'Speaks Spanish at home.',
      'Drives a blue van.',
      'Grows tomatoes and beans.',
    ];
    const saved = await captureFromSession(
      config,
      chat('calls', [['I should tell you a few things about me.', 'Go on.']]),
    );
    expect(saved).toHaveLength(5);
    expect(extractions()).toHaveLength(1);
    expect(comparisons()).toHaveLength(5);
  });
});

describe('automatic capture outside chat', () => {
  // The fake would turn each of these into "Is building a login page." or "Works on code that crashes."
  const WORK_TALK: [string, string][] = [
    ['I need a login page', 'Done: login.html.'],
    ['my code crashes', 'Fixed the null check.'],
    ['we should refactor this', 'Split into two modules.'],
    ["I'm getting an error on line 4", 'A missing bracket.'],
    ['remember to update the changelog', 'Updated.'],
  ];

  it.each(['code', 'work', 'ask'])('in %s mode, talk about the work never reaches the model', async (mode) => {
    expect(await captureFromSession(config, chat(`talk-${mode}`, WORK_TALK, mode))).toEqual([]);
    expect(extractions()).toHaveLength(0);
    expect(activeTexts()).toEqual([]);
  });

  it('the same messages in chat are read, which is why chat has the prompt as well', async () => {
    await captureFromSession(config, chat('talk-chat', WORK_TALK));
    expect(extractions()).toHaveLength(1);
  });

  it('still saves what the person asks it to remember', async () => {
    const turns: [string, string][] = [...WORK_TALK, ['Remember that I prefer tabs', 'Noted.']];
    const saved = await captureFromSession(config, chat('tabs', turns, 'code'));
    expect(saved.map((r) => r.text)).toEqual(['Prefers tabs.']);
    expect(extractions()).toHaveLength(1);
    expect(extractions()[0].messages.at(-1)?.content).toBe('USER: Remember that I prefer tabs');
  });
});

describe('what a capture reports', () => {
  it('counts one memory once when two facts in a capture say the same thing', async () => {
    scripted = ['Uses metric units when cooking.', 'Prefers metric units in recipes and cooking.'];
    judge = { match: 1, relation: 'duplicate' };
    const saved = await captureFromSession(config, chat('twice', [['I cook in metric.', 'Noted.']]));
    expect(saved.map((r) => r.text)).toEqual(['Uses metric units when cooking.']);
    expect(captureNotice(saved)).toBe('Remembered 1 thing about you. /memory undo takes it back.');
  });

  it('says what one undo does when a capture saved several things', () => {
    expect(captureNotice([{}, {}])).toBe(
      'Remembered 2 things about you. /memory undo takes back the last one; run it 2 times to take them all back.',
    );
  });

  it('counts one new memory when the second fact replaces the first', async () => {
    scripted = ['Uses metric units when cooking.', 'Prefers metric units in recipes and cooking.'];
    judge = { match: 1, relation: 'update' };
    const saved = await captureFromSession(config, chat('reworded', [['I cook in metric.', 'Noted.']]));
    expect(activeTexts()).toEqual(['Prefers metric units in recipes and cooking.']);
    expect(saved.map((r) => r.text)).toEqual(['Prefers metric units in recipes and cooking.']);
    expect(captureNotice(saved)).toBe('Remembered 1 thing about you. /memory undo takes it back.');
  });

  it('says a memory was updated when a fact replaces an older one', async () => {
    const old = await memory.saveMemory(config, 'Works at Acme as an engineer.');
    scripted = ['Works at Acme as a manager.'];
    judge = { match: 1, relation: 'update' };
    const saved = await captureFromSession(
      config,
      chat('promoted', [["I'm a manager at Acme now.", 'Congratulations.']]),
    );
    expect(saved).toMatchObject([{ text: 'Works at Acme as a manager.', replaces: old.uid }]);
    expect(activeTexts()).toEqual(['Works at Acme as a manager.']);
    expect(captureNotice(saved)).toBe('Updated 1 thing I remember about you. /memory undo takes it back.');
  });

  it('words the notice for new memories, updated ones and both', () => {
    const added = {};
    const updated = { replaces: 'uid' };
    expect(captureNotice([added, added])).toBe(
      'Remembered 2 things about you. /memory undo takes back the last one; run it 2 times to take them all back.',
    );
    expect(captureNotice([updated, updated])).toBe(
      'Updated 2 things I remember about you. /memory undo takes back the last one; run it 2 times to take them all back.',
    );
    expect(captureNotice([added, updated])).toBe(
      'Remembered 1 thing about you and updated 1. /memory undo takes back the last one; run it 2 times to take them all back.',
    );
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

  it('shows the judge the memory sharing most words first, not a one-word memory that shares one', async () => {
    for (const known of [
      'Sister Anna lives in Leeds with her two kids.',
      'Lives in Leeds.',
      'Has a sister.',
      'Has two kids.',
      'Supports Leeds United.',
    ])
      await memory.saveMemory(config, known);
    fake.requests = [];
    await memory.saveMemory(config, 'Sister Anna lives in Leeds with two children.');
    const shown = comparisons()[0].messages.at(-1)?.content ?? '';
    expect(shown.split('\n')[1]).toBe('1. Sister Anna lives in Leeds with her two kids.');
    expect(shown).not.toContain('Supports Leeds United.');
  });

  it('tells the judge that a shared place or name is not the same fact', async () => {
    await memory.saveMemory(config, 'Lives in Leeds.');
    await memory.saveMemory(config, 'Sister lives in Leeds.');
    expect(comparisons()[0].messages[0].content).toContain(
      '"Lives in Leeds." vs NEW "Sister lives in Leeds." → different',
    );
    expect(activeTexts().sort()).toEqual(['Lives in Leeds.', 'Sister lives in Leeds.']);
  });
});
