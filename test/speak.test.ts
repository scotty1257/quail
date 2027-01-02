import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { Shutdown } from '../src/shutdown';
import { playArgs, type SpeakDeps, sayArgs, speak, speechSettled, stopSpeaking } from '../src/voice';
import type { Speech } from '../src/voice/tts';
import { closedFolder, fakeQwenModel, qwenVoice } from './helpers';

const voice = (over: Partial<typeof DEFAULTS.voice> = {}) => ({ ...DEFAULTS.voice, ...over });

/** A folder of fake executables, put first on PATH (with /bin and /usr/bin for sh, cat and sleep). */
function fakeBin(scripts: Record<string, string>): string {
  const dir = closedFolder();
  for (const [name, body] of Object.entries(scripts)) {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  }
  vi.stubEnv('PATH', `${dir}:/bin:/usr/bin`);
  return dir;
}

/** A model folder that resolveSpeech accepts, with the voice set up around it; nothing here ever loads it. */
function readyModel(): string {
  qwenVoice();
  return fakeQwenModel();
}

/** Writes how many bytes it got on stdin to play.log, after "start", then "end" when done. */
const FAKE_PLAY = [
  'log="$(dirname "$0")/play.log"',
  'echo "$@" > "$(dirname "$0")/play.args"',
  'n=$(wc -c | tr -d " ")',
  'echo "start $n" >> "$log"',
  'sleep 0.2',
  'echo "end $n" >> "$log"',
].join('\n');

/** A player that never finishes by itself, so a test can stop it. */
const STUCK_PLAY = [
  "trap 'exit 0' TERM",
  'cat > /dev/null',
  'echo started >> "$(dirname "$0")/play.log"',
  'while :; do sleep 0.05; done',
].join('\n');

/** Notes that sound reached it, then how many bytes there were in all. */
const EAGER_PLAY = [
  'log="$(dirname "$0")/play.log"',
  'dd bs=1 count=1 of=/dev/null 2> /dev/null',
  'echo heard >> "$log"',
  'n=$(wc -c | tr -d " ")',
  'echo "end $((n + 1))" >> "$log"',
].join('\n');

/** A synthesizer that makes one sample per character, recording what it was asked and what play.log said then. */
function fakeSynth(bin: string) {
  const calls: { text: string; logThen: string }[] = [];
  const synthesize: NonNullable<SpeakDeps['synthesize']> = async (_plan, text, o): Promise<Speech> => {
    const log = join(bin, 'play.log');
    calls.push({ text, logThen: existsSync(log) ? readFileSync(log, 'utf8') : '' });
    const pcm = new Int16Array(text.length);
    o.onPcm?.(pcm);
    return { pcm, sampleRate: 24000 };
  };
  return { calls, synthesize };
}

const QUIET = { stdin: {}, stdout: { write: () => true } };

const deps = (o: Partial<SpeakDeps>): SpeakDeps => ({
  platform: 'darwin',
  shutdown: new Shutdown(QUIET as never),
  ...o,
});

const readLog = (bin: string) => (existsSync(join(bin, 'play.log')) ? readFileSync(join(bin, 'play.log'), 'utf8') : '');

