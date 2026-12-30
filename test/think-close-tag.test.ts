import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StreamEvent } from '../src/llm/client';
import { chatStream } from '../src/llm/client';
import { ThinkSplitter } from '../src/llm/openai';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { extractEditBlocks, extractToolCalls } from '../src/llm/toolparse';
import { FakeOpenAI } from './fake-openai';

/**
 * A template can open `<think>` in the prompt, so a reply's `</think>` may end reasoning that has no opening tag, or be
 * a word of an answer about the tags. Neither may lose text, nor show reasoning as the answer (#490).
 */

/** Reads a reply that arrives in `chunks`, as OpenAIBackend.chat does. */
function read(chunks: string[]): { text: string; thinking: string } {
  const split = new ThinkSplitter();
  let text = '';
  let thinking = '';
  for (const part of [...chunks.map((c) => split.push(c)), split.push('', true)]) {
    thinking += (part.retract ?? '') + part.thinking;
    text = text.slice((part.retract ?? '').length + (part.dropped ?? 0)) + part.text;
  }
  return { text, thinking };
}

/** What `reply` reads as, which has to be the same whole, a character at a time and cut in two anywhere. */
function everyCut(reply: string): { text: string; thinking: string } {
  const whole = read([reply]);
  expect(read(reply.split('')), reply).toEqual(whole);
  for (let i = 1; i < reply.length; i++)
    expect(read([reply.slice(0, i), reply.slice(i)]), `${reply} cut at ${i}`).toEqual(whole);
  return whole;
}

const fence = '```';

describe('an answer that names </think> is shown whole (#490)', () => {
  it.each([
    'Reasoning ends with </think>\nand the answer follows.',
    '1. It opens with <think>\n2. It closes with </think>\n3. Then the answer.',
    '1. It opens with <think>\r\n2. It closes with </think>\r\n3. Then the answer.',
    'The template opens with <think>\nand the model closes with </think>\nThen the answer.',
    'The closing tag:\n</think>\nends it.',
    'The closing tag: </think>\n\nEverything before it is reasoning.',
    'The closing tag: </think>',
    '- **</think>**\n- ends it',
    '- </think>\n- ends it',
    '1. </think>\n2. ends it',
    '| tag | meaning |\n|---|---|\n| </think> | end |',
    '# </think>\n\nThe tag that ends reasoning.',
    '</think> is the tag that ends reasoning.',
    '"</think>" ends it.',
    '“</think>” ends it.',
    'Use reply.split("</think>")[1] to get it.',
    "Use reply.split('</think>').at(-1).",
    'Regex: /<think>.*?<\\/think>/s or </think>.',
    'It handles a lone </think>.',
    'Is it </think>? Yes.',
    `${fence}py\nreply.partition("</think>")\n${fence}\nThat splits at </think>.`,
    `Example:\n${fence}\nI add.</think>4\n${fence}`,
    `Example:\n${fence}\nI add.</think>4\n${fence}\n\nThen:\n${fence}js\nx\n${fence}\nDone.`,
    `Example:\n~~~text\nI add.\n</think>\n4\n~~~\n\nThen:\n~~~\nx\n~~~`,
    '    I add.\n    </think>\n    4\n\nThat is an indented block.',
    'Close with</think>\nplease.',
    'A tag (</think>) ends it.',
    'Tags: <think>…</think>\nThe answer follows.',
    'The model writes <code></think></code> last.',
  ])('%j', (answer) => {
    expect(everyCut(answer)).toEqual({ text: answer, thinking: '' });
  });
});

