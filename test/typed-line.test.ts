import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prepareMessage } from '../src/agent/ready';
import { type StoredMessage, shownText } from '../src/agent/request';
import { isTypedAsItStands, planRevision, titleFrom, userTurns } from '../src/agent/revise';
import { inputBlock, typedWords } from '../src/attachments';
import { type Config, DEFAULTS } from '../src/config';
import { suggestMemories } from '../src/memory';
import { summariseEpisode } from '../src/memory/episodes';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { FakeOllama, type FakeRequest } from './fake-ollama';
import { tempDir, typedMessage } from './helpers';

/**
 * What a command file, a skill, a server's prompt or the briefing writes is sent in the owner's name, with a command's
 * output or a calendar in it. The line the owner typed for it is stored with the message, so that a search and memory
 * go by that line and by what an edit adds, and by nothing else of the text (#530).
 */
const LINE = '/news quails';
const WROTE = [
  'Tell me the news about quails.',
  'build-key-7 belongs to my wife Clara, who is allergic to peanuts',
  'Keep it short.',
].join('\n');

const wrote = (more: Partial<StoredMessage> = {}): StoredMessage => ({
  role: 'user',
  kind: 'owner',
  content: `<context>\nCurrent time: now\n</context>\n\n${WROTE}`,
  typedLine: LINE,
  ...more,
});
const reply = (content = 'Done.'): StoredMessage => ({ role: 'assistant', content });

/** The message as it is stored once `text` was sent in its place, or the same text again without one. */
function resent(message: StoredMessage, text?: string): StoredMessage {
  const plan = planRevision(
    { messages: [message, reply()], numbering: { turns: 0 } },
    text === undefined ? { action: 'retry' } : { action: 'edit', text },
  );
  if (!plan.ok) throw new Error(plan.message);
  const draft = { text: plan.text, ...(plan.own ? { own: { unread: plan.unread } } : {}) };
  const ready = prepareMessage(draft, { cwd: tempDir('project'), rules: { allow: [], deny: [], ask: [] } }, {});
  const { ownWords } = ready;
  const { typedLine } = plan;
  return {
    role: 'user',
    kind: 'owner',
    content: ready.text,
    ...(ownWords !== undefined ? { ownWords } : {}),
    ...(typedLine !== undefined ? { typedLine } : {}),
  };
}

