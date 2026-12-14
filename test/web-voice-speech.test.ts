import { describe, expect, it } from 'vitest';
import { speakableLines, speechChunks } from '../web/src/voice/speech';

describe('speechChunks: an answer as sentences to speak', () => {
  it('speaks plain prose sentence by sentence', () => {
    expect(speechChunks('It is sunny. Take a hat! Will it rain? No.')).toEqual([
      'It is sunny.',
      'Take a hat!',
      'Will it rain?',
      'No.',
    ]);
  });

  it('drops code blocks, closed or not, and keeps the words around them', () => {
    const md = 'Run this:\n\n```sh\nnpm test\n```\n\nThen look.\n\n~~~\nmore code';
    expect(speechChunks(md)).toEqual(['Run this:', 'Then look.']);
  });

  it('reads a link as its words and leaves out images and bare addresses', () => {
    expect(speechChunks('See [the docs](https://x.dev/a) and ![a cat](cat.png) or https://x.dev now.')).toEqual([
      'See the docs and or now.',
    ]);
  });

  it('takes the markup off: emphasis, inline code, strikes and tags', () => {
    expect(speechChunks('This is **very** _nice_ and `npm run check` is ~~old~~ <b>green</b>.')).toEqual([
      'This is very nice and npm run check is old green.',
    ]);
  });

  it('keeps underscores and stars inside words', () => {
    expect(speechChunks('Set snake_case_name to 2*3*4.')).toEqual(['Set snake_case_name to 2*3*4.']);
  });

  it('makes each heading and list item a sentence of its own', () => {
    const md = '# Plan\n\n- buy eggs\n- feed the quail!\n1. first step\n> a quote';
    expect(speakableLines(md)).toEqual(['Plan.', 'buy eggs.', 'feed the quail!', 'first step.', 'a quote']);
  });

  it("reads a table's rows as lists and skips its rule", () => {
    const md = '| Day | Rain |\n|---|:--:|\n| Mon | 2 mm |';
    expect(speakableLines(md)).toEqual(['Day, Rain.', 'Mon, 2 mm.']);
  });

  it('joins the lines of one paragraph', () => {
    expect(speakableLines('one\ntwo\n\nthree')).toEqual(['one two', 'three']);
  });

  it('cuts a long sentence at commas, each piece within the limit', () => {
    const clause = 'and then the quail walked a little further along the hedge';
    const long = `${Array(8).fill(clause).join(', ')}.`;
    const chunks = speechChunks(long);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(200);
    expect(chunks.join(' ')).toBe(long);
    expect(chunks[0].endsWith(',')).toBe(true);
  });

  it('cuts at spaces when there is no comma, and anywhere as a last resort', () => {
    const words = Array(100).fill('word').join(' ');
    for (const c of speechChunks(words)) expect(c.length).toBeLessThanOrEqual(200);
    const blob = 'x'.repeat(450);
    expect(speechChunks(blob).map((c) => c.length)).toEqual([200, 200, 50]);
  });

  it('says nothing for an answer that is all code', () => {
    expect(speechChunks('```\nls\n```')).toEqual([]);
  });

  it('cuts a long first sentence after its first clause, so the first audio comes sooner', () => {
    const first = 'The quail that lives in the hedge, which is very shy, comes out only at dawn to eat the seeds.';
    expect(speechChunks(`${first} Then it hides.`)).toEqual([
      'The quail that lives in the hedge,',
      'which is very shy, comes out only at dawn to eat the seeds.',
      'Then it hides.',
    ]);
    expect(speechChunks('Yes, that is right and it is exactly what the quail wanted all along today.')).toHaveLength(1);
  });

  it('reads about 2000 characters and says the rest is on screen', () => {
    const sentence = 'This sentence is here to make the answer long enough to stop reading it aloud.';
    const chunks = speechChunks(Array(60).fill(sentence).join(' '));
    expect(chunks.at(-1)).toBe('The rest is on screen.');
    expect(chunks.slice(0, -1).join(' ').length).toBeLessThanOrEqual(2000);
  });
});