describe('reasoning that the template opened is not shown as the answer (#490)', () => {
  it.each([
    'I look.\n',
    'I look.\r\n',
    'I look. ',
    'I look.',
    'So it is 4',
    'Is it 4? ',
    `I could run\n${fence}sh\nls\n`,
    `I could run\n${fence}\nls`,
    'Use `ls\n',
    'Run `ls',
    'Run `ls`',
    'He said "no"',
    "It's the users'",
    'See [this]',
    '**Done.**',
    'They ask about\n<think> tags.\n',
    'They ask what <think> does.\n',
    '',
  ])('after %j', (reasoning) => {
    for (const gap of ['\n\n', '\n', '\r\n\r\n', ''])
      expect(everyCut(`${reasoning}</think>${gap}Answer.`), gap).toEqual({ text: 'Answer.', thinking: reasoning });
  });

  it('in an open code block, though the answer has blocks of its own', () => {
    for (const block of [`${fence}sh\nls -a\n${fence}`, `${fence}\nls -a\n${fence}\nDone.`, `${fence}sh\nls -a`])
      expect(everyCut(`I could run\n${fence}sh\nls\n</think>\n\nRun:\n${block}`)).toEqual({
        text: `Run:\n${block}`,
        thinking: `I could run\n${fence}sh\nls\n`,
      });
  });

  it('when a native call follows it, so that nothing comes after the tag', () => {
    for (const reasoning of ['I read it first.\n', 'I read it first.', 'I read it first. ', `${fence}sh\nls\n`])
      expect(everyCut(`${reasoning}</think>`)).toEqual({ text: '', thinking: reasoning });
  });
});

it('reads a reply the same however its stream is cut (#490)', () => {
  const parts = [
    ...[
      '</think>',
      '</think>',
      '<think>',
      ' ',
      '\n',
      '\r\n',
      '\n\n',
      '.',
      ':',
      ',',
      '"',
      "'",
      '(',
      ')',
      '`',
      '**',
      '- ',
      '1. ',
    ],
    ...[
      'word',
      'Word',
      `\n${fence}\n`,
      `\n${fence}sh\n`,
      '~~~\n',
      '    ',
      '<|channel>thought',
      '<channel|>',
      '</thi',
      '<th',
      '<',
    ],
  ];
  // Park and Miller's generator: the same replies on every run.
  let seed = 490;
  const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
  for (let n = 0; n < 4000; n++) {
    const reply = Array.from({ length: 1 + random(12) }, () => parts[random(parts.length)]).join('');
    const whole = read([reply]);
    expect(read(reply.split('')), JSON.stringify(reply)).toEqual(whole);
    const chunks: string[] = [];
    for (let at = 0; at < reply.length; ) chunks.push(reply.slice(at, (at += 1 + random(9))));
    expect(read(chunks), JSON.stringify(chunks)).toEqual(whole);
  }
});

