import { userInfo } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { resolveSpeech, synthesize } from '../src/voice/tts';

/**
 * Loads the real Caramel-2 model, so it runs only with QUAIL_LIVE_TTS=1. The model is read from the real home
 * (test/setup.ts points HOME at a temp folder) or QUAIL_LIVE_TTS_MODEL.
 */
const live = process.env.QUAIL_LIVE_TTS === '1';
const model = process.env.QUAIL_LIVE_TTS_MODEL || join(userInfo().homedir, '.local/share/quail/voice/caramel-2');

describe.skipIf(!live)('Caramel-2, live', () => {
  it('speaks a sentence with numbers and inflected words as 48 kHz PCM', async () => {
    const r = resolveSpeech({ ...DEFAULTS.voice, ttsModel: model });
    if (!r.ok) throw new Error(r.message);
    const t = Date.now();
    const { pcm, sampleRate } = await synthesize(r.plan, 'Version 3.5 gets results; it wanted 20% more tokens.');
    expect(sampleRate).toBe(48000);
    // About 4 seconds of speech.
    expect(pcm.length / sampleRate).toBeGreaterThan(3);
    expect(Date.now() - t).toBeLessThan(60_000);
  }, 90_000);
  it('speaks with the male voice', async () => {
    const r = resolveSpeech({ ...DEFAULTS.voice, ttsModel: model, name: 'caramel-2-male' });
    if (!r.ok) throw new Error(r.message);
    const { pcm, sampleRate } = await synthesize(r.plan, 'Good afternoon, the colour is lovely.');
    expect(pcm.length / sampleRate).toBeGreaterThan(1.5);
  }, 90_000);
});