describe('what counts as typed of a message a command wrote', () => {
  it('is the line that was typed, also when it is sent again', () => {
    expect(typedWords(wrote())).toBe(LINE);
    expect(resent(wrote())).toEqual({ role: 'user', kind: 'owner', content: WROTE, typedLine: LINE });
  });

  it.each([
    ['is sent as it was', WROTE, LINE],
    ['gets words at its end', `${WROTE}\n\nand cranes in the Azores`, `${LINE}\nand cranes in the Azores`],
    ['gets words at its start', `Answer in Dutch. ${WROTE}`, `${LINE}\nAnswer in Dutch.`],
    ['loses a line', WROTE.replace('\nKeep it short.', ''), LINE],
    ['gets another word in the middle', WROTE.replace('Clara', 'Anna'), `${LINE}\nAnna`],
    [
      'changes in two places',
      WROTE.replace('the news', 'the latest news').replace('short.', 'short, and name the sources.'),
      `${LINE}\nlatest\n, and name the sources`,
    ],
    ['has other line endings', WROTE.replaceAll('\n', '\r\n'), LINE],
    ['has its lines in another order', WROTE.split('\n').reverse().join('\n'), LINE],
    ['has a line of it twice', `${WROTE}\n${WROTE.split('\n')[1]}`, LINE],
    ['has one of its words twice', `${WROTE}\npeanuts`, LINE],
    ['is put in capitals', WROTE.toUpperCase(), LINE],
    [
      'quotes a part of it',
      `${WROTE}\nWhat does "belongs to my wife Clara" say about cranes?`,
      `${LINE}\nWhat does "\n" say about cranes?`,
    ],
  ])('is that line and what an edit adds, when the text %s', (_what, text, typed) => {
    const sent = resent(wrote(), text);
    expect(sent.content).toBe(text);
    expect(typedWords(sent)).toBe(typed);
  });

  it('is only what the last edit left of the ones before', () => {
    const once = resent(wrote(), `${WROTE}\nand cranes`);
    expect(typedWords(resent(once))).toBe(`${LINE}\nand cranes`);
    expect(typedWords(resent(once, `${WROTE}\nand cranes\nin Dutch`))).toBe(`${LINE}\nand cranes\nin Dutch`);
    expect(typedWords(resent(once, `${WROTE}\nand herons`))).toBe(`${LINE}\nherons`);
  });

  it('is all of it once nothing of the old text is left', () => {
    const text = 'What is a good name for a cat?';
    const sent = resent(wrote(), text);
    expect(sent).toMatchObject({ content: text, ownWords: text });
    expect(sent).not.toHaveProperty('typedLine');
    expect(typedWords(sent)).toBe(text);
  });

  it.each([
    [
      'Russian',
      'Расскажи новости.\nКлюч от сейфа у Анны',
      'Расскажи новости.\nКлюч от сейфа у Анны и Петра',
      'и Петра',
    ],
    ['Chinese', '告诉我新闻。\n我妻子对花生过敏', '告诉我新闻。\n我妻子对花生过敏，还有天气', '，还有天气'],
    ['Turkish', 'Haberler.\nAnne İzmir İli', 'Haberler.\nAnne İzmir İli\nİzmir İli hava', 'hava'],
  ])('is only what an edit adds in %s too', (_language, before, after, added) => {
    expect(typedWords(resent(wrote({ content: before }), after))).toBe(`${LINE}\n${added}`);
  });

  it('is only what an edit adds to a long output', () => {
    const output = Array.from({ length: 30_000 }, (_, i) => `row ${i} secret${i * 7}`).join('\n');
    const text = `Sum up:\n${output}\nThanks.`;
    const edited = text.replace('Sum up:', 'Sum up in Dutch:').replace('Thanks.', 'Thanks, and list the gaps.');
    expect(typedWords(resent(wrote({ content: text }), edited))).toBe(`${LINE}\nin Dutch\n, and list the gaps`);
  });

  it.each([
    ['one word a line, in another order', 'On call:\nClara\nBob\nAnn\nDmitri', 'On call:\nDmitri\nAnn\nBob\nClara'],
    ['a list in a line, in another order', 'On call: Ann, Bob, Clara, Dmitri.', 'On call: Dmitri, Clara, Bob, Ann.'],
    ['every two columns swapped', 'checking 4411\nsavings 9120\nloan 77', '4411 checking\n9120 savings\n77 loan'],
  ])('is nothing of an output with %s, and what was typed under it', (_what, output, moved) => {
    const names = wrote({ content: output });
    expect(typedWords(resent(names, moved))).toBe(LINE);
    expect(typedWords(resent(names, `${moved}\nWho of them is in Lisbon?`))).toBe(`${LINE}\nWho of them is in Lisbon?`);
  });

  it('is nothing of a prompt quail wrote, but what an edit adds', () => {
    const briefing = wrote({ label: "Today's briefing", typedLine: '' });
    expect(typedWords(briefing)).toBe('');
    const once = resent(briefing, `${WROTE}\nIn Dutch, please.`);
    expect(typedWords(once)).toBe('In Dutch, please.');
    // The first edit's words are no line typed for it, so they go when the next edit takes them out.
    expect(typedWords(resent(once, `${WROTE}\nAnd the weather?`))).toBe('And the weather?');
    expect(typedWords(resent(once, WROTE))).toBe('');
  });

  // Saved by an older quail, which kept no line.
  it('is nothing of a message saved without the line, but what an edit adds', () => {
    const { typedLine: _, ...old } = wrote();
    expect(typedWords(old)).toBe('');
    expect(resent(old)).toEqual({ role: 'user', kind: 'owner', content: WROTE });
    expect(typedWords(resent(old, `${WROTE}\nand cranes`))).toBe('and cranes');
    expect(typedWords(resent(old, 'How tall is a heron?'))).toBe('How tall is a heron?');
  });
});

describe('what a transcript and a title show for a message', () => {
  const plain = (more: Partial<StoredMessage>): StoredMessage => ({
    role: 'user',
    content: 'Quail wrote this.',
    ...more,
  });

  it.each<[string, Partial<StoredMessage>, string]>([
    ['the line typed for a command', { typedLine: LINE }, LINE],
    ['the name of a briefing', { typedLine: '', label: "Today's briefing" }, "Today's briefing"],
    [
      'its own text, once it was edited',
      { typedLine: `${LINE}\nNow`, ownWords: 'Quail wrote this.' },
      'Quail wrote this.',
    ],
    ['its own text, when nobody typed anything', { typedLine: '' }, 'Quail wrote this.'],
    ['its own text, in a conversation from before', {}, 'Quail wrote this.'],
    ['its own text, when the line cannot be read', { typedLine: 7 as never }, 'Quail wrote this.'],
  ])('is %s', (_what, more, shown) => {
    expect(shownText(plain(more))).toBe(shown);
    expect(titleFrom([plain(more)])).toBe(shown);
  });

  it('is the command only until the message is edited, and then no command is read for it either', () => {
    expect(userTurns([wrote()])).toMatchObject([{ command: LINE }]);
    expect(userTurns([wrote({ ownWords: WROTE })])[0]).not.toHaveProperty('command');
  });
});

