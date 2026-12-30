import { userInfo } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { closeSpeech, resolveSpeech, synthesize } from '../src/voice/tts';

/**
 * Loads the real Qwen3-TTS model, so it runs only with QUAIL_LIVE_TTS=1. The venv and model are read from the voice
 * folder of the real home (test/setup.ts points HOME at a temp folder) or QUAIL_LIVE_TTS_VOICE_DIR.
 */
const live = process.env.QUAIL_LIVE_TTS === '1';

describe.skipIf(!live)('Qwen3-TTS, live', () => {
  afterAll(() => {
    closeSpeech();
    vi.unstubAllEnvs();
  });

  it('speaks a sentence with numbers as 24 kHz PCM, in pieces as it is made', async () => {
    const dir = process.env.QUAIL_LIVE_TTS_VOICE_DIR || join(userInfo().homedir, '.local/share/quail/voice');
    vi.stubEnv('QUAIL_VOICE_DIR', dir);
    const r = resolveSpeech(DEFAULTS.voice);
    if (!r.ok) throw new Error(r.message);
    let pieces = 0;
    const text = 'Version 3.5 gets results; it wanted 20% more tokens.';
    const { pcm, sampleRate } = await synthesize(r.plan, text, { onPcm: () => pieces++ });
    expect(sampleRate).toBe(24000);
    // About 4 seconds of speech.
    expect(pcm.length / sampleRate).toBeGreaterThan(2.5);
    expect(pieces).toBeGreaterThan(1);
  }, 120_000);
});