async function until(cond: () => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

afterEach(async () => {
  stopSpeaking();
  await speechSettled();
  vi.unstubAllEnvs();
});

describe('playArgs', () => {
  it('plays raw 16-bit mono PCM from stdin with sox', () => {
    expect(playArgs(24000)).toEqual([
      '-q',
      '--ignore-length',
      '-t',
      'raw',
      '-r',
      '24000',
      '-e',
      'signed-integer',
      '-b',
      '16',
      '-c',
      '1',
      '-',
    ]);
  });
  // Without it sox takes the bytes already waiting in Node's socket as the whole input, and cuts the rest.
  it('has sox read to the end of the input, whatever length it finds at the start', () => {
    const args = playArgs(24000);
    expect(args).toContain('--ignore-length');
    expect(args.indexOf('--ignore-length')).toBeLessThan(args.indexOf('-t'));
  });
});

describe('sayArgs', () => {
  it('passes a say voice and words per minute with engine = say', () => {
    expect(sayArgs(voice({ engine: 'say', name: 'Samantha', rate: 180 }))).toEqual(['-v', 'Samantha', '-r', '180']);
  });
  it('leaves out a voice clip, which say has no voice for, and a speed-sized rate', () => {
    expect(sayArgs(voice({ engine: 'say' }))).toEqual([]);
    expect(sayArgs(voice({ engine: 'say', name: '~/voices/me.wav' }))).toEqual([]);
  });
  it('turns a small rate into words per minute when falling back', () => {
    expect(sayArgs(voice())).toEqual([]);
    expect(sayArgs(voice({ rate: 1.2 }))).toEqual(['-r', '210']);
  });
});

describe('speak with Qwen3-TTS', () => {
  it('plays each chunk through sox play, making the next while one plays', async () => {
    const bin = fakeBin({ play: FAKE_PLAY });
    const synth = fakeSynth(bin);
    expect(speak('First sentence. Second one!', voice({ ttsModel: readyModel() }), deps(synth))).toBe(true);
    await speechSettled();
    expect(synth.calls.map((c) => c.text)).toEqual(['First sentence.', 'Second one!']);
    // The second chunk was made while the first was still playing: play.log had no end yet.
    expect(synth.calls[1].logThen).not.toContain('end');
    expect(readLog(bin)).toBe('start 30\nend 30\nstart 22\nend 22\n');
    expect(readFileSync(join(bin, 'play.args'), 'utf8').trim()).toBe(playArgs(24000).join(' '));
  });

  it('starts playing a chunk before it is fully made', async () => {
    const bin = fakeBin({ play: EAGER_PLAY });
    let logBeforeResolve = '';
    const synthesize: NonNullable<SpeakDeps['synthesize']> = async (_plan, _text, o) => {
      o.onPcm?.(new Int16Array(100));
      await until(() => readLog(bin).includes('heard'), 'the player to get the first piece').catch(() => {});
      logBeforeResolve = readLog(bin);
      o.onPcm?.(new Int16Array(50));
      return { pcm: new Int16Array(150), sampleRate: 24000 };
    };
    speak('Hello there.', voice({ ttsModel: readyModel() }), deps({ synthesize }));
    await speechSettled();
    expect(logBeforeResolve).toBe('heard\n');
    expect(readLog(bin)).toBe('heard\nend 300\n'); // one player got both pieces
  });

  it('stops a chunk that is still being made and played', async () => {
    const bin = fakeBin({ play: STUCK_PLAY.replace('cat > /dev/null', 'dd bs=1 count=1 of=/dev/null 2> /dev/null') });
    const synthesize: NonNullable<SpeakDeps['synthesize']> = (_plan, _text, o) =>
      new Promise<Speech>((_resolve, reject) => {
        o.onPcm?.(new Int16Array(100));
        o.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    speak('Hello there.', voice({ ttsModel: readyModel() }), deps({ synthesize }));
    await until(() => readLog(bin).includes('started'), 'the player to start');
    const done = speechSettled();
    stopSpeaking();
    await done;
    expect(readLog(bin)).toBe('started\n');
  });

  it('ends the player, without saying it all again, when a chunk fails after it was heard in part', async () => {
    const bin = fakeBin({ play: FAKE_PLAY, say: 'cat > "$(dirname "$0")/say.in"' });
    const synthesize: NonNullable<SpeakDeps['synthesize']> = async (_plan, _text, o) => {
      o.onPcm?.(new Int16Array(10));
      throw new Error('the voice helper stopped');
    };
    speak('Hello there. And more.', voice({ ttsModel: readyModel() }), deps({ synthesize }));
    await speechSettled();
    expect(readLog(bin)).toBe('start 20\nend 20\n');
    expect(existsSync(join(bin, 'say.in'))).toBe(false);
  });

  it('writes a temp WAV for afplay when sox is missing, and removes it', async () => {
    const bin = fakeBin({
      afplay: [
        'echo "$1" >> "$(dirname "$0")/afplay.paths"',
        'head -c 4 "$1" >> "$(dirname "$0")/afplay.heads"',
        'wc -c < "$1" | tr -d " " >> "$(dirname "$0")/afplay.sizes"',
      ].join('\n'),
    });
    const synth = fakeSynth(bin);
    speak('One. Two.', voice({ ttsModel: readyModel() }), deps(synth));
    await speechSettled();
    expect(readFileSync(join(bin, 'afplay.heads'), 'utf8')).toBe('RIFFRIFF');
    // Each chunk is played whole: its header and both bytes of every sample.
    expect(readFileSync(join(bin, 'afplay.sizes'), 'utf8')).toBe('52\n52\n');
    const paths = readFileSync(join(bin, 'afplay.paths'), 'utf8').trim().split('\n');
    expect(paths).toHaveLength(2);
    for (const p of paths) expect(existsSync(p)).toBe(false);
  });

  it('stops the player and the chunks still to come at once', async () => {
    const bin = fakeBin({ play: STUCK_PLAY });
    const synth = fakeSynth(bin);
    speak('One. Two. Three.', voice({ ttsModel: readyModel() }), deps(synth));
    await until(() => readLog(bin).includes('started'), 'the player to start');
    const t = Date.now();
    stopSpeaking();
    await speechSettled();
    expect(Date.now() - t).toBeLessThan(2000);
    await new Promise((r) => setTimeout(r, 100));
    expect(readLog(bin)).toBe('started\n');
    expect(synth.calls.length).toBeLessThanOrEqual(2);
  });

  it('lets a new answer interrupt the one being read', async () => {
    const bin = fakeBin({ play: STUCK_PLAY });
    const first = fakeSynth(bin);
    speak('Old answer.', voice({ ttsModel: readyModel() }), deps(first));
    await until(() => readLog(bin).includes('started'), 'the first answer to play');
    const second = fakeSynth(bin);
    speak('New answer.', voice({ ttsModel: readyModel() }), deps(second));
    await until(() => readLog(bin) === 'started\nstarted\n', 'the second answer to play');
    expect(second.calls.map((c) => c.text)).toEqual(['New answer.']);
  });

  it('falls back to say when the first chunk cannot be made', async () => {
    const bin = fakeBin({ play: FAKE_PLAY, say: 'cat > "$(dirname "$0")/say.in"' });
    const synthesize = async () => {
      throw new Error('model failed to load');
    };
    speak('Hello there.', voice({ ttsModel: readyModel() }), deps({ synthesize }));
    await speechSettled();
    expect(readFileSync(join(bin, 'say.in'), 'utf8')).toBe('Hello there.');
    expect(readLog(bin)).toBe('');
  });
});

describe('speak: the words that are heard', () => {
  const answer = 'Go to 240 Road Name Rd, RI 01234 [1].';
  const sources = [{ title: 'Menu | Yelp', url: 'https://yelp.com/a' }];
  const said = 'Go to two forty Road Name Road, Rhode Island, zero one two three four, from Yelp.';

  it('writes short forms out and names the source, with the voice', async () => {
    const synth = fakeSynth(fakeBin({ play: FAKE_PLAY }));
    speak(answer, voice({ ttsModel: readyModel() }), { ...deps(synth), sources });
    await speechSettled();
    expect(synth.calls.map((c) => c.text).join(' ')).toBe(said);
  });

  it('gives say the same words', async () => {
    const bin = fakeBin({ say: 'cat > "$(dirname "$0")/say.in"' });
    speak(answer, voice({ engine: 'say' }), { ...deps({}), sources });
    await speechSettled();
    expect(readFileSync(join(bin, 'say.in'), 'utf8').replaceAll('\n', ' ')).toBe(said);
  });

  it('has say pause after a heading', async () => {
    const bin = fakeBin({ say: 'cat > "$(dirname "$0")/say.in"' });
    speak('# Hours\n\nOpen at 9', voice({ engine: 'say' }), deps({}));
    await speechSettled();
    expect(readFileSync(join(bin, 'say.in'), 'utf8')).toBe('Hours.\nOpen at 9');
  });
});

describe('speak without Qwen3-TTS', () => {
  it('uses macOS say when the model is missing', async () => {
    const bin = fakeBin({
      play: FAKE_PLAY,
      say: ['echo "$@" > "$(dirname "$0")/say.args"', 'cat > "$(dirname "$0")/say.in"'].join('\n'),
    });
    const synth = fakeSynth(bin);
    expect(speak('**Done.** All good.', voice(), deps(synth))).toBe(true);
    await speechSettled();
    expect(synth.calls).toEqual([]);
    expect(readFileSync(join(bin, 'say.in'), 'utf8')).toBe('Done.\nAll good.');
    expect(readFileSync(join(bin, 'say.args'), 'utf8').trim()).toBe('');
  });

  it('uses say with its own voice when the engine is say', async () => {
    const bin = fakeBin({ say: ['echo "$@" > "$(dirname "$0")/say.args"', 'cat > /dev/null'].join('\n') });
    const synth = fakeSynth(bin);
    speak('Hi.', voice({ engine: 'say', name: 'Samantha', ttsModel: readyModel() }), deps(synth));
    await speechSettled();
    expect(synth.calls).toEqual([]);
    expect(readFileSync(join(bin, 'say.args'), 'utf8').trim()).toBe('-v Samantha');
  });

  it('says nothing off macOS when Qwen3-TTS is not there', () => {
    fakeBin({});
    expect(speak('Hi.', voice(), deps({ platform: 'linux' }))).toBe(false);
  });

  it('says nothing for an empty answer', () => {
    const bin = fakeBin({ play: FAKE_PLAY });
    mkdirSync(join(bin, 'x'));
    expect(speak('   ', voice({ ttsModel: readyModel() }), deps(fakeSynth(bin)))).toBe(false);
  });
});
