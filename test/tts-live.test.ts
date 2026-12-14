import { userInfo } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { resolveSpeech, synthesize } from '../src/voice/tts';

/**
 * Loads the real Kokoro model, so it runs only with QUAIL_LIVE_TTS=1. The model is read from the real home (test/setup.ts
 * points HOME at a temp folder) or QUAIL_LIVE_TTS_MODEL.
 */
const live = process.env.QUAIL_LIVE_TTS === '1';
const model =
  process.env.QUAIL_LIVE_TTS_MODEL || join(userInfo().homedir, '.local/share/quail/voice/kokoro-int8-multi-lang-v1_0');

describe.skipIf(!live)('Kokoro, live', () => {
  it('speaks a sentence with numbers and inflected words as 24 kHz PCM', async () => {
    const r = resolveSpeech({ ...DEFAULTS.voice, ttsModel: model });
    if (!r.ok) throw new Error(r.message);
    const t = Date.now();
    const { pcm, sampleRate } = await synthesize(r.plan, 'Version 3.5 gets results; it wanted 20% more tokens.');
    expect(sampleRate).toBe(24000);
    // About 4 seconds of speech: words the lexicon lacks (numbers, plurals, past tenses) go to espeak-ng, not dropped.
    expect(pcm.length / sampleRate).toBeGreaterThan(3);
    expect(Date.now() - t).toBeLessThan(20_000);
  }, 30_000);
  it('speaks with a British voice', async () => {
    const r = resolveSpeech({ ...DEFAULTS.voice, ttsModel: model, name: 'bf_emma' });
    if (!r.ok) throw new Error(r.message);
    const { pcm, sampleRate } = await synthesize(r.plan, 'Good afternoon, the colour is lovely.');
    expect(pcm.length / sampleRate).toBeGreaterThan(1.5);
  }, 30_000);
});
