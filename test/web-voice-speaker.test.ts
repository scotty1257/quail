import { expect, it, vi } from 'vitest';
import { speechChunks } from '../src/interaction/spokentext';
import { speakAnswer } from '../web/src/voice/speaker';

const queued = vi.hoisted(() => [] as string[][]);
vi.mock('../web/src/voice/player', () => ({
  audioSink: () => ({}),
  synthesizer: () => ({}),
  SpeechQueue: class {
    async speak(chunks: string[]) {
      queued.push(chunks);
      return 'done';
    }
    stop() {}
  },
}));

it('speaks the same words on the page as the terminal does, sources named', async () => {
  const sources = [{ title: 'Menu | Yelp', url: 'https://yelp.com/a' }];
  const answer = 'Go to 240 Road Name Rd, RI 01234 [1]. It is 5 km away.';
  await speakAnswer((async () => ({})) as never, answer, undefined, sources);
  expect(queued).toEqual([speechChunks(answer, { sources })]);
  expect(queued[0].join(' ')).toBe(
    'Go to two forty Road Name Road, Rhode Island, zero one two three four, from Yelp. It is 5 kilometers away.',
  );
});