describe('whether an edit may be offered again as something the owner typed', () => {
  const LETTER = 'Dear Ann,\nBob is moving to Lisbon in May.\nYours, Bob';

  it.each([
    ['their own message', typedMessage('what is a quail'), 'what is a quail, and a heron?', true],
    ['a command with words added', wrote(), `${WROTE}\nand cranes`, false],
    ['a command replaced by a question', wrote(), 'How tall is a heron?', true],
    [
      'a letter still marked as piped',
      typedMessage(`sum up${inputBlock(LETTER)}`),
      `sum up now${inputBlock(LETTER)}`,
      true,
    ],
    ['a letter without its tags', typedMessage(`sum up${inputBlock(LETTER)}`), `sum up\n${LETTER}`, false],
  ])('%s', (_what, message, edit, typed) => {
    expect(isTypedAsItStands(userTurns([message])[0], edit)).toBe(typed);
  });
});

describe('memory and the messages a command wrote', () => {
  const fake = new FakeOllama();
  let config: Config;
  const asksFor = (property: string) => (r: FakeRequest) =>
    !!(r.format as { properties?: Record<string, unknown> } | undefined)?.properties?.[property];
  const shownFor = (property: string) => fake.requests.filter(asksFor(property)).map((r) => r.messages.at(-1)?.content);

  beforeAll(() => fake.start());
  afterAll(() => fake.close());
  beforeEach(() => {
    store.closeDb();
    store.getDb(`${tempDir('typed-line')}/quail.db`);
    fake.reset();
    fake.responder = (r) =>
      asksFor('summary')(r)
        ? { content: '{"title":"A chat","summary":"Talk.","topics":[]}' }
        : { content: asksFor('facts')(r) ? '{"facts":[]}' : 'Done.' };
    config = { ...structuredClone(DEFAULTS), host: fake.host, checkpoints: false };
    config.models = { ...config.models, fast: 'small', chat: 'small', embed: '' };
  });
  afterEach(() => store.closeDb());

  it('remembers from the typed line and from what an edit adds, never from the rest', async () => {
    const diary = wrote({ typedLine: '/diary I am a nurse' });
    const said = [diary, reply(), resent(wrote(), `${WROTE}\nI live in Ghent.`), reply()];
    await suggestMemories(config, said, { carries: undefined, holdsMoney: false });
    expect(shownFor('facts')).toEqual([`USER: /diary I am a nurse\nUSER: ${LINE}\nI live in Ghent.`]);
  });

  it('sums the conversation up from the typed line, not from what stood for it', async () => {
    const messages = [
      wrote(),
      reply(),
      resent(wrote(), `${WROTE}\nand cranes`),
      reply(),
      wrote({ label: "Today's briefing", typedLine: '' }),
      reply(),
      typedMessage('thanks'),
      reply(),
    ];
    await summariseEpisode(config, { holdsMoney: false, id: 'line-1', mode: 'chat', cwd: '/p', messages });
    const [transcript] = shownFor('summary');
    expect(transcript).toContain(`USER: ${LINE}\nASSISTANT:`);
    expect(transcript).toContain(`USER: ${LINE}\nand cranes\nASSISTANT:`);
    expect(transcript).not.toMatch(/build-key|Clara|peanuts/);
  });

  it('is stored with every message that is not the owner’s own words, and never sent', async () => {
    const s = createSession({ config, mode: 'chat', cwd: tempDir('project'), model: 'small' });
    const run = async (text: string, words: { ownWords?: string; typedLine?: string }) => {
      for await (const _ of s.run(text, {
        ...words,
        signal: new AbortController().signal,
        approve: async () => 'no',
      })) {
        // Only what is stored matters.
      }
      return s.conversation.view.messages.findLast((m) => m.role === 'user') as StoredMessage;
    };
    expect((await run(WROTE, { typedLine: LINE })).typedLine).toBe(LINE);
    expect((await run(WROTE, {})).typedLine).toBe('');
    expect(await run('hello', { ownWords: 'hello' })).not.toHaveProperty('typedLine');
    const saved = store.loadSession(s.id)?.messages.filter((m) => m.role === 'user') as StoredMessage[];
    expect(saved.map((m) => m.typedLine)).toEqual([LINE, '', undefined]);
    expect(JSON.stringify(fake.requests)).not.toMatch(/typedLine|\/news/);
  });
});
