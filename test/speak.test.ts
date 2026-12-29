import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { Shutdown } from '../src/shutdown';
import { playArgs, type SpeakDeps, sayArgs, speak, speechSettled, stopSpeaking } from '../src/voice';
import type { Speech, SpeechPlan } from '../src/voice/tts';
import { closedFolder } from './helpers';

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

/** A folder that resolveSpeech accepts as the Caramel-2 repo; nothing here ever loads it. */
function fakeCaramel(): string {
  const dir = mkdtempSync(join(tmpdir(), 'quail-caramel-'));
  writeFileSync(join(dir, 'caramel.py'), 'x');
  mkdirSync(join(dir, 'weights'), { recursive: true });
  writeFileSync(join(dir, 'weights/model.safetensors'), 'x');
  return dir;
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

/** A synthesizer that makes one sample per character, recording what it was asked and what play.log said then. */
function fakeSynth(bin: string) {
  const calls: { text: string; logThen: string }[] = [];
  const synthesize = async (_plan: SpeechPlan, text: string): Promise<Speech> => {
    const log = join(bin, 'play.log');
    calls.push({ text, logThen: existsSync(log) ? readFileSync(log, 'utf8') : '' });
    return { pcm: new Int16Array(text.length), sampleRate: 48000 };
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
    expect(playArgs(48000)).toEqual([
      '-q',
      '-t',
      'raw',
      '-r',
      '48000',
      '-e',
      'signed-integer',
      '-b',
      '16',
      '-c',
      '1',
      '-',
    ]);
  });
});

describe('sayArgs', () => {
  it('passes a say voice and words per minute with engine = say', () => {
    expect(sayArgs(voice({ engine: 'say', name: 'Samantha', rate: 180 }))).toEqual(['-v', 'Samantha', '-r', '180']);
  });
  it('leaves out a Caramel-2 voice name and a speed-sized rate', () => {
    expect(sayArgs(voice({ engine: 'say' }))).toEqual([]);
  });
  it('turns a Caramel-2 speed into words per minute when falling back', () => {
    expect(sayArgs(voice())).toEqual([]);
    expect(sayArgs(voice({ rate: 1.2 }))).toEqual(['-r', '210']);
  });
});

describe('speak with Caramel-2', () => {
  it('plays each chunk through sox play, making the next while one plays', async () => {
    const bin = fakeBin({ play: FAKE_PLAY });
    const synth = fakeSynth(bin);
    expect(speak('First sentence. Second one!', voice({ ttsModel: fakeCaramel() }), deps(synth))).toBe(true);
    await speechSettled();
    expect(synth.calls.map((c) => c.text)).toEqual(['First sentence.', 'Second one!']);
    // The second chunk was made while the first was still playing: play.log had no end yet.
    expect(synth.calls[1].logThen).not.toContain('end');
    expect(readLog(bin)).toBe('start 30\nend 30\nstart 22\nend 22\n');
    expect(readFileSync(join(bin, 'play.args'), 'utf8').trim()).toBe(playArgs(48000).join(' '));
  });

  it('writes a temp WAV for afplay when sox is missing, and removes it', async () => {
    const bin = fakeBin({
      afplay: ['echo "$1" >> "$(dirname "$0")/afplay.paths"', 'head -c 4 "$1" >> "$(dirname "$0")/afplay.heads"'].join(
        '\n',
      ),
    });
    const synth = fakeSynth(bin);
    speak('One. Two.', voice({ ttsModel: fakeCaramel() }), deps(synth));
    await speechSettled();
    expect(readFileSync(join(bin, 'afplay.heads'), 'utf8')).toBe('RIFFRIFF');
    const paths = readFileSync(join(bin, 'afplay.paths'), 'utf8').trim().split('\n');
    expect(paths).toHaveLength(2);
    for (const p of paths) expect(existsSync(p)).toBe(false);
  });

  it('stops the player and the chunks still to come at once', async () => {
    const bin = fakeBin({ play: STUCK_PLAY });
    const synth = fakeSynth(bin);
    speak('One. Two. Three.', voice({ ttsModel: fakeCaramel() }), deps(synth));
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
    speak('Old answer.', voice({ ttsModel: fakeCaramel() }), deps(first));
    await until(() => readLog(bin).includes('started'), 'the first answer to play');
    const second = fakeSynth(bin);
    speak('New answer.', voice({ ttsModel: fakeCaramel() }), deps(second));
    await until(() => readLog(bin) === 'started\nstarted\n', 'the second answer to play');
    expect(second.calls.map((c) => c.text)).toEqual(['New answer.']);
  });

  it('falls back to say when the first chunk cannot be made', async () => {
    const bin = fakeBin({ play: FAKE_PLAY, say: 'cat > "$(dirname "$0")/say.in"' });
    const synthesize = async () => {
      throw new Error('model failed to load');
    };
    speak('Hello there.', voice({ ttsModel: fakeCaramel() }), deps({ synthesize }));
    await speechSettled();
    expect(readFileSync(join(bin, 'say.in'), 'utf8')).toBe('Hello there.');
    expect(readLog(bin)).toBe('');
  });
});

describe('speak without Caramel-2', () => {
  it('uses macOS say when the model is missing', async () => {
    const bin = fakeBin({
      play: FAKE_PLAY,
      say: ['echo "$@" > "$(dirname "$0")/say.args"', 'cat > "$(dirname "$0")/say.in"'].join('\n'),
    });
    const synth = fakeSynth(bin);
    expect(speak('**Done.** All good.', voice(), deps(synth))).toBe(true);
    await speechSettled();
    expect(synth.calls).toEqual([]);
    expect(readFileSync(join(bin, 'say.in'), 'utf8')).toBe('Done. All good.');
    expect(readFileSync(join(bin, 'say.args'), 'utf8').trim()).toBe('');
  });

  it('uses say with its own voice when the engine is say', async () => {
    const bin = fakeBin({ say: ['echo "$@" > "$(dirname "$0")/say.args"', 'cat > /dev/null'].join('\n') });
    const synth = fakeSynth(bin);
    speak('Hi.', voice({ engine: 'say', name: 'Samantha', ttsModel: fakeCaramel() }), deps(synth));
    await speechSettled();
    expect(synth.calls).toEqual([]);
    expect(readFileSync(join(bin, 'say.args'), 'utf8').trim()).toBe('-v Samantha');
  });

  it('says nothing off macOS when Caramel-2 is not there', () => {
    fakeBin({});
    expect(speak('Hi.', voice(), deps({ platform: 'linux' }))).toBe(false);
  });

  it('says nothing for an empty answer', () => {
    const bin = fakeBin({ play: FAKE_PLAY });
    mkdirSync(join(bin, 'x'));
    expect(speak('   ', voice({ ttsModel: fakeCaramel() }), deps(fakeSynth(bin)))).toBe(false);
  });
});
