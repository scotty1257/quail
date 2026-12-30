import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Message, StreamEvent } from '../src/llm/client';
import { chatStream } from '../src/llm/client';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

/**
 * A small model can go on reasoning after its reasoning ended, and close it a second time. The server has sent the first
 * part apart by then, so the drafts and the tag came as the answer.
 */
describe('a second </think>', () => {
  const llama = new FakeOpenAI('llama');
  beforeAll(async () => {
    await llama.start();
    setProviders({ ...DEFAULT_PROVIDERS, fake: { baseUrl: `${llama.base}/v1`, apiKey: 'k' } });
  });
  afterAll(() => llama.close());

  const fence = '```';
  const parameters = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
  const tools = [{ type: 'function', function: { name: 'read_file', description: 'Reads.', parameters } }];

  /** The finished message of a reply whose reasoning the server sent apart, unless `thinking` is ''. */
  async function reply(content: string, thinking = 'I plan.', withTools = false): Promise<Message> {
    llama.reset();
    llama.script = [{ content, thinking }];
    let done: Extract<StreamEvent, { type: 'done' }> | undefined;
    const messages = [{ role: 'user', content: 'go' }];
    const asked = { model: 'fake/m', messages, carries: undefined, holdsMoney: false };
    for await (const ev of chatStream('', withTools ? { ...asked, tools } : asked)) if (ev.type === 'done') done = ev;
    return done!.message;
  }

  it.each([
    ['after a draft', 'Draft one.\n\nI take one.\n'],
    [
      'after a draft in a code block that never ended',
      `**One**\n${fence}\na\n${fence}\n\n${fence}\nb\n\nI take one.\n`,
    ],
    ['after another one', 'Draft one.\n</think>\n\nDraft two.\n'],
    ['with nothing before it', ''],
  ])('%s ends reasoning, which is not shown as the answer', async (_, drafts) => {
    const answer = `**One**\n${fence}\na\n${fence}\n\n**Two**\n${fence}\nb\n${fence}`;
    const message = await reply(`${drafts}</think>\n\n${answer}`);
    expect(message.content).toBe(answer);
    expect(message.thinking).toBe(drafts.trim() ? `I plan.\n\n${drafts.trim()}` : 'I plan.');
  });

  it('counts too when the first reasoning came in tags', async () => {
    const message = await reply('<think>\nI plan.\n</think>\n\nDraft.\n</think>\n\nAnswer.', '');
    expect(message.content).toBe('Answer.');
    expect(message.thinking).toContain('Draft.');
  });

  it('that ends the reply is only dropped, since the answer came before it', async () => {
    expect(await reply('The answer.\n</think>\n')).toMatchObject({ content: 'The answer.', thinking: 'I plan.' });
  });

  it('is dropped each time a model that loops writes it', async () => {
    const tags = '</think>\n'.repeat(20_000);
    expect(await reply(`Draft.\n</think>\n\nThe answer.\n${tags}`)).toMatchObject({
      content: 'The answer.',
      thinking: 'I plan.\n\nDraft.',
    });
  });

  it('leaves the call after it, and the draft before it to the reasoning', async () => {
    const call = '<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>';
    const message = await reply(`Draft.\n</think>\n\nI read it.\n${call}`, 'I plan.', true);
    expect(message.content.trim()).toBe('I read it.');
    expect(message.tool_calls).toHaveLength(1);
  });

  it('keeps a call in a draft from running, also when a code block of the draft never ended', async () => {
    const call = '<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>';
    const message = await reply(`I could.\n${call}\n\n${fence}\nb\n</think>\n\nNo.`, 'I plan.', true);
    expect(message.tool_calls).toBeUndefined();
    expect(message.content).toBe('No.');
  });

  it.each([
    'The closing tag:\n</think>\nends it.',
    'It ends with this tag:\n\n</think>\n\nEverything before it is reasoning.',
    'The last line is:\n</think>',
    'Cut everything up to </think> in the reply.',
    `Example:\n${fence}\nI add.\n</think>\n4\n${fence}\n\nThe last line is the answer.`,
    'It writes:\n\n<think>\nI add.\n</think>\n\nThen the answer.',
  ])('is kept in an answer about the tag: %j', async (answer) => {
    expect(await reply(answer)).toMatchObject({ content: answer, thinking: 'I plan.' });
  });
});