describe('a call written before a </think> that may end reasoning (#490)', () => {
  const llama = new FakeOpenAI('llama');
  beforeAll(async () => {
    await llama.start();
    setProviders({ ...DEFAULT_PROVIDERS, fake: { baseUrl: `${llama.base}/v1`, apiKey: 'k' } });
  });
  afterAll(() => llama.close());

  const parameters = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
  const tools = [{ type: 'function', function: { name: 'read_file', description: 'Reads.', parameters } }];
  const written = '<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>';

  /** The paths of the calls in a reply, as the agent gets them. */
  async function callsIn(content: string, thinking?: string): Promise<unknown[]> {
    llama.reset();
    llama.script = [{ content, thinking }];
    let done: Extract<StreamEvent, { type: 'done' }> | undefined;
    const messages = [{ role: 'user', content: 'go' }];
    for await (const ev of chatStream('', { model: 'fake/m', messages, carries: undefined, holdsMoney: false, tools }))
      if (ev.type === 'done') done = ev;
    return (done?.message.tool_calls ?? []).map((call) => call.function.arguments.path);
  }

  it('is never offered', async () => {
    for (const reply of [
      `I could write ${written} here. </think>No.`,
      `I could write ${written} here </think>No.`,
      `I could write ${written}\nThat ends it </think>\nNo.`,
      `I could write ${written}\n${fence}sh\nls\n</think>\n\nNo.`,
      `I could write ${written}\nand strip up to </think> in it.`,
    ])
      expect(await callsIn(reply), reply).toEqual([]);
  });

  it('is offered when the tag is no end of reasoning, or comes before it', async () => {
    const other = written.replace('"a"', '"</think>"');
    expect(await callsIn(`I look.\n</think>\n\n${written}`)).toEqual(['a']);
    expect(await callsIn(`I strip \`</think>\` first.\n${written}`)).toEqual(['a']);
    expect(await callsIn(`${written}\nIt strips \`</think>\`.`)).toEqual(['a']);
    expect(await callsIn(`${written}\n${other}`)).toEqual(['a', '</think>']);
    // The server sent the reasoning apart, so the tag is a word of the answer.
    expect(await callsIn(`${written}\nIt strips up to </think> in it.`, 'I read a.')).toEqual(['a']);
  });

  it('is never offered from inside a <think> of the reply, nor from before a second </think> (#490)', async () => {
    for (const reply of [
      `I look.\n<think>\nI could write ${written} but no.\n</think>\n\nNo.`,
      `<think>\nI look.\n</think>\n\nI could write ${written} here.\n</think>\n\nNo.`,
      `I look.\n</think>\n\nI could write ${written} here.\n</think>\n\nNo.`,
    ])
      expect(await callsIn(reply), reply).toEqual([]);
    expect(await callsIn(`I look.\n<think>\n${written}\n</think>\n\nNo.`, 'I read a.')).toEqual([]);
  });

  it('is offered when it comes after the last of them, or only a stray one ends the reply', async () => {
    const other = written.replace('"a"', '"b"');
    expect(await callsIn(`I look.\n<think>\nMaybe ${other}\n</think>\n\n${written}`)).toEqual(['a']);
    expect(await callsIn(`<think>\nI look.\n</think>\n</think>\n\n${written}`)).toEqual(['a']);
    expect(await callsIn(`<think>\nI look.\n</think>\n\n${written}\n</think>\n`)).toEqual(['a']);
    expect(await callsIn(`I look.\n<think>\nI read a.\n${written}`)).toEqual(['a']);
  });

  it('is never offered as an edit block from inside a <think> of the reply, nor from before a second </think>', () => {
    const block = (text: string) => `a.ts\n<<<<<<< SEARCH\n${text}\n=======\nnew\n>>>>>>> REPLACE\n`;
    const olds = (reply: string, mayReason: boolean) =>
      extractEditBlocks(reply, mayReason).calls.map((c) => c.function.arguments.old_string);
    const thinksAgain = `I look.\n<think>\n${block('thought')}</think>\n\n`;
    for (const mayReason of [true, false]) {
      expect(olds(`${thinksAgain}No.`, mayReason)).toEqual([]);
      expect(olds(`${thinksAgain}${block('meant')}`, mayReason)).toEqual(['meant\n']);
      expect(olds(`I look.\n<think>\nI could.\n</think>\n\n${block('meant')}`, mayReason)).toEqual(['meant\n']);
      // As for a call, one it made before it thought again still counts.
      expect(olds(`${block('first')}\n${thinksAgain}${block('meant')}`, mayReason)).toEqual(['first\n', 'meant\n']);
    }
    expect(olds(`I could write:\n${block('thought')}</think>\n\nNo.`, false)).toEqual([]);
    expect(olds(`${block('meant')}</think>\n`, false)).toEqual(['meant\n']);
  });

  it('is never offered as an edit block either, though one after the tag is', () => {
    const block = (text: string) => `a.ts\n<<<<<<< SEARCH\n${text}\n=======\nnew\n>>>>>>> REPLACE\n`;
    const olds = (reply: string, mayReason = true) =>
      extractEditBlocks(reply, mayReason).calls.map((call) => call.function.arguments.old_string);
    const reasoned = `I could do\n${block('one')}and end with </think>\n`;
    expect(extractEditBlocks(`${reasoned}No.`, true)).toEqual({ calls: [], rest: `${reasoned}No.` });
    expect(olds(`${reasoned}${block('two')}`)).toEqual(['two\n']);
    expect(olds(`${reasoned}${block('two')}`, false)).toEqual(['one\n', 'two\n']);
    expect(olds(`${block('one')}${block('the </think> tag')}`)).toEqual(['one\n', 'the </think> tag\n']);
  });

  it('stays in the text', () => {
    const known = new Map([['read_file', parameters]]);
    const reply = `I could write ${written} here </think>No.`;
    expect(extractToolCalls(reply, known, { ended: true, mayReason: true })).toEqual({ calls: [], rest: reply });
  });
});
